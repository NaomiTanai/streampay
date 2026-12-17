# Client-Side Idempotency Keys (Issue #821)

Write paths in the Rust and Python SDKs and in `streampay-cli` carry
client-generated idempotency keys, extending the TypeScript SDK's submit-retry
pipeline (#497). This document states precisely what that does and does not
guarantee.

## Read this first: there is no on-chain idempotency registry

The StreamPay contract does not know about these keys. Nothing on-chain
deduplicates a `create_stream` or `withdraw` by a client key, and no core
contract change is part of this feature. If two *different* signed envelopes
for the same logical operation are submitted (different sequence numbers),
both can land and the operation happens twice. The entire guarantee is
client-side, built from two properties:

1. **A signed Stellar envelope can be included at most once.** Its hash and
   source sequence number are consumed on inclusion; resending the
   byte-identical envelope is a duplicate (`DUPLICATE`), never a second
   application.
2. **The client journals the signed envelope before sending it.** A timeout,
   crash or process restart therefore resumes by resending/polling that exact
   envelope instead of rebuilding a new transaction — rebuilding is the only
   way a retry can duplicate, and the journal makes it unnecessary.

So: a timed-out `create_stream`/`withdraw` retried with the same key through
the same journal never duplicates. A retry that bypasses the journal (new
key, lost journal, a second client with its own journal submitting a fresh
envelope) is a new operation as far as anyone can tell.

## Semantics (all three surfaces)

- **Key**: caller-supplied or auto-generated (`sp-<32 hex>`). 1–128 chars of
  `[A-Za-z0-9._:-]`, starting alphanumeric. Auto-generated keys are reported
  back (Python `client.last_write_idempotency_key` / `error.idempotency_key`,
  Rust `WriteOutcome.key`, CLI `--json` `idempotency.key`) so the caller can
  persist and reuse them.
- **Scope**: keys are scoped to `(network passphrase, contract, source
  account)`, never global. The same key under a different account or contract
  is a different operation and does not collide.
- **Same key + same parameters** replays the recorded outcome (result or
  recorded terminal failure) without resubmitting; if the original attempt is
  still unconfirmed, it resumes the journaled envelope.
- **Same key + different parameters** is a typed conflict
  (`idempotency.conflict`, category `state_conflict`, never retryable; CLI
  exit code 5). Parameters are fingerprinted (SHA-256 over the canonical
  method + arguments); derived values that change per invocation (CLI create
  start/end times, the discovered claim-all set) are excluded — the journaled
  envelope is what a resume resends.
- **Retries**: only taxonomy-retryable failures (transport / rate-limit,
  `TRY_AGAIN_LATER`) are retried internally, with bounded exponential backoff
  and full jitter (default 3 attempts, 250 ms base, 5 s cap). Contract,
  validation and auth errors surface on the first attempt. A confirmation
  timeout is outcome-unknown, not retryable-as-new: the journal keeps the
  envelope + hash and a same-key retry resumes it.
- **Dedupe window**: records expire 24 h after creation by default
  (configurable in the SDKs). Expiry never silently resurrects a key: reuse
  after the window raises a typed `idempotency.key_expired` error, because
  the recorded outcome is no longer authoritative and proceeding could
  duplicate a write that landed. Reconcile the original operation first
  (transaction hash / stream state), then use a new key — or explicitly opt
  in (`allow_expired_idempotency_key=True` in Python, `allow_expired_key` in
  Rust, `--idempotency-allow-expired` in the CLI) if you have verified it
  never landed.

## Record lifecycle and crash recovery

```
reserved ──▶ prepared ──▶ submitted ──▶ succeeded
   │            │             │
   │            │             └──▶ failed (on-chain failure)
   │            └── send unanswered / crash: resume identical envelope
   └── crash before signing: nothing was sent; same key rebuilds safely
```

- `reserved`: key claimed before building/signing. A crash here provably sent
  nothing (sends only happen after the `prepared` journal write), so the same
  key may rebuild.
- `prepared`: signed envelope journaled durably (atomic replace + fsync)
  **before** the first send. A crash between submit and recording the outcome
  lands here; recovery resends the identical envelope, which the network
  dedupes if the first send landed.
- `submitted`: RPC accepted (or already knew) the envelope; hash journaled.
  Recovery polls/resends the same envelope.
- `succeeded` / `failed`: terminal recorded outcome, replayed verbatim.

One unavoidable window remains: a crash *before* the first journal write
(e.g. the caller generated a key but never persisted it, and the process died
before the SDK claimed it) cannot be recovered by the SDK. Integrators who
need that window closed must persist the key alongside their own business
record **before** the first attempt and supply it explicitly — the standard
payment-API contract.

## What integrators must persist

| Surface | Default journal | Survives restart? | To make it durable |
| --- | --- | --- | --- |
| Python | in-memory | No | Pass `FileIdempotencyStore(path)` (or your own `IdempotencyStore`) as `idempotency_store=` |
| Rust | caller-chosen store | Depends | `FileIdempotencyStore` or your own `IdempotencyStore`; the crate still never signs/submits — your `WriteTransport` does, journaling via `WriteAttempt::record_prepared` before sending |
| CLI | `$XDG_STATE_HOME/streampay/idempotency.json` (`--idempotency-journal`, `$STREAMPAY_IDEMPOTENCY_JOURNAL`) | Yes | Keep the journal file; reuse `--idempotency-key` on reruns |

Also persist the key itself with your business record before the first
attempt (see above), and keep journal and key for at least the dedupe window.

## CLI specifics

- `--idempotency-key <key>` on `create|withdraw|cancel|top-up|claim-all`;
  auto-generated when absent. `--json` output reports
  `idempotency: {key, outcome, journal}` with outcome one of `submitted`,
  `resumed`, `replayed`, `simulated`, `prepared`, `nothing-to-claim`
  (schema: `tools/streampay-cli/json-schema-v1.json`). Errors from a write
  command carry the key with `outcome: "unknown"`.
- `--dry-run` and ledger prepare (`--signer ledger` without `--signed-xdr`)
  report the key but do **not** journal it — nothing was submitted, so the
  key is not burned. Pass the same key on the eventual submitting invocation
  (including the `--signed-xdr` submission) to get journal protection.
- `claim-all` journals every batch's signed envelope under the one key;
  a rerun resumes unfinished batches and skips succeeded ones instead of
  rediscovering the claim set.
- Journal permissions are `0600` in a `0700` directory. The journal holds
  signed envelopes, hashes and outcomes — never signing secrets; anything
  secret-shaped is redacted before writing as defence in depth. Treat it as
  sensitive anyway: a signed envelope is submittable by whoever holds it
  until its sequence is consumed.
- The offline `batch` manifest command keeps its own checkpoint mechanism
  and is not covered by this journal.

## Non-goals

- On-chain idempotency registry (contract change) — explicitly out of scope.
- TypeScript SDK rewrite — it already has the #497 submit-retry pipeline;
  these surfaces mirror its semantics.
- Custodial key management — signing stays with the caller's signer.

## Tests

Timeout-after-submit and journal-recovery fixtures (a fake network that
applies each envelope at most once) cover all three surfaces:
`sdks/python/tests/test_idempotency.py`, `sdks/rust/tests/idempotency.rs`,
`tools/streampay-cli/test/idempotency.test.ts`.
