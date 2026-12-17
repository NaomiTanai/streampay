# Path-Payment Claim Routing

> **Issue**: #799 — withdraw and convert via Stellar DEX paths.
> **Audience**: recipients, frontend engineers, integrators.
> **Related**: [Anchor off-ramp recipe](ANCHOR_OFFRAMP_RECIPE.md) (fiat exit),
> [Claim all](CLAIM_ALL.md), [Fee-aware claims](FEE_AWARE_CLAIMS.md).

## 1. What it is

After a recipient withdraws accrued funds from a stream, they may optionally
convert those funds into a different classic Stellar asset through the
Stellar DEX, using a **path payment** (`pathPaymentStrictSend` /
`pathPaymentStrictReceive` from `@stellar/stellar-sdk`). The conversion is:

- **Optional and recipient-chosen.** The recipient picks the destination
  asset, the mode, the amount and the slippage bound. Nothing converts by
  default, and no route is ever picked silently: the preview shows every hop
  before signing.
- **A separate, user-signed transaction.** Conversion is built and signed
  after (or alongside) the withdrawal, by the recipient's own wallet. It is
  never bundled into the withdrawal transaction.
- **Non-custodial end to end.** The StreamPay contracts never hold the
  conversion, never choose a path, and are not modified by this feature. The
  DEX order books / liquidity pools are the counterparty, settled atomically
  by the ledger.
- **Atomic with a safe failure mode.** A path payment either executes fully
  within the recipient's bound or fails entirely. Because the withdrawal has
  already landed, a failed conversion leg leaves the withdrawn funds exactly
  where they were — in the source asset, in the recipient's account. There
  is no partial conversion to unwind, and the recipient can retry with a
  fresh quote, a different bound, or not convert at all.

## 2. Flow

1. **Withdraw** as usual (`withdraw` / `withdraw_max`). Funds land in the
   recipient's account in the stream's asset.
2. **Choose a destination asset** in the "Convert withdrawn funds" panel on
   the stream page. Assets are identified by **code + issuer**; both are
   always displayed, in the form, in every hop, and in confirmations.
3. **Quote.** The frontend asks Horizon path-finding
   (`/paths/strict-send` or `/paths/strict-receive`) for routes and selects
   the best one for the recipient (maximum expected receipt for strict-send,
   minimum expected spend for strict-receive; ties break toward fewer hops).
   The preview shows:
   - every hop, source → intermediates → destination, each with its issuer;
   - the expected spend and expected receipt;
   - the estimated **price impact** (see §4);
   - trustline/balance checks for source, destination and intermediates
     (see §5);
   - the recipient's **bound** (see §3), prefilled from a slippage tolerance
     (default 1%) and freely editable.
4. **Sign.** Signing first re-fetches the quote. If the path or the amounts
   changed since the preview, signing stops and the updated preview is shown
   for a fresh decision — the recipient never signs a route different from
   the one on screen. Otherwise the transaction is built from exactly the
   previewed fields, signed in the wallet, and submitted to Horizon.

Editing any input invalidates the preview, for the same reason.

## 3. Modes and bounds

| Mode | Fixed side | Recipient's bound | Ledger behaviour outside the bound |
| --- | --- | --- | --- |
| Strict-send | Exact amount of source asset spent | **Minimum received** (`destMin`) | Operation fails with `op_under_dest_min` |
| Strict-receive | Exact amount of destination asset received | **Maximum sent** (`sendMax`) | Operation fails with `op_over_send_max` |

The bound is enforced by the ledger itself, not by the frontend. The
frontend additionally refuses to build a transaction whose bound the quote
cannot meet — an expected receipt below the recipient's minimum (or an
expected spend above their maximum) cannot be signed at all, rather than
being signed into a guaranteed on-chain failure. The default bound is the
quote adjusted by the slippage tolerance (floored for minimum-received,
ceiled for maximum-sent); the recipient can tighten or loosen it before
signing. Tolerance is capped at 50%, beyond which a bound stops being
protection.

Amounts are bigint stroops (7-decimal smallest units) throughout; no
floating-point number ever holds a money amount.

## 4. Price impact and liquidity

Horizon quotes an executable amount, not a spot price, so impact is
estimated against a **probe trade**: the same pair quoted at 1% of the size
(floored at 0.001 units). Impact is how much worse the full-size rate is
than the near-spot probe rate, computed by bigint cross-multiplication and
shown in the preview. If no probe quote is available, impact is shown as
unknown rather than guessed.

A quote whose estimated impact exceeds **10%** is treated as illiquid and
refused before any transaction is built, with a message explaining why and
suggesting a smaller amount. Likewise, when Horizon finds no path at all,
the panel fails with a clear "no conversion path" message and builds
nothing. Both cases leave the withdrawn funds untouched in the source asset.

This is a guardrail, not a price guarantee: between preview and inclusion,
other trades can move the books. The bound (§3) is the hard protection; the
impact estimate is there so a thin market is visible before signing.

## 5. Trustlines

Every asset the conversion touches is checked against the recipient's
account before signing:

- **Source**: the account must hold at least the amount that can be spent
  (the strict-send amount, or the strict-receive maximum).
- **Destination**: a trustline must exist (unless the destination is native
  XLM or the recipient is its issuer), be authorized by the issuer, and have
  a limit that can absorb the receipt on top of the current balance.
  A missing trustline blocks signing and offers a one-click `changeTrust`
  setup transaction the recipient signs themselves (it locks a 0.5 XLM base
  reserve while the trustline exists). An unauthorized trustline can only be
  fixed by the issuer — some regulated assets require KYC with the issuer
  first — and the panel says so.
- **Intermediates**: checked and listed for transparency, but no trustline
  or balance is required: intermediate hops are traded through offers/pools
  and are never credited to the account.

Trustlines are re-checked against live balances immediately before signing,
not just at quote time.

## 6. Asset identity and issuer spoofing

An asset code alone identifies nothing: anyone can issue an asset called
"USDC". This feature therefore treats **(code, issuer)** as the identity
everywhere:

- the form requires the issuer for every credit asset (an issuer-less code
  is an error, never a guess; only native XLM has no issuer);
- every hop, bound and confirmation displays code and full issuer;
- Horizon records whose endpoints do not exactly match the requested
  code + issuer are dropped during parsing, so a better-priced look-alike
  from a different issuer can never be substituted into a route;
- converting an asset into itself (same code *and* issuer) is refused as a
  no-op, while the same code from a different issuer is a legitimate,
  distinct conversion.

Recipients should still verify the issuer against the asset issuer's
published address (e.g. via their `stellar.toml`) before converting
meaningful amounts.

## 7. Which withdrawn funds can convert

Path payments move **classic** Stellar assets (native XLM or code + issuer).
Stream tokens are Soroban token contracts, so conversion applies when the
withdrawn balance is a classic asset in the recipient's account — native XLM
streams (prefilled in the panel) and Stellar Asset Contract (SAC) streams
whose underlying classic asset the recipient names by code + issuer. A pure
Soroban SEP-41 token with no classic asset behind it cannot be path-paid;
it must be sold or redeemed through whatever market exists for that token.
The panel never guesses an issuer from a token contract id.

## 8. Failure modes

All failures are explained in the panel in recipient terms, and all share
the same guarantee: **nothing partially converts; withdrawn funds remain in
the source asset.**

| Situation | What the recipient sees |
| --- | --- |
| No path / illiquid market | Clear refusal before signing; no transaction built |
| Path or amounts moved before signing | Fresh preview; sign again explicitly |
| Expected receipt below minimum | Signing disabled until the bound or amount changes |
| Missing/unauthorized/low-limit trustline | Setup guidance (and a `changeTrust` action when applicable) |
| `op_under_dest_min` / `op_over_send_max` | Market moved beyond the bound; retry with a fresh quote |
| `op_no_trust` / `op_line_full` | Trustline problem to fix, then re-quote |
| `op_too_few_offers` / `op_no_issuer` | Liquidity vanished mid-flight; re-quote or convert less |
| `tx_bad_seq` / `tx_insufficient_fee` | Retry; sequence and fee are refreshed per attempt |

## 9. Risks

- **Liquidity.** Thin books mean worse rates or no route at all, especially
  for large conversions relative to the market. The impact ceiling and the
  bound mitigate, but cannot create liquidity. Splitting a conversion over
  time is often better than one large trade.
- **Slippage.** The executed rate can differ from the preview within the
  bound. A tighter bound fails more often; a looser bound executes more
  often at worse prices. That trade-off is the recipient's to make, which
  is why the bound is explicit and editable.
- **Price movement / ordering.** Stellar has no public mempool in the EVM
  sense, but offers can be taken or repriced between preview and inclusion.
  The pre-signing re-quote and the ledger-enforced bound are the defences;
  there is no automated routing, MEV protection, or contract-side conversion
  in scope.
- **Issuer risk.** Converting into a credit asset means trusting its issuer
  to redeem it. The issuer is displayed everywhere precisely so this choice
  is informed.
- **Fees and reserves.** Conversion pays the classic network fee, and a new
  destination trustline locks a 0.5 XLM base reserve. For very small claims
  these can outweigh the benefit; see
  [Dust economics](DUST_ECONOMICS.md).

## 10. How this differs from the anchor off-ramp

Path-payment routing and the [SEP-24/SEP-6 anchor recipe](ANCHOR_OFFRAMP_RECIPE.md)
solve different problems and compose rather than compete:

| | Path-payment claim routing (this doc) | Anchor off-ramp (SEP-24/SEP-6) |
| --- | --- | --- |
| Destination | Another on-chain Stellar asset in the recipient's own account | Fiat in a bank account (ACH/SEPA/PIX/…) |
| Counterparty | DEX order books / liquidity pools, settled by the ledger | A regulated anchor with custody during settlement |
| KYC | None for the conversion itself (issuer authorization may still apply) | Anchor KYC/AML, jurisdiction and limit checks |
| Timing | One transaction, seconds | Interactive flow plus banking-rail settlement (hours–days) |
| Price | Market rate at execution, bounded by the recipient | Anchor quote/fees, FX spread |
| Failure | Atomic; funds stay in the source asset | Anchor can reject/delay; funds return per anchor policy |
| Typical use | "Pay me in EURC/XLM instead of USDC" | "Pay me in my bank account" |

A recipient might do both: convert USDC → EURC on the DEX, then off-ramp
EURC through a SEPA anchor — or skip conversion and off-ramp the streamed
asset directly. Neither flow touches the StreamPay contracts after
withdrawal.

## 11. Configuration and code map

- `NEXT_PUBLIC_HORIZON_URL` optionally overrides the Horizon endpoint;
  otherwise the SDF public Horizon for `NEXT_PUBLIC_NETWORK` is used
  (`https://horizon-testnet.stellar.org` / `https://horizon.stellar.org`).
- `frontend/lib/path-payment.ts` — pure quote/bounds/selection/impact/
  trustline/freshness logic and failure wording.
- `frontend/lib/tx-builder/path-payment.ts` — operation and transaction
  building in the existing tx-builder layer, plus payload read-back used to
  prove the signed payload matches the preview.
- `frontend/lib/horizon-paths.ts` — Horizon path-finding, account reads and
  submission (injectable server for fixture tests).
- `frontend/components/PathPaymentClaimPanel.tsx` — the recipient-facing
  panel on the stream page.
- Tests: `frontend/lib/path-payment.spec.ts`,
  `frontend/lib/tx-builder/path-payment.spec.ts` (payload + XDR snapshots),
  `frontend/lib/horizon-paths.spec.ts`,
  `frontend/components/PathPaymentClaimPanel.spec.tsx` — all on Horizon
  fixtures, no network.
