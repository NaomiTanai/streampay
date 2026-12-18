"use client";

/**
 * Off-ramp withdrawals panel (issue #772): wires
 * `OfframpStatusTimeline` into the real app. For the connected wallet it
 * reads the trackers registered with the indexer
 * (`GET /api/offramp/trackers?account=`, via the same-origin BFF proxy
 * in `app/api/offramp/...`, which holds the indexer URL/key
 * server-side), then each tracker's coherent timeline with history.
 *
 * While any tracker is still being polled by the indexer the panel
 * re-reads on an interval (paused in a hidden tab, stopped on unmount
 * or wallet change); terminal/stale/auth-parked trackers don't poll —
 * the Refresh button is the way back in. Status only: no fiat, KYC or
 * bank details exist anywhere in this data.
 */

import { useCallback, useEffect, useRef, useState } from "react";

import OfframpStatusTimeline from "@/components/OfframpStatusTimeline";
import {
  fetchOfframpTimeline,
  fetchOfframpTrackers,
  offrampPollStateLabel,
  offrampStatusLabel,
  shouldPollOfframp,
  OFFRAMP_POLL_INTERVAL_MS,
  type OfframpTrackerSummary,
  type OfframpTrackerTimeline,
} from "@/lib/offramp-status";

export interface OfframpStatusPanelProps {
  /** Connected wallet address; null renders the connect prompt. */
  address: string | null;
  /**
   * Base URL for the off-ramp read API. Empty (default) is same-origin:
   * the BFF proxy routes under `app/api/offramp/`.
   */
  indexerBaseUrl?: string;
  pollIntervalMs?: number;
  /** Injectable for tests; defaults to the global fetch. */
  fetchFn?: typeof fetch;
}

interface PanelItem {
  summary: OfframpTrackerSummary;
  /** Null when the timeline (history) read failed for this tracker. */
  timeline: OfframpTrackerTimeline | null;
}

const defaultFetch: typeof fetch = (input, init) => fetch(input, init);

export default function OfframpStatusPanel({
  address,
  indexerBaseUrl = "",
  pollIntervalMs = OFFRAMP_POLL_INTERVAL_MS,
  fetchFn = defaultFetch,
}: OfframpStatusPanelProps) {
  // Keyed by wallet so a previous address's withdrawals can never render
  // under a newly connected one while its first load is in flight.
  const [loaded, setLoaded] = useState<{
    address: string;
    items: PanelItem[] | null;
    error: string | null;
  } | null>(null);
  const [loading, setLoading] = useState(false);
  const items = loaded?.address === address ? loaded.items : null;
  const error = loaded?.address === address ? loaded.error : null;
  const active = useRef<AbortController | null>(null);
  const requestSeq = useRef(0);

  const load = useCallback(async () => {
    if (!address) return;
    active.current?.abort();
    const controller = new AbortController();
    active.current = controller;
    const seq = ++requestSeq.current;
    setLoading(true);
    try {
      const summaries = await fetchOfframpTrackers(
        indexerBaseUrl,
        address,
        fetchFn,
        controller.signal,
      );
      const timelines = await Promise.allSettled(
        summaries.map((summary) =>
          fetchOfframpTimeline(
            indexerBaseUrl,
            summary.anchor_domain,
            summary.anchor_tx_id,
            address,
            fetchFn,
            controller.signal,
          ),
        ),
      );
      if (controller.signal.aborted || seq !== requestSeq.current) return;
      setLoaded({
        address,
        items: summaries.map((summary, index) => {
          const result = timelines[index];
          return {
            summary,
            timeline: result.status === "fulfilled" ? result.value : null,
          };
        }),
        error: null,
      });
    } catch (cause) {
      if (controller.signal.aborted || seq !== requestSeq.current) return;
      const message =
        cause instanceof Error
          ? cause.message
          : "off-ramp status unavailable";
      // Keep any already-loaded timelines on screen; the error note
      // says the refresh failed instead of blanking real data.
      setLoaded((prev) =>
        prev?.address === address
          ? { ...prev, error: message }
          : { address, items: null, error: message },
      );
    } finally {
      if (seq === requestSeq.current) setLoading(false);
      if (active.current === controller) active.current = null;
    }
  }, [address, indexerBaseUrl, fetchFn]);

  // Initial load per wallet; abort in-flight reads on change/unmount.
  useEffect(() => {
    if (!address) return;
    // Deferred to a microtask so the effect never sets state synchronously.
    void Promise.resolve().then(load);
    return () => active.current?.abort();
  }, [address, load]);

  const polling =
    items !== null && shouldPollOfframp(items.map((item) => item.summary));

  useEffect(() => {
    if (!address || !polling) return;
    const timer = setInterval(() => {
      if (document.hidden || active.current) return;
      void load();
    }, pollIntervalMs);
    return () => clearInterval(timer);
  }, [address, polling, pollIntervalMs, load]);

  return (
    <section className="card" aria-labelledby="offramp-panel-title">
      <div
        style={{
          display: "flex",
          justifyContent: "space-between",
          alignItems: "center",
          flexWrap: "wrap",
          gap: "8px",
        }}
      >
        <h2 id="offramp-panel-title" style={{ margin: 0 }}>
          Anchor withdrawals
        </h2>
        {address ? (
          <button
            type="button"
            onClick={() => void load()}
            disabled={loading}
            data-testid="offramp-refresh"
          >
            {loading ? "Refreshing…" : "Refresh"}
          </button>
        ) : null}
      </div>
      <p className="muted">
        Off-ramp status for withdrawals started with a Stellar anchor,
        tracked by the indexer for this wallet.
      </p>

      {!address ? (
        <p className="muted" data-testid="offramp-connect">
          Connect a wallet to see its anchor withdrawal status.
        </p>
      ) : items === null && error === null ? (
        <p className="muted" data-testid="offramp-loading" aria-live="polite">
          Loading anchor withdrawals…
        </p>
      ) : (
        <>
          {error !== null ? (
            <p role="alert" data-testid="offramp-error">
              Couldn&apos;t load anchor withdrawal status ({error}).{" "}
              <button type="button" onClick={() => void load()}>
                Retry
              </button>
            </p>
          ) : null}
          {items !== null && items.length === 0 ? (
            <p className="muted" data-testid="offramp-none">
              No anchor withdrawals are being tracked for this wallet yet.
              When a withdrawal is started with an anchor and registered
              for tracking, its status will appear here.
            </p>
          ) : null}
          {items?.map(({ summary, timeline }) => (
            <div
              key={`${summary.anchor_domain}/${summary.anchor_tx_id}`}
              style={{ marginTop: "16px" }}
            >
              {timeline ? (
                <OfframpStatusTimeline timeline={timeline} />
              ) : (
                <section
                  aria-label="Off-ramp status"
                  data-testid="offramp-timeline-unavailable"
                >
                  <h3 style={{ margin: "0 0 4px" }}>
                    {offrampStatusLabel(summary.status)}
                    {summary.asset_code ? ` · ${summary.asset_code}` : ""}
                  </h3>
                  <p className="muted" style={{ margin: "0 0 4px" }}>
                    via {summary.anchor_domain} · transaction{" "}
                    {summary.anchor_tx_id}
                  </p>
                  <p className="muted" style={{ margin: 0 }}>
                    {offrampPollStateLabel(summary)} · full history
                    unavailable right now
                  </p>
                </section>
              )}
            </div>
          ))}
        </>
      )}
    </section>
  );
}
