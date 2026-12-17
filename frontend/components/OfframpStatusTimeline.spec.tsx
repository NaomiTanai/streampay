// @vitest-environment jsdom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import OfframpStatusTimeline from "./OfframpStatusTimeline";
import type { OfframpTrackerTimeline } from "@/lib/offramp-status";

const ACCOUNT = "GAAZI4TCR3TY5OJHCTJC2A4QSY6CJWJH5IAJTGKIN2ER7LBNVKOCCWN7";

function timeline(
  overrides: Partial<OfframpTrackerTimeline> = {},
): OfframpTrackerTimeline {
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
    history: [
      {
        seq: 1,
        status: "awaiting_user_transfer",
        raw_status: "pending_user_transfer_start",
        previous_status: null,
        previous_raw_status: null,
        applied: true,
        regressed: false,
        note: null,
        observed_at: "2026-12-17T09:05:00.000Z",
        anchor_updated_at: null,
      },
      {
        seq: 2,
        status: "pending_external",
        raw_status: "pending_external",
        previous_status: "awaiting_user_transfer",
        previous_raw_status: "pending_user_transfer_start",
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
});

function render(value: OfframpTrackerTimeline) {
  act(() => {
    root.render(<OfframpStatusTimeline timeline={value} />);
  });
}

describe("OfframpStatusTimeline", () => {
  it("renders normalised label, raw anchor status and history in order", () => {
    render(timeline());
    const text = container.textContent ?? "";
    expect(text).toContain("Payout in transit");
    expect(text).toContain("pending_external");
    expect(text).toContain("Waiting for your Stellar payment");
    expect(text).toContain("pending_user_transfer_start");
    expect(text.indexOf("pending_user_transfer_start")).toBeLessThan(
      text.lastIndexOf("pending_external"),
    );
    expect(
      container.querySelector('[data-testid="offramp-poll-state"]')?.textContent,
    ).toContain("Checking anchor for updates");
  });

  it("stale and awaiting-auth trackers do not read as in progress", () => {
    render(timeline({ poll_state: "stale" }));
    expect(container.textContent).toContain(
      "Tracking stopped before a final status",
    );
    render(timeline({ poll_state: "awaiting_auth" }));
    expect(container.textContent).toContain(
      "Reconnect to the anchor to resume status updates",
    );
  });

  it("not-applied observations stay visible and labelled", () => {
    const value = timeline({
      status: "completed",
      raw_status: "completed",
      poll_state: "terminal",
      terminal: true,
    });
    value.history = [
      ...value.history,
      {
        seq: 3,
        status: "completed",
        raw_status: "completed",
        previous_status: "pending_external",
        previous_raw_status: "pending_external",
        applied: true,
        regressed: false,
        note: null,
        observed_at: "2026-12-17T11:00:00.000Z",
        anchor_updated_at: null,
      },
      {
        seq: 4,
        status: "pending_anchor",
        raw_status: "pending_anchor",
        previous_status: "completed",
        previous_raw_status: "completed",
        applied: false,
        regressed: false,
        note: "terminal_locked",
        observed_at: "2026-12-17T11:05:00.000Z",
        anchor_updated_at: null,
      },
    ];
    render(value);
    expect(container.textContent).toContain("Completed");
    expect(container.textContent).toContain("recorded, not applied: terminal_locked");
  });

  it("empty history is labelled, not fabricated", () => {
    render(
      timeline({
        status: "unknown",
        raw_status: null,
        history: [],
        last_polled_at: null,
      }),
    );
    expect(
      container.querySelector('[data-testid="offramp-empty"]')?.textContent,
    ).toContain("No status reported by the anchor yet");
  });
});
