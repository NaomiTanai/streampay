// @vitest-environment jsdom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import OfframpStatusPanel from "./OfframpStatusPanel";
import type {
  OfframpTrackerSummary,
  OfframpTrackerTimeline,
} from "@/lib/offramp-status";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT =
  true;

const ACCOUNT = "GAAZI4TCR3TY5OJHCTJC2A4QSY6CJWJH5IAJTGKIN2ER7LBNVKOCCWN7";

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

function timeline(
  overrides: Partial<OfframpTrackerTimeline> = {},
): OfframpTrackerTimeline {
  return {
    ...summary(),
    history: [
      {
        seq: 1,
        status: "pending_external",
        raw_status: "pending_external",
        previous_status: null,
        previous_raw_status: null,
        applied: true,
        regressed: false,
        note: null,
        observed_at: "2026-12-17T10:00:00.000Z",
        anchor_updated_at: null,
      },
    ],
    ...overrides,
  };
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

/** Routes list vs timeline reads the way the BFF proxy paths look. */
function routedFetch(handlers: {
  list: () => Response | Promise<Response>;
  detail?: () => Response | Promise<Response>;
}) {
  return vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.startsWith("/api/offramp/trackers?")) return handlers.list();
    if (url.startsWith("/api/offramp/trackers/")) {
      return handlers.detail ? handlers.detail() : json(timeline());
    }
    throw new Error(`unexpected fetch ${url}`);
  }) as unknown as typeof fetch & ReturnType<typeof vi.fn>;
}

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.useRealTimers();
});

async function render(node: React.ReactNode) {
  await act(async () => {
    root.render(node);
  });
}

describe("OfframpStatusPanel", () => {
  it("prompts to connect and does not fetch without a wallet", async () => {
    const fetchFn = routedFetch({ list: () => json({ trackers: [] }) });
    await render(<OfframpStatusPanel address={null} fetchFn={fetchFn} />);
    expect(
      container.querySelector('[data-testid="offramp-connect"]'),
    ).not.toBeNull();
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it("shows the empty state when no trackers exist for the wallet", async () => {
    const fetchFn = routedFetch({ list: () => json({ trackers: [] }) });
    await render(<OfframpStatusPanel address={ACCOUNT} fetchFn={fetchFn} />);
    expect(
      container.querySelector('[data-testid="offramp-none"]')?.textContent,
    ).toContain("No anchor withdrawals are being tracked");
    expect(String(fetchFn.mock.calls[0][0])).toContain(
      `account=${ACCOUNT}`,
    );
  });

  it("renders the real timeline fetched for the connected wallet", async () => {
    const fetchFn = routedFetch({
      list: () => json({ trackers: [summary()] }),
    });
    await render(<OfframpStatusPanel address={ACCOUNT} fetchFn={fetchFn} />);
    const text = container.textContent ?? "";
    expect(text).toContain("Anchor withdrawals");
    expect(text).toContain("Payout in transit");
    expect(text).toContain("anchor.example");
    expect(
      container.querySelector('[data-testid="offramp-timeline"]'),
    ).not.toBeNull();
    // List first, then the per-tracker timeline with history.
    expect(String(fetchFn.mock.calls[1][0])).toBe(
      `/api/offramp/trackers/anchor.example/tx-1?account=${ACCOUNT}`,
    );
  });

  it("keeps the summary visible when only the history read fails", async () => {
    const fetchFn = routedFetch({
      list: () => json({ trackers: [summary()] }),
      detail: () => json({ error: "boom" }, 502),
    });
    await render(<OfframpStatusPanel address={ACCOUNT} fetchFn={fetchFn} />);
    const fallback = container.querySelector(
      '[data-testid="offramp-timeline-unavailable"]',
    );
    expect(fallback?.textContent).toContain("Payout in transit");
    expect(fallback?.textContent).toContain("full history unavailable");
  });

  it("surfaces a list failure with retry, then recovers", async () => {
    let fail = true;
    const fetchFn = routedFetch({
      list: () =>
        fail ? json({ error: "down" }, 502) : json({ trackers: [] }),
    });
    await render(<OfframpStatusPanel address={ACCOUNT} fetchFn={fetchFn} />);
    expect(
      container.querySelector('[data-testid="offramp-error"]')?.textContent,
    ).toContain("Couldn't load anchor withdrawal status");

    fail = false;
    const retry = [...container.querySelectorAll("button")].find(
      (b) => b.textContent === "Retry",
    );
    await act(async () => {
      retry?.click();
    });
    expect(
      container.querySelector('[data-testid="offramp-none"]'),
    ).not.toBeNull();
  });

  it("refetches for the new wallet and never shows the old wallet's data", async () => {
    const OTHER = "GBBD47UZQ5YI5QZQ5YI5QZQ5YI5QZQ5YI5QZQ5YI5QZQ5YI5QZQ5YI5QZ";
    const fetchFn = routedFetch({
      list: () => json({ trackers: [summary()] }),
    });
    await render(<OfframpStatusPanel address={ACCOUNT} fetchFn={fetchFn} />);
    expect(container.textContent).toContain("Payout in transit");

    // The other wallet has no trackers; the first wallet's timeline must go.
    const emptyFetch = routedFetch({ list: () => json({ trackers: [] }) });
    await render(<OfframpStatusPanel address={OTHER} fetchFn={emptyFetch} />);
    expect(container.textContent).not.toContain("Payout in transit");
    expect(
      container.querySelector('[data-testid="offramp-none"]'),
    ).not.toBeNull();
    expect(String(emptyFetch.mock.calls[0][0])).toContain(`account=${OTHER}`);
  });

  it("polls while a tracker is in flight and stops after unmount", async () => {
    vi.useFakeTimers();
    const fetchFn = routedFetch({
      list: () => json({ trackers: [summary()] }),
    });
    await render(
      <OfframpStatusPanel
        address={ACCOUNT}
        fetchFn={fetchFn}
        pollIntervalMs={1000}
      />,
    );
    const listCalls = () =>
      fetchFn.mock.calls.filter(([url]) =>
        String(url).startsWith("/api/offramp/trackers?"),
      ).length;
    expect(listCalls()).toBe(1);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(1000);
    });
    expect(listCalls()).toBe(2);

    act(() => root.unmount());
    await vi.advanceTimersByTimeAsync(5000);
    expect(listCalls()).toBe(2);
    // Recreate root so afterEach unmount stays valid.
    root = createRoot(container);
  });

  it("does not poll terminal trackers", async () => {
    vi.useFakeTimers();
    const done = summary({
      status: "completed",
      raw_status: "completed",
      poll_state: "terminal",
      terminal: true,
    });
    const fetchFn = routedFetch({
      list: () => json({ trackers: [done] }),
      detail: () => json(timeline({ ...done, history: [] })),
    });
    await render(
      <OfframpStatusPanel
        address={ACCOUNT}
        fetchFn={fetchFn}
        pollIntervalMs={1000}
      />,
    );
    expect(container.textContent).toContain("Completed");
    const calls = fetchFn.mock.calls.length;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5000);
    });
    expect(fetchFn.mock.calls.length).toBe(calls);
  });
});
