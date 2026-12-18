import { describe, expect, it, vi } from "vitest";

import {
  fetchOfframpTimeline,
  fetchOfframpTrackers,
  shouldPollOfframp,
  sortOfframpTrackers,
  type OfframpTrackerSummary,
} from "./offramp-status";

const ACCOUNT = "GAAZI4TCR3TY5OJHCTJC2A4QSY6CJWJH5IAJTGKIN2ER7LBNVKOCCWN7";
const OTHER = "GBBD47UZQ5YI5QZQ5YI5QZQ5YI5QZQ5YI5QZQ5YI5QZQ5YI5QZQ5YI5QZ";

function summary(
  overrides: Partial<OfframpTrackerSummary> = {},
): OfframpTrackerSummary {
  return {
    anchor_domain: "anchor.example",
    anchor_tx_id: "tx-1",
    account: ACCOUNT,
    transfer_server: "https://anchor.example/sep24",
    asset_code: "USDC",
    stream_id: "7",
    status: "pending_external",
    raw_status: "pending_external",
    poll_state: "polling",
    terminal: false,
    last_polled_at: "2026-12-17T10:00:00.000Z",
    next_poll_at: "2026-12-17T10:01:00.000Z",
    last_observed_at: "2026-12-17T10:00:00.000Z",
    last_error: null,
    created_at: "2026-12-17T09:00:00.000Z",
    updated_at: "2026-12-17T10:00:00.000Z",
    expires_at: "2027-01-16T09:00:00.000Z",
    ...overrides,
  };
}

function jsonFetch(body: unknown, status = 200) {
  return vi.fn(async () =>
    new Response(JSON.stringify(body), {
      status,
      headers: { "Content-Type": "application/json" },
    }),
  ) as unknown as typeof fetch & ReturnType<typeof vi.fn>;
}

describe("fetchOfframpTrackers", () => {
  it("lists trackers for the account via the same-origin proxy path", async () => {
    const fetchFn = jsonFetch({ trackers: [summary()] });
    const trackers = await fetchOfframpTrackers("", ACCOUNT, fetchFn);
    expect(trackers).toHaveLength(1);
    expect(trackers[0].anchor_tx_id).toBe("tx-1");
    const url = String(fetchFn.mock.calls[0][0]);
    expect(url).toBe(`/api/offramp/trackers?account=${ACCOUNT}&limit=20`);
  });

  it("drops rows for other accounts and malformed rows", async () => {
    const fetchFn = jsonFetch({
      trackers: [
        summary(),
        summary({ anchor_tx_id: "tx-other", account: OTHER }),
        { anchor_domain: "anchor.example" },
        null,
      ],
    });
    const trackers = await fetchOfframpTrackers("", ACCOUNT, fetchFn);
    expect(trackers.map((t) => t.anchor_tx_id)).toEqual(["tx-1"]);
  });

  it("throws on HTTP error and on a malformed envelope", async () => {
    await expect(
      fetchOfframpTrackers("", ACCOUNT, jsonFetch({ error: "no" }, 502)),
    ).rejects.toThrow("HTTP 502");
    await expect(
      fetchOfframpTrackers("", ACCOUNT, jsonFetch({ nope: [] })),
    ).rejects.toThrow("malformed response");
  });

  it("honours an explicit indexer base URL without a double slash", async () => {
    const fetchFn = jsonFetch({ trackers: [] });
    await fetchOfframpTrackers("http://localhost:8787/", ACCOUNT, fetchFn);
    expect(String(fetchFn.mock.calls[0][0])).toBe(
      `http://localhost:8787/api/offramp/trackers?account=${ACCOUNT}&limit=20`,
    );
  });
});

describe("fetchOfframpTimeline", () => {
  it("encodes domain, tx id and account into the timeline path", async () => {
    const fetchFn = jsonFetch({ ...summary(), history: [] });
    await fetchOfframpTimeline("", "anchor.example", "tx 1/2", ACCOUNT, fetchFn);
    expect(String(fetchFn.mock.calls[0][0])).toBe(
      `/api/offramp/trackers/anchor.example/tx%201%2F2?account=${ACCOUNT}`,
    );
  });
});

describe("sortOfframpTrackers / shouldPollOfframp", () => {
  it("puts in-flight trackers first, then most recently updated", () => {
    const done = summary({
      anchor_tx_id: "done",
      status: "completed",
      poll_state: "terminal",
      terminal: true,
      updated_at: "2026-12-17T12:00:00.000Z",
    });
    const older = summary({
      anchor_tx_id: "older",
      updated_at: "2026-12-17T09:30:00.000Z",
    });
    const newer = summary({ anchor_tx_id: "newer" });
    expect(
      sortOfframpTrackers([done, older, newer]).map((t) => t.anchor_tx_id),
    ).toEqual(["newer", "older", "done"]);
  });

  it("polls only while a tracker is actively being polled", () => {
    expect(shouldPollOfframp([])).toBe(false);
    expect(shouldPollOfframp([summary()])).toBe(true);
    expect(
      shouldPollOfframp([
        summary({ status: "completed", poll_state: "terminal", terminal: true }),
        summary({ anchor_tx_id: "tx-2", poll_state: "awaiting_auth" }),
        summary({ anchor_tx_id: "tx-3", poll_state: "stale" }),
        summary({ anchor_tx_id: "tx-4", poll_state: "not_found" }),
      ]),
    ).toBe(false);
  });
});
