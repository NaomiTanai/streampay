/**
 * Normalised off-ramp status model (issue #772).
 *
 * Anchors speak SEP-24; consumers should not have to. Every raw SEP-24
 * transaction status maps to one StreamPay state, the raw value is always
 * preserved alongside it, and a status this build has never heard of maps
 * to `unknown` — non-terminal, so a future SEP-24 state can never wedge a
 * tracker shut or be mistaken for success/failure. StreamPay never holds
 * fiat, KYC or bank details: this module models anchor-reported status
 * only, and nothing else about the payout.
 */

export const OFFRAMP_STATUSES = [
  "incomplete",
  "awaiting_user_action",
  "awaiting_user_transfer",
  "pending_stellar",
  "pending_anchor",
  "pending_external",
  "completed",
  "refunded",
  "expired",
  "failed",
  "unknown",
] as const;

export type OfframpStatus = (typeof OFFRAMP_STATUSES)[number];

/** How the tracker itself is doing, independent of the anchor's status. */
export type OfframpPollState =
  | "polling"
  /** Anchor reached a terminal status; never polled again. */
  | "terminal"
  /** Lifetime/failure cap hit without a terminal answer; explicit, not silent. */
  | "stale"
  /** Anchor answered 404 past the bounded retry budget. */
  | "not_found"
  /** Anchor wants a SEP-10 token we do not currently hold in memory. */
  | "awaiting_auth";

const SEP24_TO_OFFRAMP: Readonly<Record<string, OfframpStatus>> = {
  incomplete: "incomplete",
  // The anchor is waiting on the person: trustline, interactive flow, or
  // more customer/transaction information. One consumer-facing state; the
  // raw value says which.
  pending_trust: "awaiting_user_action",
  pending_user: "awaiting_user_action",
  pending_customer_info_update: "awaiting_user_action",
  pending_transaction_info_update: "awaiting_user_action",
  pending_user_transfer_start: "awaiting_user_transfer",
  // The user's Stellar payment has landed; the anchor is processing it.
  pending_user_transfer_complete: "pending_anchor",
  pending_stellar: "pending_stellar",
  pending_anchor: "pending_anchor",
  pending_external: "pending_external",
  completed: "completed",
  refunded: "refunded",
  expired: "expired",
  error: "failed",
  // SEP-24's cannot-process outcomes. Terminal for this transaction: the
  // anchor will not move it again, and polling it forever helps no one.
  no_market: "failed",
  too_small: "failed",
  too_large: "failed",
};

const TERMINAL: ReadonlySet<OfframpStatus> = new Set([
  "completed",
  "refunded",
  "expired",
  "failed",
]);

/**
 * Coarse progression rank, used only to flag regressions in the history.
 * `unknown` has no rank: it neither advances nor regresses a known state.
 */
const RANK: Readonly<Record<OfframpStatus, number>> = {
  unknown: -1,
  incomplete: 0,
  awaiting_user_action: 1,
  awaiting_user_transfer: 2,
  pending_stellar: 3,
  pending_anchor: 4,
  pending_external: 5,
  completed: 6,
  refunded: 6,
  expired: 6,
  failed: 6,
};

export interface NormalisedStatus {
  status: OfframpStatus;
  /** The anchor's value, verbatim (trimmed). Never rewritten. */
  rawStatus: string;
  terminal: boolean;
  /** False when the raw value is not a SEP-24 status this build knows. */
  recognised: boolean;
}

/** Map one raw anchor status. Unknown/future values are safe, not fatal. */
export function normaliseSep24Status(raw: unknown): NormalisedStatus | null {
  if (typeof raw !== "string") return null;
  const rawStatus = raw.trim();
  if (rawStatus.length === 0 || rawStatus.length > 128) return null;
  const status = SEP24_TO_OFFRAMP[rawStatus] ?? "unknown";
  return {
    status,
    rawStatus,
    terminal: TERMINAL.has(status),
    recognised: rawStatus in SEP24_TO_OFFRAMP,
  };
}

export function isTerminalStatus(status: OfframpStatus): boolean {
  return TERMINAL.has(status);
}

/** True when `next` sits strictly behind `current` in the progression. */
export function isRegression(current: OfframpStatus, next: OfframpStatus): boolean {
  return RANK[current] >= 0 && RANK[next] >= 0 && RANK[next] < RANK[current];
}

export const OFFRAMP_WEBHOOK_EVENTS = [
  "offramp_status_changed",
  "offramp_completed",
  "offramp_failed",
] as const;

export type OfframpWebhookEvent = (typeof OFFRAMP_WEBHOOK_EVENTS)[number];

/**
 * Webhook event names for one applied transition. Every transition emits
 * `offramp_status_changed`; reaching `completed` additionally emits
 * `offramp_completed`, and reaching any other terminal state
 * (`failed`/`expired`/`refunded` — the payload's `status` distinguishes
 * them) additionally emits `offramp_failed`.
 */
export function webhookEventsForTransition(status: OfframpStatus): OfframpWebhookEvent[] {
  if (status === "completed") return ["offramp_status_changed", "offramp_completed"];
  if (TERMINAL.has(status)) return ["offramp_status_changed", "offramp_failed"];
  return ["offramp_status_changed"];
}

/**
 * Parse a `Retry-After` header (delta-seconds or HTTP-date) into a delay.
 * Returns null when absent/unparseable. The result is clamped to
 * `[0, maxMs]`: honouring an anchor's back-off request never means
 * sleeping for a year on a malformed header.
 */
export function parseRetryAfterMs(
  header: string | null | undefined,
  nowMs: number,
  maxMs: number,
): number | null {
  if (!header) return null;
  const trimmed = header.trim();
  if (/^\d+$/.test(trimmed)) {
    return Math.min(Number(trimmed) * 1000, maxMs);
  }
  const at = Date.parse(trimmed);
  if (Number.isNaN(at)) return null;
  return Math.min(Math.max(0, at - nowMs), maxMs);
}

/**
 * Exponential back-off with ±20% jitter, the same shape the webhook
 * dispatcher uses. `failures` is the consecutive-failure count *including*
 * the failure being scheduled for (1 = first). Pure given `random`.
 */
export function backoffDelayMs(
  failures: number,
  baseMs: number,
  maxMs: number,
  random: () => number = Math.random,
): number {
  const exponent = Math.max(0, failures - 1);
  const base = Math.min(maxMs, baseMs * 2 ** exponent);
  return Math.round(base * (0.8 + random() * 0.4));
}

/**
 * Poll interval for a healthy tracker whose status is not changing: the
 * base interval, doubling per consecutive unchanged observation up to the
 * cap. A status change resets the count, so an active payout is watched
 * closely and a stuck one is not hammered.
 */
export function unchangedPollDelayMs(
  unchangedPolls: number,
  baseMs: number,
  maxMs: number,
): number {
  return Math.min(maxMs, baseMs * 2 ** Math.max(0, unchangedPolls));
}
