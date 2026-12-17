import { describe, it } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { StreamStore } from "../store.js";
import { WebhookDispatcher } from "../webhooks/dispatcher.js";
import { verifySignatureHeader } from "../webhooks/hmac.js";
import { RESERVED_EVENT_NAMES } from "../webhooks/registry.js";
import {
  backoffDelayMs,
  normaliseSep24Status,
  parseRetryAfterMs,
  unchangedPollDelayMs,
  webhookEventsForTransition,
} from "./status.js";
import {
  InMemorySep10TokenVault,
  OfframpPoller,
  type AnchorFetch,
  type AnchorFetchResponse,
} from "./poller.js";
import { validateTransferServer, type OfframpKey } from "./store.js";

const ACCOUNT = "GAAZI4TCR3TY5OJHCTJC2A4QSY6CJWJH5IAJTGKIN2ER7LBNVKOCCWN7";
const ACCOUNT2 = "GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5";
const KEY: OfframpKey = { anchorDomain: "anchor.example", anchorTxId: "tx-1", account: ACCOUNT };
const T0 = 1_700_000_000_000;

function fakeJwt(expSec: number): string {
  const enc = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
  return `${enc({ alg: "none" })}.${enc({ sub: ACCOUNT, exp: expSec })}.signature`;
}

interface MockAnchor {
  fetchFn: AnchorFetch;
  calls: Array<{ url: string; authorization: string | undefined }>;
  push(response: { status: number; body?: unknown; headers?: Record<string, string> }): void;
}

function mockAnchor(): MockAnchor {
  const queue: Array<{ status: number; body?: unknown; headers?: Record<string, string> }> = [];
  const calls: MockAnchor["calls"] = [];
  return {
    calls,
    push(response) {
      queue.push(response);
    },
    fetchFn: async (url, init) => {
      calls.push({ url, authorization: init.headers.Authorization });
      const next = queue.shift();
      assert.ok(next, `mock anchor queue empty for ${url}`);
      const response: AnchorFetchResponse = {
        status: next.status,
        headers: { get: (name) => next.headers?.[name.toLowerCase()] ?? null },
        text: async () => (typeof next.body === "string" ? next.body : JSON.stringify(next.body ?? {})),
      };
      return response;
    },
  };
}

function sep24(status: string, extra: Record<string, unknown> = {}) {
  return {
    status: 200,
    body: { transaction: { id: "tx-1", kind: "withdrawal", status, ...extra } },
  };
}

function harness(config: Record<string, unknown> = {}) {
  const store = new StreamStore(":memory:");
  const anchor = mockAnchor();
  const vault = new InMemorySep10TokenVault();
  const poller = new OfframpPoller({
    store: store.offramp,
    webhooks: store.webhooks,
    vault,
    fetchFn: anchor.fetchFn,
    ssrfCheck: false,
    random: () => 0.5, // jitter factor exactly 1.0
    config: { basePollMs: 1_000, maxPollMs: 60_000, ...config },
  });
  const register = (key: OfframpKey = KEY, nowMs = T0) =>
    store.offramp.register({
      ...key,
      transferServer: `https://${key.anchorDomain}/sep24`,
      assetCode: "USDC",
      nowMs,
      lifetimeMs: 30 * 24 * 60 * 60_000,
    });
  return { store, anchor, vault, poller, register };
}

describe("off-ramp status model (#772)", () => {
  it("maps every SEP-24 status and preserves the raw value", () => {
    const cases: Array<[string, string, boolean]> = [
      ["incomplete", "incomplete", false],
      ["pending_user_transfer_start", "awaiting_user_transfer", false],
      ["pending_user_transfer_complete", "pending_anchor", false],
      ["pending_anchor", "pending_anchor", false],
      ["pending_external", "pending_external", false],
      ["pending_stellar", "pending_stellar", false],
      ["pending_trust", "awaiting_user_action", false],
      ["pending_user", "awaiting_user_action", false],
      ["pending_customer_info_update", "awaiting_user_action", false],
      ["pending_transaction_info_update", "awaiting_user_action", false],
      ["completed", "completed", true],
      ["refunded", "refunded", true],
      ["expired", "expired", true],
      ["error", "failed", true],
      ["no_market", "failed", true],
      ["too_small", "failed", true],
      ["too_large", "failed", true],
    ];
    for (const [raw, status, terminal] of cases) {
      const normalised = normaliseSep24Status(raw)!;
      assert.equal(normalised.status, status, raw);
      assert.equal(normalised.rawStatus, raw);
      assert.equal(normalised.terminal, terminal, raw);
      assert.equal(normalised.recognised, true, raw);
    }
  });

  it("unknown/future statuses are safe: non-terminal, raw preserved", () => {
    const normalised = normaliseSep24Status("pending_quantum_settlement")!;
    assert.equal(normalised.status, "unknown");
    assert.equal(normalised.rawStatus, "pending_quantum_settlement");
    assert.equal(normalised.terminal, false);
    assert.equal(normalised.recognised, false);
    assert.equal(normaliseSep24Status(""), null);
    assert.equal(normaliseSep24Status(42), null);
    assert.equal(normaliseSep24Status("x".repeat(129)), null);
  });

  it("webhook events: changed always, completed/failed additionally", () => {
    assert.deepEqual(webhookEventsForTransition("pending_anchor"), ["offramp_status_changed"]);
    assert.deepEqual(webhookEventsForTransition("completed"), [
      "offramp_status_changed",
      "offramp_completed",
    ]);
    for (const status of ["failed", "expired", "refunded"] as const) {
      assert.deepEqual(webhookEventsForTransition(status), [
        "offramp_status_changed",
        "offramp_failed",
      ]);
    }
    for (const name of ["offramp_status_changed", "offramp_completed", "offramp_failed"]) {
      assert.ok(RESERVED_EVENT_NAMES.includes(name), `${name} must be subscribable`);
    }
  });

  it("backoff, Retry-After parsing and unchanged-interval growth", () => {
    assert.equal(backoffDelayMs(1, 1_000, 60_000, () => 0.5), 1_000);
    assert.equal(backoffDelayMs(2, 1_000, 60_000, () => 0.5), 2_000);
    assert.equal(backoffDelayMs(3, 1_000, 60_000, () => 0.5), 4_000);
    assert.equal(backoffDelayMs(99, 1_000, 60_000, () => 0.5), 60_000);
    assert.ok(backoffDelayMs(1, 1_000, 60_000, () => 0) >= 800);
    assert.ok(backoffDelayMs(1, 1_000, 60_000, () => 1) <= 1_200);

    assert.equal(parseRetryAfterMs("30", T0, 86_400_000), 30_000);
    assert.equal(parseRetryAfterMs("99999999", T0, 3_600_000), 3_600_000);
    assert.equal(
      parseRetryAfterMs(new Date(T0 + 45_000).toUTCString(), T0, 86_400_000),
      45_000,
    );
    assert.equal(parseRetryAfterMs(new Date(T0 - 45_000).toUTCString(), T0, 86_400_000), 0);
    assert.equal(parseRetryAfterMs("soon", T0, 86_400_000), null);
    assert.equal(parseRetryAfterMs(null, T0, 86_400_000), null);

    assert.equal(unchangedPollDelayMs(0, 1_000, 60_000), 1_000);
    assert.equal(unchangedPollDelayMs(3, 1_000, 60_000), 8_000);
    assert.equal(unchangedPollDelayMs(99, 1_000, 60_000), 60_000);
  });

  it("transfer server is pinned to the anchor domain over https", () => {
    assert.equal(
      validateTransferServer("https://anchor.example/sep24/", "anchor.example"),
      "https://anchor.example/sep24",
    );
    assert.equal(
      validateTransferServer("https://api.anchor.example/sep24", "anchor.example"),
      "https://api.anchor.example/sep24",
    );
    for (const bad of [
      "http://anchor.example/sep24",
      "https://evil.example/sep24",
      "https://anchor.example.evil.example/sep24",
      "https://user:pass@anchor.example/sep24",
      "https://anchor.example/sep24?x=1",
      "not a url",
    ]) {
      assert.throws(() => validateTransferServer(bad, "anchor.example"), Error, bad);
    }
  });
});

describe("off-ramp poller against a mock anchor (#772)", () => {
  it("full lifecycle: transitions append, webhooks fire once each, terminal stops", async () => {
    const { store, anchor, poller, register } = harness();
    const endpoint = store.webhooks.createEndpoint({
      url: "https://hooks.example/offramp",
      events: ["offramp_status_changed", "offramp_completed", "offramp_failed"],
    });
    register();
    anchor.push(sep24("incomplete"));
    anchor.push(sep24("pending_user_transfer_start"));
    anchor.push(sep24("pending_anchor"));
    anchor.push(sep24("pending_anchor")); // unchanged heartbeat
    anchor.push(sep24("completed", { external_transaction_id: "bank-ref-must-not-store" }));

    let now = T0;
    for (let i = 0; i < 5; i++) {
      const report = await poller.tick(now);
      assert.equal(report.polled, 1);
      now = store.offramp.get(KEY)!.nextPollAtMs ?? now + 1_000;
    }
    const tracker = store.offramp.get(KEY)!;
    assert.equal(tracker.status, "completed");
    assert.equal(tracker.pollState, "terminal");
    assert.equal(tracker.nextPollAtMs, null);

    const history = store.offramp.history(KEY);
    assert.deepEqual(
      history.map((h) => [h.seq, h.rawStatus, h.applied]),
      [
        [1, "incomplete", true],
        [2, "pending_user_transfer_start", true],
        [3, "pending_anchor", true],
        [4, "completed", true],
      ],
    );

    const deliveries = store.webhooks.listDeliveries(50);
    // 4 transitions x status_changed + 1 completed; heartbeat fired none.
    assert.equal(deliveries.length, 5);
    assert.equal(new Set(deliveries.map((d) => d.event_id)).size, 5);
    assert.ok(deliveries.every((d) => d.endpoint_id === endpoint.id));
    const completed = deliveries.find((d) => d.event_type === "offramp_completed")!;
    assert.equal(completed.payload.status, "completed");
    assert.equal(completed.payload.previous_status, "pending_anchor");
    // Bank references from the anchor response are never stored or fanned out.
    assert.ok(!JSON.stringify(deliveries).includes("bank-ref-must-not-store"));

    // Terminal: further ticks never touch the anchor again.
    const report = await poller.tick(now + 10_000_000);
    assert.equal(report.due, 0);
    assert.equal(anchor.calls.length, 5);
    store.close();
  });

  it("honours 429 Retry-After over its own backoff", async () => {
    const { store, anchor, poller, register } = harness();
    register();
    anchor.push({ status: 429, headers: { "retry-after": "120" }, body: {} });
    anchor.push(sep24("pending_anchor"));
    await poller.tick(T0);
    const tracker = store.offramp.get(KEY)!;
    assert.equal(tracker.lastError, "rate_limited");
    assert.equal(tracker.nextPollAtMs, T0 + 120_000);
    // Not due before the anchor's requested instant.
    assert.equal((await poller.tick(T0 + 119_000)).due, 0);
    await poller.tick(T0 + 120_000);
    assert.equal(store.offramp.get(KEY)!.status, "pending_anchor");
    store.close();
  });

  it("backs off exponentially on 5xx and stops stale at the failure cap", async () => {
    const { store, anchor, poller, register } = harness({ maxConsecutiveFailures: 3 });
    store.webhooks.createEndpoint({ url: "https://hooks.example/x", events: ["*"] });
    register();
    for (let i = 0; i < 3; i++) anchor.push({ status: 503, body: {} });
    await poller.tick(T0);
    assert.equal(store.offramp.get(KEY)!.nextPollAtMs, T0 + 1_000);
    await poller.tick(T0 + 1_000);
    assert.equal(store.offramp.get(KEY)!.nextPollAtMs, T0 + 1_000 + 2_000);
    await poller.tick(T0 + 3_000);
    const tracker = store.offramp.get(KEY)!;
    assert.equal(tracker.pollState, "stale");
    assert.equal(tracker.nextPollAtMs, null);
    assert.equal(store.offramp.history(KEY).at(-1)!.note, "consecutive_failure_cap_reached");
    assert.equal((await poller.tick(T0 + 10_000_000)).due, 0);
    store.close();
  });

  it("anchor 404: bounded retries, then explicit not_found", async () => {
    const { store, anchor, poller, register } = harness({ maxNotFound: 2 });
    register();
    anchor.push({ status: 404, body: {} });
    anchor.push({ status: 404, body: {} });
    await poller.tick(T0);
    assert.equal(store.offramp.get(KEY)!.pollState, "polling");
    assert.equal(store.offramp.get(KEY)!.notFoundCount, 1);
    await poller.tick(store.offramp.get(KEY)!.nextPollAtMs!);
    const tracker = store.offramp.get(KEY)!;
    assert.equal(tracker.pollState, "not_found");
    assert.equal(tracker.status, "unknown");
    assert.equal(store.offramp.history(KEY).at(-1)!.note, "anchor_transaction_not_found");
    store.close();
  });

  it("lifetime cap stops polling as stale even mid-flight", async () => {
    const { store, anchor, poller } = harness();
    store.offramp.register({
      ...KEY,
      transferServer: "https://anchor.example/sep24",
      nowMs: T0,
      lifetimeMs: 5_000,
    });
    anchor.push(sep24("pending_external"));
    await poller.tick(T0);
    const report = await poller.tick(T0 + 5_000);
    assert.equal(report.transitions, 1);
    assert.equal(anchor.calls.length, 1, "no anchor call past the lifetime cap");
    const tracker = store.offramp.get(KEY)!;
    assert.equal(tracker.pollState, "stale");
    assert.equal(tracker.status, "pending_external", "last known status is kept");
    store.close();
  });

  it("SEP-10: token used from memory, never persisted; auth loss parks, re-supply resumes", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "offramp-"));
    const dbPath = path.join(dir, "indexer.sqlite");
    const store = new StreamStore(dbPath);
    const anchor = mockAnchor();
    const vault = new InMemorySep10TokenVault();
    const poller = new OfframpPoller({
      store: store.offramp,
      webhooks: store.webhooks,
      vault,
      fetchFn: anchor.fetchFn,
      ssrfCheck: false,
      random: () => 0.5,
      config: { basePollMs: 1_000 },
    });
    const token = fakeJwt(Math.floor(T0 / 1000) + 3600);
    store.offramp.register({
      ...KEY,
      transferServer: "https://anchor.example/sep24",
      nowMs: T0,
      lifetimeMs: 86_400_000,
    });
    vault.set(KEY, token, T0);

    anchor.push(sep24("pending_anchor"));
    await poller.tick(T0);
    assert.equal(anchor.calls[0].authorization, `Bearer ${token}`);

    // Token expires from the vault; anchor now rejects anonymous polling.
    vault.delete(KEY);
    anchor.push({ status: 401, body: {} });
    await poller.tick(T0 + 1_000);
    assert.equal(store.offramp.get(KEY)!.pollState, "awaiting_auth");
    // Parked: no anchor traffic while we hold no token.
    const parked = await poller.tick(T0 + 60_000);
    assert.equal(parked.skippedAwaitingAuth, 0, "awaiting_auth has no next_poll_at");
    assert.equal(anchor.calls.length, 2);

    // Client re-supplies; polling resumes and completes; token dropped.
    vault.set(KEY, fakeJwt(Math.floor(T0 / 1000) + 7200), T0 + 61_000);
    store.offramp.markAuthSupplied(KEY, T0 + 61_000);
    anchor.push(sep24("completed"));
    await poller.tick(T0 + 61_000);
    assert.equal(store.offramp.get(KEY)!.status, "completed");
    assert.equal(vault.size, 0, "terminal status drops the token");

    const columns = (
      store.db.pragma("table_info(offramp_trackers)") as Array<{ name: string }>
    ).map((c) => c.name);
    assert.ok(
      !columns.some((name) => /token|jwt|kyc|bank|amount|fee/.test(name)),
      `no credential/KYC/bank column exists: ${columns.join(",")}`,
    );
    store.close();
    const dump = fs.readFileSync(dbPath);
    assert.ok(!dump.includes(Buffer.from(token)), "SEP-10 token must never reach disk");
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("regressing and out-of-order statuses are recorded; terminal locks", async () => {
    const { store, anchor, poller, register } = harness();
    register();
    anchor.push(sep24("pending_external"));
    anchor.push(sep24("pending_anchor")); // regression: anchor is truth, flagged
    anchor.push(sep24("completed"));
    anchor.push(sep24("pending_anchor")); // after terminal: recorded, not applied
    // Drive the last observation directly: terminal trackers are not polled,
    // but a racing poll must not resurrect one.
    await poller.tick(T0);
    await poller.tick(T0 + 1_000);
    await poller.tick(T0 + 2_000);
    store.offramp.recordObservation(KEY, "pending_anchor", {
      nowMs: T0 + 3_000,
      nextPollAtMs: null,
    });
    const history = store.offramp.history(KEY);
    assert.deepEqual(
      history.map((h) => [h.rawStatus, h.applied, h.regressed, h.note]),
      [
        ["pending_external", true, false, null],
        ["pending_anchor", true, true, null],
        ["completed", true, false, null],
        ["pending_anchor", false, false, "terminal_locked"],
      ],
    );
    assert.equal(store.offramp.get(KEY)!.status, "completed");

    // Out-of-order timestamp on a fresh tracker.
    const key2 = { ...KEY, anchorTxId: "tx-2" };
    register(key2);
    store.offramp.recordObservation(key2, "pending_anchor", { nowMs: T0 + 10_000, nextPollAtMs: null });
    const late = store.offramp.recordObservation(key2, "incomplete", {
      nowMs: T0 + 5_000,
      nextPollAtMs: null,
    });
    assert.equal(late, null);
    assert.equal(store.offramp.get(key2)!.status, "pending_anchor");
    assert.equal(store.offramp.history(key2).at(-1)!.note, "out_of_order_observation");
    store.close();
  });

  it("unknown future status never overwrites a known state, polling continues", async () => {
    const { store, anchor, poller, register } = harness();
    register();
    anchor.push(sep24("pending_anchor"));
    anchor.push(sep24("pending_quantum_settlement"));
    anchor.push(sep24("completed"));
    await poller.tick(T0);
    await poller.tick(T0 + 1_000);
    let tracker = store.offramp.get(KEY)!;
    assert.equal(tracker.status, "pending_anchor");
    assert.equal(tracker.rawStatus, "pending_anchor");
    assert.equal(tracker.pollState, "polling");
    assert.equal(store.offramp.history(KEY).at(-1)!.note, "unrecognised_status");
    await poller.tick(tracker.nextPollAtMs!);
    tracker = store.offramp.get(KEY)!;
    assert.equal(tracker.status, "completed");
    store.close();
  });

  it("two anchors with the same tx id (and two accounts) key independently", async () => {
    const { store, anchor, poller, register } = harness();
    const otherAnchor = { anchorDomain: "other.example", anchorTxId: "tx-1", account: ACCOUNT };
    const otherAccount = { ...KEY, account: ACCOUNT2 };
    register(KEY);
    register(otherAnchor);
    register(otherAccount);
    anchor.push(sep24("completed"));
    anchor.push(sep24("pending_anchor"));
    anchor.push(sep24("expired"));
    await poller.tick(T0);
    const statuses = [KEY, otherAnchor, otherAccount].map((k) => store.offramp.get(k)!.status);
    assert.deepEqual(statuses.sort(), ["completed", "expired", "pending_anchor"]);
    for (const key of [KEY, otherAnchor, otherAccount]) {
      assert.equal(store.offramp.history(key).length, 1);
    }
    store.close();
  });

  it("history and state survive a restart; catch-up fires no duplicate webhooks", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "offramp-"));
    const dbPath = path.join(dir, "indexer.sqlite");
    const anchor = mockAnchor();
    const makePoller = (store: StreamStore) =>
      new OfframpPoller({
        store: store.offramp,
        webhooks: store.webhooks,
        vault: new InMemorySep10TokenVault(),
        fetchFn: anchor.fetchFn,
        ssrfCheck: false,
        random: () => 0.5,
        config: { basePollMs: 1_000 },
      });

    let store = new StreamStore(dbPath);
    store.webhooks.createEndpoint({ url: "https://hooks.example/x", events: ["*"] });
    store.offramp.register({
      ...KEY,
      transferServer: "https://anchor.example/sep24",
      nowMs: T0,
      lifetimeMs: 86_400_000,
    });
    anchor.push(sep24("pending_anchor"));
    await makePoller(store).tick(T0);
    assert.equal(store.webhooks.listDeliveries(50).length, 1);
    store.close();

    // Restart after downtime: same status re-observed is a heartbeat,
    // and even a forced replay of the transition dedupes by event id.
    store = new StreamStore(dbPath);
    assert.equal(store.offramp.get(KEY)!.status, "pending_anchor");
    assert.equal(store.offramp.history(KEY).length, 1);
    anchor.push(sep24("pending_anchor"));
    await makePoller(store).tick(T0 + 3_600_000);
    assert.equal(store.webhooks.listDeliveries(50).length, 1, "no duplicate webhook");
    assert.equal(store.offramp.history(KEY).length, 1);

    anchor.push(sep24("completed"));
    await makePoller(store).tick(store.offramp.get(KEY)!.nextPollAtMs!);
    const deliveries = store.webhooks.listDeliveries(50);
    assert.equal(deliveries.length, 3, "changed + completed for the new transition only");
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("webhook delivery carries a valid HMAC signature (existing dispatcher)", async () => {
    const { store, anchor, poller, register } = harness();
    const endpoint = store.webhooks.createEndpoint({
      url: "https://example.com/hook",
      events: ["offramp_completed"],
    });
    register();
    anchor.push(sep24("completed"));
    await poller.tick(T0);
    const delivery = store.webhooks.listDeliveries(10)[0];
    assert.equal(delivery.event_type, "offramp_completed");

    // Deliver through the real dispatcher with fetch + DNS stubbed the
    // same way webhooks.test.ts does, and verify the signature header.
    const dns = await import("node:dns/promises");
    const originalLookup = dns.default.lookup;
    const originalFetch = globalThis.fetch;
    let captured: { headers: Record<string, string>; body: string } | undefined;
    try {
      (dns.default as { lookup: unknown }).lookup = async () => [
        { address: "93.184.216.34", family: 4 },
      ];
      globalThis.fetch = (async (_url: unknown, init: { headers: Record<string, string>; body: string }) => {
        captured = { headers: init.headers, body: init.body };
        return new Response("ok", { status: 200 });
      }) as typeof fetch;
      const dispatcher = new WebhookDispatcher(store.webhooks);
      const outcome = await dispatcher.deliverSingle(delivery);
      assert.equal(outcome.success, true);
    } finally {
      (dns.default as { lookup: unknown }).lookup = originalLookup;
      globalThis.fetch = originalFetch;
    }
    assert.ok(captured);
    assert.equal(captured.headers["Streampay-Event"], "offramp_completed");
    const verification = verifySignatureHeader(
      captured.headers["Streampay-Signature"],
      endpoint.secret,
      captured.body,
    );
    assert.equal(verification.valid, true, verification.reason);
    const envelope = JSON.parse(captured.body) as { payload: Record<string, unknown> };
    assert.equal(envelope.payload.status, "completed");
    assert.equal(envelope.payload.anchor_domain, "anchor.example");
    store.close();
  });
});

describe("off-ramp read/registration API (#772)", () => {
  it("registers without persisting the token, reads one coherent timeline", async () => {
    const { createApp } = await import("../index.js");
    const http = await import("node:http");
    const store = new StreamStore(":memory:");
    const app = createApp(store);
    const server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as { port: number };
    const base = `http://127.0.0.1:${port}`;
    const token = fakeJwt(Math.floor(Date.now() / 1000) + 3600);
    try {
      const created = await fetch(`${base}/api/offramp/trackers`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          anchor_domain: "anchor.example",
          anchor_tx_id: "tx-9",
          account: ACCOUNT,
          transfer_server: "https://anchor.example/sep24",
          asset_code: "USDC",
          sep10_token: token,
        }),
      });
      assert.equal(created.status, 201);
      const createdBody = (await created.json()) as Record<string, unknown>;
      assert.equal(createdBody.status, "unknown");
      assert.equal(createdBody.sep10_token_accepted, true);
      assert.ok(!JSON.stringify(createdBody).includes(token), "token is never echoed");

      // A transfer server off the anchor's domain is rejected (SSRF pin).
      const bad = await fetch(`${base}/api/offramp/trackers`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          anchor_domain: "anchor.example",
          anchor_tx_id: "tx-10",
          account: ACCOUNT,
          transfer_server: "https://169.254.169.254/latest",
        }),
      });
      assert.equal(bad.status, 400);

      store.offramp.recordObservation(
        { anchorDomain: "anchor.example", anchorTxId: "tx-9", account: ACCOUNT },
        "pending_external",
        { nowMs: Date.now(), nextPollAtMs: Date.now() + 1000 },
      );
      const read = await fetch(
        `${base}/api/offramp/trackers/anchor.example/tx-9?account=${ACCOUNT}`,
      );
      assert.equal(read.status, 200);
      const timeline = (await read.json()) as {
        status: string;
        raw_status: string;
        history: Array<{ raw_status: string }>;
      };
      assert.equal(timeline.status, "pending_external");
      assert.equal(timeline.raw_status, "pending_external");
      assert.deepEqual(timeline.history.map((h) => h.raw_status), ["pending_external"]);

      const list = await fetch(`${base}/api/offramp/trackers?account=${ACCOUNT}`);
      const listed = (await list.json()) as { trackers: unknown[] };
      assert.equal(listed.trackers.length, 1);

      const missing = await fetch(
        `${base}/api/offramp/trackers/anchor.example/nope?account=${ACCOUNT}`,
      );
      assert.equal(missing.status, 404);
    } finally {
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      store.close();
    }
  });
});
