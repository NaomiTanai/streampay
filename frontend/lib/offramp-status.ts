/**
 * Off-ramp status timeline types + labels (issue #772).
 *
 * Mirrors the indexer wire shape (`GET /api/offramp/trackers/...`,
 * docs/OFFRAMP.md): a normalised StreamPay status, the anchor's raw
 * SEP-24 status preserved verbatim, the tracker's poll state, and the
 * append-only history. Status only — StreamPay never holds fiat, KYC
 * or bank details, so there is nothing of the sort to render.
 */

export type OfframpStatus =
  | "incomplete"
  | "awaiting_user_action"
  | "awaiting_user_transfer"
  | "pending_stellar"
  | "pending_anchor"
  | "pending_external"
  | "completed"
  | "refunded"
  | "expired"
  | "failed"
  | "unknown";

export type OfframpPollState =
  | "polling"
  | "terminal"
  | "stale"
  | "not_found"
  | "awaiting_auth";

export interface OfframpHistoryEntry {
  seq: number;
  status: OfframpStatus;
  raw_status: string;
  previous_status: OfframpStatus | null;
  previous_raw_status: string | null;
  applied: boolean;
  regressed: boolean;
  note: string | null;
  observed_at: string;
  anchor_updated_at: string | null;
}

export interface OfframpTrackerTimeline {
  anchor_domain: string;
  anchor_tx_id: string;
  account: string;
  transfer_server: string;
  asset_code: string | null;
  stream_id: string | null;
  status: OfframpStatus;
  raw_status: string | null;
  poll_state: OfframpPollState;
  terminal: boolean;
  last_polled_at: string | null;
  next_poll_at: string | null;
  last_observed_at: string | null;
  last_error: string | null;
  created_at: string;
  updated_at: string;
  expires_at: string;
  history: OfframpHistoryEntry[];
}

const STATUS_LABELS: Record<OfframpStatus, string> = {
  incomplete: "Started with anchor",
  awaiting_user_action: "Waiting for you",
  awaiting_user_transfer: "Waiting for your Stellar payment",
  pending_stellar: "Stellar payment processing",
  pending_anchor: "Anchor processing",
  pending_external: "Payout in transit",
  completed: "Completed",
  refunded: "Refunded",
  expired: "Expired",
  failed: "Failed",
  unknown: "Status unknown",
};

export function offrampStatusLabel(status: OfframpStatus): string {
  return STATUS_LABELS[status] ?? "Status unknown";
}

/**
 * Honest one-liner for the tracker state, especially the non-happy
 * paths: a stale or auth-parked tracker must not read as "in progress".
 */
export function offrampPollStateLabel(
  timeline: Pick<OfframpTrackerTimeline, "poll_state" | "raw_status">,
): string {
  switch (timeline.poll_state) {
    case "terminal":
      return "Final status from anchor";
    case "stale":
      return "Tracking stopped before a final status — check with the anchor";
    case "not_found":
      return "Anchor does not recognise this transaction";
    case "awaiting_auth":
      return "Reconnect to the anchor to resume status updates";
    case "polling":
      return timeline.raw_status === null
        ? "Waiting for first status from anchor"
        : "Checking anchor for updates";
  }
}

export function isOfframpTerminal(status: OfframpStatus): boolean {
  return (
    status === "completed" ||
    status === "refunded" ||
    status === "expired" ||
    status === "failed"
  );
}

/** One row of the list endpoint: the timeline minus its history. */
export type OfframpTrackerSummary = Omit<OfframpTrackerTimeline, "history">;

/**
 * How often the app re-reads trackers that are still moving. The indexer
 * polls anchors on its own back-off (15s base); 30s keeps the page fresh
 * without hammering the read API.
 */
export const OFFRAMP_POLL_INTERVAL_MS = 30_000;

/** Trackers shown per wallet; the indexer list endpoint caps at 500. */
export const OFFRAMP_TRACKER_LIMIT = 20;

function isTrackerSummary(value: unknown): value is OfframpTrackerSummary {
  if (value === null || typeof value !== "object") return false;
  const row = value as Record<string, unknown>;
  return (
    typeof row.anchor_domain === "string" &&
    typeof row.anchor_tx_id === "string" &&
    typeof row.account === "string" &&
    typeof row.status === "string" &&
    typeof row.poll_state === "string"
  );
}

/**
 * List the trackers registered for one account
 * (`GET /api/offramp/trackers?account=`). Rows for any other account are
 * dropped rather than rendered: the page only ever shows the connected
 * wallet's withdrawals, even if the API returns more.
 */
export async function fetchOfframpTrackers(
  indexerBaseUrl: string,
  account: string,
  fetchFn: typeof fetch = fetch,
  signal?: AbortSignal,
): Promise<OfframpTrackerSummary[]> {
  const base = indexerBaseUrl.replace(/\/$/, "");
  const url =
    `${base}/api/offramp/trackers?account=${encodeURIComponent(account)}` +
    `&limit=${OFFRAMP_TRACKER_LIMIT}`;
  const response = await fetchFn(url, {
    headers: { Accept: "application/json" },
    signal,
  });
  if (!response.ok) {
    throw new Error(`off-ramp status unavailable (HTTP ${response.status})`);
  }
  const body: unknown = await response.json();
  const trackers =
    body !== null && typeof body === "object"
      ? (body as { trackers?: unknown }).trackers
      : undefined;
  if (!Array.isArray(trackers)) {
    throw new Error("off-ramp status unavailable (malformed response)");
  }
  return sortOfframpTrackers(
    trackers.filter(isTrackerSummary).filter((t) => t.account === account),
  );
}

/** Fetch one timeline from the indexer read API. */
export async function fetchOfframpTimeline(
  indexerBaseUrl: string,
  anchorDomain: string,
  anchorTxId: string,
  account: string,
  fetchFn: typeof fetch = fetch,
  signal?: AbortSignal,
): Promise<OfframpTrackerTimeline> {
  const base = indexerBaseUrl.replace(/\/$/, "");
  const url =
    `${base}/api/offramp/trackers/${encodeURIComponent(anchorDomain)}` +
    `/${encodeURIComponent(anchorTxId)}?account=${encodeURIComponent(account)}`;
  const response = await fetchFn(url, {
    headers: { Accept: "application/json" },
    signal,
  });
  if (!response.ok) {
    throw new Error(`off-ramp status unavailable (HTTP ${response.status})`);
  }
  return (await response.json()) as OfframpTrackerTimeline;
}

/** In-flight withdrawals first, then most recently updated. */
export function sortOfframpTrackers<T extends OfframpTrackerSummary>(
  trackers: T[],
): T[] {
  return [...trackers].sort((a, b) => {
    if (a.terminal !== b.terminal) return a.terminal ? 1 : -1;
    return b.updated_at.localeCompare(a.updated_at);
  });
}

/**
 * Only a tracker the indexer is actively polling can change on its own.
 * Terminal/stale/not-found/awaiting-auth trackers need a person (or a
 * fresh SEP-10 token) before anything moves, so the page stops polling
 * and leaves the manual refresh as the way back in.
 */
export function shouldPollOfframp(
  trackers: readonly OfframpTrackerSummary[],
): boolean {
  return trackers.some((t) => !t.terminal && t.poll_state === "polling");
}
