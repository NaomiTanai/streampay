/**
 * Path-payment operations for claim routing (#799), in the tx-builder layer.
 *
 * `lib/path-payment.ts` decides *whether* a quote may be signed (bounds,
 * trustlines, freshness); this module turns a validated quote into the exact
 * Stellar operation the recipient signs. The payload preview and the signed
 * operation are derived from the same fields, and
 * {@link describePathPaymentTransaction} reads a built transaction back into
 * preview shape so tests can prove the two match exactly.
 *
 * Conversion is always a standalone classic transaction signed by the
 * recipient after (or alongside) the Soroban withdrawal. It is never bundled
 * into the withdrawal and never touches the StreamPay contracts, so a failed
 * conversion cannot affect the claim: withdrawn funds stay in the source
 * asset.
 */
import {
  Account,
  Asset,
  Operation,
  StrKey,
  TransactionBuilder,
  type Transaction,
  type xdr,
} from "@stellar/stellar-sdk";
import {
  PathPaymentError,
  assetKey,
  formatAssetRef,
  stellarAmountToHorizon,
  validateBounds,
  validateConversionRequest,
  type AssetRef,
  type PathBounds,
  type PathPaymentMode,
  type PathQuote,
} from "../path-payment";

function toAccount(
  account: Account | { source: string; sequence: string }
): Account {
  return account instanceof Account
    ? account
    : new Account(account.source, account.sequence);
}

/** SDK asset for a validated reference. */
export function toSdkAsset(asset: AssetRef): Asset {
  return asset.kind === "native" ? Asset.native() : new Asset(asset.code, asset.issuer);
}

function assetRefFromSdk(asset: Asset): AssetRef {
  return asset.isNative()
    ? { kind: "native" }
    : { kind: "credit", code: asset.getCode(), issuer: asset.getIssuer()! };
}

/**
 * The signable payload, in preview terms: asset identities as `CODE:ISSUER`
 * (or `native`), amounts as stroop strings. This is what the UI shows and
 * what snapshot tests pin; the operation below is built from the same data.
 */
export interface PathPaymentPayload {
  mode: PathPaymentMode;
  destination: string;
  sendAsset: string;
  /** Strict-send only: exact stroops spent. */
  sendAmount?: string;
  /** Strict-receive only: maximum stroops that may be spent. */
  sendMax?: string;
  destAsset: string;
  /** Strict-receive only: exact stroops received. */
  destAmount?: string;
  /** Strict-send only: minimum stroops that must be received. */
  destMin?: string;
  /** Intermediate hops as `CODE:ISSUER` / `native`, in order. */
  path: string[];
}

/**
 * Validates a quote + bound + destination and returns the exact payload that
 * will be signed. Throws {@link PathPaymentError} — building nothing — when
 * the bound cannot execute (e.g. expected receipt below the recipient's
 * minimum), the assets coincide, or the destination is not a G… account.
 */
export function pathPaymentPayload(
  quote: PathQuote,
  bounds: PathBounds,
  destination: string
): PathPaymentPayload {
  validateConversionRequest({
    mode: quote.mode,
    sourceAsset: quote.sourceAsset,
    destAsset: quote.destAsset,
    amount: quote.mode === "strict-send" ? quote.sourceAmount : quote.destAmount,
  });
  validateBounds(quote, bounds);
  if (!StrKey.isValidEd25519PublicKey(destination.trim())) {
    throw new PathPaymentError(
      "invalid-asset",
      `Conversion destination must be a valid Stellar G… account; got "${destination}".`
    );
  }
  const base: PathPaymentPayload = {
    mode: quote.mode,
    destination: destination.trim(),
    sendAsset: assetKey(quote.sourceAsset),
    destAsset: assetKey(quote.destAsset),
    path: quote.path.map(assetKey),
  };
  return quote.mode === "strict-send"
    ? {
        ...base,
        sendAmount: quote.sourceAmount.toString(),
        destMin: bounds.destMin!.toString(),
      }
    : {
        ...base,
        sendMax: bounds.sendMax!.toString(),
        destAmount: quote.destAmount.toString(),
      };
}

/**
 * Builds the single path-payment operation for a validated quote. Amounts go
 * through fixed 7-decimal strings, so the stroops the ledger enforces are
 * exactly the stroops in {@link pathPaymentPayload}.
 */
export function buildPathPaymentOperation(
  quote: PathQuote,
  bounds: PathBounds,
  destination: string
): xdr.Operation {
  pathPaymentPayload(quote, bounds, destination); // validation gate; throws before building
  const path = quote.path.map(toSdkAsset);
  if (quote.mode === "strict-send") {
    return Operation.pathPaymentStrictSend({
      sendAsset: toSdkAsset(quote.sourceAsset),
      sendAmount: stellarAmountToHorizon(quote.sourceAmount),
      destination: destination.trim(),
      destAsset: toSdkAsset(quote.destAsset),
      destMin: stellarAmountToHorizon(bounds.destMin!),
      path,
    });
  }
  return Operation.pathPaymentStrictReceive({
    sendAsset: toSdkAsset(quote.sourceAsset),
    sendMax: stellarAmountToHorizon(bounds.sendMax!),
    destination: destination.trim(),
    destAsset: toSdkAsset(quote.destAsset),
    destAmount: stellarAmountToHorizon(quote.destAmount),
    path,
  });
}

export interface BuildPathPaymentTransactionInput {
  quote: PathQuote;
  bounds: PathBounds;
  destination: string;
  /**
   * Source account with its real sequence (from Horizon `loadAccount`).
   * A plain `{ source, sequence }` is accepted so callers never have to
   * construct an SDK `Account` themselves.
   */
  account: Account | { source: string; sequence: string };
  networkPassphrase: string;
  /** Stroops; defaults to the classic base fee. */
  fee?: string;
  timeoutSeconds?: number;
  /**
   * Explicit [minTime, maxTime] unix bounds instead of a relative timeout.
   * Used by snapshot tests for a deterministic payload.
   */
  timebounds?: [number, number];
}

/** Wraps the path-payment operation in a standalone, signable transaction. */
export function buildPathPaymentTransaction(
  input: BuildPathPaymentTransactionInput
): Transaction {
  const builder = new TransactionBuilder(toAccount(input.account), {
    fee: input.fee ?? "100",
    networkPassphrase: input.networkPassphrase,
  }).addOperation(
    buildPathPaymentOperation(input.quote, input.bounds, input.destination)
  );
  if (input.timebounds) {
    builder.setTimebounds(input.timebounds[0], input.timebounds[1]);
  } else {
    builder.setTimeout(input.timeoutSeconds ?? 180);
  }
  return builder.build();
}

/**
 * Reads a built transaction's single path-payment operation back into
 * payload shape. Comparing this with {@link pathPaymentPayload} is the
 * "signed payload matches preview exactly" check.
 */
export function describePathPaymentTransaction(tx: Transaction): PathPaymentPayload {
  if (tx.operations.length !== 1) {
    throw new Error(
      `Expected exactly one operation in a conversion transaction, got ${tx.operations.length}.`
    );
  }
  const op = tx.operations[0];
  const stroops = (decimal: string): string => {
    const [whole, frac = ""] = decimal.split(".");
    return (BigInt(whole) * 10_000_000n + BigInt(frac.padEnd(7, "0"))).toString();
  };
  if (op.type === "pathPaymentStrictSend") {
    return {
      mode: "strict-send",
      destination: op.destination,
      sendAsset: assetKey(assetRefFromSdk(op.sendAsset)),
      sendAmount: stroops(op.sendAmount),
      destAsset: assetKey(assetRefFromSdk(op.destAsset)),
      destMin: stroops(op.destMin),
      path: op.path.map((hop) => assetKey(assetRefFromSdk(hop))),
    };
  }
  if (op.type === "pathPaymentStrictReceive") {
    return {
      mode: "strict-receive",
      destination: op.destination,
      sendAsset: assetKey(assetRefFromSdk(op.sendAsset)),
      sendMax: stroops(op.sendMax),
      destAsset: assetKey(assetRefFromSdk(op.destAsset)),
      destAmount: stroops(op.destAmount),
      path: op.path.map((hop) => assetKey(assetRefFromSdk(hop))),
    };
  }
  throw new Error(`Operation ${op.type} is not a path payment.`);
}

/**
 * Trustline setup for a missing destination trustline: a `changeTrust`
 * operation the recipient signs themselves. Native XLM needs none and is
 * refused here so the UI cannot offer a meaningless transaction.
 */
export function buildChangeTrustOperation(
  asset: AssetRef,
  limitStroops?: bigint
): xdr.Operation {
  if (asset.kind === "native") {
    throw new PathPaymentError(
      "invalid-asset",
      "Native XLM needs no trustline; there is nothing to set up."
    );
  }
  return Operation.changeTrust({
    asset: toSdkAsset(asset),
    ...(limitStroops !== undefined
      ? { limit: stellarAmountToHorizon(limitStroops) }
      : {}),
  });
}

export interface BuildChangeTrustTransactionInput {
  asset: AssetRef;
  account: Account | { source: string; sequence: string };
  networkPassphrase: string;
  limitStroops?: bigint;
  fee?: string;
  timeoutSeconds?: number;
}

/** Standalone trustline-setup transaction, signed by the recipient. */
export function buildChangeTrustTransaction(
  input: BuildChangeTrustTransactionInput
): Transaction {
  return new TransactionBuilder(toAccount(input.account), {
    fee: input.fee ?? "100",
    networkPassphrase: input.networkPassphrase,
  })
    .addOperation(buildChangeTrustOperation(input.asset, input.limitStroops))
    .setTimeout(input.timeoutSeconds ?? 180)
    .build();
}

/** One-line summary of a payload for logs/status, issuers included. */
export function summarizePayload(payload: PathPaymentPayload, quote: PathQuote): string {
  const hops = [quote.sourceAsset, ...quote.path, quote.destAsset]
    .map(formatAssetRef)
    .join(" → ");
  return `${payload.mode} via ${hops}`;
}
