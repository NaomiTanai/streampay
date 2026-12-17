import { describe, expect, it } from "vitest";
import {
  NATIVE_ASSET,
  PathPaymentError,
  assessLiquidity,
  assessQuoteFreshness,
  checkTrustlines,
  creditAsset,
  defaultBounds,
  describePathPaymentFailure,
  formatAssetRef,
  formatBps,
  formatStellarAmount,
  hopsOf,
  parseAssetInput,
  parseHorizonBalances,
  parseHorizonPathRecords,
  parseStellarAmount,
  parseToleranceBps,
  priceImpactBps,
  probeAmount,
  quoteFingerprint,
  requireBestPath,
  selectBestPath,
  trustlineBlockers,
  validateBounds,
  validateConversionRequest,
  type ConversionRequest,
  type HorizonPathRecord,
  type PathQuote,
} from "./path-payment";

// Deterministic fixture accounts (Keypair.fromRawEd25519Seed of 32×seed byte).
const RECIPIENT = "GCFIRY65OQE7DFP5KLNS2PF2LVZMUZYJX4OZIEQ36N2IQANUB5XVYOJR";
const USDC_ISSUER = "GCATS5YOVB6ROX2WUNKGNQ2MP3GMXDMKSG2O4N5CLX3A6W4PZGZZI55U";
const EURC_ISSUER = "GDWUSKGGFDI4FRXK5EBTRECZSVQSSWJHHJOGH6JWG3AUMFFMQ435DIAG";
const SPOOF_ISSUER = "GDFJHLAXAUMHA4OWPOB4P7YO72AQR2HMIUYFOXLXE2DZGM633K7HZDQP";

const USDC = creditAsset("USDC", USDC_ISSUER);
const EURC = creditAsset("EURC", EURC_ISSUER);

const strictSendRequest: ConversionRequest = {
  mode: "strict-send",
  sourceAsset: NATIVE_ASSET,
  destAsset: USDC,
  amount: 100_000_000n, // 10 XLM
};

/** Horizon /paths/strict-send fixture: direct route, better EURC route, spoof. */
const strictSendRecords: HorizonPathRecord[] = [
  {
    source_asset_type: "native",
    source_amount: "10.0000000",
    destination_asset_type: "credit_alphanum4",
    destination_asset_code: "USDC",
    destination_asset_issuer: USDC_ISSUER,
    destination_amount: "2.4000000",
    path: [],
  },
  {
    source_asset_type: "native",
    source_amount: "10.0000000",
    destination_asset_type: "credit_alphanum4",
    destination_asset_code: "USDC",
    destination_asset_issuer: USDC_ISSUER,
    destination_amount: "2.5000000",
    path: [
      {
        asset_type: "credit_alphanum4",
        asset_code: "EURC",
        asset_issuer: EURC_ISSUER,
      },
    ],
  },
  {
    // Same code, different issuer, better price: must never be substituted.
    source_asset_type: "native",
    source_amount: "10.0000000",
    destination_asset_type: "credit_alphanum4",
    destination_asset_code: "USDC",
    destination_asset_issuer: SPOOF_ISSUER,
    destination_amount: "99.0000000",
    path: [],
  },
  {
    // Quote for a different amount than requested: not this conversion.
    source_asset_type: "native",
    source_amount: "1.0000000",
    destination_asset_type: "credit_alphanum4",
    destination_asset_code: "USDC",
    destination_asset_issuer: USDC_ISSUER,
    destination_amount: "0.2600000",
    path: [],
  },
];

const strictReceiveRequest: ConversionRequest = {
  mode: "strict-receive",
  sourceAsset: NATIVE_ASSET,
  destAsset: USDC,
  amount: 25_000_000n, // exactly 2.5 USDC
};

const strictReceiveRecords: HorizonPathRecord[] = [
  {
    source_asset_type: "native",
    source_amount: "10.4000000",
    destination_asset_type: "credit_alphanum4",
    destination_asset_code: "USDC",
    destination_asset_issuer: USDC_ISSUER,
    destination_amount: "2.5000000",
    path: [],
  },
  {
    source_asset_type: "native",
    source_amount: "10.0000000",
    destination_asset_type: "credit_alphanum4",
    destination_asset_code: "USDC",
    destination_asset_issuer: USDC_ISSUER,
    destination_amount: "2.5000000",
    path: [
      {
        asset_type: "credit_alphanum4",
        asset_code: "EURC",
        asset_issuer: EURC_ISSUER,
      },
    ],
  },
];

function bestStrictSend(): PathQuote {
  return requireBestPath(
    parseHorizonPathRecords(strictSendRecords, strictSendRequest),
    strictSendRequest
  );
}

describe("asset identity", () => {
  it("always displays code and issuer together", () => {
    expect(formatAssetRef(USDC)).toBe(`USDC (issuer ${USDC_ISSUER})`);
    expect(formatAssetRef(NATIVE_ASSET)).toBe("XLM (native)");
  });

  it("treats the same code from a different issuer as a different asset", () => {
    const spoof = creditAsset("USDC", SPOOF_ISSUER);
    expect(() =>
      validateConversionRequest({
        mode: "strict-send",
        sourceAsset: USDC,
        destAsset: spoof,
        amount: 1n,
      })
    ).not.toThrow();
  });

  it("rejects destination == source with a clear message", () => {
    expect(() =>
      validateConversionRequest({
        mode: "strict-send",
        sourceAsset: USDC,
        destAsset: creditAsset("USDC", USDC_ISSUER),
        amount: 1n,
      })
    ).toThrowError(/same asset/);
  });

  it("refuses an issuer-less credit asset instead of guessing", () => {
    expect(() => parseAssetInput("USDC", "")).toThrowError(/issuer/i);
    expect(parseAssetInput("XLM", "")).toEqual(NATIVE_ASSET);
    expect(() => creditAsset("USDC", "not-an-address")).toThrowError(PathPaymentError);
    expect(() => creditAsset("TOOLONGCODE123", USDC_ISSUER)).toThrowError(PathPaymentError);
  });
});

describe("amount parsing", () => {
  it("parses decimals into bigint stroops and formats back", () => {
    expect(parseStellarAmount("10")).toBe(100_000_000n);
    expect(parseStellarAmount("2.5")).toBe(25_000_000n);
    expect(parseStellarAmount("0.0000001")).toBe(1n);
    expect(formatStellarAmount(25_000_000n)).toBe("2.5");
    expect(formatStellarAmount(1n)).toBe("0.0000001");
  });

  it("rejects exponents, signs, excess precision and zero", () => {
    for (const bad of ["1e3", "-5", "1.00000001", "0", "", "1,000"]) {
      expect(() => parseStellarAmount(bad)).toThrowError(PathPaymentError);
    }
    expect(parseStellarAmount("0", "Balance", { allowZero: true })).toBe(0n);
  });

  it("parses tolerance percents into basis points", () => {
    expect(parseToleranceBps("1")).toBe(100);
    expect(parseToleranceBps("0.5")).toBe(50);
    expect(parseToleranceBps("2.25")).toBe(225);
    expect(() => parseToleranceBps("51")).toThrowError(/50%/);
    expect(formatBps(105)).toBe("1.05%");
    expect(formatBps(-50)).toBe("-0.5%");
  });
});

describe("Horizon path parsing and selection", () => {
  it("selects the best strict-send route and drops spoofed/wrong-amount records", () => {
    const quotes = parseHorizonPathRecords(strictSendRecords, strictSendRequest);
    expect(quotes).toHaveLength(2);
    const best = bestStrictSend();
    expect(best.destAmount).toBe(25_000_000n);
    expect(hopsOf(best).map(formatAssetRef)).toEqual([
      "XLM (native)",
      `EURC (issuer ${EURC_ISSUER})`,
      `USDC (issuer ${USDC_ISSUER})`,
    ]);
  });

  it("selects the cheapest strict-receive route", () => {
    const best = requireBestPath(
      parseHorizonPathRecords(strictReceiveRecords, strictReceiveRequest),
      strictReceiveRequest
    );
    expect(best.sourceAmount).toBe(100_000_000n);
    expect(best.destAmount).toBe(25_000_000n);
    expect(best.path).toEqual([EURC]);
  });

  it("breaks ties toward fewer hops", () => {
    const direct: PathQuote = {
      mode: "strict-send",
      sourceAsset: NATIVE_ASSET,
      sourceAmount: 10n,
      destAsset: USDC,
      destAmount: 5n,
      path: [],
      priceImpactBps: null,
    };
    const via = { ...direct, path: [EURC] };
    expect(selectBestPath([via, direct], "strict-send")).toBe(direct);
  });

  it("no path is a clear error naming both assets with issuers", () => {
    expect(() => requireBestPath([], strictSendRequest)).toThrowError(
      new RegExp(`No conversion path found.*USDC \\(issuer ${USDC_ISSUER}\\)`)
    );
    try {
      requireBestPath([], strictSendRequest);
    } catch (error) {
      expect((error as PathPaymentError).code).toBe("no-path");
      expect((error as Error).message).toContain("remain in the source asset");
    }
  });
});

describe("bounds", () => {
  it("derives a strict-send minimum from tolerance, floored", () => {
    const quote = bestStrictSend(); // expects 2.5 USDC
    expect(defaultBounds(quote, 100)).toEqual({ destMin: 24_750_000n }); // 1% below
    expect(defaultBounds(quote, 0)).toEqual({ destMin: 25_000_000n });
  });

  it("derives a strict-receive maximum from tolerance, ceiled", () => {
    const quote = requireBestPath(
      parseHorizonPathRecords(strictReceiveRecords, strictReceiveRequest),
      strictReceiveRequest
    );
    expect(defaultBounds(quote, 100)).toEqual({ sendMax: 101_000_000n });
  });

  it("a minimum above the expected receipt cannot be signed", () => {
    const quote = bestStrictSend();
    expect(() => validateBounds(quote, { destMin: 25_000_001n })).toThrowError(
      /below your minimum.*cannot be signed/
    );
    expect(() => validateBounds(quote, {})).toThrowError(/minimum amount to receive/);
    expect(() => validateBounds(quote, { destMin: 25_000_000n })).not.toThrow();
  });

  it("a maximum below the expected spend cannot be signed", () => {
    const quote = requireBestPath(
      parseHorizonPathRecords(strictReceiveRecords, strictReceiveRequest),
      strictReceiveRequest
    );
    expect(() => validateBounds(quote, { sendMax: 99_999_999n })).toThrowError(
      /exceeds your maximum.*cannot be signed/
    );
    expect(() => validateBounds(quote, { sendMax: 100_000_000n })).not.toThrow();
  });
});

describe("price impact and liquidity", () => {
  const probe: PathQuote = {
    mode: "strict-send",
    sourceAsset: NATIVE_ASSET,
    sourceAmount: 1_000_000n, // 0.1 XLM probe
    destAsset: USDC,
    destAmount: 260_000n, // 0.026 USDC -> rate 0.26
    path: [],
    priceImpactBps: null,
  };

  it("computes impact versus the probe rate with bigint math", () => {
    const quote = bestStrictSend(); // rate 0.25 vs probe 0.26
    // 1 - 0.25/0.26 = 3.846% -> 384 bps (truncated)
    expect(priceImpactBps(quote, probe)).toBe(384);
    expect(priceImpactBps(quote, null)).toBeNull();
    expect(priceImpactBps(quote, { ...probe, destAsset: EURC })).toBeNull();
  });

  it("probe amount is 1% floored, and tiny trades have no probe", () => {
    expect(probeAmount(100_000_000n)).toBe(1_000_000n);
    expect(probeAmount(500_000n)).toBe(10_000n);
    expect(probeAmount(5_000n)).toBe(5_000n);
  });

  it("refuses illiquid quotes above the impact ceiling before building anything", () => {
    const quote = { ...bestStrictSend(), priceImpactBps: 1_500 };
    expect(() => assessLiquidity(quote)).toThrowError(/price impact is 15%.*too thin/);
    expect(() => assessLiquidity({ ...quote, priceImpactBps: 999 })).not.toThrow();
    expect(() => assessLiquidity({ ...quote, priceImpactBps: null })).not.toThrow();
  });
});

describe("trustline checks", () => {
  const accountFixture = {
    balances: [
      { asset_type: "native", balance: "50.0000000" },
      {
        asset_type: "credit_alphanum4",
        asset_code: "USDC",
        asset_issuer: USDC_ISSUER,
        balance: "1.0000000",
        limit: "922337203685.4775807",
        is_authorized: true,
      },
    ],
  };

  it("parses Horizon balances into stroops", () => {
    const balances = parseHorizonBalances(accountFixture);
    expect(balances).toHaveLength(2);
    expect(balances[0]).toMatchObject({ asset: NATIVE_ASSET, balance: 500_000_000n });
    expect(balances[1].balance).toBe(10_000_000n);
  });

  it("passes when source balance and destination trustline are in place", () => {
    const quote = bestStrictSend();
    const checks = checkTrustlines({
      account: RECIPIENT,
      balances: parseHorizonBalances(accountFixture),
      quote,
      bounds: defaultBounds(quote, 100),
    });
    expect(trustlineBlockers(checks)).toEqual([]);
    const intermediate = checks.find((check) => check.role === "intermediate");
    expect(intermediate?.status).toBe("not-required");
    expect(intermediate?.guidance).toContain("no trustline or balance is needed");
  });

  it("missing destination trustline blocks with setup guidance", () => {
    const quote = bestStrictSend();
    const checks = checkTrustlines({
      account: RECIPIENT,
      balances: parseHorizonBalances({ balances: [accountFixture.balances[0]] }),
      quote,
      bounds: defaultBounds(quote, 100),
    });
    const blockers = trustlineBlockers(checks);
    expect(blockers).toHaveLength(1);
    expect(blockers[0].status).toBe("missing");
    expect(blockers[0].guidance).toContain("changeTrust");
    expect(blockers[0].guidance).toContain("0.5 XLM");
    expect(blockers[0].guidance).toContain(USDC_ISSUER);
  });

  it("flags unauthorized trustlines, low limits and insufficient source balance", () => {
    const quote = bestStrictSend();
    const unauthorized = checkTrustlines({
      account: RECIPIENT,
      balances: parseHorizonBalances({
        balances: [
          { asset_type: "native", balance: "5.0000000" }, // < 10 XLM spend
          {
            asset_type: "credit_alphanum4",
            asset_code: "USDC",
            asset_issuer: USDC_ISSUER,
            balance: "0.0000000",
            limit: "100.0000000",
            is_authorized: false,
          },
        ],
      }),
      quote,
      bounds: defaultBounds(quote, 100),
    });
    expect(unauthorized.find((c) => c.role === "source")?.status).toBe(
      "insufficient-balance"
    );
    expect(unauthorized.find((c) => c.role === "destination")?.status).toBe(
      "unauthorized"
    );

    const lowLimit = checkTrustlines({
      account: RECIPIENT,
      balances: parseHorizonBalances({
        balances: [
          { asset_type: "native", balance: "50.0000000" },
          {
            asset_type: "credit_alphanum4",
            asset_code: "USDC",
            asset_issuer: USDC_ISSUER,
            balance: "1.0000000",
            limit: "2.0000000", // 1 + expected 2.5 > 2
            is_authorized: true,
          },
        ],
      }),
      quote,
      bounds: defaultBounds(quote, 100),
    });
    expect(lowLimit.find((c) => c.role === "destination")?.status).toBe(
      "limit-too-low"
    );
  });

  it("the issuer needs no trustline to receive its own asset", () => {
    const quote = bestStrictSend();
    const checks = checkTrustlines({
      account: USDC_ISSUER,
      balances: parseHorizonBalances({ balances: [accountFixture.balances[0]] }),
      quote,
      bounds: defaultBounds(quote, 100),
    });
    expect(checks.find((c) => c.role === "destination")?.status).toBe("not-required");
  });
});

describe("quote freshness", () => {
  it("identical refetch is unchanged; a changed path requires re-preview", () => {
    const preview = bestStrictSend();
    const bounds = defaultBounds(preview, 100);
    expect(assessQuoteFreshness(preview, bounds, { ...preview })).toEqual({
      status: "unchanged",
    });
    const rerouted = { ...preview, path: [], destAmount: 24_000_000n };
    const changed = assessQuoteFreshness(preview, bounds, rerouted);
    expect(changed.status).toBe("changed");
    if (changed.status === "changed") expect(changed.reason).toContain("path changed");
    const moved = assessQuoteFreshness(preview, bounds, {
      ...preview,
      destAmount: 24_900_000n,
    });
    expect(moved.status).toBe("changed");
    const gone = assessQuoteFreshness(preview, bounds, null);
    expect(gone.status).toBe("changed");
    if (gone.status === "changed") {
      expect(gone.reason).toContain("remain in the source asset");
    }
  });

  it("fingerprint covers hops, amounts and bound", () => {
    const preview = bestStrictSend();
    const bounds = defaultBounds(preview, 100);
    expect(quoteFingerprint(preview, bounds)).not.toBe(
      quoteFingerprint(preview, { destMin: 1n })
    );
    expect(quoteFingerprint(preview, bounds)).toContain(EURC_ISSUER);
  });
});

describe("failure wording", () => {
  it("maps Horizon result codes and states funds stay in the source asset", () => {
    const horizonError = {
      response: {
        data: {
          extras: {
            result_codes: { transaction: "tx_failed", operations: ["op_under_dest_min"] },
          },
        },
      },
    };
    const message = describePathPaymentFailure(horizonError);
    expect(message).toContain("below your minimum");
    expect(message).toContain("nothing was partially converted");
    expect(message).toContain("remain in the source asset");
  });

  it("unknown failures still carry the atomicity guarantee", () => {
    const message = describePathPaymentFailure(new Error("boom"));
    expect(message).toContain("separate transaction from your withdrawal");
    expect(message).toContain("remain in the source asset");
  });
});
