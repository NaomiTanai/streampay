//! Idempotency keys for Rust write paths (issue #821).
//!
//! The fixture submitter models the network property the guarantee rests
//! on: a signed envelope applies at most once (resending identical bytes is
//! a duplicate, not a second application), while a rebuilt envelope would
//! apply again. Timeout-after-submit = applied, answer lost.

use serde_json::{json, Value};
use streampay_sdk::{
    FileIdempotencyStore, IdempotencyError, InMemoryIdempotencyStore, WriteAttempt, WriteError,
    WriteExecutor, WriteFailure, WriteRequest, WriteTransport,
};

const PASSPHRASE: &str = "Test SDF Network ; September 2015";
const CONTRACT: &str = "CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAK3IM";
const ACCOUNT: &str = "GDVEU3DD4KOFECV66VIHWEZOYX4ZKR3WV27L464SIIPOU2IUI3JCZA57";
const ACCOUNT2: &str = "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF";

#[derive(Default)]
struct FixtureSubmitter {
    /// Envelopes actually applied by the "network", in order.
    applied: Vec<String>,
    /// Every send seen, including duplicate resends.
    sends: Vec<String>,
    /// Apply the next send, then report a retryable transport failure.
    drop_next_answer: bool,
    /// Fail terminally (contract rejection) on the next submit.
    reject_next: bool,
    sequence: u64,
}

impl WriteTransport for FixtureSubmitter {
    type Error = String;

    fn submit(
        &mut self,
        attempt: &mut WriteAttempt<'_, impl streampay_sdk::IdempotencyStore>,
        method: &str,
        params: &Value,
    ) -> Result<Value, WriteFailure<String>> {
        if self.reject_next {
            self.reject_next = false;
            return Err(WriteFailure::permanent(
                "simulation failed: StreamNotActive (#5)".to_string(),
            ));
        }
        // Resume the journaled envelope byte-for-byte; only build (with a
        // fresh sequence, hence different bytes) when none was journaled.
        let envelope = match attempt.signed_envelope_xdr() {
            Some(existing) => existing.to_string(),
            None => {
                self.sequence += 1;
                let built = format!("{method}:{params}:seq{}", self.sequence);
                attempt
                    .record_prepared(&built)
                    .map_err(|error| WriteFailure::unknown(error.to_string()))?;
                built
            }
        };
        self.sends.push(envelope.clone());
        if !self.applied.contains(&envelope) {
            self.applied.push(envelope);
        }
        if self.drop_next_answer {
            self.drop_next_answer = false;
            return Err(WriteFailure::retryable(
                "transport.network: timeout after submit".to_string(),
            ));
        }
        attempt
            .record_submitted("hash-1")
            .map_err(|error| WriteFailure::unknown(error.to_string()))?;
        Ok(json!(9))
    }
}

fn request(params: Value) -> WriteRequest {
    WriteRequest::new(PASSPHRASE, CONTRACT, ACCOUNT, "create_stream", params)
        .with_idempotency_key("order-1")
}

fn params(deposit: u64) -> Value {
    json!({"recipient": ACCOUNT2, "deposit": deposit, "days": 30})
}

#[test]
fn timeout_after_submit_retry_does_not_duplicate() {
    let submitter = FixtureSubmitter {
        drop_next_answer: true,
        ..Default::default()
    };
    let mut executor = WriteExecutor::new(InMemoryIdempotencyStore::new(), submitter);
    let outcome = executor
        .execute(&request(params(100)), |_| {}, || 0.0)
        .expect("retry resumes the identical envelope");
    assert_eq!(outcome.result, json!(9));
    assert_eq!(executor.transport().applied.len(), 1);
    assert_eq!(executor.transport().sends.len(), 2);
    assert_eq!(
        executor.transport().sends[0],
        executor.transport().sends[1],
        "retry must resend identical bytes, never rebuild"
    );
}

#[test]
fn same_key_same_params_replays_and_different_params_conflicts() {
    let mut executor =
        WriteExecutor::new(InMemoryIdempotencyStore::new(), FixtureSubmitter::default());
    let first = executor
        .execute(&request(params(100)), |_| {}, || 0.0)
        .unwrap();
    let replay = executor
        .execute(&request(params(100)), |_| {}, || 0.0)
        .unwrap();
    assert!(!first.replayed);
    assert!(replay.replayed);
    assert_eq!(replay.result, first.result);
    assert_eq!(
        executor.transport().sends.len(),
        1,
        "replay must not resend"
    );

    let conflict = executor.execute(&request(params(200)), |_| {}, || 0.0);
    assert!(matches!(
        conflict,
        Err(WriteError::Idempotency(IdempotencyError::Conflict { .. }))
    ));
    assert_eq!(executor.transport().applied.len(), 1);
}

#[test]
fn key_is_scoped_per_account_not_global() {
    let mut executor =
        WriteExecutor::new(InMemoryIdempotencyStore::new(), FixtureSubmitter::default());
    executor
        .execute(&request(params(100)), |_| {}, || 0.0)
        .unwrap();
    // Same key, different account and different params: no collision.
    let other = WriteRequest::new(PASSPHRASE, CONTRACT, ACCOUNT2, "create_stream", params(200))
        .with_idempotency_key("order-1");
    executor.execute(&other, |_| {}, || 0.0).unwrap();
    assert_eq!(executor.transport().applied.len(), 2);
}

#[test]
fn auto_generated_key_is_returned_and_unique() {
    let mut executor =
        WriteExecutor::new(InMemoryIdempotencyStore::new(), FixtureSubmitter::default());
    let bare = WriteRequest::new(PASSPHRASE, CONTRACT, ACCOUNT, "create_stream", params(100));
    let first = executor.execute(&bare, |_| {}, || 0.0).unwrap();
    let second = executor.execute(&bare, |_| {}, || 0.0).unwrap();
    assert!(first.key.starts_with("sp-"));
    assert_ne!(first.key, second.key);
    assert_eq!(executor.transport().applied.len(), 2);
}

#[test]
fn terminal_failure_is_recorded_and_replayed_without_resubmit() {
    let submitter = FixtureSubmitter {
        reject_next: true,
        ..Default::default()
    };
    let mut executor = WriteExecutor::new(InMemoryIdempotencyStore::new(), submitter);
    let first = executor.execute(&request(params(100)), |_| {}, || 0.0);
    assert!(matches!(first, Err(WriteError::Submit(_))));
    let replay = executor.execute(&request(params(100)), |_| {}, || 0.0);
    assert!(matches!(
        replay,
        Err(WriteError::Idempotency(
            IdempotencyError::RecordedFailure { .. }
        ))
    ));
    assert_eq!(executor.transport().applied.len(), 0);
}

#[test]
fn expired_key_is_not_silently_resurrected() {
    let mut executor =
        WriteExecutor::new(InMemoryIdempotencyStore::new(), FixtureSubmitter::default())
            .with_dedupe_window_seconds(60);
    let (mut sleep, mut jitter) = (|_| {}, || 0.0);
    executor
        .execute_at(&request(params(100)), 1_000, &mut sleep, &mut jitter)
        .unwrap();
    let expired = executor.execute_at(&request(params(100)), 1_061, &mut sleep, &mut jitter);
    assert!(matches!(
        expired,
        Err(WriteError::Idempotency(IdempotencyError::KeyExpired { .. }))
    ));
    assert_eq!(executor.transport().applied.len(), 1);
    // Explicit opt-in after reconciliation proceeds as a new operation.
    let mut opted_in = request(params(100));
    opted_in.allow_expired_key = true;
    executor
        .execute_at(&opted_in, 1_061, &mut sleep, &mut jitter)
        .unwrap();
    assert_eq!(executor.transport().applied.len(), 2);
}

#[test]
fn crash_between_submit_and_outcome_recovers_from_file_journal() {
    let dir = std::env::temp_dir().join(format!("streampay-idem-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    let path = dir.join("journal.json");

    // First "process": envelope applied, answer lost, retry budget of 1 so
    // the outcome is never recorded before the crash.
    let submitter = FixtureSubmitter {
        drop_next_answer: true,
        ..Default::default()
    };
    let mut executor = WriteExecutor::new(FileIdempotencyStore::new(&path), submitter).with_policy(
        streampay_sdk::RetryPolicy {
            max_attempts: 1,
            ..Default::default()
        },
    );
    assert!(executor
        .execute(&request(params(100)), |_| {}, || 0.0)
        .is_err());
    let applied = executor.transport().applied.clone();
    let sends = executor.transport().sends.clone();
    drop(executor);

    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let mode = std::fs::metadata(&path).unwrap().permissions().mode();
        assert_eq!(mode & 0o777, 0o600, "journal must be owner-only");
    }

    // Restarted process over the same journal + same network state: resumes
    // the journaled envelope instead of building a second stream.
    let mut submitter = FixtureSubmitter {
        applied,
        sends,
        ..Default::default()
    };
    submitter.sequence = 99; // a rebuild would produce different bytes
    let mut executor = WriteExecutor::new(FileIdempotencyStore::new(&path), submitter);
    let outcome = executor
        .execute(&request(params(100)), |_| {}, || 0.0)
        .expect("journal recovery resumes the prepared envelope");
    assert!(outcome.resumed);
    assert_eq!(executor.transport().applied.len(), 1, "still one stream");
    assert_eq!(executor.transport().sends[0], executor.transport().sends[1]);
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn invalid_key_is_rejected() {
    let mut executor =
        WriteExecutor::new(InMemoryIdempotencyStore::new(), FixtureSubmitter::default());
    let bad = WriteRequest::new(PASSPHRASE, CONTRACT, ACCOUNT, "create_stream", params(100))
        .with_idempotency_key("bad key!");
    assert!(matches!(
        executor.execute(&bad, |_| {}, || 0.0),
        Err(WriteError::Idempotency(IdempotencyError::InvalidKey { .. }))
    ));
}
