"use client";

/**
 * Optional path-payment claim routing (#799): after withdrawing, the
 * recipient may convert the funds into an asset they choose through the
 * Stellar DEX. This panel is the whole flow — pick destination asset
 * (code + issuer), get a Horizon path quote showing every hop, expected
 * amounts, price impact and trustline status, set a hard bound (minimum
 * received / maximum sent), then sign a standalone path-payment transaction.
 *
 * Safety properties, enforced with `lib/path-payment.ts`:
 * - the route is never picked silently: the preview shows all hops with
 *   issuers, and signing re-fetches the quote — any change forces a fresh
 *   preview instead of signing a different route;
 * - a bound the quote cannot meet (expected receipt below the recipient's
 *   minimum) disables signing;
 * - no path / illiquid market / missing trustline fails with a clear
 *   message and no transaction is built;
 * - conversion is separate from the withdrawal and atomic, so failure
 *   leaves the withdrawn funds in the source asset.
 */
import { useId, useMemo, useRef, useState } from "react";
import type { HorizonPathClient } from "@/lib/horizon-paths";
import {
  buildChangeTrustTransaction,
  buildPathPaymentTransaction,
} from "@/lib/tx-builder/path-payment";
import {
  PathPaymentError,
  assessQuoteFreshness,
  checkTrustlines,
  creditAsset,
  defaultBounds,
  describePathPaymentFailure,
  formatAssetRef,
  formatBps,
  formatStellarAmount,
  hopsOf,
  parseStellarAmount,
  parseToleranceBps,
  trustlineBlockers,
  validateBounds,
  type AssetRef,
  type ConversionRequest,
  type PathBounds,
  type PathPaymentMode,
  type PathQuote,
  type TrustlineCheck,
} from "@/lib/path-payment";

export interface PathPaymentClaimPanelProps {
  /** Recipient account: source, destination and signer of the conversion. */
  address: string;
  signTransaction: (txXdr: string) => Promise<string>;
  networkPassphrase: string;
  /** Prefill for the withdrawn asset (native XLM streams, or the token code). */
  sourceHint?: { code?: string; native?: boolean };
  /** Accrued/withdrawn amount offered as a one-click fill, in stroops. */
  suggestedAmountStroops?: bigint | null;
  /** Injectable for tests; defaults to a Horizon client for the network. */
  client?: HorizonPathClient;
}

interface QuotedConversion {
  request: ConversionRequest;
  quote: PathQuote;
}

export default function PathPaymentClaimPanel({
  address,
  signTransaction,
  networkPassphrase,
  sourceHint,
  suggestedAmountStroops,
  client: clientProp,
}: PathPaymentClaimPanelProps) {
  const idPrefix = useId();
  const [sourceNative, setSourceNative] = useState(Boolean(sourceHint?.native));
  const [sourceCode, setSourceCode] = useState(sourceHint?.code ?? "");
  const [sourceIssuer, setSourceIssuer] = useState("");
  const [destNative, setDestNative] = useState(false);
  const [destCode, setDestCode] = useState("");
  const [destIssuer, setDestIssuer] = useState("");
  const [mode, setMode] = useState<PathPaymentMode>("strict-send");
  const [amountText, setAmountText] = useState("");
  const [toleranceText, setToleranceText] = useState("1");
  const [boundText, setBoundText] = useState("");
  const [quoted, setQuoted] = useState<QuotedConversion | null>(null);
  const [checks, setChecks] = useState<TrustlineCheck[]>([]);
  const [notice, setNotice] = useState("");
  const [error, setError] = useState("");
  const [status, setStatus] = useState("");
  const [busy, setBusy] = useState(false);
  const clientRef = useRef<HorizonPathClient | null>(clientProp ?? null);

  // The source hint (native XLM / token code) may resolve after mount, when
  // stream asset metadata loads; apply it only while the fields are untouched
  // defaults so it never overwrites what the recipient typed.
  const [appliedHint, setAppliedHint] = useState(sourceHint);
  if (
    sourceHint?.native !== appliedHint?.native ||
    sourceHint?.code !== appliedHint?.code
  ) {
    setAppliedHint(sourceHint);
    if (sourceHint?.native) setSourceNative(true);
    else if (sourceHint?.code && sourceCode === "") setSourceCode(sourceHint.code);
  }

  async function resolveClient(): Promise<HorizonPathClient> {
    if (!clientRef.current) {
      const { createHorizonPathClient } = await import("@/lib/horizon-paths");
      clientRef.current = createHorizonPathClient();
    }
    return clientRef.current;
  }

  /** Any input edit invalidates the preview: what is signed must be on screen. */
  function invalidate() {
    setQuoted(null);
    setChecks([]);
    setNotice("");
  }

  function assetFrom(native: boolean, code: string, issuer: string): AssetRef {
    return native ? { kind: "native" } : creditAsset(code, issuer);
  }

  function currentRequest(): ConversionRequest {
    return {
      mode,
      sourceAsset: assetFrom(sourceNative, sourceCode, sourceIssuer),
      destAsset: assetFrom(destNative, destCode, destIssuer),
      amount: parseStellarAmount(
        amountText,
        mode === "strict-send" ? "Amount to convert" : "Amount to receive"
      ),
    };
  }

  function boundsFromText(quote: PathQuote): PathBounds {
    const bound = parseStellarAmount(
      boundText,
      quote.mode === "strict-send" ? "Minimum to receive" : "Maximum to spend"
    );
    return quote.mode === "strict-send" ? { destMin: bound } : { sendMax: bound };
  }

  const boundError = useMemo(() => {
    if (!quoted) return "";
    try {
      validateBounds(quoted.quote, boundsFromText(quoted.quote));
      return "";
    } catch (e) {
      return e instanceof Error ? e.message : String(e);
    }
    // boundsFromText reads boundText; quoted/boundText are the real inputs.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [quoted, boundText]);

  const blockers = trustlineBlockers(checks);
  const missingDestTrustline = checks.some(
    (check) => check.role === "destination" && check.status === "missing"
  );

  async function refreshChecks(
    client: HorizonPathClient,
    quote: PathQuote,
    bounds: PathBounds
  ): Promise<TrustlineCheck[]> {
    const account = await client.loadAccountState(address);
    const next = checkTrustlines({
      account: address,
      balances: account.balances,
      quote,
      bounds,
    });
    setChecks(next);
    return next;
  }

  async function findPath() {
    setError("");
    setStatus("");
    setNotice("");
    setBusy(true);
    try {
      const request = currentRequest();
      const client = await resolveClient();
      const quote = await client.fetchQuote(request);
      const bounds = defaultBounds(quote, parseToleranceBps(toleranceText));
      setQuoted({ request, quote });
      setBoundText(
        formatStellarAmount(
          quote.mode === "strict-send" ? bounds.destMin! : bounds.sendMax!
        )
      );
      await refreshChecks(client, quote, bounds);
    } catch (e) {
      // No path / illiquid / invalid input: clear message, nothing built.
      setQuoted(null);
      setChecks([]);
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }

  async function signConversion() {
    if (!quoted) return;
    setError("");
    setStatus("");
    setBusy(true);
    try {
      const bounds = boundsFromText(quoted.quote);
      validateBounds(quoted.quote, bounds); // below-minimum can never be signed
      if (blockers.length > 0) {
        throw new PathPaymentError(
          "missing-trustline",
          `Resolve the trustline/balance checks first: ${blockers[0].guidance}`
        );
      }
      const client = await resolveClient();
      // Re-quote immediately before signing: a changed path or moved amounts
      // require a fresh preview, never a silent substitution.
      const fresh = await client.fetchQuoteOrNull(quoted.request);
      const freshness = assessQuoteFreshness(quoted.quote, bounds, fresh);
      if (freshness.status === "changed") {
        if (fresh) {
          const freshBounds = defaultBounds(fresh, parseToleranceBps(toleranceText));
          setQuoted({ request: quoted.request, quote: fresh });
          setBoundText(
            formatStellarAmount(
              fresh.mode === "strict-send" ? freshBounds.destMin! : freshBounds.sendMax!
            )
          );
          await refreshChecks(client, fresh, freshBounds);
        } else {
          setQuoted(null);
          setChecks([]);
        }
        setNotice(freshness.reason);
        return;
      }

      const account = await client.loadAccountState(address);
      const liveChecks = checkTrustlines({
        account: address,
        balances: account.balances,
        quote: quoted.quote,
        bounds,
      });
      setChecks(liveChecks);
      const liveBlockers = trustlineBlockers(liveChecks);
      if (liveBlockers.length > 0) {
        throw new PathPaymentError("missing-trustline", liveBlockers[0].guidance);
      }

      const tx = buildPathPaymentTransaction({
        quote: quoted.quote,
        bounds,
        destination: address,
        account: { source: address, sequence: account.sequence },
        networkPassphrase,
      });
      const signedXdr = await signTransaction(tx.toXDR());
      const hash = await client.submitSignedTransaction(signedXdr, networkPassphrase);
      setStatus(
        `Converted ${formatStellarAmount(quoted.quote.sourceAmount)} ` +
          `${formatAssetRef(quoted.quote.sourceAsset)} into ` +
          `${formatAssetRef(quoted.quote.destAsset)}. Transaction ${hash}.`
      );
      setQuoted(null);
      setChecks([]);
    } catch (e) {
      setError(describePathPaymentFailure(e));
    } finally {
      setBusy(false);
    }
  }

  async function addTrustline() {
    if (!quoted || quoted.quote.destAsset.kind !== "credit") return;
    setError("");
    setStatus("");
    setBusy(true);
    try {
      const client = await resolveClient();
      const account = await client.loadAccountState(address);
      const tx = buildChangeTrustTransaction({
        asset: quoted.quote.destAsset,
        account: { source: address, sequence: account.sequence },
        networkPassphrase,
      });
      const signedXdr = await signTransaction(tx.toXDR());
      const hash = await client.submitSignedTransaction(signedXdr, networkPassphrase);
      setStatus(
        `Trustline added for ${formatAssetRef(quoted.quote.destAsset)}. Transaction ${hash}.`
      );
      await refreshChecks(client, quoted.quote, boundsFromText(quoted.quote));
    } catch (e) {
      setError(describePathPaymentFailure(e));
    } finally {
      setBusy(false);
    }
  }

  const quote = quoted?.quote ?? null;

  return (
    <section className="card" aria-labelledby={`${idPrefix}-heading`}>
      <h2 id={`${idPrefix}-heading`}>Convert withdrawn funds (optional)</h2>
      <p className="muted">
        Route withdrawn funds through the Stellar DEX into an asset you choose,
        with a separate transaction you sign yourself. The StreamPay contracts
        never custody the conversion or pick the path. If conversion fails,
        your funds stay in the source asset — nothing is partially converted.
        Assets are identified by code <em>and</em> issuer; check both, because
        anyone can issue a look-alike code.
      </p>

      {status && (
        <p className="ok" role="status">
          {status}
        </p>
      )}
      {notice && (
        <p className="warn" role="status">
          {notice}
        </p>
      )}
      {error && (
        <p className="err" role="alert">
          {error}
        </p>
      )}

      <fieldset>
        <legend>Source asset (what you withdrew)</legend>
        <label>
          <input
            type="checkbox"
            checked={sourceNative}
            onChange={(event) => {
              setSourceNative(event.target.checked);
              invalidate();
            }}
          />{" "}
          Native XLM
        </label>
        {!sourceNative && (
          <div className="row">
            <label>
              Code{" "}
              <input
                aria-label="Source asset code"
                value={sourceCode}
                onChange={(event) => {
                  setSourceCode(event.target.value);
                  invalidate();
                }}
                placeholder="USDC"
              />
            </label>
            <label>
              Issuer{" "}
              <input
                aria-label="Source asset issuer"
                className="mono"
                value={sourceIssuer}
                onChange={(event) => {
                  setSourceIssuer(event.target.value);
                  invalidate();
                }}
                placeholder="G…"
              />
            </label>
          </div>
        )}
      </fieldset>

      <fieldset>
        <legend>Destination asset (what you want to hold)</legend>
        <label>
          <input
            type="checkbox"
            checked={destNative}
            onChange={(event) => {
              setDestNative(event.target.checked);
              invalidate();
            }}
          />{" "}
          Native XLM
        </label>
        {!destNative && (
          <div className="row">
            <label>
              Code{" "}
              <input
                aria-label="Destination asset code"
                value={destCode}
                onChange={(event) => {
                  setDestCode(event.target.value);
                  invalidate();
                }}
                placeholder="EURC"
              />
            </label>
            <label>
              Issuer{" "}
              <input
                aria-label="Destination asset issuer"
                className="mono"
                value={destIssuer}
                onChange={(event) => {
                  setDestIssuer(event.target.value);
                  invalidate();
                }}
                placeholder="G…"
              />
            </label>
          </div>
        )}
      </fieldset>

      <fieldset>
        <legend>Conversion mode</legend>
        <label>
          <input
            type="radio"
            name={`${idPrefix}-mode`}
            checked={mode === "strict-send"}
            onChange={() => {
              setMode("strict-send");
              invalidate();
            }}
          />{" "}
          Strict-send: spend an exact amount, receive at least a minimum
        </label>
        <label>
          <input
            type="radio"
            name={`${idPrefix}-mode`}
            checked={mode === "strict-receive"}
            onChange={() => {
              setMode("strict-receive");
              invalidate();
            }}
          />{" "}
          Strict-receive: receive an exact amount, spend at most a maximum
        </label>
      </fieldset>

      <div className="row">
        <label>
          {mode === "strict-send" ? "Amount to convert" : "Amount to receive"}{" "}
          <input
            aria-label="Conversion amount"
            inputMode="decimal"
            value={amountText}
            onChange={(event) => {
              setAmountText(event.target.value);
              invalidate();
            }}
            placeholder="10"
          />
        </label>
        {suggestedAmountStroops !== null &&
          suggestedAmountStroops !== undefined &&
          suggestedAmountStroops > 0n && (
            <button
              type="button"
              onClick={() => {
                setAmountText(formatStellarAmount(suggestedAmountStroops));
                invalidate();
              }}
            >
              Use available ({formatStellarAmount(suggestedAmountStroops)})
            </button>
          )}
        <label>
          Slippage tolerance %{" "}
          <input
            aria-label="Slippage tolerance percent"
            inputMode="decimal"
            value={toleranceText}
            onChange={(event) => {
              setToleranceText(event.target.value);
              if (quoted) {
                try {
                  const bounds = defaultBounds(
                    quoted.quote,
                    parseToleranceBps(event.target.value)
                  );
                  setBoundText(
                    formatStellarAmount(
                      quoted.quote.mode === "strict-send"
                        ? bounds.destMin!
                        : bounds.sendMax!
                    )
                  );
                } catch {
                  // Invalid tolerance text: bound stays editable by hand.
                }
              }
            }}
          />
        </label>
        <button type="button" disabled={busy} onClick={() => void findPath()}>
          Find conversion path
        </button>
      </div>

      {quote && (
        <div aria-label="Conversion preview">
          <h3>Preview — review before signing</h3>
          <ol aria-label="Conversion hops">
            {hopsOf(quote).map((hop, index) => (
              <li key={`${index}-${formatAssetRef(hop)}`} className="mono">
                {formatAssetRef(hop)}
              </li>
            ))}
          </ol>
          <p>
            Spend{" "}
            <strong>
              {formatStellarAmount(quote.sourceAmount)} {formatAssetRef(quote.sourceAsset)}
            </strong>{" "}
            → expected to receive{" "}
            <strong>
              {formatStellarAmount(quote.destAmount)} {formatAssetRef(quote.destAsset)}
            </strong>
            .
          </p>
          <p>
            Estimated price impact:{" "}
            {quote.priceImpactBps === null
              ? "unknown (no probe quote available)"
              : formatBps(quote.priceImpactBps)}
          </p>
          <label>
            {quote.mode === "strict-send"
              ? `Minimum to receive (${formatAssetRef(quote.destAsset)})`
              : `Maximum to spend (${formatAssetRef(quote.sourceAsset)})`}{" "}
            <input
              aria-label="Conversion bound"
              inputMode="decimal"
              value={boundText}
              onChange={(event) => setBoundText(event.target.value)}
            />
          </label>
          {boundError && (
            <p className="err" role="alert">
              {boundError}
            </p>
          )}
          <ul aria-label="Trustline checks">
            {checks.map((check) => (
              <li key={`${check.role}-${formatAssetRef(check.asset)}`}>
                <span className="mono">{formatAssetRef(check.asset)}</span> ({check.role}
                ): {check.status}. {check.guidance}
              </li>
            ))}
          </ul>
          {missingDestTrustline && (
            <button type="button" disabled={busy} onClick={() => void addTrustline()}>
              Add destination trustline
            </button>
          )}{" "}
          <button
            type="button"
            disabled={busy || boundError !== "" || blockers.length > 0}
            onClick={() => void signConversion()}
          >
            Sign conversion
          </button>
          <p className="muted">
            Signing re-checks the path first; if it changed, you will see a new
            preview instead of signing a different route. The bound above is
            enforced by the ledger: outside it, the conversion fails and your
            funds remain in the source asset.
          </p>
        </div>
      )}
    </section>
  );
}
