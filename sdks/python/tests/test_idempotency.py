"""Idempotency keys for Python write paths (issue #821).

The fake RPC models the network property the guarantee rests on: a signed
envelope can be applied at most once (same bytes -> DUPLICATE, no second
application), while a rebuilt envelope would apply again. Timeout-after-
submit is simulated by applying the envelope and then dropping the answer.
"""
import base64
import json
import os
import stat
import sys
import threading
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from tempfile import TemporaryDirectory

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from streampay import (  # noqa: E402
    Client,
    CreateStreamArgs,
    FileIdempotencyStore,
    IdempotencyConflict,
    IdempotencyKeyExpired,
    InMemoryIdempotencyStore,
    StreamPayError,
    WithdrawArgs,
)
from streampay.idempotency import idempotency_scope  # noqa: E402
from streampay.xdr import ScVal, encode_scval, u64_to_scval  # noqa: E402

CONTRACT = "CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAK3IM"
SENDER = "CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAHK3M"
RECIPIENT = "CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAITA4"
TOKEN = "CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD2KM"
ACCOUNT = "GDVEU3DD4KOFECV66VIHWEZOYX4ZKR3WV27L464SIIPOU2IUI3JCZA57"
ACCOUNT2 = "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF"


class FakeNetwork:
    """Shared ledger double: each distinct envelope applies at most once."""

    def __init__(self):
        self.applied = []  # envelopes actually applied, in order
        self.sends = []  # every sendTransaction envelope seen
        self.simulations = 0
        self.drop_next_send_answer = False
        self.confirm = True
        self.simulation_error = None
        self.fail_simulations = 0  # transient 500s before succeeding
        self.lock = threading.Lock()


def make_handler(network: FakeNetwork):
    class Handler(BaseHTTPRequestHandler):
        def log_message(self, *args):
            return

        def _reply(self, payload, status=200):
            body = json.dumps(payload).encode()
            self.send_response(status)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def do_POST(self):  # noqa: N802
            request = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
            method, params = request["method"], request.get("params", {})
            with network.lock:
                if method == "getAccount":
                    result = {"sequence": str(41 + len(network.applied))}
                elif method == "simulateTransaction":
                    network.simulations += 1
                    if network.fail_simulations > 0:
                        network.fail_simulations -= 1
                        return self._reply({"error": "boom"}, status=500)
                    if network.simulation_error:
                        result = {"error": network.simulation_error}
                    else:
                        result = {
                            "results": [
                                {
                                    "xdr": base64.b64encode(
                                        encode_scval(u64_to_scval(9))
                                    ).decode()
                                }
                            ]
                        }
                elif method == "sendTransaction":
                    envelope = params["transaction"]
                    network.sends.append(envelope)
                    if envelope in network.applied:
                        result = {"status": "DUPLICATE", "hash": "hash-1"}
                    else:
                        network.applied.append(envelope)
                        result = {"status": "PENDING", "hash": "hash-1"}
                    if network.drop_next_send_answer:
                        # Applied, but the client never learns: the classic
                        # timeout-after-submit.
                        network.drop_next_send_answer = False
                        return self._reply({"error": "gateway"}, status=502)
                elif method == "getTransaction":
                    result = {
                        "status": "SUCCESS" if network.confirm else "NOT_FOUND"
                    }
                else:  # pragma: no cover
                    result = {"error": f"unexpected {method}"}
            self._reply({"jsonrpc": "2.0", "id": request.get("id"), "result": result})

    return Handler


class FakeSigner:
    def __init__(self, account=ACCOUNT):
        self.account = account

    def public_key(self):
        return self.account

    def sign(self, envelope_xdr, network_passphrase):
        return envelope_xdr + ".signed"


def create_args(deposit=1):
    return CreateStreamArgs(
        sender=SENDER,
        recipient=RECIPIENT,
        token=TOKEN,
        deposit_amount=deposit,
        start_time=0,
        end_time=1,
        cancelable=True,
    )


class IdempotencyTest(unittest.TestCase):
    def setUp(self):
        self.network = FakeNetwork()
        self.server = ThreadingHTTPServer(("127.0.0.1", 0), make_handler(self.network))
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()
        self.url = f"http://127.0.0.1:{self.server.server_address[1]}"

    def tearDown(self):
        self.server.shutdown()
        self.thread.join(timeout=5)

    def client(self, store=None, signer=None, **kwargs):
        kwargs.setdefault("poll_interval", 0.001)
        kwargs.setdefault("poll_timeout", 0.05)
        kwargs.setdefault("sleep", lambda _s: None)
        kwargs.setdefault("random_fn", lambda: 0.0)
        return Client(
            CONTRACT,
            rpc_url=self.url,
            signer=signer or FakeSigner(),
            idempotency_store=store or InMemoryIdempotencyStore(),
            **kwargs,
        )

    def test_timeout_after_submit_retry_does_not_duplicate(self):
        self.network.drop_next_send_answer = True
        client = self.client()
        # Internal retry resends the identical envelope; network dedupes.
        self.assertEqual(
            client.create_stream(create_args(), idempotency_key="order-1"), 9
        )
        self.assertEqual(len(self.network.applied), 1)
        self.assertEqual(len(self.network.sends), 2)
        self.assertEqual(self.network.sends[0], self.network.sends[1])

    def test_same_key_same_params_replays_original_result(self):
        client = self.client()
        self.assertEqual(client.create_stream(create_args(), idempotency_key="k"), 9)
        sends = len(self.network.sends)
        self.assertEqual(client.create_stream(create_args(), idempotency_key="k"), 9)
        self.assertEqual(len(self.network.sends), sends)  # no resubmission

    def test_same_key_different_params_is_typed_conflict(self):
        client = self.client()
        client.create_stream(create_args(), idempotency_key="k")
        with self.assertRaises(IdempotencyConflict) as caught:
            client.create_stream(create_args(deposit=2), idempotency_key="k")
        self.assertEqual(caught.exception.machine_code, "idempotency.conflict")
        self.assertFalse(caught.exception.retryable)
        self.assertEqual(len(self.network.applied), 1)

    def test_key_scoped_per_account_not_global(self):
        store = InMemoryIdempotencyStore()
        self.client(store).create_stream(create_args(), idempotency_key="k")
        other = self.client(store, signer=FakeSigner(ACCOUNT2))
        # Same key, different account + different params: no collision.
        self.assertEqual(
            other.create_stream(create_args(deposit=2), idempotency_key="k"), 9
        )
        self.assertEqual(len(self.network.applied), 2)

    def test_auto_generated_key_is_exposed_and_unique(self):
        client = self.client()
        client.create_stream(create_args())
        first = client.last_write_idempotency_key
        client.create_stream(create_args())
        self.assertTrue(first)
        self.assertNotEqual(first, client.last_write_idempotency_key)
        self.assertEqual(len(self.network.applied), 2)

    def test_confirmation_timeout_then_same_key_resumes_without_duplicate(self):
        store = InMemoryIdempotencyStore()
        self.network.confirm = False
        client = self.client(store)
        with self.assertRaises(StreamPayError) as caught:
            client.create_stream(create_args(), idempotency_key="resume-me")
        self.assertEqual(caught.exception.idempotency_key, "resume-me")
        self.assertEqual(
            caught.exception.machine_code, "transport.confirmation_timeout"
        )
        self.network.confirm = True
        # A fresh client (process restart) over the same journal resumes.
        restarted = self.client(store)
        self.assertEqual(
            restarted.create_stream(create_args(), idempotency_key="resume-me"), 9
        )
        self.assertEqual(len(self.network.applied), 1)

    def test_crash_between_submit_and_outcome_journal_recovery(self):
        # Journal holds a prepared envelope whose send already landed but
        # whose outcome was never recorded (crash in between).
        with TemporaryDirectory() as tmp:
            path = Path(tmp) / "journal.json"
            store = FileIdempotencyStore(path)
            self.network.drop_next_send_answer = True
            client = self.client(store, retry_max_attempts=1)
            with self.assertRaises(StreamPayError):
                client.create_stream(create_args(), idempotency_key="crash-1")
            self.assertEqual(len(self.network.applied), 1)
            record = FileIdempotencyStore(path).get(
                idempotency_scope(client.network_passphrase, CONTRACT, ACCOUNT),
                "crash-1",
            )
            self.assertEqual(record.state, "prepared")
            self.assertTrue(record.signed_envelope_xdr)
            # Restart: new client + new store object over the same file.
            restarted = self.client(FileIdempotencyStore(path))
            self.assertEqual(
                restarted.create_stream(create_args(), idempotency_key="crash-1"), 9
            )
            self.assertEqual(len(self.network.applied), 1)  # still one stream
            self.assertEqual(self.network.sends[0], self.network.sends[1])
            if os.name == "posix":
                self.assertEqual(stat.S_IMODE(path.stat().st_mode), 0o600)

    def test_expired_key_is_not_silently_resurrected(self):
        clock = [1_000.0]
        client = self.client(
            dedupe_window_seconds=60, now_fn=lambda: clock[0]
        )
        client.create_stream(create_args(), idempotency_key="old")
        clock[0] += 61
        with self.assertRaises(IdempotencyKeyExpired):
            client.create_stream(create_args(), idempotency_key="old")
        self.assertEqual(len(self.network.applied), 1)
        # Explicit opt-in after reconciliation proceeds as a new operation.
        self.assertEqual(
            client.create_stream(
                create_args(),
                idempotency_key="old",
                allow_expired_idempotency_key=True,
            ),
            9,
        )
        self.assertEqual(len(self.network.applied), 2)

    def test_non_retryable_simulation_failure_not_retried_and_recorded(self):
        self.network.simulation_error = "HostError: Error(Contract, #5)"
        client = self.client()
        with self.assertRaises(StreamPayError):
            client.withdraw(
                WithdrawArgs(stream_id=1, amount=1), idempotency_key="w1"
            )
        self.assertEqual(self.network.simulations, 1)
        self.assertEqual(len(self.network.sends), 0)
        # Same key replays the recorded failure without re-simulating.
        with self.assertRaises(StreamPayError):
            client.withdraw(
                WithdrawArgs(stream_id=1, amount=1), idempotency_key="w1"
            )
        self.assertEqual(self.network.simulations, 1)

    def test_retryable_pre_submit_failure_retries_with_same_key(self):
        self.network.fail_simulations = 2
        client = self.client()
        self.assertEqual(
            client.create_stream(create_args(), idempotency_key="flaky"), 9
        )
        self.assertEqual(self.network.simulations, 3)
        self.assertEqual(len(self.network.applied), 1)

    def test_invalid_key_rejected(self):
        with self.assertRaises(ValueError):
            self.client().create_stream(create_args(), idempotency_key="bad key!")


if __name__ == "__main__":
    unittest.main()
