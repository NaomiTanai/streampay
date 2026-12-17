/**
 * Client-side idempotency keys + persisted journal for CLI write commands
 * (issue #821).
 *
 * The contract has no idempotency registry: nothing on-chain deduplicates a
 * `create` or `withdraw` by a client key. The guarantee here is the client
 * half, mirroring the TypeScript SDK submit-retry pipeline (#497):
 *
 * - every submitting command carries a key (`--idempotency-key`, or
 *   auto-generated and reported in `--json` output), scoped to
 *   (network passphrase, contract, source account) — never global;
 * - each batch's signed envelope is journaled *before* it is sent, so a
 *   timeout, crash or rerun resumes by resending the byte-identical
 *   envelope (whose hash + sequence the network can include at most once)
 *   instead of rebuilding a second transaction;
 * - same key + same parameters replays the recorded outcome; same key +
 *   different parameters is a typed conflict (exit 5, `state_conflict`);
 * - records expire after a dedupe window (24h default), but expiry never
 *   silently resurrects a key: reuse raises unless the operator passes
 *   `--idempotency-allow-expired` after reconciling.
 *
 * The journal holds signed envelopes and outcomes — never signing secrets.
 * {@link redactSecrets} scrubs anything secret-shaped before every write as
 * defence in depth, and the file is `0600` in a `0700` directory.
 *
 * See docs/IDEMPOTENCY.md for the guarantee boundaries.
 */
import { createHash, randomUUID } from "node:crypto";
import {
  chmodSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  closeSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

export const DEFAULT_DEDUPE_WINDOW_MS = 24 * 60 * 60 * 1000;

const KEY_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
/** Stellar secret seed (`S...` strkey) or a bare 64-hex private key. */
const SECRET_PATTERN = /\bS[A-Z2-7]{55}\b|\b[0-9a-fA-F]{64}\b/g;

export type JournalState = "reserved" | "prepared" | "submitted" | "succeeded" | "failed";

export interface JournalBatch {
  /** Signed envelope XDR, journaled before the first send. */
  signedXdr: string;
  streamIds: string[];
  /** Simulated return value at prepare time (e.g. the new stream id). */
  returnValue: string | null;
  hash?: string;
  status: "prepared" | "submitted" | "succeeded";
  /** Simulation report captured at prepare time, for output reconstruction. */
  simulation?: unknown;
}

export interface JournalRecord {
  scope: string;
  key: string;
  command: string;
  fingerprint: string;
  state: JournalState;
  batches: JournalBatch[];
  /** Final `--json` result value, replayed verbatim on a same-key rerun. */
  result?: Record<string, unknown>;
  errorMessage?: string;
  errorCode?: string;
  attempts: number;
  createdAt: number;
  updatedAt: number;
  expiresAt: number;
}

interface JournalFile {
  version: 1;
  records: Record<string, JournalRecord>;
}

export class IdempotencyError extends Error {
  readonly code: "IDEMPOTENCY_CONFLICT" | "IDEMPOTENCY_EXPIRED" | "IDEMPOTENCY_INVALID_KEY";
  readonly machineCode: string;
  readonly idempotencyKey: string;

  constructor(
    code: IdempotencyError["code"],
    machineCode: string,
    key: string,
    message: string
  ) {
    super(message);
    this.code = code;
    this.machineCode = machineCode;
    this.idempotencyKey = key;
  }
}

export function generateIdempotencyKey(): string {
  return `sp-${randomUUID().replace(/-/g, "")}`;
}

export function validateIdempotencyKey(key: string): string {
  if (!KEY_PATTERN.test(key)) {
    throw new IdempotencyError(
      "IDEMPOTENCY_INVALID_KEY",
      "idempotency.invalid_key",
      key,
      `--idempotency-key must be 1-128 characters of [A-Za-z0-9._:-] starting with an alphanumeric`
    );
  }
  return key;
}

/** Scope a key to one account on one contract on one network. */
export function idempotencyScope(
  networkPassphrase: string,
  contractId: string,
  source: string
): string {
  const digest = createHash("sha256")
    .update([networkPassphrase, contractId, source].join("\n"))
    .digest("hex");
  return `${contractId}:${source}:${digest.slice(0, 16)}`;
}

/** Canonical JSON (sorted keys) so option order never changes the hash. */
export function canonicalParams(params: unknown): string {
  if (Array.isArray(params)) {
    return `[${params.map(canonicalParams).join(",")}]`;
  }
  if (params !== null && typeof params === "object") {
    const entries = Object.entries(params as Record<string, unknown>).sort(
      ([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)
    );
    return `{${entries
      .map(([key, value]) => `${JSON.stringify(key)}:${canonicalParams(value)}`)
      .join(",")}}`;
  }
  return JSON.stringify(params) ?? "null";
}

export function paramsFingerprint(command: string, params: unknown): string {
  return createHash("sha256")
    .update(`${command}\n${canonicalParams(params)}`)
    .digest("hex");
}

/**
 * Scrubs secret-shaped strings from anything about to be journaled. Signed
 * envelopes are base64 XDR and do not match; a stray secret seed or hex key
 * in a parameter/result is replaced rather than persisted.
 */
export function redactSecrets<T>(value: T): T {
  if (typeof value === "string") {
    return value.replace(SECRET_PATTERN, "[redacted]") as T;
  }
  if (Array.isArray(value)) {
    return value.map((entry) => redactSecrets(entry)) as T;
  }
  if (value !== null && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
      // `hash`/`fingerprint` are public 64-hex digests, not keys.
      out[key] =
        /secret|password|seed/i.test(key)
          ? "[redacted]"
          : key === "hash" || key === "fingerprint"
            ? entry
            : redactSecrets(entry);
    }
    return out as T;
  }
  return value;
}

/** Default journal location: `$XDG_STATE_HOME/streampay/idempotency.json`. */
export function defaultJournalPath(env: NodeJS.ProcessEnv = process.env): string {
  if (env.STREAMPAY_IDEMPOTENCY_JOURNAL) return env.STREAMPAY_IDEMPOTENCY_JOURNAL;
  const stateHome =
    env.XDG_STATE_HOME ??
    (process.platform === "win32"
      ? join(env.LOCALAPPDATA ?? homedir(), "streampay", "state")
      : join(homedir(), ".local", "state"));
  return join(stateHome, "streampay", "idempotency.json");
}

export class IdempotencyJournal {
  readonly path: string;

  constructor(path: string) {
    this.path = path;
  }

  private slot(scope: string, key: string): string {
    return `${scope}\n${key}`;
  }

  private load(): JournalFile {
    if (!existsSync(this.path)) return { version: 1, records: {} };
    const parsed = JSON.parse(readFileSync(this.path, "utf8")) as JournalFile;
    if (!parsed || typeof parsed !== "object" || typeof parsed.records !== "object") {
      throw new Error(`corrupt idempotency journal: ${this.path}`);
    }
    return parsed;
  }

  private save(file: JournalFile): void {
    const parent = dirname(this.path);
    mkdirSync(parent, { recursive: true, mode: 0o700 });
    if (process.platform !== "win32") {
      try {
        chmodSync(parent, 0o700);
      } catch {
        // Best effort: a pre-existing shared parent keeps its mode.
      }
    }
    const tmp = `${this.path}.tmp`;
    writeFileSync(tmp, `${JSON.stringify(redactSecrets(file), null, 2)}\n`, {
      mode: 0o600,
    });
    const fd = openSync(tmp, "r");
    try {
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(tmp, this.path);
    if (process.platform !== "win32") {
      chmodSync(this.path, 0o600);
      const dirFd = openSync(parent, "r");
      try {
        fsyncSync(dirFd);
      } finally {
        closeSync(dirFd);
      }
    }
  }

  get(scope: string, key: string): JournalRecord | undefined {
    return this.load().records[this.slot(scope, key)];
  }

  put(record: JournalRecord): void {
    const file = this.load();
    file.records[this.slot(record.scope, record.key)] = record;
    this.save(file);
  }

  delete(scope: string, key: string): void {
    const file = this.load();
    if (delete file.records[this.slot(scope, key)]) this.save(file);
  }
}

export function isExpired(record: JournalRecord, now: number): boolean {
  return record.expiresAt > 0 && now >= record.expiresAt;
}

/**
 * Retryable submission failures per the shared taxonomy (transport /
 * rate-limit only): HTTP 408/429/5xx, connection codes, timeouts. Contract
 * errors, validation and auth failures are never retried.
 */
export function isTransientRpcError(error: unknown): boolean {
  if (error === null || typeof error !== "object") return false;
  const record = error as {
    status?: unknown;
    code?: unknown;
    name?: unknown;
    message?: unknown;
    response?: { status?: unknown };
    cause?: unknown;
  };
  const status = record.response?.status ?? record.status;
  if (typeof status === "number") {
    return [408, 429, 500, 502, 503, 504].includes(status);
  }
  const transientCodes = new Set([
    "ECONNRESET",
    "ECONNREFUSED",
    "ECONNABORTED",
    "ETIMEDOUT",
    "EPIPE",
    "EAI_AGAIN",
    "ENETUNREACH",
    "EHOSTUNREACH",
    "ERR_NETWORK",
    "UND_ERR_SOCKET",
    "UND_ERR_CONNECT_TIMEOUT",
    "UND_ERR_HEADERS_TIMEOUT",
  ]);
  if (typeof record.code === "string" && transientCodes.has(record.code)) return true;
  if (record.name === "TimeoutError") return true;
  const message = typeof record.message === "string" ? record.message : "";
  if (/^timeout of \d+ms exceeded$/.test(message)) return true;
  if (record.name === "TypeError" && message === "fetch failed") return true;
  if (record.cause !== undefined && record.cause !== error) {
    return isTransientRpcError(record.cause);
  }
  return false;
}
