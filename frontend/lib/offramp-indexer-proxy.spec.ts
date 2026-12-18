import { describe, expect, it, vi } from "vitest";

import {
  proxyOfframpTimeline,
  proxyOfframpTrackerList,
} from "./offramp-indexer-proxy";

const ACCOUNT = "GAAZI4TCR3TY5OJHCTJC2A4QSY6CJWJH5IAJTGKIN2ER7LBNVKOCCWN7";

function upstream(body: unknown, status = 200) {
  return vi.fn(async () =>
    new Response(JSON.stringify(body), {
      status,
      headers: { "Content-Type": "application/json" },
    }),
  ) as unknown as typeof fetch & ReturnType<typeof vi.fn>;
}

describe("proxyOfframpTrackerList", () => {
  it("forwards to INDEXER_URL with the server-side API key", async () => {
    const fetchFn = upstream({ trackers: [] });
    const response = await proxyOfframpTrackerList(
      new Request(`http://app.test/api/offramp/trackers?account=${ACCOUNT}&limit=20`),
      { INDEXER_URL: "http://indexer:8787/", INDEXER_API_KEY: "read-key" },
      fetchFn,
    );
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ trackers: [] });
    const [url, init] = fetchFn.mock.calls[0] as [string, RequestInit];
    expect(url).toBe(
      `http://indexer:8787/api/offramp/trackers?account=${ACCOUNT}&limit=20`,
    );
    expect((init.headers as Record<string, string>)["x-api-key"]).toBe(
      "read-key",
    );
  });

  it("defaults to localhost:8787 with no key header", async () => {
    const fetchFn = upstream({ trackers: [] });
    await proxyOfframpTrackerList(
      new Request(`http://app.test/api/offramp/trackers?account=${ACCOUNT}`),
      {},
      fetchFn,
    );
    const [url, init] = fetchFn.mock.calls[0] as [string, RequestInit];
    expect(url).toContain("http://localhost:8787/api/offramp/trackers?");
    expect(
      (init.headers as Record<string, string>)["x-api-key"],
    ).toBeUndefined();
  });

  it("rejects a missing/invalid account without calling the indexer", async () => {
    const fetchFn = upstream({ trackers: [] });
    const response = await proxyOfframpTrackerList(
      new Request("http://app.test/api/offramp/trackers?account=nope"),
      {},
      fetchFn,
    );
    expect(response.status).toBe(400);
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it("maps an unreachable indexer to 502, not a fabricated empty list", async () => {
    const fetchFn = vi.fn(async () => {
      throw new Error("connect ECONNREFUSED");
    }) as unknown as typeof fetch;
    const response = await proxyOfframpTrackerList(
      new Request(`http://app.test/api/offramp/trackers?account=${ACCOUNT}`),
      {},
      fetchFn,
    );
    expect(response.status).toBe(502);
  });
});

describe("proxyOfframpTimeline", () => {
  it("forwards the encoded timeline path and passes status through", async () => {
    const fetchFn = upstream({ error: "off-ramp tracker not found" }, 404);
    const response = await proxyOfframpTimeline(
      new Request(
        `http://app.test/api/offramp/trackers/Anchor.Example/tx-1?account=${ACCOUNT}`,
      ),
      "Anchor.Example",
      "tx-1",
      {},
      fetchFn,
    );
    expect(response.status).toBe(404);
    expect(String(fetchFn.mock.calls[0][0])).toBe(
      `http://localhost:8787/api/offramp/trackers/anchor.example/tx-1?account=${ACCOUNT}`,
    );
  });

  it("rejects path-injection shaped domain/tx ids", async () => {
    const fetchFn = upstream({});
    for (const [domain, txId] of [
      ["../etc", "tx-1"],
      ["anchor.example", "../secret"],
      ["anchor.example", "tx/1"],
    ] as const) {
      const response = await proxyOfframpTimeline(
        new Request(`http://app.test/x?account=${ACCOUNT}`),
        domain,
        txId,
        {},
        fetchFn,
      );
      expect(response.status).toBe(400);
    }
    expect(fetchFn).not.toHaveBeenCalled();
  });
});
