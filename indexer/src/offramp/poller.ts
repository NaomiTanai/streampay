import { createHash } from "node:crypto";
import { validateWebhookUrl, type DnsLookupFunction } from "../webhooks/ssrf.js";
import type { WebhookStore } from "../webhooks/store.js";
import {
  backoffDelayMs,
  parseRetryAfterMs,
  unchangedPollDelayMs,
  webhookEventsForTransition,
} from "./status.js";
import {
  OfframpValidationError,
  validateTransferServer,
  type OfframpKey,
  type OfframpStore,
  type OfframpTracker,
  type OfframpTransition,
} from "./store.js";

/**
 * Disciplined SEP-24 status polling (issue #772).
 *
 * SEP-10 auth design — the privacy trade-off, stated plainly:
 * `GET /transaction` on most anchors requires the *user's* SEP-10 JWT,
 * bound to their account. Persisting that token server-side would make
 * the indexer a credential store for every off-ramping user, so it is
 * never written to disk, the database, or a log. Instead the client
 * (which already holds the token from the interactive flow) hands it to
 * the indexer over the registration/token API, and it lives only in this
 * process's memory (`InMemorySep10TokenVault`), capped at the token's
 * own expiry, and is dropped on terminal status, on auth rejection, and
 * on restart. The cost: after a restart or token expiry, polling pauses
 * in the explicit `awaiting_auth` state until the client re-supplies a
 * token — the timeline says so rather than silently going stale. The
 * alternative (client-side polling reporting observations back) avoids
 * the server ever holding the token but makes the recorded history only
 * as trustworthy as the reporting client; see docs/OFFRAMP.md.
 *
 * Polling discipline: exponential back-off with jitter on failure,
 * `Retry-After` honoured on 429, the interval doubling while a status
 * is unchanged, a bounded 404 budget, a consecutive-failure cap, a
 * lifetime cap after which the tracker is explicitly `stale`, and no
 * polling at all once terminal. Anchors are third parties doing us a
 * favour; the poller behaves like it.
 */

export interface OfframpPollerConfig {
  /** First poll interval after registration / a status change. */
  basePollMs: number;
  /** Ceiling for the unchanged-status interval and failure back-off. */
  maxPollMs: number;
  /** Hard clamp for an anchor's Retry-After request. */
  maxRetryAfterMs: number;
  /** 404s tolerated before the tracker stops as `not_found`. */
  maxNotFound: number;
  /** Consecutive failures tolerated before the tracker stops as `stale`. */
  maxConsecutiveFailures: number;
  /** Trackers polled per tick, soonest-due first. */
  batchSize: number;
  requestTimeoutMs: number;
}

export const DEFAULT_OFFRAMP_POLLER_CONFIG: OfframpPollerConfig = {
  basePollMs: 15_000,
  maxPollMs: 15 * 60_000,
  maxRetryAfterMs: 24 * 60 * 60_000,
  maxNotFound: 5,
  maxConsecutiveFailures: 10,
  batchSize: 25,
  requestTimeoutMs: 10_000,
};

/** Minimal structural fetch, so tests drive a mock anchor without sockets. */
export interface AnchorFetchResponse {
  status: number;
  headers: { get(name: string): string | null };
  text(): Promise<string>;
}
export type AnchorFetch = (
  url: string,
  init: { headers: Record<string, string>; signal: AbortSignal },
) => Promise<AnchorFetchResponse>;

const defaultFetch: AnchorFetch = async (url, init) => {
  const response = await fetch(url, {
    method: "GET",
    headers: init.headers,
    signal: init.signal,
    // A redirect could bounce the poller (and the user's token) to a host
    // the transfer-server validation never approved. Never follow one.
    redirect: "manual",
  });
  return response;
};

function vaultKey(key: OfframpKey): string {
  return `${key.anchorDomain.toLowerCase()}\n${key.anchorTxId}\n${key.account}`;
}

/** Expiry from a JWT's `exp` claim. Decoded, not verified: the anchor verifies. */
export function sep10TokenExpiryMs(token: string): number | null {
  const parts = token.split(".");
  if (parts.length !== 3) return null;
  try {
    const payload = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8")) as {
      exp?: unknown;
    };
    return typeof payload.exp === "number" && Number.isFinite(payload.exp)
      ? payload.exp * 1000
      : null;
  } catch {
    return null;
  }
}

/**
 * SEP-10 tokens, memory-only. There is intentionally no serialisation,
 * no persistence hook and no way to read a token back out through the
 * API: `get` exists for the poller's Authorization header and nothing
 * else should call it.
 */
export class InMemorySep10TokenVault {
  private readonly tokens = new Map<string, { token: string; expiresAtMs: number }>();

  constructor(
    private readonly maxTtlMs: number = 24 * 60 * 60_000,
    private readonly defaultTtlMs: number = 60 * 60_000,
  ) {}

  /**
   * Validate a client-supplied token without storing it; returns when it
   * would be dropped. Lets the API check the token before writing
   * anything, so a rejected registration leaves no token behind.
   */
  validate(key: OfframpKey, token: string, nowMs: number): number {
    if (typeof token !== "string" || token.length === 0 || token.length > 8192) {
      throw new OfframpValidationError("sep10_token must be a JWT string");
    }
    if (token.split(".").length !== 3) {
      throw new OfframpValidationError("sep10_token must be a JWT (three dot-separated parts)");
    }
    // Account binding: a SEP-10 JWT's `sub` is the account it was issued
    // for. Decoded, not verified (the anchor verifies the signature when
    // the poller presents it), but a token naming a different account
    // than the tracker's is refused outright rather than planted on
    // someone else's tracker. Tokens without a `sub` are left for the
    // anchor to judge.
    try {
      const payload = JSON.parse(
        Buffer.from(token.split(".")[1], "base64url").toString("utf8"),
      ) as { sub?: unknown };
      if (typeof payload.sub === "string" && payload.sub !== "" && payload.sub !== key.account) {
        throw new OfframpValidationError(
          "sep10_token was issued for a different account than the tracker",
        );
      }
    } catch (error) {
      if (error instanceof OfframpValidationError) throw error;
      // Undecodable payload: no binding to check; expiry handling below
      // and the anchor's own verification still apply.
    }
    const claimed = sep10TokenExpiryMs(token);
    if (claimed !== null && claimed <= nowMs) {
      throw new OfframpValidationError("sep10_token is already expired");
    }
    return Math.min(claimed ?? nowMs + this.defaultTtlMs, nowMs + this.maxTtlMs);
  }

  /** Store a client-supplied token; returns when it will be dropped. */
  set(key: OfframpKey, token: string, nowMs: number): number {
    const expiresAtMs = this.validate(key, token, nowMs);
    this.tokens.set(vaultKey(key), { token, expiresAtMs });
    return expiresAtMs;
  }

  get(key: OfframpKey, nowMs: number): string | undefined {
    const entry = this.tokens.get(vaultKey(key));
    if (!entry) return undefined;
    if (entry.expiresAtMs <= nowMs) {
      this.tokens.delete(vaultKey(key));
      return undefined;
    }
    return entry.token;
  }

  has(key: OfframpKey, nowMs: number): boolean {
    return this.get(key, nowMs) !== undefined;
  }

  delete(key: OfframpKey): void {
    this.tokens.delete(vaultKey(key));
  }

  get size(): number {
    return this.tokens.size;
  }
}

/**
 * Deterministic webhook event id for one transition. Derived from the
 * tracker key and the history seq, so re-deriving the same transition
 * after a crash or during downtime catch-up yields the same id and the
 * dispatcher's dedupe drops the copy.
 */
export function offrampWebhookEventId(
  transition: OfframpTransition,
  eventName: string,
): string {
  const { tracker, entry } = transition;
  const digest = createHash("sha256")
    .update(
      [tracker.anchorDomain, tracker.anchorTxId, tracker.account, String(entry.seq), eventName].join("\n"),
    )
    .digest("hex")
    .slice(0, 32);
  return `offramp_${digest}`;
}

/**
 * Fan one applied transition out through the existing webhook dispatcher
 * queue (HMAC signing, retries and DLQ are inherited, not reimplemented).
 * Runs inside the store's write transaction. Payload is status-only: no
 * amounts, fees, bank references or KYC fields ever leave through here.
 */
export function queueOfframpWebhooks(
  webhooks: WebhookStore,
  transition: OfframpTransition,
): number {
  const { tracker, entry } = transition;
  let queued = 0;
  for (const eventName of webhookEventsForTransition(entry.status)) {
    queued += webhooks.queueDeliveriesForEvent(
      {
        id: offrampWebhookEventId(transition, eventName),
        name: eventName,
        streamId: tracker.streamId,
        ledgerClosedAt: new Date(entry.observedAtMs).toISOString(),
        data: {
          anchor_domain: tracker.anchorDomain,
          anchor_tx_id: tracker.anchorTxId,
          account: tracker.account,
          asset_code: tracker.assetCode,
          stream_id: tracker.streamId,
          status: entry.status,
          raw_status: entry.rawStatus,
          previous_status: entry.previousStatus,
          previous_raw_status: entry.previousRawStatus,
          poll_state: tracker.pollState,
          regressed: entry.regressed,
          note: entry.note,
          seq: entry.seq,
          observed_at: new Date(entry.observedAtMs).toISOString(),
        },
      },
      { tenantId: tracker.tenantId, dedupe: true },
    );
  }
  return queued;
}

export interface OfframpPollerOptions {
  store: OfframpStore;
  webhooks: WebhookStore;
  vault: InMemorySep10TokenVault;
  config?: Partial<OfframpPollerConfig>;
  fetchFn?: AnchorFetch;
  now?: () => number;
  random?: () => number;
  /**
   * SSRF-check the transfer server before every poll (DNS resolution to a
   * public address), the same guard webhook deliveries use. Tests with a
   * mock fetch turn it off; production must not.
   */
  ssrfCheck?: boolean;
  /** Injectable DNS resolver for the SSRF check (tests). */
  dnsLookup?: DnsLookupFunction;
  /**
   * Mirror of the registration flag: only then may a stored http transfer
   * server be polled. Private/local targets stay blocked either way.
   */
  allowHttpTransferServer?: boolean;
  onError?: (error: unknown, tracker: OfframpTracker) => void;
}

export interface OfframpTickReport {
  due: number;
  polled: number;
  transitions: number;
  failures: number;
  skippedAwaitingAuth: number;
}

export class OfframpPoller {
  private readonly config: OfframpPollerConfig;
  private readonly fetchFn: AnchorFetch;
  private readonly now: () => number;
  private readonly random: () => number;
  private timer: NodeJS.Timeout | null = null;
  private running = false;

  constructor(private readonly options: OfframpPollerOptions) {
    this.config = { ...DEFAULT_OFFRAMP_POLLER_CONFIG, ...options.config };
    this.fetchFn = options.fetchFn ?? defaultFetch;
    this.now = options.now ?? Date.now;
    this.random = options.random ?? Math.random;
  }

  start(intervalMs = 5_000): void {
    if (this.timer) return;
    this.timer = setInterval(() => {
      void this.tick().catch((error: unknown) =>
        console.error("[offramp] poll tick failed:", error),
      );
    }, intervalMs);
    this.timer.unref();
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  /** One polling pass over due trackers. Sequential: anchors see a trickle. */
  async tick(nowMs: number = this.now()): Promise<OfframpTickReport> {
    const report: OfframpTickReport = {
      due: 0,
      polled: 0,
      transitions: 0,
      failures: 0,
      skippedAwaitingAuth: 0,
    };
    if (this.running) return report;
    this.running = true;
    try {
      const due = this.options.store.due(nowMs, this.config.batchSize);
      report.due = due.length;
      for (const tracker of due) {
        try {
          const outcome = await this.pollOne(tracker, nowMs);
          if (outcome === "skipped_auth") report.skippedAwaitingAuth += 1;
          else report.polled += 1;
          if (outcome === "transition") report.transitions += 1;
          if (outcome === "failure") report.failures += 1;
        } catch (error) {
          report.failures += 1;
          this.options.onError?.(error, tracker);
        }
      }
    } finally {
      this.running = false;
    }
    return report;
  }

  private transitionSink = (transition: OfframpTransition): void => {
    queueOfframpWebhooks(this.options.webhooks, transition);
    if (transition.tracker.pollState === "terminal") {
      this.options.vault.delete(transition.tracker);
    }
  };

  private async pollOne(
    tracker: OfframpTracker,
    nowMs: number,
  ): Promise<"transition" | "unchanged" | "failure" | "skipped_auth"> {
    const { store, vault } = this.options;
    const cfg = this.config;

    if (nowMs >= tracker.expiresAtMs) {
      const transition = store.recordTrackingTransition(tracker, "stale", "lifetime_cap_reached", {
        nowMs,
        lastError: "lifetime_cap_reached",
        onTransition: this.transitionSink,
      });
      vault.delete(tracker);
      return transition ? "transition" : "unchanged";
    }

    const token = vault.get(tracker, nowMs);
    if (tracker.pollState === "awaiting_auth" && token === undefined) {
      // Nothing to poll with; stay parked until the client re-supplies a
      // token (markAuthSupplied reschedules us). No anchor traffic, no
      // failure counting — this is our state, not the anchor's fault.
      return "skipped_auth";
    }

    const url = `${tracker.transferServer}/transaction?id=${encodeURIComponent(tracker.anchorTxId)}`;
    if (this.options.ssrfCheck !== false) {
      // Re-validate the stored transfer server at poll time, not only at
      // registration: scheme (https unless the operator's dev flag is
      // still on), no embedded credentials, host pinned to the anchor
      // domain, no private/local literal or hostname — then DNS, where
      // every resolved address must be public. A tracker row written
      // before these checks (or tampered with) still cannot point the
      // poller, or the user's token, at an internal address.
      try {
        validateTransferServer(tracker.transferServer, tracker.anchorDomain, {
          allowHttp: this.options.allowHttpTransferServer,
        });
      } catch {
        return this.fail(tracker, nowMs, "ssrf_blocked");
      }
      const check = this.options.dnsLookup
        ? await validateWebhookUrl(url, this.options.dnsLookup)
        : await validateWebhookUrl(url);
      if (!check.safe) {
        return this.fail(tracker, nowMs, "ssrf_blocked");
      }
    }

    let response: AnchorFetchResponse;
    try {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), cfg.requestTimeoutMs);
      try {
        response = await this.fetchFn(url, {
          headers: {
            Accept: "application/json",
            "User-Agent": "StreamPay-OfframpPoller/1.0",
            ...(token ? { Authorization: `Bearer ${token}` } : {}),
          },
          signal: controller.signal,
        });
      } finally {
        clearTimeout(timeout);
      }
    } catch {
      return this.fail(tracker, nowMs, "network_error");
    }

    if (response.status >= 300 && response.status < 400) {
      // Redirects are never followed (the default fetch is manual, and an
      // injected fetch gets the same treatment): a Location header could
      // bounce the poller and the user's SEP-10 token to a host the
      // transfer-server validation never approved, internal or not. The
      // SEP-24 endpoint must answer directly.
      return this.fail(tracker, nowMs, "anchor_redirect_blocked");
    }

    if (response.status === 429) {
      const retryAfter = parseRetryAfterMs(
        response.headers.get("retry-after"),
        nowMs,
        cfg.maxRetryAfterMs,
      );
      const backoff = backoffDelayMs(
        tracker.consecutiveFailures + 1,
        cfg.basePollMs,
        cfg.maxPollMs,
        this.random,
      );
      // Honour the anchor's request: never come back sooner than asked.
      return this.fail(tracker, nowMs, "rate_limited", Math.max(retryAfter ?? 0, backoff));
    }

    if (response.status === 401 || response.status === 403) {
      vault.delete(tracker);
      const transition = store.recordTrackingTransition(
        tracker,
        "awaiting_auth",
        token ? "sep10_token_rejected" : "sep10_token_required",
        {
          nowMs,
          lastError: "auth_required",
          countAttempt: true,
          onTransition: this.transitionSink,
        },
      );
      return transition ? "transition" : "unchanged";
    }

    if (response.status === 404) {
      if (tracker.notFoundCount + 1 >= cfg.maxNotFound) {
        const transition = store.recordTrackingTransition(
          tracker,
          "not_found",
          "anchor_transaction_not_found",
          {
            nowMs,
            lastError: "anchor_not_found",
            countAttempt: true,
            onTransition: this.transitionSink,
          },
        );
        vault.delete(tracker);
        return transition ? "transition" : "unchanged";
      }
      return this.fail(tracker, nowMs, "anchor_not_found", undefined, true);
    }

    if (response.status < 200 || response.status >= 300) {
      return this.fail(tracker, nowMs, `anchor_http_${response.status}`);
    }

    let body: unknown;
    try {
      body = JSON.parse(await response.text());
    } catch {
      return this.fail(tracker, nowMs, "anchor_invalid_json");
    }
    const transaction =
      body !== null && typeof body === "object"
        ? ((body as Record<string, unknown>).transaction ?? body)
        : null;
    const rawStatus =
      transaction !== null && typeof transaction === "object"
        ? (transaction as Record<string, unknown>).status
        : undefined;
    if (typeof rawStatus !== "string" || rawStatus.trim() === "") {
      return this.fail(tracker, nowMs, "anchor_missing_status");
    }
    // Whitelist: only status + updated_at are read from the anchor's
    // response. Amounts, fees, external/bank references and any KYC
    // fields an anchor includes are dropped here, never stored.
    const anchorUpdatedAtRaw = (transaction as Record<string, unknown>).updated_at;
    const anchorUpdatedAt =
      typeof anchorUpdatedAtRaw === "string" && anchorUpdatedAtRaw.length <= 64
        ? anchorUpdatedAtRaw
        : null;

    const unchanged = tracker.rawStatus === rawStatus.trim();
    const delay = unchanged
      ? unchangedPollDelayMs(tracker.unchangedPolls + 1, cfg.basePollMs, cfg.maxPollMs)
      : cfg.basePollMs;
    const transition = store.recordObservation(tracker, rawStatus, {
      nowMs,
      anchorUpdatedAt,
      nextPollAtMs: nowMs + delay,
      onTransition: this.transitionSink,
    });
    return transition ? "transition" : "unchanged";
  }

  private fail(
    tracker: OfframpTracker,
    nowMs: number,
    errorClass: string,
    delayMs?: number,
    notFound = false,
  ): "transition" | "failure" {
    const cfg = this.config;
    if (tracker.consecutiveFailures + 1 >= cfg.maxConsecutiveFailures) {
      const transition = this.options.store.recordTrackingTransition(
        tracker,
        "stale",
        "consecutive_failure_cap_reached",
        {
          nowMs,
          lastError: errorClass,
          countAttempt: true,
          onTransition: this.transitionSink,
        },
      );
      this.options.vault.delete(tracker);
      return transition ? "transition" : "failure";
    }
    const delay =
      delayMs ??
      backoffDelayMs(tracker.consecutiveFailures + 1, cfg.basePollMs, cfg.maxPollMs, this.random);
    this.options.store.recordPollFailure(tracker, {
      nowMs,
      nextPollAtMs: nowMs + delay,
      errorClass,
      notFound,
    });
    return "failure";
  }
}
