import type Database from "better-sqlite3";
import {
  isDisallowedIpv4,
  isDisallowedIpv6,
  parseIpv4,
  parseIpv6,
  validateWebhookUrl,
  type DnsLookupFunction,
} from "../webhooks/ssrf.js";
import {
  isRegression,
  isTerminalStatus,
  normaliseSep24Status,
  type NormalisedStatus,
  type OfframpPollState,
  type OfframpStatus,
} from "./status.js";

/**
 * Durable off-ramp status tracking (issue #772).
 *
 * One tracker per (anchor domain, anchor transaction id, account) — two
 * anchors may mint the same transaction id, and one anchor may run two
 * payouts for different accounts under ids that collide, so all three
 * parts are the key. Status history is append-only: every distinct raw
 * status the anchor reports gets a row with the time we observed it,
 * whether or not it became the current state, so the timeline survives
 * restarts and explains itself.
 *
 * Current-state rules (docs/OFFRAMP.md):
 * - The anchor is the source of truth: the latest applied observation is
 *   current, even when it regresses (flagged `regressed` in history).
 * - A terminal state locks: later observations are recorded, never applied.
 * - An unrecognised (future) status never overwrites a known current
 *   state; it is recorded and polling continues. With no known state yet
 *   it becomes current as `unknown`, raw value preserved.
 * - An observation timestamped before the last applied one is recorded
 *   as out-of-order and not applied.
 * - Re-observing the same raw status appends nothing: no history row, no
 *   webhook. This is what makes downtime catch-up duplicate-free.
 *
 * Privacy: there is deliberately no column for a SEP-10 token, KYC data,
 * bank details, amounts or fees. Tokens live only in the poller's
 * in-memory vault (see poller.ts); the anchor keeps everything else.
 */

export interface OfframpKey {
  anchorDomain: string;
  anchorTxId: string;
  account: string;
}

export interface OfframpTracker extends OfframpKey {
  transferServer: string;
  assetCode: string | null;
  streamId: string | null;
  tenantId: string;
  status: OfframpStatus;
  rawStatus: string | null;
  pollState: OfframpPollState;
  consecutiveFailures: number;
  notFoundCount: number;
  unchangedPolls: number;
  pollAttempts: number;
  lastPolledAtMs: number | null;
  nextPollAtMs: number | null;
  lastObservedAtMs: number | null;
  /** Machine-readable class of the last poll failure, never a raw body. */
  lastError: string | null;
  createdAtMs: number;
  updatedAtMs: number;
  /** Lifetime cap: polling stops (as `stale`) after this instant. */
  expiresAtMs: number;
}

export interface OfframpHistoryEntry {
  seq: number;
  status: OfframpStatus;
  rawStatus: string;
  previousStatus: OfframpStatus | null;
  previousRawStatus: string | null;
  applied: boolean;
  regressed: boolean;
  /** Why a row exists / was not applied; null for an ordinary transition. */
  note: string | null;
  observedAtMs: number;
  /** Anchor-reported `updated_at`, verbatim, when it sent one. */
  anchorUpdatedAt: string | null;
}

/** An applied transition, handed to the webhook fan-out inside the write tx. */
export interface OfframpTransition {
  tracker: OfframpTracker;
  entry: OfframpHistoryEntry;
}

export interface RegisterOfframpInput extends OfframpKey {
  transferServer: string;
  assetCode?: string | null;
  streamId?: string | null;
  tenantId?: string;
  nowMs: number;
  lifetimeMs: number;
}

export class OfframpValidationError extends Error {
  readonly code = "invalid_offramp_tracker";
  constructor(message: string) {
    super(message);
    this.name = "OfframpValidationError";
  }
}

/**
 * The tracker exists but belongs to another tenant (or to a tenant while
 * the caller presented none). The API maps this to the same 404 as a
 * missing tracker so existence is not enumerable across tenants.
 */
export class OfframpOwnershipError extends Error {
  readonly code = "not_found";
  constructor() {
    super("off-ramp tracker not found");
    this.name = "OfframpOwnershipError";
  }
}

/**
 * Hostnames that name this machine, the LAN, or a cloud metadata service
 * rather than a public anchor. Blocked in the anchor domain itself and in
 * the transfer-server host, before any DNS lookup: `foo.local` and
 * `foo.internal` are syntactically valid domains, so the domain regex
 * alone does not keep the poller off the internal network.
 */
export function isPrivateHostname(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/\.$/, "");
  return (
    host === "localhost" ||
    host === "metadata" ||
    host.endsWith(".localhost") ||
    host.endsWith(".local") ||
    host.endsWith(".localdomain") ||
    host.endsWith(".internal") ||
    host.endsWith(".home.arpa")
  );
}

const DOMAIN_RE = /^(?=.{1,253}$)([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;
const TX_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const ACCOUNT_RE = /^[GM][A-Z2-7]{55}$/;

export function validateOfframpKey(key: OfframpKey): OfframpKey {
  const anchorDomain = key.anchorDomain?.trim().toLowerCase() ?? "";
  if (!DOMAIN_RE.test(anchorDomain)) {
    throw new OfframpValidationError(`anchor_domain '${key.anchorDomain}' is not a hostname`);
  }
  if (isPrivateHostname(anchorDomain)) {
    throw new OfframpValidationError(
      "anchor_domain must be a public hostname, not a local/internal name",
    );
  }
  if (!TX_ID_RE.test(key.anchorTxId ?? "")) {
    throw new OfframpValidationError("anchor_tx_id must be 1-128 chars of [A-Za-z0-9._-]");
  }
  if (!ACCOUNT_RE.test(key.account ?? "")) {
    throw new OfframpValidationError("account must be a Stellar G…/M… address");
  }
  return { anchorDomain, anchorTxId: key.anchorTxId, account: key.account };
}

/**
 * The transfer server is where the poller will send requests (and, when
 * supplied, the user's SEP-10 token), so it is pinned to the anchor's own
 * domain: https, no embedded credentials, host equal to the anchor domain
 * or a subdomain of it. `allowHttp` exists for local development anchors
 * only and is off unless an operator explicitly enables it; it relaxes
 * the scheme only and never the address class — private, loopback,
 * link-local (including the 169.254.169.254 metadata address), CGNAT,
 * reserved and multicast targets, IP-literal hosts of any encoding, and
 * local/internal hostnames are rejected with or without it. A dev anchor
 * therefore still needs a public hostname (e.g. a tunnel); there is no
 * flag that points the poller at the internal network.
 *
 * This synchronous check covers everything decidable from the URL text.
 * `assertTransferServerResolvesPublic` adds the DNS half (a public name
 * resolving to a private address) and runs at registration and before
 * every poll.
 */
export function validateTransferServer(
  raw: string,
  anchorDomain: string,
  options: { allowHttp?: boolean } = {},
): string {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new OfframpValidationError("transfer_server must be an absolute URL");
  }
  const protocolOk = url.protocol === "https:" || (options.allowHttp === true && url.protocol === "http:");
  if (!protocolOk) {
    throw new OfframpValidationError("transfer_server must be https");
  }
  if (url.username !== "" || url.password !== "") {
    throw new OfframpValidationError("transfer_server must not embed credentials");
  }
  if (url.search !== "" || url.hash !== "") {
    throw new OfframpValidationError("transfer_server must not carry a query string or fragment");
  }
  const host = url.hostname.toLowerCase();
  const bareHost =
    host.startsWith("[") && host.endsWith("]") ? host.slice(1, -1) : host;
  // IP literals (dotted, decimal/octal/hex, shorthand, IPv6, IPv4-mapped
  // IPv6) can never be the anchor domain or a subdomain of it; reject
  // them explicitly so a private/metadata literal is refused for the
  // right reason even if the pin below ever changes.
  if (parseIpv4(bareHost) !== null) {
    throw new OfframpValidationError(
      isDisallowedIpv4(bareHost)
        ? "transfer_server must not point at a private, loopback, link-local or reserved address"
        : "transfer_server host must be the anchor domain or a subdomain of it, not an IP address",
    );
  }
  if (bareHost.includes(":") && parseIpv6(bareHost) !== null) {
    throw new OfframpValidationError(
      isDisallowedIpv6(bareHost)
        ? "transfer_server must not point at a private, loopback, link-local or reserved address"
        : "transfer_server host must be the anchor domain or a subdomain of it, not an IP address",
    );
  }
  if (isPrivateHostname(host)) {
    throw new OfframpValidationError(
      "transfer_server must be a public hostname, not a local/internal name",
    );
  }
  if (host !== anchorDomain && !host.endsWith(`.${anchorDomain}`)) {
    throw new OfframpValidationError(
      `transfer_server host '${host}' is not ${anchorDomain} or a subdomain of it`,
    );
  }
  return url.toString().replace(/\/$/, "");
}

/**
 * DNS half of the SSRF guard: the transfer-server hostname must resolve,
 * and every address it resolves to must be public. Reuses the webhook
 * dispatcher's guard (`validateWebhookUrl`), which rejects any answer in
 * a private/loopback/link-local/CGNAT/reserved/multicast range, IPv4 or
 * IPv6 (including IPv4-mapped forms). The resolver is injectable for
 * tests. Fails closed: an unresolvable host is rejected, not waved
 * through to fail later at poll time with a token attached.
 */
export async function assertTransferServerResolvesPublic(
  transferServer: string,
  lookupFn?: DnsLookupFunction,
): Promise<void> {
  const check = lookupFn
    ? await validateWebhookUrl(transferServer, lookupFn)
    : await validateWebhookUrl(transferServer);
  if (!check.safe) {
    throw new OfframpValidationError(
      "transfer_server host does not resolve to a public address",
    );
  }
}

interface TrackerRow {
  anchor_domain: string;
  anchor_tx_id: string;
  account: string;
  transfer_server: string;
  asset_code: string | null;
  stream_id: string | null;
  tenant_id: string;
  status: string;
  raw_status: string | null;
  poll_state: string;
  consecutive_failures: number;
  not_found_count: number;
  unchanged_polls: number;
  poll_attempts: number;
  last_polled_at_ms: number | null;
  next_poll_at_ms: number | null;
  last_observed_at_ms: number | null;
  last_error: string | null;
  created_at_ms: number;
  updated_at_ms: number;
  expires_at_ms: number;
}

function toTracker(row: TrackerRow): OfframpTracker {
  return {
    anchorDomain: row.anchor_domain,
    anchorTxId: row.anchor_tx_id,
    account: row.account,
    transferServer: row.transfer_server,
    assetCode: row.asset_code,
    streamId: row.stream_id,
    tenantId: row.tenant_id,
    status: row.status as OfframpStatus,
    rawStatus: row.raw_status,
    pollState: row.poll_state as OfframpPollState,
    consecutiveFailures: row.consecutive_failures,
    notFoundCount: row.not_found_count,
    unchangedPolls: row.unchanged_polls,
    pollAttempts: row.poll_attempts,
    lastPolledAtMs: row.last_polled_at_ms,
    nextPollAtMs: row.next_poll_at_ms,
    lastObservedAtMs: row.last_observed_at_ms,
    lastError: row.last_error,
    createdAtMs: row.created_at_ms,
    updatedAtMs: row.updated_at_ms,
    expiresAtMs: row.expires_at_ms,
  };
}

export class OfframpStore {
  constructor(private readonly db: Database.Database) {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS offramp_trackers (
        anchor_domain TEXT NOT NULL,
        anchor_tx_id TEXT NOT NULL,
        account TEXT NOT NULL,
        transfer_server TEXT NOT NULL,
        asset_code TEXT,
        stream_id TEXT,
        tenant_id TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL DEFAULT 'unknown',
        raw_status TEXT,
        poll_state TEXT NOT NULL DEFAULT 'polling',
        consecutive_failures INTEGER NOT NULL DEFAULT 0,
        not_found_count INTEGER NOT NULL DEFAULT 0,
        unchanged_polls INTEGER NOT NULL DEFAULT 0,
        poll_attempts INTEGER NOT NULL DEFAULT 0,
        last_polled_at_ms INTEGER,
        next_poll_at_ms INTEGER,
        last_observed_at_ms INTEGER,
        last_error TEXT,
        created_at_ms INTEGER NOT NULL,
        updated_at_ms INTEGER NOT NULL,
        expires_at_ms INTEGER NOT NULL,
        PRIMARY KEY (anchor_domain, anchor_tx_id, account)
      );
      CREATE INDEX IF NOT EXISTS offramp_trackers_due
        ON offramp_trackers(poll_state, next_poll_at_ms);
      CREATE INDEX IF NOT EXISTS offramp_trackers_account
        ON offramp_trackers(account, created_at_ms);

      CREATE TABLE IF NOT EXISTS offramp_status_history (
        anchor_domain TEXT NOT NULL,
        anchor_tx_id TEXT NOT NULL,
        account TEXT NOT NULL,
        seq INTEGER NOT NULL,
        status TEXT NOT NULL,
        raw_status TEXT NOT NULL,
        previous_status TEXT,
        previous_raw_status TEXT,
        applied INTEGER NOT NULL,
        regressed INTEGER NOT NULL DEFAULT 0,
        note TEXT,
        observed_at_ms INTEGER NOT NULL,
        anchor_updated_at TEXT,
        PRIMARY KEY (anchor_domain, anchor_tx_id, account, seq)
      );
    `);
  }

  /**
   * Register (or re-register) a tracker. Re-registering is the explicit
   * revival path: a `stale`/`not_found`/`awaiting_auth` tracker goes back
   * to polling with a fresh lifetime, while a terminal one stays terminal
   * — the anchor already gave its final answer. History is never reset.
   */
  register(input: RegisterOfframpInput): { tracker: OfframpTracker; created: boolean } {
    const key = validateOfframpKey(input);
    const existing = this.get(key);
    // Ownership: re-registering/reviving is a write to an existing
    // tracker, so only its owning tenant may do it. The empty tenant is
    // the enforcement-off caller; it owns only trackers created the same
    // way, and an authenticated tenant likewise cannot claim an unowned
    // tracker. Enforced here as well as in the API so no caller can
    // hijack a tracker by skipping the route checks.
    if (existing && existing.tenantId !== (input.tenantId ?? "")) {
      throw new OfframpOwnershipError();
    }
    if (!existing) {
      this.db
        .prepare(
          `INSERT INTO offramp_trackers
           (anchor_domain, anchor_tx_id, account, transfer_server, asset_code, stream_id,
            tenant_id, status, raw_status, poll_state, next_poll_at_ms,
            created_at_ms, updated_at_ms, expires_at_ms)
           VALUES (?, ?, ?, ?, ?, ?, ?, 'unknown', NULL, 'polling', ?, ?, ?, ?)`,
        )
        .run(
          key.anchorDomain,
          key.anchorTxId,
          key.account,
          input.transferServer,
          input.assetCode ?? null,
          input.streamId ?? null,
          input.tenantId ?? "",
          input.nowMs,
          input.nowMs,
          input.nowMs,
          input.nowMs + input.lifetimeMs,
        );
      return { tracker: this.get(key)!, created: true };
    }
    const revive = existing.pollState !== "terminal";
    this.db
      .prepare(
        `UPDATE offramp_trackers SET
           transfer_server = ?, asset_code = COALESCE(?, asset_code),
           stream_id = COALESCE(?, stream_id),
           poll_state = CASE WHEN ? THEN 'polling' ELSE poll_state END,
           next_poll_at_ms = CASE WHEN ? THEN ? ELSE next_poll_at_ms END,
           consecutive_failures = CASE WHEN ? THEN 0 ELSE consecutive_failures END,
           not_found_count = CASE WHEN ? THEN 0 ELSE not_found_count END,
           expires_at_ms = CASE WHEN ? THEN ? ELSE expires_at_ms END,
           updated_at_ms = ?
         WHERE anchor_domain = ? AND anchor_tx_id = ? AND account = ?`,
      )
      .run(
        input.transferServer,
        input.assetCode ?? null,
        input.streamId ?? null,
        revive ? 1 : 0,
        revive ? 1 : 0,
        input.nowMs,
        revive ? 1 : 0,
        revive ? 1 : 0,
        revive ? 1 : 0,
        input.nowMs + input.lifetimeMs,
        input.nowMs,
        key.anchorDomain,
        key.anchorTxId,
        key.account,
      );
    return { tracker: this.get(key)!, created: false };
  }

  get(key: OfframpKey): OfframpTracker | undefined {
    const row = this.db
      .prepare(
        "SELECT * FROM offramp_trackers WHERE anchor_domain = ? AND anchor_tx_id = ? AND account = ?",
      )
      .get(key.anchorDomain.toLowerCase(), key.anchorTxId, key.account) as TrackerRow | undefined;
    return row ? toTracker(row) : undefined;
  }

  list(
    filter: { account?: string; anchorDomain?: string; tenantId?: string; limit?: number } = {},
  ): OfframpTracker[] {
    const limit = Math.min(Math.max(filter.limit ?? 50, 1), 500);
    const clauses: string[] = [];
    const params: unknown[] = [];
    // Tenant scoping is in the query, not a post-filter: a caller only
    // ever lists its own tenant's trackers (the API always passes the
    // caller's tenant, "" when enforcement is off).
    if (filter.tenantId !== undefined) {
      clauses.push("tenant_id = ?");
      params.push(filter.tenantId);
    }
    if (filter.account) {
      clauses.push("account = ?");
      params.push(filter.account);
    }
    if (filter.anchorDomain) {
      clauses.push("anchor_domain = ?");
      params.push(filter.anchorDomain.toLowerCase());
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
    const rows = this.db
      .prepare(`SELECT * FROM offramp_trackers ${where} ORDER BY created_at_ms DESC, anchor_tx_id LIMIT ?`)
      .all(...params, limit) as TrackerRow[];
    return rows.map(toTracker);
  }

  history(key: OfframpKey): OfframpHistoryEntry[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM offramp_status_history
         WHERE anchor_domain = ? AND anchor_tx_id = ? AND account = ? ORDER BY seq ASC`,
      )
      .all(key.anchorDomain.toLowerCase(), key.anchorTxId, key.account) as Array<
      Record<string, unknown>
    >;
    return rows.map((row) => ({
      seq: Number(row.seq),
      status: row.status as OfframpStatus,
      rawStatus: String(row.raw_status),
      previousStatus: (row.previous_status as OfframpStatus | null) ?? null,
      previousRawStatus: (row.previous_raw_status as string | null) ?? null,
      applied: Number(row.applied) === 1,
      regressed: Number(row.regressed) === 1,
      note: (row.note as string | null) ?? null,
      observedAtMs: Number(row.observed_at_ms),
      anchorUpdatedAt: (row.anchor_updated_at as string | null) ?? null,
    }));
  }

  /** Trackers due a poll at `nowMs`, soonest first. Terminal/stale never due. */
  due(nowMs: number, limit: number): OfframpTracker[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM offramp_trackers
         WHERE poll_state IN ('polling', 'awaiting_auth')
           AND next_poll_at_ms IS NOT NULL AND next_poll_at_ms <= ?
         ORDER BY next_poll_at_ms ASC LIMIT ?`,
      )
      .all(nowMs, limit) as TrackerRow[];
    return rows.map(toTracker);
  }

  private nextSeq(key: OfframpKey): number {
    const row = this.db
      .prepare(
        `SELECT COALESCE(MAX(seq), 0) + 1 AS seq FROM offramp_status_history
         WHERE anchor_domain = ? AND anchor_tx_id = ? AND account = ?`,
      )
      .get(key.anchorDomain, key.anchorTxId, key.account) as { seq: number };
    return Number(row.seq);
  }

  private appendHistory(
    tracker: OfframpTracker,
    entry: Omit<OfframpHistoryEntry, "seq" | "previousStatus" | "previousRawStatus">,
  ): OfframpHistoryEntry {
    const full: OfframpHistoryEntry = {
      ...entry,
      seq: this.nextSeq(tracker),
      previousStatus: tracker.rawStatus === null ? null : tracker.status,
      previousRawStatus: tracker.rawStatus,
    };
    this.db
      .prepare(
        `INSERT INTO offramp_status_history
         (anchor_domain, anchor_tx_id, account, seq, status, raw_status,
          previous_status, previous_raw_status, applied, regressed, note,
          observed_at_ms, anchor_updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        tracker.anchorDomain,
        tracker.anchorTxId,
        tracker.account,
        full.seq,
        full.status,
        full.rawStatus,
        full.previousStatus,
        full.previousRawStatus,
        full.applied ? 1 : 0,
        full.regressed ? 1 : 0,
        full.note,
        full.observedAtMs,
        full.anchorUpdatedAt,
      );
    return full;
  }

  /**
   * Record one anchor observation. Returns the applied transition, or
   * null when nothing changed (same raw status) or the observation was
   * recorded without being applied. `onTransition` runs inside the same
   * database transaction as the history write, so webhook fan-out and
   * the transition commit — or roll back — together; a crash either
   * side of the commit re-derives the same transition (same seq, hence
   * same webhook event id) or none at all.
   */
  recordObservation(
    key: OfframpKey,
    rawStatus: string,
    options: {
      nowMs: number;
      anchorUpdatedAt?: string | null;
      nextPollAtMs: number | null;
      onTransition?: (transition: OfframpTransition) => void;
    },
  ): OfframpTransition | null {
    const normalised = normaliseSep24Status(rawStatus);
    if (!normalised) throw new OfframpValidationError("anchor returned an unusable status value");
    return this.db.transaction((): OfframpTransition | null => {
      const tracker = this.get(key);
      if (!tracker) return null;
      const { nowMs } = options;

      const touch = (patch: Partial<Record<string, unknown>>): void => {
        const sets = Object.keys(patch).map((col) => `${col} = ?`);
        this.db
          .prepare(
            `UPDATE offramp_trackers SET ${sets.join(", ")}, updated_at_ms = ?
             WHERE anchor_domain = ? AND anchor_tx_id = ? AND account = ?`,
          )
          .run(...Object.values(patch), nowMs, tracker.anchorDomain, tracker.anchorTxId, tracker.account);
      };
      const basePatch = {
        last_polled_at_ms: nowMs,
        poll_attempts: tracker.pollAttempts + 1,
        consecutive_failures: 0,
        not_found_count: 0,
        last_error: null,
      };

      // Same raw status as current: a heartbeat, not a transition.
      if (tracker.rawStatus === normalised.rawStatus) {
        touch({
          ...basePatch,
          unchanged_polls: tracker.unchangedPolls + 1,
          next_poll_at_ms: isTerminalStatus(tracker.status) ? null : options.nextPollAtMs,
          poll_state: isTerminalStatus(tracker.status) ? "terminal" : "polling",
        });
        return null;
      }

      const outOfOrder =
        tracker.lastObservedAtMs !== null && nowMs < tracker.lastObservedAtMs;
      const terminalLocked = isTerminalStatus(tracker.status) && tracker.rawStatus !== null;
      const unknownOverKnown =
        !normalised.recognised && tracker.rawStatus !== null && tracker.status !== "unknown";
      const applied = !outOfOrder && !terminalLocked && !unknownOverKnown;
      const note = outOfOrder
        ? "out_of_order_observation"
        : terminalLocked
          ? "terminal_locked"
          : unknownOverKnown
            ? "unrecognised_status"
            : normalised.recognised
              ? null
              : "unrecognised_status";

      const entry = this.appendHistory(tracker, {
        status: normalised.status,
        rawStatus: normalised.rawStatus,
        applied,
        regressed: applied && isRegression(tracker.status, normalised.status),
        note,
        observedAtMs: nowMs,
        anchorUpdatedAt: options.anchorUpdatedAt ?? null,
      });

      if (!applied) {
        touch({
          ...basePatch,
          unchanged_polls: tracker.unchangedPolls + 1,
          next_poll_at_ms: terminalLocked ? null : options.nextPollAtMs,
          poll_state: terminalLocked ? "terminal" : "polling",
        });
        return null;
      }

      touch({
        ...basePatch,
        status: normalised.status,
        raw_status: normalised.rawStatus,
        unchanged_polls: 0,
        last_observed_at_ms: nowMs,
        next_poll_at_ms: normalised.terminal ? null : options.nextPollAtMs,
        poll_state: normalised.terminal ? "terminal" : "polling",
      });
      const transition: OfframpTransition = { tracker: this.get(key)!, entry };
      options.onTransition?.(transition);
      return transition;
    })();
  }

  /**
   * Record a tracker-level transition the anchor did not report: lifetime
   * cap (`stale`), bounded 404 budget exhausted (`not_found`), or the
   * anchor demanding auth we do not hold (`awaiting_auth`). History keeps
   * the last anchor raw status (or `unknown` when never observed) with a
   * note naming the cause, and the webhook fan-out sees one transition.
   * Entering the same poll state twice is a no-op, so retries and
   * restarts cannot re-fire it.
   */
  recordTrackingTransition(
    key: OfframpKey,
    pollState: Exclude<OfframpPollState, "polling" | "terminal">,
    note: string,
    options: {
      nowMs: number;
      nextPollAtMs?: number | null;
      lastError?: string | null;
      countAttempt?: boolean;
      onTransition?: (transition: OfframpTransition) => void;
    },
  ): OfframpTransition | null {
    return this.db.transaction((): OfframpTransition | null => {
      const tracker = this.get(key);
      if (!tracker || tracker.pollState === pollState || tracker.pollState === "terminal") {
        return null;
      }
      const entry = this.appendHistory(tracker, {
        status: tracker.status,
        rawStatus: tracker.rawStatus ?? "unknown",
        applied: true,
        regressed: false,
        note,
        observedAtMs: options.nowMs,
        anchorUpdatedAt: null,
      });
      this.db
        .prepare(
          `UPDATE offramp_trackers SET poll_state = ?, next_poll_at_ms = ?,
             last_polled_at_ms = ?, last_error = ?, updated_at_ms = ?,
             poll_attempts = poll_attempts + ?
           WHERE anchor_domain = ? AND anchor_tx_id = ? AND account = ?`,
        )
        .run(
          pollState,
          options.nextPollAtMs ?? null,
          options.nowMs,
          options.lastError ?? tracker.lastError,
          options.nowMs,
          options.countAttempt ? 1 : 0,
          tracker.anchorDomain,
          tracker.anchorTxId,
          tracker.account,
        );
      const transition: OfframpTransition = { tracker: this.get(key)!, entry };
      options.onTransition?.(transition);
      return transition;
    })();
  }

  /** Schedule the next attempt after a failed poll; no history, no webhook. */
  recordPollFailure(
    key: OfframpKey,
    options: {
      nowMs: number;
      nextPollAtMs: number;
      errorClass: string;
      notFound?: boolean;
    },
  ): OfframpTracker | undefined {
    this.db
      .prepare(
        `UPDATE offramp_trackers SET
           consecutive_failures = consecutive_failures + 1,
           not_found_count = CASE WHEN ? THEN not_found_count + 1 ELSE not_found_count END,
           poll_attempts = poll_attempts + 1,
           last_polled_at_ms = ?, next_poll_at_ms = ?, last_error = ?, updated_at_ms = ?
         WHERE anchor_domain = ? AND anchor_tx_id = ? AND account = ?`,
      )
      .run(
        options.notFound ? 1 : 0,
        options.nowMs,
        options.nextPollAtMs,
        options.errorClass,
        options.nowMs,
        key.anchorDomain.toLowerCase(),
        key.anchorTxId,
        key.account,
      );
    return this.get(key);
  }

  /** A token was (re-)supplied: an auth-blocked tracker may poll again now. */
  markAuthSupplied(key: OfframpKey, nowMs: number): OfframpTracker | undefined {
    this.db
      .prepare(
        `UPDATE offramp_trackers SET
           poll_state = CASE WHEN poll_state = 'awaiting_auth' THEN 'polling' ELSE poll_state END,
           next_poll_at_ms = CASE WHEN poll_state IN ('awaiting_auth', 'polling')
             THEN MIN(COALESCE(next_poll_at_ms, ?), ?) ELSE next_poll_at_ms END,
           updated_at_ms = ?
         WHERE anchor_domain = ? AND anchor_tx_id = ? AND account = ?`,
      )
      .run(nowMs, nowMs, nowMs, key.anchorDomain.toLowerCase(), key.anchorTxId, key.account);
    return this.get(key);
  }
}

/** Wire view: snake_case, ISO timestamps, no internal counters leaked raw. */
export function offrampTrackerView(tracker: OfframpTracker): Record<string, unknown> {
  const iso = (ms: number | null): string | null =>
    ms === null ? null : new Date(ms).toISOString();
  return {
    anchor_domain: tracker.anchorDomain,
    anchor_tx_id: tracker.anchorTxId,
    account: tracker.account,
    transfer_server: tracker.transferServer,
    asset_code: tracker.assetCode,
    stream_id: tracker.streamId,
    status: tracker.status,
    raw_status: tracker.rawStatus,
    poll_state: tracker.pollState,
    terminal: isTerminalStatus(tracker.status),
    last_polled_at: iso(tracker.lastPolledAtMs),
    next_poll_at: iso(tracker.nextPollAtMs),
    last_observed_at: iso(tracker.lastObservedAtMs),
    last_error: tracker.lastError,
    created_at: iso(tracker.createdAtMs),
    updated_at: iso(tracker.updatedAtMs),
    expires_at: iso(tracker.expiresAtMs),
  };
}

export function offrampHistoryView(entry: OfframpHistoryEntry): Record<string, unknown> {
  return {
    seq: entry.seq,
    status: entry.status,
    raw_status: entry.rawStatus,
    previous_status: entry.previousStatus,
    previous_raw_status: entry.previousRawStatus,
    applied: entry.applied,
    regressed: entry.regressed,
    note: entry.note,
    observed_at: new Date(entry.observedAtMs).toISOString(),
    anchor_updated_at: entry.anchorUpdatedAt,
  };
}

export type { NormalisedStatus };
