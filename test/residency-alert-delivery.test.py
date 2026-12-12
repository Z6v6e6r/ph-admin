import importlib.util
import json
from contextlib import closing
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
import subprocess
import sys
import tempfile
import threading
import unittest

SCRIPT = Path(__file__).parents[1] / "scripts" / "residency-alert-delivery.py"
spec = importlib.util.spec_from_file_location("residency_alert_delivery", SCRIPT)
delivery = importlib.util.module_from_spec(spec)
spec.loader.exec_module(delivery)

TEST_CORRELATION = "6a374fd0-ca3b-4b67-8bbc-950d1c70a1ef"


class ReceiverFixture:
    def __init__(self):
        self.posts = []
        self.reads = []
        self.post_response = (202, "accepted")
        self.get_response = (200, "delivered")
        self.post_started = threading.Event()
        self.allow_post_response = threading.Event()
        self.allow_post_response.set()

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *_):
                pass

            def do_POST(self):
                payload = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
                fixture.posts.append((self.path, self.headers["Idempotency-Key"], self.headers["Authorization"], payload))
                fixture.post_started.set()
                fixture.allow_post_response.wait(3)
                code, state = fixture.post_response
                if code is None:
                    self.close_connection = True
                    return
                self.respond(code, state, payload["messageId"])

            def do_GET(self):
                fixture.reads.append((self.path, self.headers["Authorization"]))
                self.respond(*fixture.get_response, self.path.rsplit("/", 1)[1])

            def respond(self, code, state, identifier):
                result = {"messageId": identifier, "recipient": "isolated-monitoring",
                          "status": state, "providerMessageId": "fixture-provider-1",
                          "terminalAt": "2026-12-04T04:00:00Z"}
                if state == "wrong_recipient":
                    result.update(status="delivered", recipient="foreign-monitoring")
                elif state == "no_delivery_time":
                    result.update(status="delivered", terminalAt="invalid")
                self.send_response(code)
                self.end_headers()
                self.wfile.write(json.dumps(result).encode())

        fixture = self
        self.server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.thread = threading.Thread(target=self.server.serve_forever)
        self.thread.start()
        self.endpoint = f"http://127.0.0.1:{self.server.server_port}/alerts"
        self.receiver = delivery.Receiver(
            self.endpoint, "isolated-monitoring", "isolated-fixture", allow_loopback_http=True,
        )

    def close(self):
        self.allow_post_response.set()
        self.server.shutdown()
        self.server.server_close()
        self.thread.join()


class DeliveryTest(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.path = Path(directory.name) / "alerts.sqlite"

    def stage(self):
        with closing(delivery.open_outbox(self.path)) as db:
            return delivery.enqueue(db, delivery.test_alert(TEST_CORRELATION))

    def fixture(self):
        fixture = ReceiverFixture()
        self.addCleanup(fixture.close)
        return fixture

    def send(self, fixture, identifier, *, reconcile=False):
        with closing(delivery.open_outbox(self.path)) as db:
            return delivery.deliver(db, fixture.receiver, identifier, reconcile=reconcile)

    def test_handles_only_renewal_alerts_and_deduplicates_by_journal_cursor(self):
        entry = {"_SYSTEMD_UNIT": delivery.RENEWAL_UNIT, "__CURSOR": "s=abc;i=123",
                 "MESSAGE": json.dumps({"type": delivery.EVENT_TYPE, "state": "ALERT",
                                        "code": "WORKER_HEARTBEAT_MISSING", "ignored": "extra details"})}
        alert = delivery.journal_alert(json.dumps(entry))
        self.assertEqual(alert[1:], ("WORKER_HEARTBEAT_MISSING", "PadlHub 147 · алерт резидентства · WORKER_HEARTBEAT_MISSING"))
        self.assertIsNone(delivery.journal_alert(json.dumps({**entry, "_SYSTEMD_UNIT": "another.service"})))
        self.assertIsNone(delivery.journal_alert(json.dumps({**entry, "MESSAGE": "{}"})))
        with self.assertRaisesRegex(ValueError, "invalid_journal_cursor"):
            delivery.journal_alert(json.dumps({**entry, "__CURSOR": None}))
        self.assertNotEqual(alert[0], delivery.journal_alert(json.dumps({**entry, "__CURSOR": "s=abc;i=124"}))[0])
        for _ in range(2):
            with closing(delivery.open_outbox(self.path)) as db:
                self.assertEqual(delivery.enqueue(db, alert), alert[0])
                self.assertEqual(db.execute("SELECT COUNT(*) FROM messages").fetchone()[0], 1)

    def test_cli_ingest_stage_and_status_share_durable_outbox(self):
        def run(*command, input_text=None):
            result = subprocess.run(
                [sys.executable, SCRIPT, "--db", self.path, *command],
                input=input_text, text=True, capture_output=True, check=True,
            )
            return json.loads(result.stdout)

        entry = {"_SYSTEMD_UNIT": delivery.RENEWAL_UNIT, "__CURSOR": "s=abc;i=123",
                 "MESSAGE": json.dumps({"type": delivery.EVENT_TYPE, "state": "ALERT",
                                        "code": "WORKER_HEARTBEAT_MISSING"})}
        alert = run("ingest-journal", input_text=json.dumps(entry) + "\n")
        self.assertEqual(run("status", alert["messageId"])["state"], "QUEUED")
        staged = run("stage-test", TEST_CORRELATION)
        self.assertNotEqual(staged["messageId"], alert["messageId"])
        self.assertEqual(staged["state"], "QUEUED")
        self.assertEqual(run("status", staged["messageId"]), staged)

    def test_one_post_then_readback_proves_exact_terminal_delivery(self):
        fixture = self.fixture()
        fixture.post_response = (202, "delivered")
        identifier = self.stage()
        self.assertEqual(identifier, self.stage())
        result = self.send(fixture, identifier)
        self.assertEqual((result["state"], result["reason"]), ("RECONCILE", "receipt_pending"))
        self.assertEqual(self.send(fixture, identifier), result)
        self.assertEqual(fixture.posts, [("/alerts", identifier, "Bearer isolated-fixture", {
            "messageId": identifier, "recipient": "isolated-monitoring", "source": "padlhub-147",
            "type": delivery.EVENT_TYPE, "code": "DELIVERY_TEST",
            "text": f"PadlHub 147 · проверка доставки алерта резидентства · {TEST_CORRELATION}",
        })])
        delivered = self.send(fixture, identifier, reconcile=True)
        self.assertEqual((delivered["state"], delivered["providerMessageId"], delivered["terminalAt"]),
                         ("DELIVERED", "fixture-provider-1", "2026-12-04T04:00:00Z"))
        self.assertEqual(self.send(fixture, identifier, reconcile=True), delivered)
        self.assertEqual(fixture.reads, [(f"/alerts/{identifier}", "Bearer isolated-fixture")])

    def test_lost_reply_and_invalid_receipts_never_replay_post(self):
        fixture = self.fixture()
        fixture.post_response = (None, None)
        identifier = self.stage()
        lost = self.send(fixture, identifier)
        self.assertEqual((lost["state"], lost["reason"]), ("RECONCILE", "transport_error"))
        self.assertEqual(self.send(fixture, identifier), lost)
        for response, reason in [
            ((404, "failed"), "http_404"),
            ((200, "wrong_recipient"), "invalid_receipt_binding"),
            ((200, "no_delivery_time"), "invalid_receipt"),
        ]:
            fixture.get_response = response
            result = self.send(fixture, identifier, reconcile=True)
            self.assertEqual((result["state"], result["reason"]), ("RECONCILE", reason))
        fixture.get_response = (200, "delivered")
        self.assertEqual(self.send(fixture, identifier, reconcile=True)["state"], "DELIVERED")
        self.assertEqual(len(fixture.posts), 1)

    def test_concurrent_dispatch_and_changed_route_cannot_send_duplicate(self):
        fixture = self.fixture()
        fixture.allow_post_response.clear()
        identifier = self.stage()
        results = []
        first = threading.Thread(target=lambda: results.append(self.send(fixture, identifier)))
        first.start()
        try:
            self.assertTrue(fixture.post_started.wait(3))
            self.assertEqual(self.send(fixture, identifier)["reason"], "dispatch_claimed")
            with closing(delivery.open_outbox(self.path)) as db:
                other = delivery.Receiver(fixture.endpoint, "another-recipient", "isolated-fixture", allow_loopback_http=True)
                with self.assertRaisesRegex(ValueError, "receiver_binding_mismatch"):
                    delivery.deliver(db, other, identifier, reconcile=True)
        finally:
            fixture.allow_post_response.set()
            first.join()
        self.assertEqual(results[0]["state"], "RECONCILE")
        self.assertEqual(len(fixture.posts), 1)
        self.assertEqual(fixture.reads, [])

    def test_terminal_failure_is_distinct_from_http_failure(self):
        fixture = self.fixture()
        fixture.post_response = (503, "failed")
        identifier = self.stage()
        failed_request = self.send(fixture, identifier)
        self.assertEqual((failed_request["state"], failed_request["reason"]), ("RECONCILE", "http_503"))
        fixture.get_response = (200, "failed")
        terminal = self.send(fixture, identifier, reconcile=True)
        self.assertEqual(terminal["state"], "FAILED")
        self.assertEqual(self.send(fixture, identifier), terminal)
        self.assertEqual(len(fixture.posts), 1)

    def test_network_cli_receiver_requires_https_and_authentication(self):
        with self.assertRaisesRegex(ValueError, "invalid_receiver_endpoint"):
            delivery.Receiver("http://127.0.0.1/alerts", "monitoring", "isolated-fixture")
        with self.assertRaisesRegex(ValueError, "receiver_token_required"):
            delivery.Receiver("https://example.invalid/alerts", "monitoring", None)


if __name__ == "__main__":
    unittest.main()
