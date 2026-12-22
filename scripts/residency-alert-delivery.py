#!/usr/bin/env python3
"""Stage residency renewal alerts and verify delivery through a configured receiver."""
import argparse
from contextlib import closing
from datetime import datetime
import hashlib
import http.client
import json
import os
import re
import sqlite3
import stat
import sys
from urllib.parse import urlsplit
from uuid import UUID

RENEWAL_UNIT = "phab-residency-commercial-renew.service"
EVENT_TYPE = "residency_commercial_admission"
SOURCE = "padlhub-147"
TIMESTAMP = re.compile(r"\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?(?:Z|[+-]\d{2}:\d{2})")


def json_object(raw):
    try:
        value = json.loads(raw)
    except (TypeError, ValueError):
        return {}
    return value if isinstance(value, dict) else {}


def message_id(kind, source_id):
    return hashlib.sha256(f"{SOURCE}:{EVENT_TYPE}:{kind}:{source_id}".encode()).hexdigest()


def journal_alert(line):
    entry = json_object(line)
    if entry.get("_SYSTEMD_UNIT") != RENEWAL_UNIT:
        return None
    event = json_object(entry.get("MESSAGE"))
    if event.get("type") != EVENT_TYPE or event.get("state") != "ALERT":
        return None
    cursor = entry.get("__CURSOR")
    if not isinstance(cursor, str) or not re.fullmatch(r"[!-~]{1,1024}", cursor):
        raise ValueError("invalid_journal_cursor")
    code = event.get("code")
    if not isinstance(code, str) or not re.fullmatch(r"[A-Z][A-Z0-9_]{0,63}", code):
        code = "UNCLASSIFIED_ALERT"
    return message_id("journal", cursor), code, f"PadlHub 147 · алерт резидентства · {code}"


def test_alert(correlation_id):
    canonical = str(UUID(correlation_id))
    return (
        message_id("delivery-test", canonical),
        "DELIVERY_TEST",
        f"PadlHub 147 · проверка доставки алерта резидентства · {canonical}",
    )


def open_outbox(path):
    # The operator owns the parent directory and keeps the ledger on local persistent storage.
    fd = os.open(path, os.O_CREAT | os.O_RDWR | os.O_NOFOLLOW, 0o600)
    with os.fdopen(fd, "rb"):
        file = os.fstat(fd)
        if not stat.S_ISREG(file.st_mode) or file.st_uid != os.geteuid() or file.st_mode & 0o077:
            raise ValueError("untrusted_outbox")
    db = sqlite3.connect(path)
    db.row_factory = sqlite3.Row
    db.execute("PRAGMA synchronous = FULL")
    db.execute("""
        CREATE TABLE IF NOT EXISTS messages (
            id TEXT PRIMARY KEY, code TEXT NOT NULL, text TEXT NOT NULL,
            state TEXT NOT NULL DEFAULT 'QUEUED',
            endpoint TEXT, recipient TEXT, reason TEXT,
            provider_message_id TEXT, terminal_at TEXT
        )
    """)
    return db


def enqueue(db, alert):
    with db:
        db.execute("INSERT OR IGNORE INTO messages(id, code, text) VALUES (?, ?, ?)", alert)
    return alert[0]


def status(db, identifier):
    row = db.execute("""
        SELECT id AS messageId, code, state, reason, provider_message_id AS providerMessageId,
               terminal_at AS terminalAt FROM messages WHERE id = ?
    """, (identifier,)).fetchone()
    if row is None:
        raise ValueError("unknown_message")
    return dict(row)


class Receiver:
    def __init__(self, endpoint, recipient, token, *, allow_loopback_http=False):
        if any(c.isspace() or ord(c) < 33 for c in endpoint):
            raise ValueError("invalid_receiver_endpoint")
        url = urlsplit(endpoint.rstrip("/"))
        loopback = allow_loopback_http and url.scheme == "http" and url.hostname == "127.0.0.1"
        if ((url.scheme != "https" and not loopback) or url.username is not None
                or not url.hostname or url.query or url.fragment or not url.path):
            raise ValueError("invalid_receiver_endpoint")
        if not isinstance(recipient, str) or not re.fullmatch(r"[!-~]{1,256}", recipient):
            raise ValueError("invalid_receiver_recipient")
        if not isinstance(token, str) or not re.fullmatch(r"[!-~]{1,2048}", token):
            raise ValueError("receiver_token_required")
        self.endpoint = url.geturl()
        self.recipient = recipient
        self.token = token
        self.host = url.hostname
        self.port = url.port
        self.path = url.path
        self.connection_type = http.client.HTTPConnection if loopback else http.client.HTTPSConnection

    def request(self, method, identifier, payload=None):
        headers = {"Accept": "application/json", "Authorization": f"Bearer {self.token}"}
        connection = self.connection_type(self.host, self.port, timeout=5)
        try:
            if method == "POST":
                headers.update({"Content-Type": "application/json", "Idempotency-Key": identifier})
                connection.request("POST", self.path, json.dumps(payload).encode(), headers)
            else:
                connection.request("GET", f"{self.path}/{identifier}", headers=headers)
            response = connection.getresponse()
            if response.status == 202:
                return None, "receipt_pending"
            if response.status not in ({200, 201} if method == "POST" else {200}):
                return None, f"http_{response.status}"
            raw = response.read(8193)
            if len(raw) > 8192:
                return None, "invalid_receipt"
            return json_object(raw), None
        except TimeoutError:
            return None, "timeout"
        except (OSError, http.client.HTTPException):
            return None, "transport_error"
        finally:
            connection.close()


def terminal_receipt(receipt, receiver, identifier):
    if receipt.get("messageId") != identifier or receipt.get("recipient") != receiver.recipient:
        return None, "invalid_receipt_binding"
    if receipt.get("status") in ("accepted", "queued"):
        return None, "receipt_pending"
    delivery_status = receipt.get("status")
    provider_id, terminal_at = receipt.get("providerMessageId"), receipt.get("terminalAt")
    if (delivery_status not in ("delivered", "failed") or not isinstance(provider_id, str)
            or not re.fullmatch(r"[!-~]{1,256}", provider_id)
            or not isinstance(terminal_at, str) or not TIMESTAMP.fullmatch(terminal_at)):
        return None, "invalid_receipt"
    try:
        datetime.fromisoformat(terminal_at.replace("Z", "+00:00"))
    except ValueError:
        return None, "invalid_receipt"
    return (delivery_status.upper(), provider_id, terminal_at), None


def deliver(db, receiver, identifier, *, reconcile=False):
    row = db.execute("SELECT * FROM messages WHERE id = ?", (identifier,)).fetchone()
    if row is None:
        raise ValueError("unknown_message")
    if row["endpoint"] is not None and (row["endpoint"], row["recipient"]) != (receiver.endpoint, receiver.recipient):
        raise ValueError("receiver_binding_mismatch")

    if reconcile:
        if row["state"] != "RECONCILE":
            return status(db, identifier)
        receipt, reason = receiver.request("GET", identifier)
    else:
        with db:
            claimed = db.execute("""
                UPDATE messages SET state = 'RECONCILE', endpoint = ?, recipient = ?, reason = 'dispatch_claimed'
                WHERE id = ? AND state = 'QUEUED'
            """, (receiver.endpoint, receiver.recipient, identifier)).rowcount
        if not claimed:
            return status(db, identifier)
        payload = {
            "messageId": identifier, "recipient": receiver.recipient, "source": SOURCE,
            "type": EVENT_TYPE, "code": row["code"], "text": row["text"],
        }
        receipt, reason = receiver.request("POST", identifier, payload)

    terminal = None
    if receipt is not None:
        terminal, reason = terminal_receipt(receipt, receiver, identifier)
    with db:
        if terminal:
            db.execute("""
                UPDATE messages SET state = ?, provider_message_id = ?, terminal_at = ?, reason = NULL
                WHERE id = ? AND state = 'RECONCILE'
            """, (*terminal, identifier))
        else:
            db.execute("UPDATE messages SET reason = ? WHERE id = ? AND state = 'RECONCILE'", (reason, identifier))
    return status(db, identifier)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--db", required=True, help="Local persistent SQLite outbox")
    commands = parser.add_subparsers(dest="command", required=True)
    commands.add_parser("ingest-journal", help=f"Read journalctl -u {RENEWAL_UNIT} -o json from stdin")
    commands.add_parser("stage-test").add_argument("correlation_id")
    commands.add_parser("status").add_argument("message_id")
    for command in ("dispatch", "reconcile"):
        subparser = commands.add_parser(command)
        subparser.add_argument("message_id")
        subparser.add_argument("--receiver", required=True)
        subparser.add_argument("--recipient", required=True)
    args = parser.parse_args()
    with closing(open_outbox(args.db)) as db:
        if args.command == "ingest-journal":
            for line in sys.stdin:
                alert = journal_alert(line)
                if alert:
                    print(json.dumps({"messageId": enqueue(db, alert)}), flush=True)
            return 0
        if args.command == "stage-test":
            output = status(db, enqueue(db, test_alert(args.correlation_id)))
        elif args.command == "status":
            output = status(db, args.message_id)
        else:
            receiver = Receiver(args.receiver, args.recipient, os.environ.get("RESIDENCY_ALERT_RECEIVER_TOKEN"))
            output = deliver(db, receiver, args.message_id, reconcile=args.command == "reconcile")
        print(json.dumps(output))
        if args.command in ("dispatch", "reconcile"):
            return {"DELIVERED": 0, "RECONCILE": 2, "FAILED": 3}.get(output["state"], 1)
    return 0


if __name__ == "__main__":
    try:
        sys.exit(main())
    except (OSError, sqlite3.Error):
        print("outbox_io_error", file=sys.stderr)
        sys.exit(1)
    except ValueError as error:
        print(str(error), file=sys.stderr)
        sys.exit(1)
