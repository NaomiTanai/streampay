/**
 * Idempotency keys + journal for CLI write commands (issue #821).
 *
 * The mock RPC models the network property the guarantee rests on: a signed
 * envelope applies at most once (resending identical bytes is a duplicate),
 * while a rebuilt envelope would apply again. Timeout-after-submit is
 * simulated by applying the envelope and then answering HTTP 502.
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import {
  Keypair,
  SorobanDataBuilder,
  nativeToScVal,
  xdr,
} from "@stellar/stellar-sdk";
import {
  IdempotencyJournal,
  idempotencyScope,
  paramsFingerprint,
  redactSecrets,
} from "../src/idempotency.ts";
import { schemaError } from "./schema.ts";

const cliPath = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
const contract = "CBEPDNVYXQGWB5YUBXKJWYJA7OXTZW5LFLNO5JRRGE6Z6C5OSUZPCCEL";
const token = "CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD2KM";
const keypair = Keypair.random();

interface MockNetwork {
  url: string;
  applied: string[];
  sends: string[];
  dropNextSendAnswer: boolean;
  confirm: boolean;
  close: () => Promise<void>;
}

async function startMockNetwork(): Promise<MockNetwork> {
  const network: MockNetwork = {
    url: "",
    applied: [],
    sends: [],
    dropNextSendAnswer: false,
    confirm: true,
    close: async () => {},
  };
  const transactionData = new SorobanDataBuilder().build().toXDR("base64");
  const accountData = xdr.LedgerEntryData.account(
    new xdr.AccountEntry({
      accountId: keypair.xdrPublicKey(),
      balance: xdr.Int64.fromString("100000000"),
      seqNum: xdr.Int64.fromString("41"),
      numSubEntries: 0,
      inflationDest: null,
      flags: 0,
      homeDomain: "",
      thresholds: Buffer.alloc(4),
      signers: [],
      ext: xdr.AccountEntryExt.v0(),
    })
  ).toXDR("base64");

  const server = http.createServer((request, response) => {
    let body = "";
    request.on("data", (chunk) => (body += chunk));
    request.on("end", () => {
      const parsed = JSON.parse(body) as {
        id?: number;
        method?: string;
        params?: Record<string, unknown>;
      };
      const reply = (result: unknown, status = 200) => {
        response.statusCode = status;
        response.setHeader("content-type", "application/json");
        response.end(
          JSON.stringify({ jsonrpc: "2.0", id: parsed.id ?? 1, result })
        );
      };
      switch (parsed.method) {
        case "getLedgerEntries":
          reply({
            latestLedger: 100,
            entries: [
              {
                key: (parsed.params?.keys as string[])[0],
                xdr: accountData,
                lastModifiedLedgerSeq: 1,
              },
            ],
          });
          break;
        case "simulateTransaction":
          reply({
            latestLedger: 100,
            transactionData,
            minResourceFee: "100",
            events: [],
            results: [
              { auth: [], xdr: nativeToScVal(9n, { type: "u64" }).toXDR("base64") },
            ],
          });
          break;
        case "sendTransaction": {
          const envelope = String(parsed.params?.transaction);
          network.sends.push(envelope);
          const duplicate = network.applied.includes(envelope);
          if (!duplicate) network.applied.push(envelope);
          if (network.dropNextSendAnswer) {
            network.dropNextSendAnswer = false;
            reply({ error: "gateway" }, 502);
            break;
          }
          reply({
            status: duplicate ? "DUPLICATE" : "PENDING",
            hash: "ab".repeat(32),
            latestLedger: 100,
            latestLedgerCloseTime: 1_700_000_000,
          });
          break;
        }
        case "getTransaction":
          reply({
            status: network.confirm ? "SUCCESS" : "NOT_FOUND",
            latestLedger: 101,
            latestLedgerCloseTime: 1_700_000_005,
            oldestLedger: 1,
            oldestLedgerCloseTime: 1_699_000_000,
            ...(network.confirm
              ? {
                  ledger: 101,
                  createdAt: 1_700_000_005,
                  applicationOrder: 1,
                  feeBump: false,
                  envelopeXdr: network.applied.at(-1),
                  resultXdr: new xdr.TransactionResult({
                    feeCharged: xdr.Int64.fromString("100"),
                    result: xdr.TransactionResultResult.txSuccess([]),
                    ext: xdr.TransactionResultExt.v0(),
                  }).toXDR("base64"),
                  resultMetaXdr: xdr.TransactionMeta.v1(
                    new xdr.TransactionMetaV1({ txChanges: [], operations: [] })
                  ).toXDR("base64"),
                }
              : {}),
          });
          break;
        default:
          reply({ error: `unsupported ${parsed.method}` }, 400);
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  network.url = `http://127.0.0.1:${address.port}`;
  network.close = () =>
    new Promise<void>((resolve, reject) => {
      server.closeAllConnections();
      server.close((error) => (error ? reject(error) : resolve()));
    });
  return network;
}

async function runCli(
  network: MockNetwork,
  journalPath: string,
  extra: string[]
): Promise<{ code: number | null; stdout: string; stderr: string; json: Record<string, any> }> {
  // Async spawn: the mock RPC server lives in this process, so a blocking
  // spawnSync would starve it and hang every request.
  const child = spawn(
    process.execPath,
    [
      "--experimental-strip-types",
      cliPath,
      "--contract",
      contract,
      "--rpc-url",
      network.url,
      "--network",
      "testnet",
      "--json",
      "--idempotency-journal",
      journalPath,
      "create",
      "--token",
      token,
      "--recipient",
      keypair.publicKey(),
      "--deposit",
      "1000",
      "--days",
      "30",
      ...extra,
    ],
    {
      env: {
        ...process.env,
        STREAMPAY_SECRET_KEY: keypair.secret(),
        STREAMPAY_POLL_INTERVAL_MS: "10",
        STREAMPAY_RETRY_BASE_MS: "1",
        // Isolate from any developer profile/config on the host.
        XDG_CONFIG_HOME: mkdtempSync(join(tmpdir(), "streampay-cfg-")),
      },
    }
  );
  child.stdin.end();
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (chunk) => (stdout += chunk));
  child.stderr.on("data", (chunk) => (stderr += chunk));
  const code = await new Promise<number | null>((resolve, reject) => {
    child.on("error", reject);
    child.on("close", resolve);
  });
  return {
    code,
    stdout,
    stderr,
    json: JSON.parse(stdout.trim().split("\n").at(-1) ?? "{}"),
  };
}

function journalInTmp(): string {
  return join(mkdtempSync(join(tmpdir(), "streampay-journal-")), "idempotency.json");
}

test("timeout-after-submit: internal retry resends identical envelope, applies once", async () => {
  const network = await startMockNetwork();
  const journal = journalInTmp();
  try {
    network.dropNextSendAnswer = true;
    const run = await runCli(network, journal, ["--idempotency-key", "order-1"]);
    assert.equal(run.code, 0, run.stderr || run.stdout);
    assert.equal(schemaError(run.json), null, JSON.stringify(run.json));
    assert.equal(run.json.idempotency.key, "order-1");
    assert.equal(run.json.idempotency.outcome, "submitted");
    assert.equal(network.applied.length, 1);
    assert.equal(network.sends.length, 2);
    assert.equal(network.sends[0], network.sends[1]);
    // Journal is owner-only and never contains the signing secret.
    assert.equal(statSync(journal).mode & 0o777, 0o600);
    assert.ok(!readFileSync(journal, "utf8").includes(keypair.secret()));
  } finally {
    await network.close();
  }
});

test("same key + same params replays; different params conflicts (exit 5)", async () => {
  const network = await startMockNetwork();
  const journal = journalInTmp();
  try {
    const first = await runCli(network, journal, ["--idempotency-key", "order-2"]);
    assert.equal(first.code, 0, first.stderr || first.stdout);
    const replay = await runCli(network, journal, ["--idempotency-key", "order-2"]);
    assert.equal(replay.code, 0, replay.stderr || replay.stdout);
    assert.equal(replay.json.idempotency.outcome, "replayed");
    assert.deepEqual(replay.json.transactions, first.json.transactions);
    assert.equal(network.sends.length, 1, "replay must not resend");

    const conflict = await runCli(network, journal, [
      "--idempotency-key",
      "order-2",
      "--deposit",
      "2000",
    ]);
    // --deposit appears twice; the later flag wins in the parser, so the
    // fingerprint differs and the journal must reject it.
    assert.equal(conflict.code, 5, conflict.stdout);
    assert.equal(conflict.json.error.code, "IDEMPOTENCY_CONFLICT");
    assert.equal(conflict.json.error.category, "state_conflict");
    assert.equal(conflict.json.error.retryable, false);
    assert.equal(conflict.json.idempotency.key, "order-2");
    assert.equal(schemaError(conflict.json), null, JSON.stringify(conflict.json));
    assert.equal(network.applied.length, 1);
  } finally {
    await network.close();
  }
});

test("crash between submit and outcome: rerun resumes journaled envelope", async () => {
  const network = await startMockNetwork();
  const journal = journalInTmp();
  try {
    network.confirm = false; // submitted, never confirmed before "crash"
    const first = await runCli(network, journal, ["--idempotency-key", "crash-1"]);
    assert.notEqual(first.code, 0);
    assert.equal(first.json.error.code, "TIMEOUT");
    assert.equal(first.json.idempotency.key, "crash-1");
    assert.equal(network.applied.length, 1);

    network.confirm = true;
    const resumed = await runCli(network, journal, ["--idempotency-key", "crash-1"]);
    assert.equal(resumed.code, 0, resumed.stderr || resumed.stdout);
    assert.equal(resumed.json.idempotency.outcome, "resumed");
    assert.equal(schemaError(resumed.json), null, JSON.stringify(resumed.json));
    assert.equal(network.applied.length, 1, "resume must not duplicate");
    assert.equal(network.sends.at(-1), network.sends[0]);
  } finally {
    await network.close();
  }
});

test("auto-generated key is reported and journaled", async () => {
  const network = await startMockNetwork();
  const journal = journalInTmp();
  try {
    const run = await runCli(network, journal, []);
    assert.equal(run.code, 0, run.stderr || run.stdout);
    assert.match(run.json.idempotency.key, /^sp-[0-9a-f]{32}$/);
    const replay = await runCli(network, journal, [
      "--idempotency-key",
      run.json.idempotency.key,
    ]);
    assert.equal(replay.json.idempotency.outcome, "replayed");
    assert.equal(network.applied.length, 1);
  } finally {
    await network.close();
  }
});

test("expired key refuses silent reuse; explicit opt-in proceeds", async () => {
  const network = await startMockNetwork();
  const journal = journalInTmp();
  try {
    const first = await runCli(network, journal, ["--idempotency-key", "old-1"]);
    assert.equal(first.code, 0, first.stderr || first.stdout);
    // Age the record past its dedupe window.
    const file = JSON.parse(readFileSync(journal, "utf8"));
    for (const record of Object.values<any>(file.records)) {
      record.expiresAt = Date.now() - 1;
    }
    writeFileSync(journal, JSON.stringify(file));

    const expired = await runCli(network, journal, ["--idempotency-key", "old-1"]);
    assert.equal(expired.code, 5, expired.stdout);
    assert.equal(expired.json.error.code, "IDEMPOTENCY_EXPIRED");
    assert.equal(network.applied.length, 1);

    const optedIn = await runCli(network, journal, [
      "--idempotency-key",
      "old-1",
      "--idempotency-allow-expired",
    ]);
    assert.equal(optedIn.code, 0, optedIn.stderr || optedIn.stdout);
    assert.equal(network.applied.length, 2);
  } finally {
    await network.close();
  }
});

test("journal unit: scope isolation, fingerprint stability, secret redaction", () => {
  const journal = new IdempotencyJournal(journalInTmp());
  const scopeA = idempotencyScope("pass", contract, keypair.publicKey());
  const scopeB = idempotencyScope("pass", contract, Keypair.random().publicKey());
  assert.notEqual(scopeA, scopeB);
  assert.equal(
    paramsFingerprint("create", { b: 1, a: 2 }),
    paramsFingerprint("create", { a: 2, b: 1 })
  );
  journal.put({
    scope: scopeA,
    key: "k",
    command: "create",
    fingerprint: "f".repeat(64),
    state: "prepared",
    batches: [
      {
        signedXdr: "AAAA",
        streamIds: [],
        returnValue: null,
        hash: "ab".repeat(32),
        status: "submitted",
      },
    ],
    // Deliberately secret-shaped payloads must never reach disk.
    errorMessage: `leaked ${keypair.secret()}`,
    attempts: 1,
    createdAt: 0,
    updatedAt: 0,
    expiresAt: 1,
  });
  const raw = readFileSync(journal.path, "utf8");
  assert.ok(!raw.includes(keypair.secret()));
  assert.ok(raw.includes("[redacted]"));
  assert.ok(raw.includes("ab".repeat(32)), "public tx hash is kept");
  assert.equal(journal.get(scopeA, "k")?.state, "prepared");
  assert.equal(journal.get(scopeB, "k"), undefined);
  assert.deepEqual(redactSecrets({ secretKey: "x", nested: [keypair.secret()] }), {
    secretKey: "[redacted]",
    nested: ["[redacted]"],
  });
});
