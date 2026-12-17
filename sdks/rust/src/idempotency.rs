//! Client-side idempotency keys for write paths (issue #821).
//!
//! This crate deliberately has no signing or submission code, so the write
//! path is an executor around a caller-supplied submitter
//! ([`WriteTransport`]): the caller builds/signs/sends, this module owns the
//! key lifecycle that makes retrying safe. The contract has no idempotency
//! registry — nothing on-chain deduplicates by a client key — so the
//! guarantee is the client half, mirroring the TypeScript submit-retry
//! pipeline (#497) and the Python SDK:
//!
//! * every write carries a key (caller-supplied or auto-generated), scoped
//!   to `(network passphrase, contract, source account)`, never global;
//! * the submitter journals the signed envelope via
//!   [`WriteAttempt::record_prepared`] *before* sending, so a timeout,
//!   crash or restart resumes the byte-identical envelope (whose hash +
//!   sequence the network can include at most once) instead of rebuilding;
//! * same key + same parameters replays the recorded outcome; same key +
//!   different parameters is a typed [`IdempotencyError::Conflict`];
//! * only failures the submitter classifies retryable (shared error
//!   taxonomy: transport / rate-limit) are retried, with bounded
//!   exponential backoff and full jitter;
//! * records expire after a dedupe window, but expiry never silently
//!   resurrects a key: reuse raises [`IdempotencyError::KeyExpired`] unless
//!   the caller explicitly opts in after reconciling.
//!
//! See `docs/IDEMPOTENCY.md` for the guarantee boundaries. The default
//! in-memory store only dedupes within one process; use
//! [`FileIdempotencyStore`] (or your own durable [`IdempotencyStore`]) to
//! survive restarts.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{SystemTime, UNIX_EPOCH};

use serde_json::{Map, Value};

/// Default dedupe window: 24 hours, matching common payment-API practice.
pub const DEFAULT_DEDUPE_WINDOW_SECONDS: u64 = 24 * 60 * 60;

/// Lifecycle state of an idempotency record.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum RecordState {
    /// Key claimed; nothing signed or sent yet.
    Reserved,
    /// Signed envelope journaled; the send may or may not have happened.
    Prepared,
    /// RPC accepted (or already knew) the envelope; outcome unconfirmed.
    Submitted,
    /// Terminal recorded success; `result` replays verbatim.
    Succeeded,
    /// Terminal recorded failure; the recorded error replays.
    Failed,
}

impl RecordState {
    fn as_str(self) -> &'static str {
        match self {
            Self::Reserved => "reserved",
            Self::Prepared => "prepared",
            Self::Submitted => "submitted",
            Self::Succeeded => "succeeded",
            Self::Failed => "failed",
        }
    }

    fn from_str(value: &str) -> Option<Self> {
        match value {
            "reserved" => Some(Self::Reserved),
            "prepared" => Some(Self::Prepared),
            "submitted" => Some(Self::Submitted),
            "succeeded" => Some(Self::Succeeded),
            "failed" => Some(Self::Failed),
            _ => None,
        }
    }
}

/// One journaled write, keyed by `(scope, key)`.
#[derive(Clone, Debug, PartialEq)]
pub struct IdempotencyRecord {
    pub scope: String,
    pub key: String,
    pub method: String,
    /// SHA-256 of the canonical method + parameters.
    pub fingerprint: String,
    pub state: RecordState,
    /// Signed envelope XDR, journaled before the first send. Never a secret.
    pub signed_envelope_xdr: Option<String>,
    pub transaction_hash: Option<String>,
    /// Recorded result (JSON) replayed for same key + same parameters.
    pub result: Option<Value>,
    pub error_message: Option<String>,
    pub attempts: u32,
    /// Unix seconds.
    pub created_at: u64,
    pub updated_at: u64,
    /// Unix seconds; reuse at/after this instant needs explicit opt-in.
    pub expires_at: u64,
}

impl IdempotencyRecord {
    pub fn is_expired(&self, now_unix_seconds: u64) -> bool {
        self.expires_at > 0 && now_unix_seconds >= self.expires_at
    }

    fn to_json(&self) -> Value {
        serde_json::json!({
            "scope": self.scope,
            "key": self.key,
            "method": self.method,
            "fingerprint": self.fingerprint,
            "state": self.state.as_str(),
            "signed_envelope_xdr": self.signed_envelope_xdr,
            "transaction_hash": self.transaction_hash,
            "result": self.result,
            "error_message": self.error_message,
            "attempts": self.attempts,
            "created_at": self.created_at,
            "updated_at": self.updated_at,
            "expires_at": self.expires_at,
        })
    }

    fn from_json(value: &Value) -> Option<Self> {
        let get_str = |name: &str| value.get(name)?.as_str().map(str::to_string);
        let get_opt_str = |name: &str| match value.get(name) {
            Some(Value::String(text)) => Some(text.clone()),
            _ => None,
        };
        let get_u64 = |name: &str| value.get(name)?.as_u64();
        Some(Self {
            scope: get_str("scope")?,
            key: get_str("key")?,
            method: get_str("method")?,
            fingerprint: get_str("fingerprint")?,
            state: RecordState::from_str(&get_str("state")?)?,
            signed_envelope_xdr: get_opt_str("signed_envelope_xdr"),
            transaction_hash: get_opt_str("transaction_hash"),
            result: value.get("result").cloned().filter(|v| !v.is_null()),
            error_message: get_opt_str("error_message"),
            attempts: u32::try_from(get_u64("attempts")?).ok()?,
            created_at: get_u64("created_at")?,
            updated_at: get_u64("updated_at")?,
            expires_at: get_u64("expires_at")?,
        })
    }
}

/// Typed idempotency-layer failures. None of these is retryable unchanged:
/// they classify as `state_conflict` in the shared error taxonomy.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum IdempotencyError {
    /// Key is not 1-128 chars of `[A-Za-z0-9._:-]` starting alphanumeric.
    InvalidKey { key: String },
    /// Same scoped key reused with different parameters.
    Conflict { key: String },
    /// Key reused after its dedupe window without explicit opt-in.
    KeyExpired { key: String },
    /// Recorded terminal failure, replayed for same key + same parameters.
    RecordedFailure { key: String, message: String },
    /// Journal storage failure (I/O, corrupt file).
    Store { message: String },
}

impl IdempotencyError {
    /// Machine code, mirroring the Python/CLI surfaces.
    pub fn machine_code(&self) -> &'static str {
        match self {
            Self::InvalidKey { .. } => "idempotency.invalid_key",
            Self::Conflict { .. } => "idempotency.conflict",
            Self::KeyExpired { .. } => "idempotency.key_expired",
            Self::RecordedFailure { .. } => "idempotency.recorded_failure",
            Self::Store { .. } => "idempotency.store",
        }
    }

    /// Shared-taxonomy category. Idempotency misuse is never auto-retried.
    pub fn category(&self) -> crate::ErrorCategory {
        match self {
            Self::InvalidKey { .. } => crate::ErrorCategory::Validation,
            Self::Store { .. } => crate::ErrorCategory::Unknown,
            _ => crate::ErrorCategory::StateConflict,
        }
    }

    pub fn retryable(&self) -> bool {
        false
    }
}

impl core::fmt::Display for IdempotencyError {
    fn fmt(&self, formatter: &mut core::fmt::Formatter<'_>) -> core::fmt::Result {
        match self {
            Self::InvalidKey { key } => write!(
                formatter,
                "invalid idempotency key {key:?}: must be 1-128 characters of \
                 [A-Za-z0-9._:-] starting with an alphanumeric"
            ),
            Self::Conflict { key } => write!(
                formatter,
                "idempotency key {key:?} was already used with different \
                 parameters in this account/contract scope; use a new key \
                 for a different operation"
            ),
            Self::KeyExpired { key } => write!(
                formatter,
                "idempotency key {key:?} is past its dedupe window; refusing \
                 to reuse it without explicit confirmation because the \
                 original write may have landed"
            ),
            Self::RecordedFailure { message, .. } => write!(formatter, "{message}"),
            Self::Store { message } => write!(formatter, "idempotency store: {message}"),
        }
    }
}

impl std::error::Error for IdempotencyError {}

/// A submitter failure, classified by the caller against the shared error
/// taxonomy: only `retryable` (transport / rate-limit) failures are retried,
/// and a retry always resumes the same key and journaled envelope.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct WriteFailure<E> {
    pub error: E,
    pub retryable: bool,
    /// True when the failure is a definitive outcome worth recording and
    /// replaying (contract rejection, on-chain failure). Retryable and
    /// outcome-unknown failures must leave this false so the same key can
    /// resume instead of replaying a failure that may not have happened.
    pub terminal: bool,
}

impl<E> WriteFailure<E> {
    pub fn retryable(error: E) -> Self {
        Self {
            error,
            retryable: true,
            terminal: false,
        }
    }

    pub fn permanent(error: E) -> Self {
        Self {
            error,
            retryable: false,
            terminal: true,
        }
    }

    /// Outcome unknown (e.g. confirmation timeout): not retried internally,
    /// not recorded as failed; the same key resumes the journaled envelope.
    pub fn unknown(error: E) -> Self {
        Self {
            error,
            retryable: false,
            terminal: false,
        }
    }
}

/// Failure of an idempotent write: idempotency-layer or submitter.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum WriteError<E> {
    Idempotency(IdempotencyError),
    Submit(E),
}

impl<E: core::fmt::Display> core::fmt::Display for WriteError<E> {
    fn fmt(&self, formatter: &mut core::fmt::Formatter<'_>) -> core::fmt::Result {
        match self {
            Self::Idempotency(error) => write!(formatter, "{error}"),
            Self::Submit(error) => write!(formatter, "{error}"),
        }
    }
}

impl<E: std::error::Error + 'static> std::error::Error for WriteError<E> {}

impl<E> From<IdempotencyError> for WriteError<E> {
    fn from(error: IdempotencyError) -> Self {
        Self::Idempotency(error)
    }
}

/// Durable-enough storage for idempotency records.
///
/// `put` must be durable before returning: the executor journals the signed
/// envelope and only then lets the submitter send it, which is what makes
/// crash recovery resume the identical envelope.
pub trait IdempotencyStore {
    fn get(&self, scope: &str, key: &str) -> Result<Option<IdempotencyRecord>, IdempotencyError>;
    fn put(&mut self, record: &IdempotencyRecord) -> Result<(), IdempotencyError>;
    fn delete(&mut self, scope: &str, key: &str) -> Result<(), IdempotencyError>;
}

/// Process-local store. Does not survive restarts.
#[derive(Default)]
pub struct InMemoryIdempotencyStore {
    records: HashMap<(String, String), IdempotencyRecord>,
}

impl InMemoryIdempotencyStore {
    pub fn new() -> Self {
        Self::default()
    }
}

impl IdempotencyStore for InMemoryIdempotencyStore {
    fn get(&self, scope: &str, key: &str) -> Result<Option<IdempotencyRecord>, IdempotencyError> {
        Ok(self
            .records
            .get(&(scope.to_string(), key.to_string()))
            .cloned())
    }

    fn put(&mut self, record: &IdempotencyRecord) -> Result<(), IdempotencyError> {
        self.records
            .insert((record.scope.clone(), record.key.clone()), record.clone());
        Ok(())
    }

    fn delete(&mut self, scope: &str, key: &str) -> Result<(), IdempotencyError> {
        self.records.remove(&(scope.to_string(), key.to_string()));
        Ok(())
    }
}

/// JSON journal on disk: atomic replace, fsync, `0600` on Unix.
///
/// Holds signed envelopes and outcomes — never signing secrets (this crate
/// never sees them). Owner-only regardless: a signed envelope is submittable
/// by anyone holding it until its sequence is consumed.
pub struct FileIdempotencyStore {
    path: PathBuf,
}

impl FileIdempotencyStore {
    pub fn new(path: impl Into<PathBuf>) -> Self {
        Self { path: path.into() }
    }

    pub fn path(&self) -> &Path {
        &self.path
    }

    fn load(&self) -> Result<Map<String, Value>, IdempotencyError> {
        let raw = match std::fs::read_to_string(&self.path) {
            Ok(raw) => raw,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(Map::new()),
            Err(error) => return Err(store_error(error)),
        };
        let parsed: Value = serde_json::from_str(&raw).map_err(store_error)?;
        parsed
            .get("records")
            .and_then(Value::as_object)
            .cloned()
            .ok_or_else(|| IdempotencyError::Store {
                message: format!("corrupt idempotency journal: {}", self.path.display()),
            })
    }

    fn save(&self, records: &Map<String, Value>) -> Result<(), IdempotencyError> {
        use std::io::Write;
        let parent = self.path.parent().unwrap_or_else(|| Path::new("."));
        std::fs::create_dir_all(parent).map_err(store_error)?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let _ = std::fs::set_permissions(parent, std::fs::Permissions::from_mode(0o700));
        }
        let tmp = self.path.with_extension("json.tmp");
        let body = serde_json::json!({ "version": 1, "records": records }).to_string();
        {
            let mut options = std::fs::OpenOptions::new();
            options.write(true).create(true).truncate(true);
            #[cfg(unix)]
            {
                use std::os::unix::fs::OpenOptionsExt;
                options.mode(0o600);
            }
            let mut file = options.open(&tmp).map_err(store_error)?;
            file.write_all(body.as_bytes()).map_err(store_error)?;
            file.write_all(b"\n").map_err(store_error)?;
            file.sync_all().map_err(store_error)?;
        }
        std::fs::rename(&tmp, &self.path).map_err(store_error)?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let _ = std::fs::set_permissions(&self.path, std::fs::Permissions::from_mode(0o600));
            if let Ok(dir) = std::fs::File::open(parent) {
                let _ = dir.sync_all();
            }
        }
        Ok(())
    }

    fn slot(scope: &str, key: &str) -> String {
        format!("{scope}\n{key}")
    }
}

fn store_error(error: impl core::fmt::Display) -> IdempotencyError {
    IdempotencyError::Store {
        message: error.to_string(),
    }
}

impl IdempotencyStore for FileIdempotencyStore {
    fn get(&self, scope: &str, key: &str) -> Result<Option<IdempotencyRecord>, IdempotencyError> {
        let records = self.load()?;
        Ok(records
            .get(&Self::slot(scope, key))
            .and_then(IdempotencyRecord::from_json))
    }

    fn put(&mut self, record: &IdempotencyRecord) -> Result<(), IdempotencyError> {
        let mut records = self.load()?;
        records.insert(Self::slot(&record.scope, &record.key), record.to_json());
        self.save(&records)
    }

    fn delete(&mut self, scope: &str, key: &str) -> Result<(), IdempotencyError> {
        let mut records = self.load()?;
        if records.remove(&Self::slot(scope, key)).is_some() {
            self.save(&records)?;
        }
        Ok(())
    }
}

/// Validates a caller-supplied key.
pub fn validate_idempotency_key(key: &str) -> Result<&str, IdempotencyError> {
    let valid = !key.is_empty()
        && key.len() <= 128
        && key
            .chars()
            .next()
            .is_some_and(|c| c.is_ascii_alphanumeric())
        && key
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | ':' | '-'));
    if valid {
        Ok(key)
    } else {
        Err(IdempotencyError::InvalidKey {
            key: key.to_string(),
        })
    }
}

static KEY_COUNTER: AtomicU64 = AtomicU64::new(0);

/// A fresh random key. Reads `/dev/urandom` where available; the fallback
/// mixes time, pid and a counter (uniqueness, not secrecy, is the point).
pub fn generate_idempotency_key() -> String {
    let mut bytes = [0u8; 16];
    let filled = std::fs::File::open("/dev/urandom")
        .and_then(|mut file| {
            use std::io::Read;
            file.read_exact(&mut bytes)
        })
        .is_ok();
    if !filled {
        let now = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        let counter = KEY_COUNTER.fetch_add(1, Ordering::Relaxed);
        let seed = format!("{}:{}:{counter}", std::process::id(), now);
        bytes.copy_from_slice(&sha256(seed.as_bytes())[..16]);
    }
    let hex: String = bytes.iter().map(|byte| format!("{byte:02x}")).collect();
    format!("sp-{hex}")
}

/// Scopes a key to one account on one contract on one network: the same key
/// under a different account/contract/network must not collide.
pub fn idempotency_scope(network_passphrase: &str, contract_id: &str, source: &str) -> String {
    let digest = sha256_hex(format!("{network_passphrase}\n{contract_id}\n{source}").as_bytes());
    format!("{contract_id}:{source}:{}", &digest[..16])
}

/// Canonical JSON: object keys sorted recursively, so parameter order in a
/// map never changes the fingerprint.
pub fn canonical_params(params: &Value) -> String {
    match params {
        Value::Object(map) => {
            let mut keys: Vec<&String> = map.keys().collect();
            keys.sort();
            let inner: Vec<String> = keys
                .iter()
                .map(|key| {
                    format!(
                        "{}:{}",
                        Value::String((*key).clone()),
                        canonical_params(&map[*key])
                    )
                })
                .collect();
            format!("{{{}}}", inner.join(","))
        }
        Value::Array(items) => {
            let inner: Vec<String> = items.iter().map(canonical_params).collect();
            format!("[{}]", inner.join(","))
        }
        other => other.to_string(),
    }
}

/// Stable fingerprint of a write's logical parameters.
pub fn params_fingerprint(method: &str, params: &Value) -> String {
    sha256_hex(format!("{method}\n{}", canonical_params(params)).as_bytes())
}

/// Bounded retry budget for taxonomy-retryable failures.
#[derive(Clone, Copy, Debug)]
pub struct RetryPolicy {
    /// Total attempts including the first. Default 3.
    pub max_attempts: u32,
    /// Delay ceiling for the first retry, milliseconds. Default 250.
    pub initial_backoff_ms: u64,
    /// Upper bound for any single delay, milliseconds. Default 5,000.
    pub max_backoff_ms: u64,
}

impl Default for RetryPolicy {
    fn default() -> Self {
        Self {
            max_attempts: 3,
            initial_backoff_ms: 250,
            max_backoff_ms: 5_000,
        }
    }
}

/// Per-attempt view handed to the submitter. Journal the signed envelope
/// with [`WriteAttempt::record_prepared`] before sending it; on a resumed
/// attempt [`WriteAttempt::signed_envelope_xdr`] returns the journaled
/// envelope, which must be resent byte-for-byte rather than rebuilt.
pub struct WriteAttempt<'a, S: IdempotencyStore> {
    record: &'a mut IdempotencyRecord,
    store: &'a mut S,
    /// 1-based attempt number within this `execute` call.
    pub attempt: u32,
    /// True when a previous process/attempt already journaled an envelope.
    pub resumed: bool,
}

impl<S: IdempotencyStore> WriteAttempt<'_, S> {
    pub fn key(&self) -> &str {
        &self.record.key
    }

    pub fn signed_envelope_xdr(&self) -> Option<&str> {
        self.record.signed_envelope_xdr.as_deref()
    }

    pub fn transaction_hash(&self) -> Option<&str> {
        self.record.transaction_hash.as_deref()
    }

    /// Journals the signed envelope (state `prepared`) durably. Call this
    /// before the first send; it is what makes crash recovery resume this
    /// envelope instead of building a duplicate.
    pub fn record_prepared(&mut self, signed_envelope_xdr: &str) -> Result<(), IdempotencyError> {
        self.record.state = RecordState::Prepared;
        self.record.signed_envelope_xdr = Some(signed_envelope_xdr.to_string());
        self.record.attempts += 1;
        self.record.updated_at = now_unix_seconds();
        self.store.put(self.record)
    }

    /// Journals RPC acceptance (state `submitted`) with the tx hash.
    pub fn record_submitted(&mut self, transaction_hash: &str) -> Result<(), IdempotencyError> {
        self.record.state = RecordState::Submitted;
        self.record.transaction_hash = Some(transaction_hash.to_string());
        self.record.updated_at = now_unix_seconds();
        self.store.put(self.record)
    }
}

/// Caller-supplied write submitter: build/sign/send/poll one contract call.
///
/// Implementations must journal the signed envelope via
/// [`WriteAttempt::record_prepared`] before sending, and on a resumed
/// attempt resend [`WriteAttempt::signed_envelope_xdr`] unchanged.
pub trait WriteTransport {
    type Error: core::fmt::Display;

    fn submit(
        &mut self,
        attempt: &mut WriteAttempt<'_, impl IdempotencyStore>,
        method: &str,
        params: &Value,
    ) -> Result<Value, WriteFailure<Self::Error>>;
}

/// One idempotent write request.
#[derive(Clone, Debug)]
pub struct WriteRequest {
    pub network_passphrase: String,
    pub contract_id: String,
    pub source_account: String,
    pub method: String,
    pub params: Value,
    /// Caller-supplied key, or `None` to auto-generate (the generated key is
    /// returned in [`WriteOutcome::key`] and must be persisted by the caller
    /// to retry across restarts).
    pub idempotency_key: Option<String>,
    /// Explicitly reuse a key past its dedupe window. Only after reconciling
    /// that the original write never landed.
    pub allow_expired_key: bool,
}

impl WriteRequest {
    pub fn new(
        network_passphrase: impl Into<String>,
        contract_id: impl Into<String>,
        source_account: impl Into<String>,
        method: impl Into<String>,
        params: Value,
    ) -> Self {
        Self {
            network_passphrase: network_passphrase.into(),
            contract_id: contract_id.into(),
            source_account: source_account.into(),
            method: method.into(),
            params,
            idempotency_key: None,
            allow_expired_key: false,
        }
    }

    pub fn with_idempotency_key(mut self, key: impl Into<String>) -> Self {
        self.idempotency_key = Some(key.into());
        self
    }
}

/// Result of an idempotent write.
#[derive(Clone, Debug, PartialEq)]
pub struct WriteOutcome {
    pub key: String,
    pub result: Value,
    /// True when the recorded outcome was replayed without resubmitting.
    pub replayed: bool,
    /// True when a journaled envelope from an earlier attempt was resumed.
    pub resumed: bool,
    pub transaction_hash: Option<String>,
}

/// Executes idempotent writes over a [`WriteTransport`] with a journal.
///
/// `sleep` (milliseconds) and `jitter` (uniform in `0.0..=1.0`) are injected
/// so tests can drive backoff without real timers, mirroring [`crate::with_retry`].
pub struct WriteExecutor<S: IdempotencyStore, T: WriteTransport> {
    store: S,
    transport: T,
    policy: RetryPolicy,
    dedupe_window_seconds: u64,
}

impl<S: IdempotencyStore, T: WriteTransport> WriteExecutor<S, T> {
    pub fn new(store: S, transport: T) -> Self {
        Self {
            store,
            transport,
            policy: RetryPolicy::default(),
            dedupe_window_seconds: DEFAULT_DEDUPE_WINDOW_SECONDS,
        }
    }

    pub fn with_policy(mut self, policy: RetryPolicy) -> Self {
        self.policy = policy;
        self
    }

    pub fn with_dedupe_window_seconds(mut self, seconds: u64) -> Self {
        self.dedupe_window_seconds = seconds;
        self
    }

    pub fn store(&self) -> &S {
        &self.store
    }

    pub fn transport(&self) -> &T {
        &self.transport
    }

    /// Runs one write under its idempotency key. See the module docs for
    /// the exact replay/conflict/expiry semantics.
    pub fn execute<Sl, J>(
        &mut self,
        request: &WriteRequest,
        mut sleep: Sl,
        mut jitter: J,
    ) -> Result<WriteOutcome, WriteError<T::Error>>
    where
        Sl: FnMut(u64),
        J: FnMut() -> f64,
    {
        self.execute_at(request, now_unix_seconds(), &mut sleep, &mut jitter)
    }

    /// [`WriteExecutor::execute`] with an injected clock (unix seconds),
    /// for expiry tests.
    pub fn execute_at<Sl, J>(
        &mut self,
        request: &WriteRequest,
        now: u64,
        sleep: &mut Sl,
        jitter: &mut J,
    ) -> Result<WriteOutcome, WriteError<T::Error>>
    where
        Sl: FnMut(u64),
        J: FnMut() -> f64,
    {
        let key = match &request.idempotency_key {
            Some(key) => validate_idempotency_key(key)?.to_string(),
            None => generate_idempotency_key(),
        };
        let scope = idempotency_scope(
            &request.network_passphrase,
            &request.contract_id,
            &request.source_account,
        );
        let fingerprint = params_fingerprint(&request.method, &request.params);
        let mut record = self.store.get(&scope, &key)?;
        if let Some(existing) = &record {
            if existing.fingerprint != fingerprint || existing.method != request.method {
                return Err(IdempotencyError::Conflict { key }.into());
            }
            if existing.is_expired(now) {
                if !request.allow_expired_key {
                    return Err(IdempotencyError::KeyExpired { key }.into());
                }
                // Caller reconciled and explicitly opted in: start fresh.
                self.store.delete(&scope, &key)?;
                record = None;
            } else if existing.state == RecordState::Succeeded {
                return Ok(WriteOutcome {
                    key,
                    result: existing.result.clone().unwrap_or(Value::Null),
                    replayed: true,
                    resumed: false,
                    transaction_hash: existing.transaction_hash.clone(),
                });
            } else if existing.state == RecordState::Failed {
                return Err(IdempotencyError::RecordedFailure {
                    key,
                    message: existing
                        .error_message
                        .clone()
                        .unwrap_or_else(|| "recorded write failure".to_string()),
                }
                .into());
            }
        }
        let mut record = match record {
            Some(record) => record,
            None => {
                let record = IdempotencyRecord {
                    scope,
                    key: key.clone(),
                    method: request.method.clone(),
                    fingerprint,
                    state: RecordState::Reserved,
                    signed_envelope_xdr: None,
                    transaction_hash: None,
                    result: None,
                    error_message: None,
                    attempts: 0,
                    created_at: now,
                    updated_at: now,
                    expires_at: now + self.dedupe_window_seconds,
                };
                // Claim the key before building/signing anything.
                self.store.put(&record)?;
                record
            }
        };
        let resumed = record.signed_envelope_xdr.is_some();
        let max_attempts = self.policy.max_attempts.max(1);
        let mut attempt = 1;
        loop {
            let outcome = {
                let mut view = WriteAttempt {
                    record: &mut record,
                    store: &mut self.store,
                    attempt,
                    resumed: resumed || attempt > 1,
                };
                self.transport
                    .submit(&mut view, &request.method, &request.params)
            };
            match outcome {
                Ok(result) => {
                    record.state = RecordState::Succeeded;
                    record.result = Some(result.clone());
                    record.error_message = None;
                    record.updated_at = now_unix_seconds();
                    self.store.put(&record)?;
                    return Ok(WriteOutcome {
                        key,
                        result,
                        replayed: false,
                        resumed,
                        transaction_hash: record.transaction_hash.clone(),
                    });
                }
                Err(failure) => {
                    if failure.retryable && attempt < max_attempts {
                        let ceiling = self
                            .policy
                            .initial_backoff_ms
                            .saturating_mul(1u64 << (attempt - 1).min(30))
                            .min(self.policy.max_backoff_ms);
                        sleep((ceiling as f64 * jitter().clamp(0.0, 1.0)) as u64);
                        attempt += 1;
                        continue;
                    }
                    if failure.terminal {
                        record.state = RecordState::Failed;
                        record.error_message = Some(failure.error.to_string());
                        record.updated_at = now_unix_seconds();
                        self.store.put(&record)?;
                    }
                    // Retryable-exhausted / outcome-unknown leave the record
                    // prepared/submitted so the same key resumes it.
                    return Err(WriteError::Submit(failure.error));
                }
            }
        }
    }

    /// Convenience write: `create_stream` under an optional idempotency key.
    #[allow(clippy::too_many_arguments)]
    pub fn create_stream<Sl, J>(
        &mut self,
        network_passphrase: &str,
        contract_id: &str,
        source_account: &str,
        params: Value,
        idempotency_key: Option<&str>,
        sleep: Sl,
        jitter: J,
    ) -> Result<WriteOutcome, WriteError<T::Error>>
    where
        Sl: FnMut(u64),
        J: FnMut() -> f64,
    {
        let mut request = WriteRequest::new(
            network_passphrase,
            contract_id,
            source_account,
            "create_stream",
            params,
        );
        request.idempotency_key = idempotency_key.map(str::to_string);
        self.execute(&request, sleep, jitter)
    }

    /// Convenience write: `withdraw` under an optional idempotency key.
    #[allow(clippy::too_many_arguments)]
    pub fn withdraw<Sl, J>(
        &mut self,
        network_passphrase: &str,
        contract_id: &str,
        source_account: &str,
        params: Value,
        idempotency_key: Option<&str>,
        sleep: Sl,
        jitter: J,
    ) -> Result<WriteOutcome, WriteError<T::Error>>
    where
        Sl: FnMut(u64),
        J: FnMut() -> f64,
    {
        let mut request = WriteRequest::new(
            network_passphrase,
            contract_id,
            source_account,
            "withdraw",
            params,
        );
        request.idempotency_key = idempotency_key.map(str::to_string);
        self.execute(&request, sleep, jitter)
    }
}

fn now_unix_seconds() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_secs())
        .unwrap_or(0)
}

fn sha256_hex(data: &[u8]) -> String {
    sha256(data)
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect()
}

/// Minimal SHA-256 (FIPS 180-4) so fingerprints match the Python/CLI
/// surfaces without a new dependency.
fn sha256(data: &[u8]) -> [u8; 32] {
    const K: [u32; 64] = [
        0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4,
        0xab1c5ed5, 0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe,
        0x9bdc06a7, 0xc19bf174, 0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f,
        0x4a7484aa, 0x5cb0a9dc, 0x76f988da, 0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7,
        0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967, 0x27b70a85, 0x2e1b2138, 0x4d2c6dfc,
        0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85, 0xa2bfe8a1, 0xa81a664b,
        0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070, 0x19a4c116,
        0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
        0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7,
        0xc67178f2,
    ];
    let mut state: [u32; 8] = [
        0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab,
        0x5be0cd19,
    ];
    let bit_len = (data.len() as u64).wrapping_mul(8);
    let mut padded = data.to_vec();
    padded.push(0x80);
    while padded.len() % 64 != 56 {
        padded.push(0);
    }
    padded.extend_from_slice(&bit_len.to_be_bytes());
    #[allow(clippy::chunks_exact_to_as_chunks)] // as_chunks needs a newer toolchain
    for chunk in padded.chunks_exact(64) {
        let mut w = [0u32; 64];
        for (index, word) in w.iter_mut().take(16).enumerate() {
            *word = u32::from_be_bytes([
                chunk[index * 4],
                chunk[index * 4 + 1],
                chunk[index * 4 + 2],
                chunk[index * 4 + 3],
            ]);
        }
        for index in 16..64 {
            let s0 = w[index - 15].rotate_right(7)
                ^ w[index - 15].rotate_right(18)
                ^ (w[index - 15] >> 3);
            let s1 = w[index - 2].rotate_right(17)
                ^ w[index - 2].rotate_right(19)
                ^ (w[index - 2] >> 10);
            w[index] = w[index - 16]
                .wrapping_add(s0)
                .wrapping_add(w[index - 7])
                .wrapping_add(s1);
        }
        let (mut a, mut b, mut c, mut d, mut e, mut f, mut g, mut h) = (
            state[0], state[1], state[2], state[3], state[4], state[5], state[6], state[7],
        );
        for index in 0..64 {
            let s1 = e.rotate_right(6) ^ e.rotate_right(11) ^ e.rotate_right(25);
            let ch = (e & f) ^ ((!e) & g);
            let temp1 = h
                .wrapping_add(s1)
                .wrapping_add(ch)
                .wrapping_add(K[index])
                .wrapping_add(w[index]);
            let s0 = a.rotate_right(2) ^ a.rotate_right(13) ^ a.rotate_right(22);
            let maj = (a & b) ^ (a & c) ^ (b & c);
            let temp2 = s0.wrapping_add(maj);
            h = g;
            g = f;
            f = e;
            e = d.wrapping_add(temp1);
            d = c;
            c = b;
            b = a;
            a = temp1.wrapping_add(temp2);
        }
        for (slot, value) in state.iter_mut().zip([a, b, c, d, e, f, g, h]) {
            *slot = slot.wrapping_add(value);
        }
    }
    let mut out = [0u8; 32];
    for (index, word) in state.iter().enumerate() {
        out[index * 4..index * 4 + 4].copy_from_slice(&word.to_be_bytes());
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sha256_matches_known_vectors() {
        assert_eq!(
            sha256_hex(b"abc"),
            "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
        );
        assert_eq!(
            sha256_hex(b""),
            "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"
        );
    }

    #[test]
    fn canonical_params_sorts_object_keys() {
        let a = serde_json::json!({"b": 1, "a": {"d": 2, "c": 3}});
        let b = serde_json::json!({"a": {"c": 3, "d": 2}, "b": 1});
        assert_eq!(canonical_params(&a), canonical_params(&b));
        assert_eq!(
            params_fingerprint("create_stream", &a),
            params_fingerprint("create_stream", &b)
        );
    }
}
