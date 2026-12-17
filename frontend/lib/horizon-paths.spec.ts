import { describe, expect, it, vi } from "vitest";
import { createHorizonPathClient, type HorizonPathServer } from "./horizon-paths";
import {
  NATIVE_ASSET,
  PathPaymentError,
  creditAsset,
  type HorizonPathRecord,
} from "./path-payment";

const RECIPIENT = "GCFIRY65OQE7DFP5KLNS2PF2LVZMUZYJX4OZIEQ36N2IQANUB5XVYOJR";
const USDC_ISSUER = "GCATS5YOVB6ROX2WUNKGNQ2MP3GMXDMKSG2O4N5CLX3A6W4PZGZZI55U";
const EURC_ISSUER = "GDWUSKGGFDI4FRXK5EBTRECZSVQSSWJHHJOGH6JWG3AUMFFMQ435DIAG";
const USDC = creditAsset("USDC", USDC_ISSUER);

function record(
  sourceAmount: string,
  destAmount: string,
  path: HorizonPathRecord["path"] = []
): HorizonPathRecord {
  return {
    source_asset_type: "native",
    source_amount: sourceAmount,
    destination_asset_type: "credit_alphanum4",
    destination_asset_code: "USDC",
    destination_asset_issuer: USDC_ISSUER,
    destination_amount: destAmount,
    path,
  };
}

const EURC_HOP = [
  { asset_type: "credit_alphanum4", asset_code: "EURC", asset_issuer: EURC_ISSUER },
];

/** Fixture Horizon: full-size and probe quotes keyed by requested amount. */
function fixtureServer(
  byAmount: Record<string, HorizonPathRecord[]>
): HorizonPathServer {
  return {
    strictSendPaths: (_asset, amount) => ({
      call: async () => ({ records: byAmount[amount] ?? [] }),
    }),
    strictReceivePaths: (_assets, _dest, amount) => ({
      call: async () => ({ records: byAmount[amount] ?? [] }),
    }),
    loadAccount: async () => ({
      sequence: "42",
      balances: [{ asset_type: "native", balance: "50.0000000" }],
    }),
    submitTransaction: async () => ({ hash: "abc123" }),
  };
}

describe("Horizon path client", () => {
  it("quotes the best path with probe-based price impact", async () => {
    const client = createHorizonPathClient(
      fixtureServer({
        "10.0000000": [record("10.0000000", "2.4000000"), record("10.0000000", "2.5000000", EURC_HOP)],
        "0.1000000": [record("0.1000000", "0.0260000")],
      })
    );
    const quote = await client.fetchQuote({
      mode: "strict-send",
      sourceAsset: NATIVE_ASSET,
      destAsset: USDC,
      amount: 100_000_000n,
    });
    expect(quote.destAmount).toBe(25_000_000n);
    expect(quote.path).toHaveLength(1);
    expect(quote.priceImpactBps).toBe(384);
  });

  it("no path throws a clear error; fetchQuoteOrNull returns null for freshness", async () => {
    const client = createHorizonPathClient(fixtureServer({}));
    const request = {
      mode: "strict-send" as const,
      sourceAsset: NATIVE_ASSET,
      destAsset: USDC,
      amount: 100_000_000n,
    };
    await expect(client.fetchQuote(request)).rejects.toMatchObject({
      code: "no-path",
    });
    await expect(client.fetchQuoteOrNull(request)).resolves.toBeNull();
  });

  it("illiquid quotes are refused before any transaction exists", async () => {
    const client = createHorizonPathClient(
      fixtureServer({
        // Full size prices at 0.20, probe at 0.26: ~23% impact.
        "10.0000000": [record("10.0000000", "2.0000000")],
        "0.1000000": [record("0.1000000", "0.0260000")],
      })
    );
    await expect(
      client.fetchQuote({
        mode: "strict-send",
        sourceAsset: NATIVE_ASSET,
        destAsset: USDC,
        amount: 100_000_000n,
      })
    ).rejects.toMatchObject({ code: "illiquid" });
  });

  it("a missing probe leaves impact unknown instead of blocking the quote", async () => {
    const client = createHorizonPathClient(
      fixtureServer({ "10.0000000": [record("10.0000000", "2.5000000")] })
    );
    const quote = await client.fetchQuote({
      mode: "strict-send",
      sourceAsset: NATIVE_ASSET,
      destAsset: USDC,
      amount: 100_000_000n,
    });
    expect(quote.priceImpactBps).toBeNull();
  });

  it("rejects same-asset requests without calling Horizon", async () => {
    const server = fixtureServer({});
    const spy = vi.spyOn(server, "strictSendPaths");
    const client = createHorizonPathClient(server);
    await expect(
      client.fetchQuote({
        mode: "strict-send",
        sourceAsset: USDC,
        destAsset: creditAsset("USDC", USDC_ISSUER),
        amount: 1n,
      })
    ).rejects.toBeInstanceOf(PathPaymentError);
    expect(spy).not.toHaveBeenCalled();
  });

  it("loads account sequence and balances for trustline checks", async () => {
    const client = createHorizonPathClient(fixtureServer({}));
    const state = await client.loadAccountState(RECIPIENT);
    expect(state.sequence).toBe("42");
    expect(state.balances[0].balance).toBe(500_000_000n);
  });
});
