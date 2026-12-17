/**
 * Path-payment claim routing (#799): optional conversion of already-withdrawn
 * funds through the Stellar DEX with a user-signed path payment
 * (strict-send / strict-receive), as a transaction separate from the stream
 * withdrawal.
 *
 * This module is pure: asset identity, Horizon path-record parsing, path
 * selection, slippage bounds, price-impact estimation, trustline checks,
 * quote freshness and failure wording. It never builds or signs anything —
 * `lib/tx-builder/path-payment.ts` turns a validated quote into an operation
 * and `lib/horizon-paths.ts` talks to Horizon. The StreamPay contracts never
 * custody the conversion and never pick a path: the recipient chooses the
 * destination asset, sees every hop, and signs (or not) themselves.
 *
 * Amounts are bigint stroops (7-decimal smallest units of classic Stellar
 * assets) or decimal strings at the Horizon boundary. No `number` ever holds
 * a money amount; the only numbers here are basis points and hop counts.
 *
 * Failure contract: because conversion is its own atomic transaction after
 * the withdrawal has landed, a failed path leg moves nothing — the withdrawn
 * funds stay in the source asset and the recipient can retry with a fresh
 * quote, a looser bound, or not convert at all. Nothing is ever partially
 * converted.
 */
import { StrKey } from "@stellar/stellar-sdk";

/** Classic Stellar assets always have 7 decimal places. */
export const STELLAR_DECIMALS = 7;

/** Stellar path payments allow at most 5 intermediate assets. */
export const MAX_PATH_INTERMEDIATES = 5;

/**
 * Default ceiling on estimated price impact. A quote whose impact exceeds
 * this is treated as illiquid and refused before any transaction is built,
 * rather than letting the recipient sign into a thin book by accident.
 */
export const DEFAULT_MAX_PRICE_IMPACT_BPS = 1_000;

export type PathPaymentErrorCode =
  | "invalid-asset"
  | "invalid-amount"
  | "same-asset"
  | "no-path"
  | "illiquid"
  | "bound-violated"
  | "missing-trustline"
  | "path-changed"
  | "invalid-path-record";

export class PathPaymentError extends Error {
  readonly code: PathPaymentErrorCode;
  constructor(code: PathPaymentErrorCode, message: string) {
    super(message);
    this.name = "PathPaymentError";
    this.code = code;
  }
}

// --- Asset identity ---------------------------------------------------------

/**
 * A classic Stellar asset: native XLM, or a credit asset identified by the
 * pair (code, issuer). The code alone identifies nothing — anyone can issue
 * an asset called "USDC" — so every display and comparison in this feature
 * carries the issuer alongside the code.
 */
export type AssetRef =
  | { kind: "native" }
  | { kind: "credit"; code: string; issuer: string };

export const NATIVE_ASSET: AssetRef = { kind: "native" };

const ASSET_CODE_PATTERN = /^[A-Za-z0-9]{1,12}$/;

/** Validates and builds a credit asset reference. Throws on a bad code/issuer. */
export function creditAsset(code: string, issuer: string): AssetRef {
  const trimmedCode = code.trim();
  const trimmedIssuer = issuer.trim();
  if (!ASSET_CODE_PATTERN.test(trimmedCode)) {
    throw new PathPaymentError(
      "invalid-asset",
      `"${code}" is not a valid asset code (1-12 letters or digits).`
    );
  }
  if (!StrKey.isValidEd25519PublicKey(trimmedIssuer)) {
    throw new PathPaymentError(
      "invalid-asset",
      `Issuer for ${trimmedCode} must be a valid Stellar G… account address (checksum checked); got "${issuer}". ` +
        "An asset code without its issuer does not identify an asset — anyone can issue a look-alike."
    );
  }
  return { kind: "credit", code: trimmedCode, issuer: trimmedIssuer };
}

/**
 * Parses the code/issuer pair a recipient typed. An empty issuer with code
 * XLM means native XLM; any other empty issuer is an error, never a guess.
 */
export function parseAssetInput(code: string, issuer: string): AssetRef {
  if (!issuer.trim() && code.trim().toUpperCase() === "XLM") return NATIVE_ASSET;
  return creditAsset(code, issuer);
}

/** Canonical identity string: `native` or `CODE:ISSUER`. */
export function assetKey(asset: AssetRef): string {
  return asset.kind === "native" ? "native" : `${asset.code}:${asset.issuer}`;
}

/**
 * Human label that always shows code AND issuer for credit assets, so a
 * spoofed look-alike code is visible in every hop, bound and confirmation.
 */
export function formatAssetRef(asset: AssetRef): string {
  return asset.kind === "native"
    ? "XLM (native)"
    : `${asset.code} (issuer ${asset.issuer})`;
}

export function sameAsset(a: AssetRef, b: AssetRef): boolean {
  return assetKey(a) === assetKey(b);
}

// --- Amounts ----------------------------------------------------------------

/**
 * Parses a decimal amount string ("10", "10.5", "0.0000001") into bigint
 * stroops. Rejects signs, exponents, more than 7 decimal places, and —
 * unless `allowZero` — zero, because a zero path payment is never intended.
 */
export function parseStellarAmount(
  text: string,
  label = "Amount",
  options: { allowZero?: boolean } = {}
): bigint {
  const trimmed = text.trim();
  const match = /^(\d+)(?:\.(\d{1,7}))?$/.exec(trimmed);
  if (!match) {
    throw new PathPaymentError(
      "invalid-amount",
      `${label} must be a positive decimal with at most ${STELLAR_DECIMALS} decimal places; got "${text}".`
    );
  }
  const whole = BigInt(match[1]);
  const frac = BigInt((match[2] ?? "").padEnd(STELLAR_DECIMALS, "0"));
  const stroops = whole * 10n ** BigInt(STELLAR_DECIMALS) + frac;
  if (stroops === 0n && !options.allowZero) {
    throw new PathPaymentError("invalid-amount", `${label} must be greater than zero.`);
  }
  return stroops;
}

/** Stroops to a trimmed decimal string for display ("10.5", "0.0000001"). */
export function formatStellarAmount(stroops: bigint): string {
  const negative = stroops < 0n;
  const abs = negative ? -stroops : stroops;
  const divisor = 10n ** BigInt(STELLAR_DECIMALS);
  const whole = abs / divisor;
  const frac = (abs % divisor)
    .toString()
    .padStart(STELLAR_DECIMALS, "0")
    .replace(/0+$/, "");
  return `${negative ? "-" : ""}${whole}${frac ? `.${frac}` : ""}`;
}

/** Stroops to the fixed 7-decimal string Horizon and the SDK expect. */
export function stellarAmountToHorizon(stroops: bigint): string {
  const negative = stroops < 0n;
  const abs = negative ? -stroops : stroops;
  const divisor = 10n ** BigInt(STELLAR_DECIMALS);
  const whole = abs / divisor;
  const frac = (abs % divisor).toString().padStart(STELLAR_DECIMALS, "0");
  return `${negative ? "-" : ""}${whole}.${frac}`;
}

/**
 * Parses a slippage tolerance typed as a percent ("1", "0.5", "2.25") into
 * integer basis points. Bounded to 0-50%: beyond that the bound stops being
 * protection and becomes a blank cheque.
 */
export function parseToleranceBps(text: string): number {
  const match = /^(\d+)(?:\.(\d{1,2}))?$/.exec(text.trim());
  if (!match) {
    throw new PathPaymentError(
      "invalid-amount",
      `Slippage tolerance must be a percent with at most 2 decimal places; got "${text}".`
    );
  }
  const bps = Number(match[1]) * 100 + Number((match[2] ?? "0").padEnd(2, "0"));
  if (bps > 5_000) {
    throw new PathPaymentError(
      "invalid-amount",
      "Slippage tolerance above 50% would make the bound meaningless; lower it or convert a smaller amount."
    );
  }
  return bps;
}

/** Basis points to a percent string using integer math ("105" -> "1.05%"). */
export function formatBps(bps: number): string {
  const sign = bps < 0 ? "-" : "";
  const abs = Math.abs(bps);
  const whole = Math.floor(abs / 100);
  const frac = String(abs % 100).padStart(2, "0").replace(/0+$/, "");
  return `${sign}${whole}${frac ? `.${frac}` : ""}%`;
}

// --- Quotes -----------------------------------------------------------------

export type PathPaymentMode = "strict-send" | "strict-receive";

/**
 * One executable route as quoted by Horizon path-finding. In strict-send the
 * source amount is fixed and `destAmount` is the expected receipt; in
 * strict-receive the destination amount is fixed and `sourceAmount` is the
 * expected spend. `path` holds only the intermediate assets (possibly none
 * for a direct market); the full hop list is source, ...path, destination.
 */
export interface PathQuote {
  mode: PathPaymentMode;
  sourceAsset: AssetRef;
  sourceAmount: bigint;
  destAsset: AssetRef;
  destAmount: bigint;
  path: AssetRef[];
  /**
   * Estimated price impact versus a small probe trade, in basis points
   * (see {@link priceImpactBps}); `null` when no probe quote was available.
   */
  priceImpactBps: number | null;
}

/** Full hop list including both endpoints, for preview rendering. */
export function hopsOf(quote: PathQuote): AssetRef[] {
  return [quote.sourceAsset, ...quote.path, quote.destAsset];
}

/** What the recipient asked to convert; validated before any Horizon call. */
export interface ConversionRequest {
  mode: PathPaymentMode;
  sourceAsset: AssetRef;
  destAsset: AssetRef;
  /**
   * Strict-send: exact amount of source asset to spend.
   * Strict-receive: exact amount of destination asset to receive.
   */
  amount: bigint;
}

export function validateConversionRequest(request: ConversionRequest): void {
  if (request.amount <= 0n) {
    throw new PathPaymentError("invalid-amount", "Conversion amount must be greater than zero.");
  }
  if (sameAsset(request.sourceAsset, request.destAsset)) {
    throw new PathPaymentError(
      "same-asset",
      `Source and destination are the same asset (${formatAssetRef(request.sourceAsset)}); ` +
        "there is nothing to convert. Pick a different destination asset — note the issuer is part of the identity, " +
        "so the same code from a different issuer is a different asset."
    );
  }
}

// --- Horizon path records ---------------------------------------------------

/** The subset of a Horizon `/paths/*` record this feature consumes. */
export interface HorizonPathRecord {
  source_asset_type: string;
  source_asset_code?: string;
  source_asset_issuer?: string;
  source_amount: string;
  destination_asset_type: string;
  destination_asset_code?: string;
  destination_asset_issuer?: string;
  destination_amount: string;
  path: Array<{
    asset_type: string;
    asset_code?: string;
    asset_issuer?: string;
  }>;
}

function assetFromHorizonFields(
  type: string,
  code: string | undefined,
  issuer: string | undefined,
  where: string
): AssetRef {
  if (type === "native") return NATIVE_ASSET;
  if (type === "credit_alphanum4" || type === "credit_alphanum12") {
    if (!code || !issuer) {
      throw new PathPaymentError(
        "invalid-path-record",
        `Horizon path record is missing the code or issuer for its ${where} asset; refusing to guess.`
      );
    }
    return creditAsset(code, issuer);
  }
  throw new PathPaymentError(
    "invalid-path-record",
    `Horizon path record has unsupported ${where} asset type "${type}".`
  );
}

/** Parses one Horizon path record into a quote. Throws on malformed records. */
export function parseHorizonPathRecord(
  record: HorizonPathRecord,
  mode: PathPaymentMode
): PathQuote {
  const sourceAsset = assetFromHorizonFields(
    record.source_asset_type,
    record.source_asset_code,
    record.source_asset_issuer,
    "source"
  );
  const destAsset = assetFromHorizonFields(
    record.destination_asset_type,
    record.destination_asset_code,
    record.destination_asset_issuer,
    "destination"
  );
  if (!Array.isArray(record.path) || record.path.length > MAX_PATH_INTERMEDIATES) {
    throw new PathPaymentError(
      "invalid-path-record",
      `Horizon path record has ${Array.isArray(record.path) ? record.path.length : "no"} intermediate assets; ` +
        `a path payment supports at most ${MAX_PATH_INTERMEDIATES}.`
    );
  }
  const path = record.path.map((hop, index) =>
    assetFromHorizonFields(hop.asset_type, hop.asset_code, hop.asset_issuer, `hop ${index + 1}`)
  );
  return {
    mode,
    sourceAsset,
    sourceAmount: parseStellarAmount(record.source_amount, "Horizon source amount"),
    destAsset,
    destAmount: parseStellarAmount(record.destination_amount, "Horizon destination amount"),
    path,
    priceImpactBps: null,
  };
}

/**
 * Parses Horizon records, keeping only routes whose endpoints are exactly
 * the assets the recipient asked for. A record naming a different issuer
 * under the same code is dropped, never silently substituted — that is the
 * issuer-spoofing guard at the data layer.
 */
export function parseHorizonPathRecords(
  records: HorizonPathRecord[],
  request: ConversionRequest
): PathQuote[] {
  const quotes: PathQuote[] = [];
  for (const record of records) {
    let quote: PathQuote;
    try {
      quote = parseHorizonPathRecord(record, request.mode);
    } catch {
      continue; // malformed record: not a route we can offer
    }
    if (!sameAsset(quote.sourceAsset, request.sourceAsset)) continue;
    if (!sameAsset(quote.destAsset, request.destAsset)) continue;
    // The fixed side must be the amount that was asked about; a quote for a
    // different amount is not a quote for this conversion.
    if (request.mode === "strict-send" && quote.sourceAmount !== request.amount) continue;
    if (request.mode === "strict-receive" && quote.destAmount !== request.amount) continue;
    quotes.push(quote);
  }
  return quotes;
}

/**
 * Best route for the recipient: strict-send maximises the expected receipt,
 * strict-receive minimises the expected spend. Ties break toward fewer hops
 * (fewer books to go stale between preview and signing). Selection is shown
 * in the preview — it is never applied silently at signing time.
 */
export function selectBestPath(quotes: PathQuote[], mode: PathPaymentMode): PathQuote | null {
  let best: PathQuote | null = null;
  for (const quote of quotes) {
    if (quote.mode !== mode) continue;
    if (best === null) {
      best = quote;
      continue;
    }
    const better =
      mode === "strict-send"
        ? quote.destAmount > best.destAmount ||
          (quote.destAmount === best.destAmount && quote.path.length < best.path.length)
        : quote.sourceAmount < best.sourceAmount ||
          (quote.sourceAmount === best.sourceAmount && quote.path.length < best.path.length);
    if (better) best = quote;
  }
  return best;
}

/** Like {@link selectBestPath}, but no route is a clear, signable-nothing error. */
export function requireBestPath(
  quotes: PathQuote[],
  request: ConversionRequest
): PathQuote {
  const best = selectBestPath(quotes, request.mode);
  if (best === null) {
    throw new PathPaymentError(
      "no-path",
      `No conversion path found from ${formatAssetRef(request.sourceAsset)} to ` +
        `${formatAssetRef(request.destAsset)} for ${formatStellarAmount(request.amount)}. ` +
        "The pair may have no market, or the amount may exceed available liquidity. " +
        "Nothing was signed and no transaction was built; your withdrawn funds remain in the source asset. " +
        "Try a smaller amount or a different destination asset."
    );
  }
  return best;
}

// --- Price impact -----------------------------------------------------------

/**
 * Probe size for impact estimation: 1% of the trade, floored at 0.001 units
 * so Horizon can quote it. Returns the amount itself when the trade is too
 * small to probe, signalling "no meaningful probe".
 */
export function probeAmount(amount: bigint): bigint {
  const hundredth = amount / 100n;
  const floor = 10_000n; // 0.001 units
  if (hundredth >= floor) return hundredth;
  return amount > floor ? floor : amount;
}

/**
 * Estimated price impact of `quote` versus a small `probe` quote on the same
 * pair: how much worse the full-size rate is than the near-spot probe rate,
 * in basis points. Computed by bigint cross-multiplication of the two
 * dest/source rates; negative means the full trade priced better than the
 * probe. `null` when the probe is not comparable (different pair/mode, or
 * the probe is the trade itself).
 */
export function priceImpactBps(quote: PathQuote, probe: PathQuote | null): number | null {
  if (probe === null) return null;
  if (probe.mode !== quote.mode) return null;
  if (!sameAsset(probe.sourceAsset, quote.sourceAsset)) return null;
  if (!sameAsset(probe.destAsset, quote.destAsset)) return null;
  if (probe.sourceAmount >= quote.sourceAmount && probe.destAmount >= quote.destAmount) {
    return null;
  }
  // impact = 1 - (dq/sq) / (dp/sp) = (sq*dp - dq*sp) / (sq*dp)
  const numerator = quote.sourceAmount * probe.destAmount - quote.destAmount * probe.sourceAmount;
  const denominator = quote.sourceAmount * probe.destAmount;
  if (denominator === 0n) return null;
  return Number((numerator * 10_000n) / denominator);
}

/**
 * Refuses a quote that is effectively illiquid: zero expected receipt, or
 * estimated impact beyond `maxPriceImpactBps`. Throws before any transaction
 * exists, so an illiquid route can never become a partial transaction.
 */
export function assessLiquidity(
  quote: PathQuote,
  maxPriceImpactBps: number = DEFAULT_MAX_PRICE_IMPACT_BPS
): void {
  if (quote.destAmount <= 0n || quote.sourceAmount <= 0n) {
    throw new PathPaymentError(
      "illiquid",
      "The quoted path returns nothing for this amount; the market is too thin. " +
        "Nothing was signed; your withdrawn funds remain in the source asset."
    );
  }
  if (quote.priceImpactBps !== null && quote.priceImpactBps > maxPriceImpactBps) {
    throw new PathPaymentError(
      "illiquid",
      `Estimated price impact is ${formatBps(quote.priceImpactBps)}, above the ${formatBps(maxPriceImpactBps)} ` +
        `safety ceiling for converting ${formatStellarAmount(quote.sourceAmount)} ` +
        `${formatAssetRef(quote.sourceAsset)} into ${formatAssetRef(quote.destAsset)}. ` +
        "The market is too thin for this size; nothing was signed and your withdrawn funds remain in the source asset. " +
        "Convert a smaller amount, or split the conversion across time."
    );
  }
}

// --- Bounds -----------------------------------------------------------------

/**
 * The recipient's hard limits, enforced by the ledger itself:
 * strict-send carries `destMin` (receive at least this or the operation
 * fails), strict-receive carries `sendMax` (spend at most this or it fails).
 */
export interface PathBounds {
  destMin?: bigint;
  sendMax?: bigint;
}

/**
 * Default bound from a slippage tolerance: strict-send floors the minimum
 * receipt at expected × (1 − tolerance), strict-receive ceilings the maximum
 * spend at expected × (1 + tolerance). The recipient can edit the bound
 * afterwards; this is only the starting value shown in the preview.
 */
export function defaultBounds(quote: PathQuote, toleranceBps: number): PathBounds {
  if (!Number.isInteger(toleranceBps) || toleranceBps < 0 || toleranceBps > 5_000) {
    throw new PathPaymentError(
      "invalid-amount",
      "Slippage tolerance must be between 0% and 50%."
    );
  }
  const bps = BigInt(toleranceBps);
  if (quote.mode === "strict-send") {
    const destMin = (quote.destAmount * (10_000n - bps)) / 10_000n;
    return { destMin: destMin > 0n ? destMin : 1n };
  }
  const scaled = quote.sourceAmount * (10_000n + bps);
  const sendMax = (scaled + 9_999n) / 10_000n; // ceil: never below expected
  return { sendMax };
}

/**
 * Checks the recipient's bound against the quote before anything is built.
 * A minimum above the expected receipt (or a maximum below the expected
 * spend) can never execute, so it is refused here with a clear message
 * instead of being signed into a guaranteed on-chain failure.
 */
export function validateBounds(quote: PathQuote, bounds: PathBounds): void {
  if (quote.mode === "strict-send") {
    if (bounds.destMin === undefined || bounds.destMin <= 0n) {
      throw new PathPaymentError(
        "bound-violated",
        "Set a minimum amount to receive (greater than zero) before signing; it is your slippage protection."
      );
    }
    if (bounds.destMin > quote.destAmount) {
      throw new PathPaymentError(
        "bound-violated",
        `Expected receipt ${formatStellarAmount(quote.destAmount)} ${formatAssetRef(quote.destAsset)} ` +
          `is below your minimum ${formatStellarAmount(bounds.destMin)}; this cannot be signed. ` +
          "Lower the minimum, convert a different amount, or re-quote — the market may have moved."
      );
    }
  } else {
    if (bounds.sendMax === undefined || bounds.sendMax <= 0n) {
      throw new PathPaymentError(
        "bound-violated",
        "Set a maximum amount to spend (greater than zero) before signing; it is your slippage protection."
      );
    }
    if (bounds.sendMax < quote.sourceAmount) {
      throw new PathPaymentError(
        "bound-violated",
        `Expected spend ${formatStellarAmount(quote.sourceAmount)} ${formatAssetRef(quote.sourceAsset)} ` +
          `exceeds your maximum ${formatStellarAmount(bounds.sendMax)}; this cannot be signed. ` +
          "Raise the maximum, convert a different amount, or re-quote — the market may have moved."
      );
    }
  }
}

// --- Trustlines and balances ------------------------------------------------

/** One balance line from a Horizon account record, amounts in stroops. */
export interface AccountBalance {
  asset: AssetRef;
  balance: bigint;
  /** Trustline limit in stroops; `null` for native or unlimited. */
  limit: bigint | null;
  /** Issuer authorization flag; `null` when Horizon does not report it. */
  authorized: boolean | null;
}

interface HorizonBalanceRecord {
  asset_type: string;
  asset_code?: string;
  asset_issuer?: string;
  balance: string;
  limit?: string;
  is_authorized?: boolean;
}

/** Parses the `balances` array of a Horizon account record. */
export function parseHorizonBalances(account: { balances?: unknown }): AccountBalance[] {
  if (!Array.isArray(account.balances)) return [];
  const balances: AccountBalance[] = [];
  for (const raw of account.balances as HorizonBalanceRecord[]) {
    if (raw.asset_type === "liquidity_pool_shares") continue;
    let asset: AssetRef;
    try {
      asset = assetFromHorizonFields(raw.asset_type, raw.asset_code, raw.asset_issuer, "balance");
    } catch {
      continue;
    }
    balances.push({
      asset,
      balance: parseStellarAmount(raw.balance, "Balance", { allowZero: true }),
      limit:
        raw.limit === undefined
          ? null
          : parseStellarAmount(raw.limit, "Trustline limit", { allowZero: true }),
      authorized: raw.is_authorized === undefined ? null : raw.is_authorized,
    });
  }
  return balances;
}

export type TrustlineStatus =
  | "ok"
  | "not-required"
  | "missing"
  | "unauthorized"
  | "limit-too-low"
  | "insufficient-balance";

export interface TrustlineCheck {
  asset: AssetRef;
  role: "source" | "destination" | "intermediate";
  status: TrustlineStatus;
  /** What this means and, when blocked, exactly how to fix it. */
  guidance: string;
}

const TRUSTLINE_SETUP_GUIDANCE =
  "Add a trustline first (a changeTrust operation you sign yourself; it locks a 0.5 XLM base reserve " +
  "while the trustline exists). Conversion stays unavailable until the trustline is in place — " +
  "your withdrawn funds remain in the source asset meanwhile.";

/**
 * Checks every asset the conversion touches against the recipient's account:
 *
 * - source: must be held, in at least the amount that can be spent
 *   (strict-send amount, or the strict-receive maximum);
 * - destination: needs a trustline (unless native, or the recipient is the
 *   issuer) that is authorized and whose limit can absorb the receipt;
 * - intermediates: checked and reported, but no trustline or balance is
 *   required — path payments trade intermediates through offers/pools and
 *   never credit them to the account.
 */
export function checkTrustlines(input: {
  account: string;
  balances: AccountBalance[];
  quote: PathQuote;
  bounds: PathBounds;
}): TrustlineCheck[] {
  const { account, balances, quote, bounds } = input;
  const byKey = new Map(balances.map((entry) => [assetKey(entry.asset), entry]));
  const checks: TrustlineCheck[] = [];

  const requiredSpend =
    quote.mode === "strict-send"
      ? quote.sourceAmount
      : (bounds.sendMax ?? quote.sourceAmount);

  // Source
  if (quote.sourceAsset.kind === "native") {
    const entry = byKey.get("native");
    const balance = entry?.balance ?? 0n;
    checks.push(
      balance >= requiredSpend
        ? {
            asset: quote.sourceAsset,
            role: "source",
            status: "ok",
            guidance: `You hold ${formatStellarAmount(balance)} XLM (native); keep enough aside for the network fee and reserves.`,
          }
        : {
            asset: quote.sourceAsset,
            role: "source",
            status: "insufficient-balance",
            guidance:
              `Conversion can spend up to ${formatStellarAmount(requiredSpend)} XLM (native) but the account holds ` +
              `${formatStellarAmount(balance)}. Withdraw first, or convert a smaller amount.`,
          }
    );
  } else if (account === quote.sourceAsset.issuer) {
    checks.push({
      asset: quote.sourceAsset,
      role: "source",
      status: "not-required",
      guidance: "You are the issuer of the source asset, so no trustline or balance is required to send it.",
    });
  } else {
    const entry = byKey.get(assetKey(quote.sourceAsset));
    if (!entry) {
      checks.push({
        asset: quote.sourceAsset,
        role: "source",
        status: "missing",
        guidance:
          `No trustline for ${formatAssetRef(quote.sourceAsset)}, so the account cannot hold the withdrawn funds ` +
          `in that asset yet. ${TRUSTLINE_SETUP_GUIDANCE}`,
      });
    } else if (entry.authorized === false) {
      checks.push({
        asset: quote.sourceAsset,
        role: "source",
        status: "unauthorized",
        guidance:
          `The issuer of ${formatAssetRef(quote.sourceAsset)} has not authorized this account's trustline; ` +
          "only the issuer can authorize it. Conversion cannot proceed until they do.",
      });
    } else if (entry.balance < requiredSpend) {
      checks.push({
        asset: quote.sourceAsset,
        role: "source",
        status: "insufficient-balance",
        guidance:
          `Conversion can spend up to ${formatStellarAmount(requiredSpend)} ${formatAssetRef(quote.sourceAsset)} ` +
          `but the balance is ${formatStellarAmount(entry.balance)}. Withdraw first, lower the maximum, or convert less.`,
      });
    } else {
      checks.push({
        asset: quote.sourceAsset,
        role: "source",
        status: "ok",
        guidance: `Balance ${formatStellarAmount(entry.balance)} ${formatAssetRef(quote.sourceAsset)} covers the conversion.`,
      });
    }
  }

  // Destination
  if (quote.destAsset.kind === "native") {
    checks.push({
      asset: quote.destAsset,
      role: "destination",
      status: "not-required",
      guidance: "Native XLM needs no trustline.",
    });
  } else if (account === quote.destAsset.issuer) {
    checks.push({
      asset: quote.destAsset,
      role: "destination",
      status: "not-required",
      guidance: "You are the issuer of the destination asset, so no trustline is required to receive it.",
    });
  } else {
    const entry = byKey.get(assetKey(quote.destAsset));
    if (!entry) {
      checks.push({
        asset: quote.destAsset,
        role: "destination",
        status: "missing",
        guidance:
          `No trustline for ${formatAssetRef(quote.destAsset)}; the conversion would fail with op_no_trust. ` +
          TRUSTLINE_SETUP_GUIDANCE,
      });
    } else if (entry.authorized === false) {
      checks.push({
        asset: quote.destAsset,
        role: "destination",
        status: "unauthorized",
        guidance:
          `The issuer of ${formatAssetRef(quote.destAsset)} has not authorized this account's trustline; ` +
          "only the issuer can authorize it (some regulated assets require KYC with the issuer first).",
      });
    } else if (
      entry.limit !== null &&
      entry.limit > 0n &&
      entry.balance + quote.destAmount > entry.limit
    ) {
      checks.push({
        asset: quote.destAsset,
        role: "destination",
        status: "limit-too-low",
        guidance:
          `Trustline limit ${formatStellarAmount(entry.limit)} ${formatAssetRef(quote.destAsset)} cannot absorb ` +
          `the expected receipt on top of the current balance ${formatStellarAmount(entry.balance)} ` +
          "(the operation would fail with op_line_full). Raise the limit with a changeTrust operation, or convert less.",
      });
    } else {
      checks.push({
        asset: quote.destAsset,
        role: "destination",
        status: "ok",
        guidance: `Trustline for ${formatAssetRef(quote.destAsset)} is in place.`,
      });
    }
  }

  // Intermediates: reported for transparency; none needs a trustline.
  const seen = new Set([assetKey(quote.sourceAsset), assetKey(quote.destAsset)]);
  for (const hop of quote.path) {
    if (seen.has(assetKey(hop))) continue;
    seen.add(assetKey(hop));
    checks.push({
      asset: hop,
      role: "intermediate",
      status: "not-required",
      guidance:
        `${formatAssetRef(hop)} is only traded through along the path; intermediate hops are never credited ` +
        "to your account, so no trustline or balance is needed for it.",
    });
  }

  return checks;
}

/** Checks that must be resolved before signing is allowed. */
export function trustlineBlockers(checks: TrustlineCheck[]): TrustlineCheck[] {
  return checks.filter(
    (check) =>
      check.role !== "intermediate" &&
      (check.status === "missing" ||
        check.status === "unauthorized" ||
        check.status === "limit-too-low" ||
        check.status === "insufficient-balance")
  );
}

// --- Freshness: preview must equal what gets signed -------------------------

/**
 * Canonical fingerprint of everything the recipient previewed: mode, both
 * endpoint assets (code + issuer), both amounts, every intermediate hop and
 * the bound. The signed payload is built from exactly these fields, so a
 * fingerprint match is what "signed payload matches preview" means.
 */
export function quoteFingerprint(quote: PathQuote, bounds: PathBounds): string {
  return JSON.stringify({
    mode: quote.mode,
    source: assetKey(quote.sourceAsset),
    sourceAmount: quote.sourceAmount.toString(),
    dest: assetKey(quote.destAsset),
    destAmount: quote.destAmount.toString(),
    path: quote.path.map(assetKey),
    destMin: bounds.destMin?.toString() ?? null,
    sendMax: bounds.sendMax?.toString() ?? null,
  });
}

export type QuoteFreshness =
  | { status: "unchanged" }
  | { status: "changed"; reason: string };

/**
 * Compares the previewed quote with a just-refetched one before signing.
 * Any difference — a different path, moved amounts, or no path at all —
 * requires a fresh preview and a new explicit confirmation; the recipient
 * never signs a route different from the one on screen.
 */
export function assessQuoteFreshness(
  preview: PathQuote,
  bounds: PathBounds,
  fresh: PathQuote | null
): QuoteFreshness {
  if (fresh === null) {
    return {
      status: "changed",
      reason:
        "The conversion path disappeared between preview and signing (liquidity moved). " +
        "Nothing was signed; your withdrawn funds remain in the source asset. Re-quote to see current routes.",
    };
  }
  if (quoteFingerprint(preview, bounds) === quoteFingerprint(fresh, bounds)) {
    return { status: "unchanged" };
  }
  const pathChanged =
    preview.path.map(assetKey).join(">") !== fresh.path.map(assetKey).join(">");
  return {
    status: "changed",
    reason: pathChanged
      ? "The best conversion path changed between preview and signing. Review the updated route and bounds, then sign again — you never sign a route different from the one previewed."
      : "The quoted amounts changed between preview and signing. Review the updated preview and bounds, then sign again.",
  };
}

// --- Failure wording --------------------------------------------------------

const FAILURE_GUIDANCE: Record<string, string> = {
  op_under_dest_min:
    "The market moved and the receipt would have fallen below your minimum (op_under_dest_min), so the ledger refused the conversion.",
  op_over_send_max:
    "The market moved and the spend would have exceeded your maximum (op_over_send_max), so the ledger refused the conversion.",
  op_no_trust:
    "The destination trustline is missing (op_no_trust). Add the trustline, then re-quote and retry.",
  op_src_no_trust:
    "The source trustline is missing (op_src_no_trust), so the account cannot hold the source asset.",
  op_line_full:
    "The destination trustline limit is too low for the receipt (op_line_full). Raise the limit, then re-quote and retry.",
  op_no_issuer:
    "An issuer on the path no longer exists (op_no_issuer), so the route cannot execute. Re-quote for a different path.",
  op_too_few_offers:
    "There were not enough offers left on the path to complete the conversion (op_too_few_offers). Re-quote, or convert a smaller amount.",
  op_cross_self:
    "The path would cross your own offers (op_cross_self). Cancel the conflicting offer or choose a different route.",
  op_underfunded:
    "The source balance could not cover the conversion (op_underfunded). Withdraw first, or convert a smaller amount.",
  tx_bad_seq:
    "The account sequence changed before submission (tx_bad_seq), usually because another transaction landed first. Re-quote and retry.",
  tx_insufficient_fee:
    "The network fee was too low for current conditions (tx_insufficient_fee). Retry; the fee is recalculated on each attempt.",
};

function extractResultCodes(error: unknown): string[] {
  const codes: string[] = [];
  const visit = (value: unknown, depth: number): void => {
    if (depth > 6 || value === null || typeof value !== "object") return;
    for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
      if (key === "result_codes" && entry !== null && typeof entry === "object") {
        const record = entry as Record<string, unknown>;
        if (typeof record.transaction === "string") codes.push(record.transaction);
        if (Array.isArray(record.operations)) {
          for (const op of record.operations) {
            if (typeof op === "string") codes.push(op);
          }
        }
      } else {
        visit(entry, depth + 1);
      }
    }
  };
  visit(error, 0);
  if (codes.length === 0) {
    const message = error instanceof Error ? error.message : String(error);
    for (const code of Object.keys(FAILURE_GUIDANCE)) {
      if (message.includes(code)) codes.push(code);
    }
  }
  return codes;
}

/**
 * Recipient-facing explanation of a failed conversion. Every variant ends
 * with the core guarantee: conversion is a separate atomic transaction, so
 * failure leaves the withdrawn funds untouched in the source asset — there
 * is no partial conversion to unwind.
 */
export function describePathPaymentFailure(error: unknown): string {
  if (error instanceof PathPaymentError) return error.message;
  const codes = extractResultCodes(error);
  const known = codes.find((code) => code in FAILURE_GUIDANCE);
  const detail = error instanceof Error ? error.message : String(error);
  const base =
    known !== undefined
      ? FAILURE_GUIDANCE[known]
      : `The conversion transaction failed${codes.length > 0 ? ` (${codes.join(", ")})` : ""}` +
        `${detail ? `: ${detail}` : ""}.`;
  return (
    `${base} Conversion is a separate transaction from your withdrawal and executes atomically, ` +
    "so nothing was partially converted: your withdrawn funds remain in the source asset and you can retry with a fresh quote."
  );
}
