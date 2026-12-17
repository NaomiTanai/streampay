/**
 * Horizon access for path-payment claim routing (#799): path-finding quotes,
 * account balances/trustlines, and submission of the recipient-signed
 * conversion transaction.
 *
 * Horizon is the path-finding source (its `/paths/strict-send` and
 * `/paths/strict-receive` endpoints search the DEX order books and liquidity
 * pools). This module only fetches and parses — selection, bounds, impact
 * and trustline rules live in `lib/path-payment.ts`, and operation building
 * in `lib/tx-builder/path-payment.ts`. The server is injectable so tests run
 * on Horizon fixtures without network access.
 */
import { Horizon, TransactionBuilder, type Transaction } from "@stellar/stellar-sdk";
import {
  PathPaymentError,
  assessLiquidity,
  parseHorizonBalances,
  parseHorizonPathRecords,
  priceImpactBps,
  probeAmount,
  requireBestPath,
  selectBestPath,
  stellarAmountToHorizon,
  validateConversionRequest,
  type AccountBalance,
  type ConversionRequest,
  type HorizonPathRecord,
  type PathQuote,
} from "./path-payment";
import { toSdkAsset } from "./tx-builder/path-payment";

/**
 * Horizon endpoint: `NEXT_PUBLIC_HORIZON_URL` when set, otherwise the SDF
 * public Horizon for the configured network (mirrors `NEXT_PUBLIC_NETWORK`
 * handling in `lib/stellar.ts`).
 */
export function horizonUrl(): string {
  if (process.env.NEXT_PUBLIC_HORIZON_URL) return process.env.NEXT_PUBLIC_HORIZON_URL;
  return process.env.NEXT_PUBLIC_NETWORK === "PUBLIC"
    ? "https://horizon.stellar.org"
    : "https://horizon-testnet.stellar.org";
}

/** The slice of `Horizon.Server` this feature uses; fixtures implement it in tests. */
export interface HorizonPathServer {
  strictSendPaths(
    sourceAsset: ReturnType<typeof toSdkAsset>,
    sourceAmount: string,
    destinationAssets: Array<ReturnType<typeof toSdkAsset>>
  ): { call(): Promise<{ records: HorizonPathRecord[] }> };
  strictReceivePaths(
    sourceAssets: Array<ReturnType<typeof toSdkAsset>>,
    destAsset: ReturnType<typeof toSdkAsset>,
    destAmount: string
  ): { call(): Promise<{ records: HorizonPathRecord[] }> };
  loadAccount(address: string): Promise<{ sequence: string; balances?: unknown }>;
  submitTransaction(tx: Transaction): Promise<{ hash: string }>;
}

export interface HorizonPathClient {
  /**
   * Best executable quote for the request, with estimated price impact.
   * Throws `PathPaymentError` (`no-path` / `illiquid`) when there is nothing
   * safe to sign — callers must not build a transaction in that case.
   */
  fetchQuote(
    request: ConversionRequest,
    options?: { maxPriceImpactBps?: number }
  ): Promise<PathQuote>;
  /** Like {@link fetchQuote}, but a vanished path is `null` (freshness checks). */
  fetchQuoteOrNull(request: ConversionRequest): Promise<PathQuote | null>;
  /** Sequence + parsed balances for trustline checks and tx building. */
  loadAccountState(
    address: string
  ): Promise<{ sequence: string; balances: AccountBalance[] }>;
  /** Submits a wallet-signed transaction XDR; resolves with the tx hash. */
  submitSignedTransaction(signedXdr: string, networkPassphrase: string): Promise<string>;
}

export function createHorizonPathClient(
  server: HorizonPathServer = new Horizon.Server(horizonUrl()) as unknown as HorizonPathServer
): HorizonPathClient {
  async function fetchRecords(request: ConversionRequest): Promise<HorizonPathRecord[]> {
    const amount = stellarAmountToHorizon(request.amount);
    const page =
      request.mode === "strict-send"
        ? await server
            .strictSendPaths(toSdkAsset(request.sourceAsset), amount, [
              toSdkAsset(request.destAsset),
            ])
            .call()
        : await server
            .strictReceivePaths(
              [toSdkAsset(request.sourceAsset)],
              toSdkAsset(request.destAsset),
              amount
            )
            .call();
    return page.records ?? [];
  }

  async function fetchQuote(
    request: ConversionRequest,
    options: { maxPriceImpactBps?: number } = {}
  ): Promise<PathQuote> {
    validateConversionRequest(request);
    const quotes = parseHorizonPathRecords(await fetchRecords(request), request);
    const best = requireBestPath(quotes, request);

    // Price impact versus a small probe trade on the same pair. A failed or
    // missing probe leaves impact unknown (shown as such) rather than
    // blocking an otherwise valid quote.
    let impact: number | null = null;
    const probe = probeAmount(request.amount);
    if (probe < request.amount) {
      try {
        const probeRequest = { ...request, amount: probe };
        const probeQuotes = parseHorizonPathRecords(
          await fetchRecords(probeRequest),
          probeRequest
        );
        impact = priceImpactBps(best, selectBestPath(probeQuotes, request.mode));
      } catch {
        impact = null;
      }
    }

    const quote = { ...best, priceImpactBps: impact };
    assessLiquidity(quote, options.maxPriceImpactBps);
    return quote;
  }

  return {
    fetchQuote,
    async fetchQuoteOrNull(request) {
      try {
        return await fetchQuote(request);
      } catch (error) {
        if (error instanceof PathPaymentError && error.code === "no-path") return null;
        throw error;
      }
    },
    async loadAccountState(address) {
      const account = await server.loadAccount(address);
      return {
        sequence: account.sequence,
        balances: parseHorizonBalances(account),
      };
    },
    async submitSignedTransaction(signedXdr, networkPassphrase) {
      const tx = TransactionBuilder.fromXDR(signedXdr, networkPassphrase) as Transaction;
      const result = await server.submitTransaction(tx);
      return result.hash;
    },
  };
}
