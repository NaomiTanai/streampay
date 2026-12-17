import { Account, Networks, TransactionBuilder } from "@stellar/stellar-sdk";
import { describe, expect, it } from "vitest";
import {
  NATIVE_ASSET,
  creditAsset,
  defaultBounds,
  type PathQuote,
} from "../path-payment";
import {
  buildChangeTrustTransaction,
  buildPathPaymentOperation,
  buildPathPaymentTransaction,
  describePathPaymentTransaction,
  pathPaymentPayload,
} from "./path-payment";

const RECIPIENT = "GCFIRY65OQE7DFP5KLNS2PF2LVZMUZYJX4OZIEQ36N2IQANUB5XVYOJR";
const USDC_ISSUER = "GCATS5YOVB6ROX2WUNKGNQ2MP3GMXDMKSG2O4N5CLX3A6W4PZGZZI55U";
const EURC_ISSUER = "GDWUSKGGFDI4FRXK5EBTRECZSVQSSWJHHJOGH6JWG3AUMFFMQ435DIAG";

const USDC = creditAsset("USDC", USDC_ISSUER);
const EURC = creditAsset("EURC", EURC_ISSUER);

/** Fixture quote: 10 XLM -> EURC -> 2.5 USDC, as Horizon would quote it. */
const strictSendQuote: PathQuote = {
  mode: "strict-send",
  sourceAsset: NATIVE_ASSET,
  sourceAmount: 100_000_000n,
  destAsset: USDC,
  destAmount: 25_000_000n,
  path: [EURC],
  priceImpactBps: 384,
};

const strictReceiveQuote: PathQuote = {
  mode: "strict-receive",
  sourceAsset: NATIVE_ASSET,
  sourceAmount: 100_000_000n,
  destAsset: USDC,
  destAmount: 25_000_000n,
  path: [EURC],
  priceImpactBps: 384,
};

describe("path payment payload", () => {
  it("strict-send payload matches the preview exactly (snapshot)", () => {
    const bounds = defaultBounds(strictSendQuote, 100); // 1% tolerance
    const payload = pathPaymentPayload(strictSendQuote, bounds, RECIPIENT);
    expect(payload).toMatchInlineSnapshot(`
      {
        "destAsset": "USDC:GCATS5YOVB6ROX2WUNKGNQ2MP3GMXDMKSG2O4N5CLX3A6W4PZGZZI55U",
        "destMin": "24750000",
        "destination": "GCFIRY65OQE7DFP5KLNS2PF2LVZMUZYJX4OZIEQ36N2IQANUB5XVYOJR",
        "mode": "strict-send",
        "path": [
          "EURC:GDWUSKGGFDI4FRXK5EBTRECZSVQSSWJHHJOGH6JWG3AUMFFMQ435DIAG",
        ],
        "sendAmount": "100000000",
        "sendAsset": "native",
      }
    `);

    const tx = buildPathPaymentTransaction({
      quote: strictSendQuote,
      bounds,
      destination: RECIPIENT,
      account: new Account(RECIPIENT, "42"),
      networkPassphrase: Networks.TESTNET,
      timebounds: [0, 1_893_456_000],
    });
    // What would be signed decodes back to exactly the previewed payload.
    expect(describePathPaymentTransaction(tx)).toEqual(payload);
    expect(tx.operations).toHaveLength(1);
    expect(tx.operations[0].type).toBe("pathPaymentStrictSend");
    expect(tx.toXDR()).toMatchInlineSnapshot(
      `"AAAAAgAAAACKiOPddAnxlf1S2y08ul1yymcJvx2UEhvzdIgBtA9vXAAAAGQAAAAAAAAAKwAAAAEAAAAAAAAAAAAAAABw29iAAAAAAAAAAAEAAAAAAAAADQAAAAAAAAAABfXhAAAAAACKiOPddAnxlf1S2y08ul1yymcJvx2UEhvzdIgBtA9vXAAAAAFVU0RDAAAAAIE5dw6ofRdfVqNUZsNMfszLjYqRtO43ol32D1uPybOUAAAAAAF5p7AAAAABAAAAAUVVUkMAAAAA7UkoxijRwsbq6QM4kFmVYSlZJzpcY/k2NsFGFKyHN9EAAAAAAAAAAA=="`
    );
  });

  it("strict-receive payload matches the preview exactly (snapshot)", () => {
    const bounds = defaultBounds(strictReceiveQuote, 100);
    const payload = pathPaymentPayload(strictReceiveQuote, bounds, RECIPIENT);
    expect(payload).toMatchInlineSnapshot(`
      {
        "destAmount": "25000000",
        "destAsset": "USDC:GCATS5YOVB6ROX2WUNKGNQ2MP3GMXDMKSG2O4N5CLX3A6W4PZGZZI55U",
        "destination": "GCFIRY65OQE7DFP5KLNS2PF2LVZMUZYJX4OZIEQ36N2IQANUB5XVYOJR",
        "mode": "strict-receive",
        "path": [
          "EURC:GDWUSKGGFDI4FRXK5EBTRECZSVQSSWJHHJOGH6JWG3AUMFFMQ435DIAG",
        ],
        "sendAsset": "native",
        "sendMax": "101000000",
      }
    `);

    const tx = buildPathPaymentTransaction({
      quote: strictReceiveQuote,
      bounds,
      destination: RECIPIENT,
      account: new Account(RECIPIENT, "42"),
      networkPassphrase: Networks.TESTNET,
      timebounds: [0, 1_893_456_000],
    });
    expect(describePathPaymentTransaction(tx)).toEqual(payload);
    expect(tx.operations[0].type).toBe("pathPaymentStrictReceive");
    // Round-trips through XDR unchanged, as a wallet would receive it.
    const reparsed = TransactionBuilder.fromXDR(tx.toXDR(), Networks.TESTNET);
    expect(describePathPaymentTransaction(reparsed as never)).toEqual(payload);
  });

  it("refuses to build when the expected receipt is below the user minimum", () => {
    expect(() =>
      buildPathPaymentOperation(strictSendQuote, { destMin: 25_000_001n }, RECIPIENT)
    ).toThrowError(/below your minimum.*cannot be signed/);
    expect(() =>
      buildPathPaymentOperation(strictReceiveQuote, { sendMax: 99_999_999n }, RECIPIENT)
    ).toThrowError(/exceeds your maximum.*cannot be signed/);
  });

  it("refuses same-asset conversion and non-account destinations", () => {
    const sameAsset: PathQuote = { ...strictSendQuote, destAsset: NATIVE_ASSET, path: [] };
    expect(() =>
      buildPathPaymentOperation(sameAsset, { destMin: 1n }, RECIPIENT)
    ).toThrowError(/same asset/);
    expect(() =>
      buildPathPaymentOperation(
        strictSendQuote,
        defaultBounds(strictSendQuote, 100),
        "CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC"
      )
    ).toThrowError(/G… account/);
  });

  it("direct paths build with an empty intermediate list", () => {
    const direct: PathQuote = { ...strictSendQuote, path: [] };
    const tx = buildPathPaymentTransaction({
      quote: direct,
      bounds: defaultBounds(direct, 50),
      destination: RECIPIENT,
      account: new Account(RECIPIENT, "7"),
      networkPassphrase: Networks.TESTNET,
    });
    expect(describePathPaymentTransaction(tx).path).toEqual([]);
  });
});

describe("changeTrust setup", () => {
  it("builds a standalone trustline transaction for the destination asset", () => {
    const tx = buildChangeTrustTransaction({
      asset: USDC,
      account: new Account(RECIPIENT, "42"),
      networkPassphrase: Networks.TESTNET,
    });
    expect(tx.operations).toHaveLength(1);
    expect(tx.operations[0].type).toBe("changeTrust");
  });

  it("refuses a trustline transaction for native XLM", () => {
    expect(() =>
      buildChangeTrustTransaction({
        asset: NATIVE_ASSET,
        account: new Account(RECIPIENT, "42"),
        networkPassphrase: Networks.TESTNET,
      })
    ).toThrowError(/needs no trustline/);
  });
});
