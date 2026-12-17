"""Client-side idempotency keys for write paths (issue #821).

The contract has no idempotency registry: nothing on-chain deduplicates a
``create_stream`` or ``withdraw`` by a client key. What this module provides
is the client half of the guarantee, mirroring the TypeScript submit-retry
pipeline (#497):

* every write carries a key (caller-supplied or auto-generated), scoped to
  ``(network passphrase, contract, source account)`` — never global;
* the signed envelope is journaled *before* it is sent, so a timeout, crash
  or process restart resumes by resending the byte-identical envelope (whose
  hash + sequence number the network can include at most once) instead of
  rebuilding a second transaction;
* the same key with the same parameters replays the recorded outcome; the
  same key with different parameters is a typed conflict;
* records expire after a dedupe window, but expiry never silently resurrects
  a key: reuse after expiry raises :class:`IdempotencyKeyExpired` unless the
  caller explicitly opts in after reconciling.

See ``docs/IDEMPOTENCY.md`` for the guarantee boundaries. In particular the
default in-memory store only dedupes within one process; use
:class:`FileIdempotencyStore` (or your own durable store) to survive
restarts, and persist the key alongside your own business record *before*
the first attempt if a crash before the journal write must also be safe.
"""
from __future__ import annotations

import hashlib
import json
import os
import re
import threading
import time
import uuid
from dataclasses import asdict, dataclass, field
from pathlib import Path
from typing import Any, Protocol

from .errors import FailureKind, StreamPayError

#: Default dedupe window: 24 hours, matching common payment-API practice.
DEFAULT_DEDUPE_WINDOW_SECONDS = 24 * 60 * 60

_KEY_PATTERN = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$")

#: Record states. ``reserved`` = key claimed, nothing signed or sent yet;
#: ``prepared`` = signed envelope journaled, send may or may not have
#: happened; ``submitted`` = RPC accepted (or already knew) the envelope;
#: ``succeeded`` / ``failed`` = terminal recorded outcome.
RECORD_STATES = ("reserved", "prepared", "submitted", "succeeded", "failed")


def generate_idempotency_key() -> str:
    """A fresh random key (UUID4 hex with a recognisable prefix)."""
    return f"sp-{uuid.uuid4().hex}"


def validate_idempotency_key(key: str) -> str:
    if not isinstance(key, str) or not _KEY_PATTERN.match(key):
        raise ValueError(
            "idempotency_key must be 1-128 characters of [A-Za-z0-9._:-] "
            "starting with an alphanumeric"
        )
    return key


def idempotency_scope(network_passphrase: str, contract_id: str, source: str) -> str:
    """Scope a key to one account on one contract on one network.

    The same key under a different account/contract/network is a different
    logical operation and must not collide.
    """
    digest = hashlib.sha256(
        "\n".join([network_passphrase, contract_id, source]).encode("utf-8")
    ).hexdigest()
    return f"{contract_id}:{source}:{digest[:16]}"


def params_fingerprint(method: str, params: bytes) -> str:
    """Stable fingerprint of the logical parameters of a write."""
    return hashlib.sha256(method.encode("utf-8") + b"\n" + params).hexdigest()


class IdempotencyConflict(StreamPayError):
    """Same scoped key reused with different parameters. Never retryable."""

    def __init__(self, key: str) -> None:
        super().__init__(
            f"idempotency key {key!r} was already used with different "
            "parameters in this account/contract scope; use a new key for "
            "a different operation",
            FailureKind.SUBMISSION,
        )
        self.idempotency_key = key
        self.category = "state_conflict"
        self.retryable = False
        self.machine_code = "idempotency.conflict"
        self.hint = (
            "The key already names a different operation. Reuse it only to "
            "retry the identical call, or generate a new key."
        )


class IdempotencyKeyExpired(StreamPayError):
    """Key reused after its dedupe window; refusing to resurrect it silently.

    After the window the recorded outcome is no longer authoritative, so
    proceeding could duplicate a write that actually landed. Reconcile the
    original operation first, then either use a new key or explicitly pass
    ``allow_expired_idempotency_key=True``.
    """

    def __init__(self, key: str) -> None:
        super().__init__(
            f"idempotency key {key!r} is past its dedupe window; refusing "
            "to reuse it without explicit confirmation because the original "
            "write may have landed",
            FailureKind.SUBMISSION,
        )
        self.idempotency_key = key
        self.category = "state_conflict"
        self.retryable = False
        self.machine_code = "idempotency.key_expired"
        self.hint = (
            "Reconcile the original operation (transaction hash / stream "
            "state), then use a new key, or pass "
            "allow_expired_idempotency_key=True if you have verified it "
            "never landed."
        )


@dataclass
class IdempotencyRecord:
    scope: str
    key: str
    method: str
    fingerprint: str
    state: str = "reserved"
    signed_envelope_xdr: str | None = None
    transaction_hash: str | None = None
    #: JSON-serialisable recorded result (int / None for the write surface).
    result: Any = None
    #: Simulated return value, base64 ScVal XDR, so a resumed call can decode
    #: the original result without re-simulating.
    simulated_result_xdr: str | None = None
    error_message: str | None = None
    attempts: int = 0
    created_at: float = field(default_factory=time.time)
    updated_at: float = field(default_factory=time.time)
    expires_at: float = 0.0

    def is_expired(self, now: float) -> bool:
        return self.expires_at > 0 and now >= self.expires_at

    def to_dict(self) -> dict[str, Any]:
        return asdict(self)

    @classmethod
    def from_dict(cls, data: dict[str, Any]) -> "IdempotencyRecord":
        known = {name for name in cls.__dataclass_fields__}  # type: ignore[attr-defined]
        return cls(**{k: v for k, v in data.items() if k in known})


class IdempotencyStore(Protocol):
    """Durable-enough storage for idempotency records.

    Implementations must make ``put`` durable before returning: the client
    journals the signed envelope and only then sends it, which is what makes
    crash recovery resume the identical envelope.
    """

    def get(self, scope: str, key: str) -> IdempotencyRecord | None: ...

    def put(self, record: IdempotencyRecord) -> None: ...

    def delete(self, scope: str, key: str) -> None: ...


class InMemoryIdempotencyStore:
    """Process-local store (the default). Does not survive restarts."""

    def __init__(self) -> None:
        self._records: dict[tuple[str, str], IdempotencyRecord] = {}
        self._lock = threading.Lock()

    def get(self, scope: str, key: str) -> IdempotencyRecord | None:
        with self._lock:
            record = self._records.get((scope, key))
            # Copy so callers cannot mutate stored state behind our back.
            return IdempotencyRecord.from_dict(record.to_dict()) if record else None

    def put(self, record: IdempotencyRecord) -> None:
        with self._lock:
            self._records[(record.scope, record.key)] = IdempotencyRecord.from_dict(
                record.to_dict()
            )

    def delete(self, scope: str, key: str) -> None:
        with self._lock:
            self._records.pop((scope, key), None)


class FileIdempotencyStore:
    """JSON journal on disk: atomic replace, fsync, ``0600`` permissions.

    The journal holds signed envelopes and outcomes — never signing secrets
    (the SDK never sees them). It is still owner-only: a signed envelope is
    submittable by anyone who holds it until its sequence is consumed.
    """

    def __init__(self, path: str | os.PathLike[str]) -> None:
        self.path = Path(path)
        self._lock = threading.Lock()

    def _load(self) -> dict[str, Any]:
        try:
            raw = self.path.read_text(encoding="utf-8")
        except FileNotFoundError:
            return {"version": 1, "records": {}}
        data = json.loads(raw)
        if not isinstance(data, dict) or not isinstance(data.get("records"), dict):
            raise ValueError(f"corrupt idempotency journal: {self.path}")
        return data

    def _save(self, data: dict[str, Any]) -> None:
        parent = self.path.parent
        parent.mkdir(parents=True, exist_ok=True)
        if os.name == "posix":
            try:
                os.chmod(parent, 0o700)
            except OSError:
                pass
        tmp = self.path.with_suffix(self.path.suffix + ".tmp")
        fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
        try:
            with os.fdopen(fd, "w", encoding="utf-8") as handle:
                json.dump(data, handle, sort_keys=True)
                handle.write("\n")
                handle.flush()
                os.fsync(handle.fileno())
            os.replace(tmp, self.path)
            if os.name == "posix":
                os.chmod(self.path, 0o600)
                dir_fd = os.open(parent, os.O_RDONLY)
                try:
                    os.fsync(dir_fd)
                finally:
                    os.close(dir_fd)
        except BaseException:
            try:
                tmp.unlink()
            except OSError:
                pass
            raise

    @staticmethod
    def _slot(scope: str, key: str) -> str:
        return f"{scope}\n{key}"

    def get(self, scope: str, key: str) -> IdempotencyRecord | None:
        with self._lock:
            entry = self._load()["records"].get(self._slot(scope, key))
            return IdempotencyRecord.from_dict(entry) if entry else None

    def put(self, record: IdempotencyRecord) -> None:
        with self._lock:
            data = self._load()
            data["records"][self._slot(record.scope, record.key)] = record.to_dict()
            self._save(data)

    def delete(self, scope: str, key: str) -> None:
        with self._lock:
            data = self._load()
            if data["records"].pop(self._slot(scope, key), None) is not None:
                self._save(data)


__all__ = [
    "DEFAULT_DEDUPE_WINDOW_SECONDS",
    "RECORD_STATES",
    "FileIdempotencyStore",
    "IdempotencyConflict",
    "IdempotencyKeyExpired",
    "IdempotencyRecord",
    "IdempotencyStore",
    "InMemoryIdempotencyStore",
    "generate_idempotency_key",
    "idempotency_scope",
    "params_fingerprint",
    "validate_idempotency_key",
]
