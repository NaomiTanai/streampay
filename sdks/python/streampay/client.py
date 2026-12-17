"""Synchronous StreamPay client.

Reads simulate a contract call and decode the returned value. Writes follow
build → simulate → sign (caller-supplied signer) → submit → poll, then return
the typed result. A signer is anything with ``public_key()`` and
``sign(envelope_xdr, network_passphrase) -> signed_envelope_xdr``; this SDK
never touches secret keys itself.

No third-party dependency is required. Use
``streampay.client.signer_from_stellar_sdk`` if you already depend on
``stellar-sdk`` for signing.
"""
from __future__ import annotations

import base64
import json
import random
import time
import urllib.error
import urllib.request
from typing import Any, Callable, Protocol

from ._generated import (
    MAX_PAGE_SIZE,
    METHODS,
    AdminReadOnlyMethods,
    CancelStreamArgs,
    CreateStreamArgs,
    ReadOnlyMethods,
    RecipientStreamsArgs,
    SenderStreamsArgs,
    Stream,
    TopUpArgs,
    WithdrawArgs,
    WithdrawMaxArgs,
    decode_cancel_stream_result,
    decode_create_stream_result,
    decode_recipient_streams_result,
    decode_sender_streams_result,
    decode_top_up_result,
    decode_withdraw_max_result,
    decode_withdraw_result,
)
from .errors import FailureKind, StreamPayError, is_retryable_error
from .idempotency import (
    DEFAULT_DEDUPE_WINDOW_SECONDS,
    IdempotencyConflict,
    IdempotencyKeyExpired,
    IdempotencyRecord,
    IdempotencyStore,
    InMemoryIdempotencyStore,
    generate_idempotency_key,
    idempotency_scope,
    params_fingerprint,
    validate_idempotency_key,
)
from .pagination import collect_pages
from .xdr import (
    Reader,
    ScVal,
    XdrError,
    address_to_scval,
    build_invoke_envelope,
    encode_scval,
    read_scval_b64,
    u64_to_scval,
)

TESTNET_PASSPHRASE = "Test SDF Network ; September 2015"
PUBLIC_PASSPHRASE = "Public Global Stellar Network ; September 2015"
TESTNET_RPC_URL = "https://soroban-testnet.stellar.org"

# ed25519 all-zero account: a syntactically valid simulation source.
_DUMMY_SOURCE = "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF"


class Signer(Protocol):
    def public_key(self) -> str: ...

    def sign(self, envelope_xdr: str, network_passphrase: str) -> str: ...


def signer_from_stellar_sdk(keypair: Any) -> Signer:
    """Wraps a ``stellar_sdk.Keypair`` as a signer.

    Requires the optional ``stellar-sdk`` dependency.
    """
    try:
        from stellar_sdk import TransactionBuilder
    except ImportError as error:  # pragma: no cover - optional path
        raise StreamPayError(
            "signer_from_stellar_sdk requires `pip install streampay-sdk[signer]`",
            FailureKind.TRANSPORT,
        ) from error

    class _KeypairSigner:
        def public_key(self) -> str:
            return keypair.public_key

        def sign(self, envelope_xdr: str, network_passphrase: str) -> str:
            tx = TransactionBuilder.from_xdr(envelope_xdr, network_passphrase)
            tx.sign(keypair)
            return tx.to_xdr()

    return _KeypairSigner()


class Client(ReadOnlyMethods):
    def __init__(
        self,
        contract_id: str,
        *,
        admin_contract_id: str | None = None,
        rpc_url: str = TESTNET_RPC_URL,
        network_passphrase: str = TESTNET_PASSPHRASE,
        signer: Any | None = None,
        timeout: float = 30.0,
        poll_interval: float = 1.0,
        poll_timeout: float = 60.0,
        idempotency_store: IdempotencyStore | None = None,
        dedupe_window_seconds: float = DEFAULT_DEDUPE_WINDOW_SECONDS,
        retry_max_attempts: int = 3,
        retry_initial_backoff_seconds: float = 0.25,
        retry_max_backoff_seconds: float = 5.0,
        sleep: Callable[[float], None] = time.sleep,
        random_fn: Callable[[], float] = random.random,
        now_fn: Callable[[], float] = time.time,
    ) -> None:
        if not contract_id:
            raise ValueError("contract_id is required")
        self.contract_id = contract_id
        self.admin_contract_id = admin_contract_id
        self.rpc_url = rpc_url
        self.network_passphrase = network_passphrase
        self.signer = signer
        self.timeout = timeout
        self.poll_interval = poll_interval
        self.poll_timeout = poll_timeout
        if retry_max_attempts < 1:
            raise ValueError("retry_max_attempts must be >= 1")
        if dedupe_window_seconds <= 0:
            raise ValueError("dedupe_window_seconds must be > 0")
        #: Journal for write idempotency keys. The default is process-local;
        #: pass ``FileIdempotencyStore`` (or your own durable store) so a
        #: timed-out write can resume after a restart without duplicating.
        self.idempotency_store: IdempotencyStore = (
            idempotency_store if idempotency_store is not None
            else InMemoryIdempotencyStore()
        )
        self.dedupe_window_seconds = dedupe_window_seconds
        self.retry_max_attempts = retry_max_attempts
        self.retry_initial_backoff_seconds = retry_initial_backoff_seconds
        self.retry_max_backoff_seconds = retry_max_backoff_seconds
        self._sleep = sleep
        self._random_fn = random_fn
        self._now_fn = now_fn
        #: Key used by the most recent write (auto-generated when the caller
        #: did not supply one), so it can be persisted/reused for a retry.
        self.last_write_idempotency_key: str | None = None
        self._request_id = 0
        self._admin: _AdminClient | None = None

    @property
    def admin(self) -> "_AdminClient":
        """Typed admin-contract reads, bound to ``admin_contract_id``.

        Raises unless the client was constructed with ``admin_contract_id``:
        an admin read against the core contract id would silently target the
        wrong contract.
        """
        if self.admin_contract_id is None:
            raise StreamPayError(
                "admin_contract_id is required for admin methods",
                FailureKind.TRANSPORT,
            )
        if self._admin is None:
            self._admin = _AdminClient(self, self.admin_contract_id)
        return self._admin

    # ------------------------------------------------------------------ RPC
    def _rpc(self, method: str, params: dict[str, Any]) -> Any:
        self._request_id += 1
        body = json.dumps(
            {"jsonrpc": "2.0", "id": self._request_id, "method": method, "params": params}
        ).encode("utf-8")
        request = urllib.request.Request(
            self.rpc_url,
            body,
            {"Content-Type": "application/json", "Accept": "application/json"},
        )
        try:
            with urllib.request.urlopen(request, timeout=self.timeout) as response:
                payload = json.loads(response.read().decode("utf-8"))
        except urllib.error.HTTPError as error:
            # Classify by status per the shared taxonomy: 408/429/5xx are
            # transient, other 4xx will not succeed unchanged.
            if error.code == 429:
                synthetic = "transport.rate_limited"
            elif error.code == 408:
                synthetic = "transport.timeout"
            elif error.code in (500, 502, 503, 504):
                synthetic = "transport.network"
            else:
                synthetic = "unknown"
            raise StreamPayError(
                f"transport failed: HTTP {error.code} {error.reason}",
                FailureKind.TRANSPORT,
                rpc_message=str(error),
                synthetic=synthetic,
            ) from error
        except (urllib.error.URLError, TimeoutError, ValueError) as error:
            raise StreamPayError.from_rpc(FailureKind.TRANSPORT, str(error)) from error
        if "error" in payload:
            raise StreamPayError.from_rpc(
                FailureKind.TRANSPORT, json.dumps(payload["error"])
            )
        if "result" not in payload:
            raise StreamPayError.from_rpc(
                FailureKind.TRANSPORT, f"malformed RPC response: {payload}"
            )
        return payload["result"]

    def _simulate(self, envelope_xdr: str) -> ScVal:
        result = self._rpc("simulateTransaction", {"transaction": envelope_xdr})
        error = result.get("error")
        if error is not None:
            message = error if isinstance(error, str) else json.dumps(error)
            raise StreamPayError.from_rpc(
                FailureKind.SIMULATION, message, envelope_xdr
            )
        entries = result.get("results") or []
        if not entries or "xdr" not in entries[0]:
            raise StreamPayError(
                "simulation returned no value",
                FailureKind.SIMULATION,
                transaction_xdr=envelope_xdr,
            )
        try:
            return read_scval_b64(entries[0]["xdr"])
        except XdrError as error:  # pragma: no cover - defensive
            raise StreamPayError.decode(str(error)) from error

    def _account_sequence(self, public_key: str) -> int:
        result = self._rpc("getAccount", {"address": public_key})
        raw = result.get("sequence") or result.get("seqNum") or "0"
        try:
            return int(raw)
        except (TypeError, ValueError) as error:
            raise StreamPayError.from_rpc(
                FailureKind.TRANSPORT, f"invalid account sequence {raw!r}"
            ) from error

    # ------------------------------------------------------------- plumbing
    def _read(self, method: str, args: list[ScVal], decode: Callable[[Any], Any]) -> Any:
        return self._read_from(self.contract_id, method, args, decode)

    def _read_from(
        self,
        contract_id: str,
        method: str,
        args: list[ScVal],
        decode: Callable[[Any], Any],
    ) -> Any:
        envelope = build_invoke_envelope(
            source=_DUMMY_SOURCE,
            contract=contract_id,
            function=method,
            args=args,
            fee=100,
            sequence=0,
        )
        value = self._simulate(envelope)
        try:
            return decode(value)
        except (XdrError, KeyError, ValueError) as error:
            raise StreamPayError.decode(str(error)) from error

    def _backoff(self, attempt: int) -> None:
        """Bounded exponential backoff with full jitter (attempt is 1-based)."""
        ceiling = min(
            self.retry_max_backoff_seconds,
            self.retry_initial_backoff_seconds * (2 ** (attempt - 1)),
        )
        self._sleep(ceiling * self._random_fn())

    def _touch(self, record: IdempotencyRecord) -> None:
        record.updated_at = self._now_fn()
        self.idempotency_store.put(record)

    def _write(
        self,
        method: str,
        args: list[ScVal],
        decode: Callable[[Any], Any],
        *,
        idempotency_key: str | None = None,
        allow_expired_idempotency_key: bool = False,
    ) -> Any:
        return self._write_to(
            self.contract_id,
            method,
            args,
            decode,
            idempotency_key=idempotency_key,
            allow_expired_idempotency_key=allow_expired_idempotency_key,
        )

    def _write_to(
        self,
        contract_id: str,
        method: str,
        args: list[ScVal],
        decode: Callable[[Any], Any],
        *,
        idempotency_key: str | None = None,
        allow_expired_idempotency_key: bool = False,
    ) -> Any:
        signer = self.signer
        if signer is None:
            raise StreamPayError(
                "a signer is required for mutating calls", FailureKind.TRANSPORT
            )
        public_key = signer.public_key()
        key = (
            validate_idempotency_key(idempotency_key)
            if idempotency_key is not None
            else generate_idempotency_key()
        )
        self.last_write_idempotency_key = key
        scope = idempotency_scope(self.network_passphrase, contract_id, public_key)
        fingerprint = params_fingerprint(
            method, b"".join(encode_scval(arg) for arg in args)
        )
        now = self._now_fn()
        record = self.idempotency_store.get(scope, key)
        if record is not None:
            if record.fingerprint != fingerprint or record.method != method:
                raise IdempotencyConflict(key)
            if record.is_expired(now):
                if not allow_expired_idempotency_key:
                    raise IdempotencyKeyExpired(key)
                # Caller reconciled and explicitly opted in: start fresh.
                self.idempotency_store.delete(scope, key)
                record = None
            elif record.state == "succeeded":
                # Same key + same parameters: replay the original outcome,
                # never resubmit.
                return record.result
            elif record.state == "failed":
                error = StreamPayError(
                    record.error_message or "recorded write failure",
                    FailureKind.SUBMISSION,
                    transaction_xdr=record.signed_envelope_xdr,
                )
                error.idempotency_key = key  # type: ignore[attr-defined]
                raise error
        if record is None:
            record = IdempotencyRecord(
                scope=scope,
                key=key,
                method=method,
                fingerprint=fingerprint,
                created_at=now,
                updated_at=now,
                expires_at=now + self.dedupe_window_seconds,
            )
            # Claim the key before building/signing anything.
            self.idempotency_store.put(record)

        try:
            if record.state in ("prepared", "submitted") and record.signed_envelope_xdr:
                # Crash/timeout recovery: resume the journaled envelope
                # byte-for-byte. Rebuilding here could duplicate the write.
                signed = record.signed_envelope_xdr
                simulated = (
                    read_scval_b64(record.simulated_result_xdr)
                    if record.simulated_result_xdr
                    else ScVal("void")
                )
            else:
                signed, simulated = self._prepare_write(
                    contract_id, method, args, signer, public_key, record
                )
            return self._submit_write(record, signed, simulated, decode)
        except StreamPayError as error:
            if not hasattr(error, "idempotency_key"):
                error.idempotency_key = key  # type: ignore[attr-defined]
            raise

    def _prepare_write(
        self,
        contract_id: str,
        method: str,
        args: list[ScVal],
        signer: Any,
        public_key: str,
        record: IdempotencyRecord,
    ) -> tuple[str, ScVal]:
        """Build -> simulate -> sign, retrying only retryable failures.

        Nothing has been sent yet, so repeating these stages cannot
        duplicate the write. The signed envelope is journaled (state
        ``prepared``) before this returns, hence before any send.
        """
        attempt = 1
        while True:
            try:
                sequence = self._account_sequence(public_key)
                envelope = build_invoke_envelope(
                    source=public_key,
                    contract=contract_id,
                    function=method,
                    args=args,
                    fee=1_000_000,
                    sequence=sequence + 1,
                )
                simulated = self._simulate(envelope)
                break
            except StreamPayError as error:
                if attempt >= self.retry_max_attempts or not is_retryable_error(error):
                    if not is_retryable_error(error):
                        # Definitive pre-submit rejection (e.g. contract
                        # error in simulation): record the outcome so the
                        # same key replays it instead of re-executing.
                        record.state = "failed"
                        record.error_message = str(error)
                        self._touch(record)
                    # Retryable-but-exhausted leaves the record ``reserved``:
                    # nothing was sent, so the same key may safely retry.
                    raise
                self._backoff(attempt)
                attempt += 1

        try:
            signed = signer.sign(envelope, self.network_passphrase)
        except Exception as error:  # noqa: BLE001 - signer is caller code
            # Leave the record reserved: nothing was sent, retry is safe.
            raise StreamPayError.from_rpc(
                FailureKind.SUBMISSION, f"signer failed: {error}", envelope
            ) from error

        record.state = "prepared"
        record.signed_envelope_xdr = signed
        record.simulated_result_xdr = base64.b64encode(
            encode_scval(simulated)
        ).decode("ascii")
        record.attempts += 1
        # Durable journal write BEFORE the first send: this ordering is what
        # makes crash recovery resume this envelope instead of rebuilding.
        self._touch(record)
        return signed, simulated

    def _submit_write(
        self,
        record: IdempotencyRecord,
        signed: str,
        simulated: ScVal,
        decode: Callable[[Any], Any],
    ) -> Any:
        """Send (retrying the identical envelope) then poll for inclusion."""
        tx_hash = record.transaction_hash or ""
        # A previous unanswered send may already have landed; a later
        # definitive-looking rejection (e.g. tx_bad_seq) is then ambiguous.
        maybe_sent = record.attempts > 1 or record.state == "submitted"
        if record.state != "submitted" or not tx_hash:
            attempt = 1
            while True:
                try:
                    submitted = self._rpc("sendTransaction", {"transaction": signed})
                except StreamPayError as error:
                    if attempt >= self.retry_max_attempts or not is_retryable_error(error):
                        # Leave ``prepared``: retrying the same key resumes
                        # this exact envelope, so it cannot duplicate.
                        raise
                    maybe_sent = True
                    self._backoff(attempt)
                    attempt += 1
                    continue
                status = submitted.get("status")
                if status in ("PENDING", "DUPLICATE"):
                    tx_hash = submitted.get("hash", "") or tx_hash
                    record.state = "submitted"
                    record.transaction_hash = tx_hash
                    self._touch(record)
                    break
                if status == "TRY_AGAIN_LATER" and attempt < self.retry_max_attempts:
                    # Node refused to queue it: nothing was submitted.
                    self._backoff(attempt)
                    attempt += 1
                    continue
                message = json.dumps(submitted.get("errorResultXdr") or submitted)
                if maybe_sent:
                    raise StreamPayError(
                        f"submission outcome unknown after an unanswered "
                        f"attempt ({message}); retry with the same "
                        f"idempotency key to resume the identical envelope",
                        FailureKind.INCLUSION,
                        transaction_xdr=signed,
                        synthetic="transport.confirmation_timeout",
                    )
                record.state = "failed"
                record.error_message = f"submission failed: {message}"
                self._touch(record)
                raise StreamPayError.from_rpc(
                    FailureKind.SUBMISSION, message, signed
                )

        deadline = time.monotonic() + self.poll_timeout
        while time.monotonic() < deadline:
            self._sleep(self.poll_interval)
            try:
                result = self._rpc("getTransaction", {"hash": tx_hash})
            except StreamPayError as error:
                if is_retryable_error(error):
                    continue  # flaky status read is not a verdict
                raise
            if result.get("status") == "SUCCESS":
                try:
                    value = decode(simulated)
                except (XdrError, KeyError, ValueError) as error:
                    raise StreamPayError.decode(str(error)) from error
                record.state = "succeeded"
                record.result = value
                record.error_message = None
                self._touch(record)
                return value
            if result.get("status") == "FAILED":
                message = (
                    f"transaction {tx_hash} failed: "
                    f"{json.dumps(result.get('resultXdr') or result)}"
                )
                record.state = "failed"
                record.error_message = message
                self._touch(record)
                raise StreamPayError.from_rpc(FailureKind.INCLUSION, message, signed)
        # Submitted but unconfirmed: outcome unknown. The journal keeps the
        # envelope + hash, so retrying the same key resumes polling/resends
        # the identical envelope instead of creating a duplicate.
        raise StreamPayError(
            f"timed out after {self.poll_timeout}s waiting for {tx_hash}; "
            "retry with the same idempotency key to resume",
            FailureKind.INCLUSION,
            transaction_xdr=signed,
            synthetic="transport.confirmation_timeout",
        )

    # ---------------------------------------------------------------- writes
    # Every write accepts an optional ``idempotency_key`` (auto-generated
    # when absent, exposed afterwards as ``last_write_idempotency_key`` and
    # on raised errors as ``error.idempotency_key``). Reusing the same key
    # with the same arguments replays/resumes the original write instead of
    # duplicating it; see ``streampay.idempotency`` / docs/IDEMPOTENCY.md.
    def create_stream(
        self,
        args: CreateStreamArgs,
        *,
        idempotency_key: str | None = None,
        allow_expired_idempotency_key: bool = False,
    ) -> int:
        return self._write(
            METHODS["createStream"],
            args.to_scvals(),
            decode_create_stream_result,
            idempotency_key=idempotency_key,
            allow_expired_idempotency_key=allow_expired_idempotency_key,
        )

    def withdraw(
        self,
        args: WithdrawArgs,
        *,
        idempotency_key: str | None = None,
        allow_expired_idempotency_key: bool = False,
    ) -> None:
        return self._write(
            METHODS["withdraw"],
            args.to_scvals(),
            decode_withdraw_result,
            idempotency_key=idempotency_key,
            allow_expired_idempotency_key=allow_expired_idempotency_key,
        )

    def withdraw_max(
        self,
        args: WithdrawMaxArgs,
        *,
        idempotency_key: str | None = None,
        allow_expired_idempotency_key: bool = False,
    ) -> int:
        return self._write(
            METHODS["withdrawMax"],
            args.to_scvals(),
            decode_withdraw_max_result,
            idempotency_key=idempotency_key,
            allow_expired_idempotency_key=allow_expired_idempotency_key,
        )

    def cancel_stream(
        self,
        args: CancelStreamArgs,
        *,
        idempotency_key: str | None = None,
        allow_expired_idempotency_key: bool = False,
    ) -> None:
        return self._write(
            METHODS["cancelStream"],
            args.to_scvals(),
            decode_cancel_stream_result,
            idempotency_key=idempotency_key,
            allow_expired_idempotency_key=allow_expired_idempotency_key,
        )

    def top_up(
        self,
        args: TopUpArgs,
        *,
        idempotency_key: str | None = None,
        allow_expired_idempotency_key: bool = False,
    ) -> None:
        return self._write(
            METHODS["topUp"],
            args.to_scvals(),
            decode_top_up_result,
            idempotency_key=idempotency_key,
            allow_expired_idempotency_key=allow_expired_idempotency_key,
        )

    # ------------------------------------------------------------ pagination
    def stream_ids_page(
        self, role: str, address: str, offset: int, limit: int = MAX_PAGE_SIZE
    ) -> list[int]:
        if role == "sender":
            args = SenderStreamsArgs(sender=address, offset=offset, limit=limit)
            return self._read(
                METHODS["senderStreams"], args.to_scvals(), decode_sender_streams_result
            )
        if role == "recipient":
            args = RecipientStreamsArgs(recipient=address, offset=offset, limit=limit)
            return self._read(
                METHODS["recipientStreams"],
                args.to_scvals(),
                decode_recipient_streams_result,
            )
        raise ValueError(f"role must be 'sender' or 'recipient', got {role!r}")

    def stream_ids(self, role: str, address: str) -> list[int]:
        return collect_pages(
            lambda offset, limit: self.stream_ids_page(role, address, offset, limit)
        )

    def streams_for(self, role: str, address: str) -> list[Stream]:
        streams: list[Stream] = []
        for stream_id in self.stream_ids(role, address):
            try:
                streams.append(self.get_stream(stream_id))
            except StreamPayError:
                # A stale index entry must not hide the rest of the portfolio.
                continue
        return streams


class _AdminClient(AdminReadOnlyMethods):
    """Admin-contract reads over a :class:`Client`'s RPC plumbing.

    Only reads: the legacy client's hand-written writes cover a small core
    subset, and the admin surface stays read-only here for the same reason.
    """

    def __init__(self, client: Client, contract_id: str) -> None:
        self._client = client
        self.contract_id = contract_id

    def _read(
        self, method: str, args: list[ScVal], decode: Callable[[Any], Any]
    ) -> Any:
        return self._client._read_from(self.contract_id, method, args, decode)


# Re-exported so callers can encode one-off arguments without importing xdr.
__all__ = [
    "Client",
    "PUBLIC_PASSPHRASE",
    "Signer",
    "TESTNET_PASSPHRASE",
    "TESTNET_RPC_URL",
    "address_to_scval",
    "signer_from_stellar_sdk",
    "u64_to_scval",
]

_ = Reader  # keep the import surface explicit for type checkers
