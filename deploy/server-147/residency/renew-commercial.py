#!/usr/bin/python3
import argparse
import datetime as dt
import fcntl
import hashlib
import json
import os
from pathlib import Path
import re
import stat
import subprocess
import sys
import tempfile
import urllib.request

GATE = Path("/etc/phab-residency/admission-cup206")
LOCK = GATE.parent / ".seven-recovery.lock"
SEED = Path("/var/lib/phab-cup206-handoff/commercial-seed.json")
UNIT = "phab-api-cup206.service"
# Filled offline by stage.py from the verified release and incumbent policy.
SEED_SHA = None
EXCEPTION_ROTATION = None
APPROVED_OVERLAP = None
APPROVED_RIGHTS = None
SOURCE = None
MANIFEST_SHA = None
AUDITOR_SHA = None
AUDITOR = SEED.parent / f"renewal-audit-{AUDITOR_SHA}.cjs"

LEASE = dt.timedelta(hours=20)
RENEW_WITHIN = dt.timedelta(hours=4)
EXPECTED_ENV = {
    "SUBSCRIPTIONS_RESIDENCY_ADMISSION_CONTROL_FILE": str(GATE),
    "SUBSCRIPTIONS_RESIDENCY_PUBLIC_SCAN_MODE": "activate",
    "SUBSCRIPTIONS_RESIDENCY_BOOKING_CONTEXT_ENABLED": "true",
    "SUBSCRIPTIONS_RESIDENCY_SYNC_ENABLED": "true",
}


class GuardError(Exception):
    pass


def require(condition, code):
    if not condition:
        raise GuardError(code)


def now_utc():
    return dt.datetime.now(dt.timezone.utc)


def utc(value):
    return value.isoformat(timespec="milliseconds").replace("+00:00", "Z")


def parse_utc(value):
    try:
        require(isinstance(value, str) and value.endswith("Z"), "INVALID_TIMESTAMP")
        result = dt.datetime.fromisoformat(value[:-1] + "+00:00")
        require(utc(result) == value, "INVALID_TIMESTAMP")
        return result
    except (TypeError, ValueError):
        raise GuardError("INVALID_TIMESTAMP") from None


def read_private(path):
    with os.fdopen(os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK), "rb") as stream:
        info = os.fstat(stream.fileno())
        require(info.st_uid == 0 and stat.S_ISREG(info.st_mode)
                and stat.S_IMODE(info.st_mode) == 0o600 and 4 <= info.st_size <= 1024,
                "CONTROL_FILE_UNTRUSTED")
        data = stream.read(1025)
        require(len(data) == info.st_size, "CONTROL_FILE_CHANGED")
        return data


def continuous_grant(approved, existing):
    require(set(approved) == {"version", "mode", "scope", "tenantId", "policyDigest",
                              "issuedAt", "paidFrom", "expiresAt"}
            and approved["version"] == 1 and type(approved["version"]) is int
            and approved["mode"] == "autoactivate-paid" and approved["scope"] == "tenant"
            and isinstance(approved["tenantId"], str) and approved["tenantId"]
            and re.fullmatch(r"sha256:[a-f0-9]{64}", approved["policyDigest"]), "INVALID_TENANT_SEED")
    return {**approved, "version": 2, "issuedAt": existing["issuedAt"], "expiresAt": None}


def prepare(seed, current, now):
    require(hashlib.sha256(seed).hexdigest() == SEED_SHA, "SEED_MISMATCH")
    approved = json.loads(seed)
    if current.strip() == b"stop":
        return "operator_stop", None, None
    existing = json.loads(current)
    require(isinstance(existing, dict) and existing.keys() == approved.keys(),
            "UNMANAGED_ADMISSION")
    if existing.get("version") == 2:
        require(type(existing["version"]) is int and existing == continuous_grant(approved, existing),
                "SCOPE_DRIFT")
        require(parse_utc(approved["paidFrom"]) <= parse_utc(existing["issuedAt"]) <= now,
                "INVALID_WINDOW_START")
        return "valid", existing, None
    require(all(existing[key] == approved[key] for key in approved
                if key not in {"issuedAt", "expiresAt"}), "SCOPE_DRIFT")
    start = parse_utc(existing["issuedAt"])
    end = parse_utc(existing["expiresAt"])
    require(parse_utc(approved["paidFrom"]) <= start <= now, "INVALID_WINDOW_START")
    require(current == seed or end - start == LEASE, "UNMANAGED_WINDOW")
    require(end > now, "WINDOW_EXPIRED_RECONCILE_FIRST")
    if end - now > RENEW_WITHIN:
        return "valid", existing, None
    candidate = {**existing, "issuedAt": utc(now), "expiresAt": utc(now + LEASE)}
    return "renewed", candidate, utc(end)


def replace_checked(path, expected, data, previous_expiry=None, reader=None, snapshot=None):
    read = read_private if reader is None else lambda target: reader(target, 65536)
    fd, pending = tempfile.mkstemp(prefix=".commercial-renew-", dir=path.parent)
    try:
        with os.fdopen(fd, "wb") as stream:
            stream.write(data)
            stream.flush()
            os.fsync(stream.fileno())
        require(read(path) == expected, "CONCURRENT_CONTROL_CHANGE")
        if previous_expiry is not None:
            require(now_utc() < parse_utc(previous_expiry), "WINDOW_EXPIRED_RECONCILE_FIRST")
        if snapshot is not None:
            require_decisions(snapshot)
        os.replace(pending, path)
        dir_fd = os.open(path.parent, os.O_DIRECTORY)
        try:
            os.fsync(dir_fd)
        finally:
            os.close(dir_fd)
        require(read(path) == data, "READBACK_MISMATCH")
    finally:
        Path(pending).unlink(missing_ok=True)
    return hashlib.sha256(data).hexdigest()


def command(argv):
    return subprocess.check_output(argv, text=True, timeout=8)


def verify_release(root, source, digest, full=False):
    raw = (root / "runtime-manifest.json").read_bytes()
    require(hashlib.sha256(raw).hexdigest() == digest, "MANIFEST_DRIFT")
    manifest = json.loads(raw)
    require(manifest["schema"] == "PHAB_CUP_RUNTIME_RELEASE_V1"
            and manifest["repository"] == "Z6v6e6r/ph-admin" and manifest["sourceCommit"] == source
            and manifest["configurationIncluded"] is False and manifest["databaseChanges"] is False,
            "SOURCE_DRIFT")
    files = {row["path"]: row["sha256"] for row in manifest["files"]}
    required = {"dist/main.js", "dist/subscriptions/residency-provider-sync.service.js",
                "dist/tournaments/tournament-level-admission.js", "dist/tournaments/residency-fpr-v5.js",
                "dist/integrations/viva/viva-admin.service.js", "package.json", "package-lock.json"}
    require(required <= files.keys() and len(files) == len(manifest["files"]), "INCOMPLETE_RELEASE")
    # Full inventory at staging. Recheck executable application code at every tick.
    expected = set(files) if full else {name for name in files if name.startswith("dist/")}
    base = root if full else root / "dist"
    actual = set()
    require(not base.is_symlink() and base.is_dir(), "UNTRUSTED_RELEASE")
    for item in base.rglob("*"):
        require(not item.is_symlink(), "UNTRUSTED_RELEASE")
        if item.is_dir():
            continue
        name = item.relative_to(root).as_posix()
        if name == "runtime-manifest.json":
            continue
        require(item.is_file() and name in expected
                and hashlib.sha256(item.read_bytes()).hexdigest() == files[name], "FILE_DRIFT")
        actual.add(name)
    require(expected == actual, "INCOMPLETE_RELEASE")


# This ledger is read only by the root guard, never by the payment/entitlement writer.
# The same lock protects STOP, the admission and operator decisions.
def digest(value):
    return "sha256:" + hashlib.sha256(json.dumps(value, separators=(",", ":"), sort_keys=True).encode()).hexdigest()


def proof_key(row):
    require(isinstance(row, dict) and set(row) == {"proof", "purchase", "until"}
            and isinstance(row["purchase"], str) and re.fullmatch("sha256:[0-9a-f]{64}", row["purchase"])
            and isinstance(row["proof"], str) and re.fullmatch("sha256:[0-9a-f]{64}", row["proof"]),
            "EXCEPTION_PROOF")
    parse_utc(row["until"])
    return row["purchase"] + "/" + row["proof"] + "/" + row["until"]


def validate_rotation(pin, current_seed):
    require(isinstance(pin, dict) and set(pin) == {"previousSeed", "currentSeed", "length", "revision"}
            and all(isinstance(pin[k], str) and re.fullmatch("[a-f0-9]{64}", pin[k])
                    for k in ("previousSeed", "currentSeed"))
            and pin["previousSeed"] != current_seed == pin["currentSeed"]
            and type(pin["length"]) is int and pin["length"] > 0
            and isinstance(pin["revision"], str) and re.fullmatch("sha256:[a-f0-9]{64}", pin["revision"]),
            "EXCEPTION_ROTATION")


def decisions(events, now):
    require(isinstance(events, list), "EXCEPTION_HISTORY")
    latest = {}
    pin = EXCEPTION_ROTATION
    if pin is not None:
        validate_rotation(pin, SEED_SHA)
        require(len(events) >= pin["length"], "EXCEPTION_HISTORY_TRUNCATED")
    previous = digest(["residency-exceptions-v1", pin["previousSeed"] if pin else SEED_SHA])
    last_time = None
    for index, event in enumerate(events, 1):
        require(isinstance(event, dict) and set(event) == {
            "previous", "case", "action", "actorDigest", "basisDigest", "at", "validUntil"
        } and event["previous"] == previous, "EXCEPTION_CHAIN")
        key = proof_key(event["case"])
        for name in ("actorDigest", "basisDigest"):
            require(isinstance(event[name], str) and re.fullmatch("sha256:[0-9a-f]{64}", event[name]),
                    "EXCEPTION_AUTHORITY")
        at = parse_utc(event["at"])
        require((last_time is None or last_time <= at) and at <= now, "EXCEPTION_TIME")
        last_time = at
        prior = latest.get(key, {}).get("action")
        action = event["action"]
        if action == "CONFIRM_EARLY_EXPIRY":
            require(prior == "REVIEW" and event["basisDigest"] != latest[key]["basisDigest"]
                    and at < parse_utc(event["validUntil"]) <= parse_utc(event["case"]["until"]),
                    "EXCEPTION_NOT_REVIEWED")
        else:
            require(event["validUntil"] is None and (
                (action == "REVIEW" and prior in (None, "REVOKE") and at < parse_utc(event["case"]["until"]))
                or (action == "REVOKE" and prior in ("REVIEW", "CONFIRM_EARLY_EXPIRY"))),
                "EXCEPTION_TRANSITION")
        latest[key] = event
        previous = digest(event)
        if pin and index == pin["length"]:
            # Replay history from the independently pinned seed. Never inherit grants,
            # pending reviews or commands referring to the pre-rotation revision.
            require(previous == pin["revision"], "EXCEPTION_CHECKPOINT")
            previous = digest(["residency-exceptions-rotation-v1", previous, SEED_SHA])
            latest.clear()
    active = sorted(key for key, event in latest.items()
                    if event["action"] == "CONFIRM_EARLY_EXPIRY" and now < parse_utc(event["validUntil"]))
    require(len({k.split("/")[0] for k in active}) == len(active), "EXCEPTION_DUPLICATE_PURCHASE")
    return previous, active


def ledger_bytes(path):
    try:
        info = path.lstat()
    except FileNotFoundError:
        return b""
    require(info.st_nlink == 1, "EXCEPTION_LINK")
    return read_managed(path, 1024 * 1024)


def ledger(now):
    path = SEED.with_name("expired-decisions.json")
    raw = ledger_bytes(path)
    events = json.loads(raw) if raw else []
    require(not raw or raw == encode_events(events), "EXCEPTION_FORMAT")
    return path, raw, events, decisions(events, now)


def payment_rechecks(events):
    # Revoke and review change decision authority, never the obligation to read Viva.
    return sorted({event["case"]["purchase"] for event in events})


def check_settlements(scan, events):
    skipped = scan.get("settledPayments", 0)  # Legacy full scans have no shortcut.
    require(type(skipped) is int and type(scan.get("activeRights")) is int
            and 0 <= skipped <= scan["activeRights"], "SETTLEMENT_COUNT")
    if skipped:
        require(scan.get("paymentRecheckDigest") == digest(payment_rechecks(events)), "PAYMENT_RECHECK_DRIFT")


def encode_events(events):
    return (json.dumps(events, sort_keys=True, separators=(",", ":")) + "\n").encode()


def decision_input(stream):
    def unique(pairs):
        obj = dict(pairs)
        require(len(obj) == len(pairs), "EXCEPTION_DUPLICATE_KEY")
        return obj
    raw = stream.read(4097)
    require(0 < len(raw) <= 4096, "EXCEPTION_REQUEST")
    result = json.loads(raw, object_pairs_hook=unique)
    require(isinstance(result, dict), "EXCEPTION_REQUEST")
    return result


def record_decision(request, now, candidates):
    path, raw, events, _ = ledger(now)
    require(isinstance(request, dict) and "at" not in request, "EXCEPTION_REQUEST")
    event = dict(request, at=utc(now))
    updated = events + [event]
    head, active = decisions(updated, now)
    if event["action"] != "REVOKE":
        require(event["case"] in candidates, "EXCEPTION_SCAN_DRIFT")
    data = encode_events(updated)
    # Reserve room for revocation of every outstanding decision.
    require(len(data) <= (1024 if event["action"] == "REVOKE" else 512) * 1024, "EXCEPTION_ARCHIVE_REQUIRED")
    require(read_private(GATE).strip() == b"stop", "EXCEPTION_STOP_REQUIRED")
    replace_checked(path, raw, data, reader=lambda target, _: ledger_bytes(target))
    return dict(type="residency_exception_decision", action=event["action"], revision=head,
                approvedExceptions=len(active))


def explain(scan, snapshot):
    head, approved = snapshot
    n = len(approved)
    fields = ("confirmedPayments", "activeRights", "paidWithoutRights", "withinGrace")
    require(all(type(scan.get(k)) is int and scan[k] >= 0 for k in fields)
            and scan["confirmedPayments"] > 0 and scan["withinGrace"] == 0
            and scan["confirmedPayments"] == scan["activeRights"] + n
            and scan["paidWithoutRights"] == n, "UNRECONCILED_PAYMENTS")
    require(type(scan.get("expiredCandidates", 0)) is int and scan.get("expiredCandidates", 0) == n
            and scan.get("expiredSet", digest([])) == digest(approved), "EXCEPTION_SCAN_DRIFT")
    return dict(exceptionRevision=head, approvedExceptions=n, unresolved=0)


def require_decisions(snapshot):
    require(ledger(now_utc())[3] == snapshot, "EXCEPTION_DECISIONS_CHANGED")


def expected_pairs(now):
    return [pair for pair in APPROVED_OVERLAP if all(parse_utc(row["until"]) > now for row in pair)]


def check_runtime(tenant):
    pid, source, latest = read_runtime_scan(tenant)
    explain(latest, ledger(now_utc())[3])
    return pid, source, latest


def read_runtime_scan(tenant):
    pid = command(["/usr/bin/systemctl", "show", UNIT, "-p", "MainPID", "--value"]).strip()
    require(pid.isdecimal() and int(pid) > 1, "WRITER_UNAVAILABLE")
    proc = Path("/proc") / pid
    release = (proc / "cwd").resolve(strict=True)
    source = SOURCE
    require(release == Path("/opt/ph-admin-releases") / f"ph-admin-backend-{source}", "RUNTIME_DRIFT")
    verify_release(release, source, MANIFEST_SHA)
    require(hashlib.sha256(read_managed(AUDITOR, 65536)).hexdigest() == AUDITOR_SHA, "AUDIT_SCRIPT_DRIFT")
    listener = command(["/usr/bin/ss", "-H", "-ltnp", "sport = :3000"]).splitlines()
    require(len(listener) == 1 and f"pid={pid}," in listener[0], "SERVING_WRITER_MISMATCH")
    relevant = {**EXPECTED_ENV, "SUBSCRIPTIONS_RUNTIME_TENANT_ID": tenant}
    environment = (proc / "environ").read_bytes().split(b"\0")
    for key, value in relevant.items():
        name = f"{key}=".encode()
        require([entry for entry in environment if entry.startswith(name)]
                == [f"{key}={value}".encode()], "WRITER_CONFIG_DRIFT")
    with urllib.request.urlopen("http://127.0.0.1:3000/api/health", timeout=5) as response:
        require(response.status == 200 and json.load(response)["status"] == "ok", "UNHEALTHY")
    invocation, _ = service_identity(pid)
    history = command(["/usr/bin/journalctl", "-u", UNIT, f"_PID={pid}",
                       f"_SYSTEMD_INVOCATION_ID={invocation}", "--since",
                       "8 minutes ago", "--no-pager", "-o", "cat", "--no-hostname"])
    scan_prefix = '{"type":"residency_public_viva"'
    scans = []
    for line in history.splitlines():
        if scan_prefix in line:
            scan, _ = json.JSONDecoder().raw_decode(line[line.index(scan_prefix):])
            if scan.get("state") != "IN_PROGRESS":
                scans.append(scan)
    require(scans, "WORKER_HEARTBEAT_MISSING")
    latest = scans[-1]
    require(latest.get("mode") == "activate" and latest.get("state") in {"CLEAR", "ALERT"}
            and all(latest.get(key) == 0 for key in
                    ("remainingPayments", "unverified", "noIssuedInstance"))
            and type(latest.get("competingClients")) is int
            and latest["competingClients"] == len({pair[0]["holder"] for pair in expected_pairs(now_utc())})
            and type(latest.get("paidWithoutRights")) is int
            and latest["paidWithoutRights"] >= 0,
            "WORKER_SCAN_ANOMALY")
    check_settlements(latest, ledger(now_utc())[2])
    require(service_identity(pid)[0] == invocation, "RUNTIME_GENERATION_DRIFT")
    latest["workerGeneration"] = digest([invocation, MANIFEST_SHA, AUDITOR_SHA])
    return pid, source, latest


def service_identity(pid):
    fields = dict(line.split('=', 1) for line in command(['/usr/bin/systemctl', 'show', UNIT,
        '-pMainPID', '-pInvocationID', '-pActiveState', '-pWorkingDirectory']).splitlines())
    proc = Path('/proc') / pid
    require(fields['MainPID'] == pid and fields['ActiveState'] == 'active'
            and len(fields['InvocationID']) == 32 and (proc / 'cwd').resolve() == Path(fields['WorkingDirectory']),
            'RUNTIME_GENERATION_DRIFT')
    start = (proc / 'stat').read_text().rsplit(')', 1)[1].split()[19]
    return fields['InvocationID'], start


def require_sealed_cohort(audit, admission, source, scan, started_after, now, snapshot=None):
    started = parse_utc(audit['startedAt'])
    completed = parse_utc(audit['completedAt'])
    require(started_after <= started <= completed <= now < completed + dt.timedelta(seconds=30), 'AUDIT_STALE')
    require(audit['version'] == 1 and audit['source'] == source and audit['expectedStudios'] == 28
            and admission['paidFrom'] == audit['paidFrom'] and admission['expiresAt'] == audit['oldExpiry'],
            'AUDIT_SCOPE_DRIFT')
    counts = audit['counts']
    if snapshot is None:
        snapshot = ledger(now)[3]
    explain(scan, snapshot)
    expired = sorted(proof_key(row) for row in audit.get("expired", []))
    require(len({k.split('/')[0] for k in expired}) == len(expired) and expired == snapshot[1], "EXCEPTION_AUDIT_DRIFT")
    require(all(type(counts.get(k)) is int and counts[k] >= 0
                for k in ("confirmed", "errors", "active", "references", "excluded"))
            and counts['errors'] == 0 and counts['confirmed'] == counts['active'] + len(expired)
            and counts['references'] == counts['confirmed'] + counts['excluded']
            and scan['confirmedPayments'] == counts['confirmed'] and scan['activeRights'] == counts['active']
            and scan['withinGrace'] == 0,
            'AUDIT_COHORT_DRIFT')
    # Expired purchases leave the 30-day scan. Audit readers can finish in either order.
    pairs = expected_pairs(now)
    rights = [row for row in APPROVED_RIGHTS if parse_utc(row['until']) > now]
    canonical = lambda row: json.dumps(row, sort_keys=True)
    require(scan['competingClients'] == len({pair[0]['holder'] for pair in pairs})
            and sorted(audit['overlapping'], key=canonical) == sorted(pairs, key=canonical)
            and sorted(audit['verifiedRights'], key=canonical) == sorted(rights, key=canonical),
            'AUDIT_UNAPPROVED_OVERLAP')


def verify_overlap(admission, pid, source, current, acceptance=False, review=False):
    snapshot = ledger(now_utc())[3]
    identity = service_identity(pid)
    proc = Path('/proc') / pid
    raw = read_managed(AUDITOR, 65536)
    require(hashlib.sha256(raw).hexdigest() == AUDITOR_SHA, 'AUDIT_SCRIPT_DRIFT')
    env = dict(item.split('=', 1) for item in (proc / 'environ').read_bytes().decode().split(chr(0)) if '=' in item)
    # CLI settings inherited by Nest are only configuration. Do not allow Node preload or inspector hooks.
    env.pop('NODE_OPTIONS', None)
    started = parse_utc(utc(now_utc()))
    scope = dict(source=source, acceptance=acceptance, manifest=MANIFEST_SHA, paidFrom=admission["paidFrom"],
                 approvedRefs=[row["ref"] for row in APPROVED_RIGHTS])
    if current.strip() == b"stop":
        scope["stoppedSeed"] = admission
    raw = ("const scope = " + json.dumps(scope) + ";\n").encode() + raw
    # Preserve the shorter limit for timed renewals and stopped inventories.
    timeout = 245 if admission.get("version") == 2 and "stoppedSeed" not in scope else 150
    result = subprocess.run([str((proc / 'exe').resolve()), '-'], input=raw, cwd=(proc / 'cwd').resolve(), env=env,
        check=True, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, timeout=timeout)
    require(0 < len(result.stdout) < 32768, 'AUDIT_OUTPUT')
    audit = json.loads(result.stdout)
    new_pid, new_source, scan = read_runtime_scan(admission['tenantId'])
    require(read_private(GATE) == current and (new_pid, new_source) == (pid, source)
            and service_identity(pid) == identity, 'RUNTIME_GENERATION_DRIFT')
    require_decisions(snapshot)
    if review:
        require(current.strip() == b"stop", "EXCEPTION_STOP_REQUIRED")
        # No grant. A review inventory is not an acceptance receipt.
        keys = sorted(proof_key(row) for row in audit["expired"])
        require(len(keys) == len(set(keys)) and scan.get("expiredCandidates") == len(keys)
                and scan.get("expiredSet") == digest(keys), "EXCEPTION_SCAN_DRIFT")
        # Temporary comparison only. An inventory does not approve any of these rows.
        require_sealed_cohort(audit, admission, source, scan, started, now_utc(), (snapshot[0], keys))
        return audit["expired"]
    require_sealed_cohort(audit, admission, source, scan, started, now_utc(), snapshot)
    return result.stdout, parse_utc(audit['completedAt'])


def read_managed(path, limit):
    with os.fdopen(os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK), 'rb') as stream:
        info = os.fstat(stream.fileno())
        require(info.st_uid == 0 and stat.S_ISREG(info.st_mode) and stat.S_IMODE(info.st_mode) == 0o600
                and 0 < info.st_size <= limit, 'AUDIT_FILE_UNTRUSTED')
        data = stream.read(limit + 1)
        require(len(data) == info.st_size, 'AUDIT_FILE_CHANGED')
        return data


def matches_receipt(row, admission, snapshot, scan):
    return (row.get("type") == "residency_commercial_admission"
            and row.get("state") in {"valid", "renewed"} and row.get("source") == SOURCE
            and row.get("issuedAt") == admission["issuedAt"] and row.get("paidFrom") == admission["paidFrom"]
            and "expiresAt" in row and row["expiresAt"] == admission["expiresAt"]
            and row.get("exceptionRevision") == snapshot[0] and row.get("approvedExceptions") == len(snapshot[1])
            and row.get("scan", {}).get("workerGeneration") == scan["workerGeneration"])


def recent_audit(admission, hours, scan):
    lines = command(["/usr/bin/journalctl", "-u", "phab-residency-commercial-renew.service",
                     "--since", f"{hours} hours ago", "--no-pager", "-o", "cat"]).splitlines()
    snapshot = ledger(now_utc())[3]
    for line in reversed(lines):
        if line.startswith("{") and "residency_commercial_admission" in line:
            row = json.loads(line)
            if not matches_receipt(row, admission, snapshot, scan):
                return False
            if re.fullmatch("[a-f0-9]{64}", row.get("cohortAuditSha256", "")):
                return True
    return False


def watch(admission, now):
    timer = "phab-residency-commercial-renew.timer"
    require(command(["/usr/bin/systemctl", "is-active", timer]).strip() == "active", "TIMER_INACTIVE")
    if admission.get("version") != 2:
        require(parse_utc(admission["expiresAt"]) > now + RENEW_WITHIN, "RENEWAL_DUE")
    _, _, scan = check_runtime(admission["tenantId"])
    snapshot = ledger(now_utc())[3]
    if admission.get("version") == 2:
        require(recent_audit(admission, 20, scan), "CONTINUOUS_AUDIT_STALE")
    lines = command(["/usr/bin/journalctl", "-u", "phab-residency-commercial-renew.service",
                     "--since", "12 minutes ago", "--no-pager", "-o", "cat"]).splitlines()
    reports = [json.loads(line) for line in lines if line.startswith("{") and "residency_commercial_admission" in line]
    require(reports and matches_receipt(reports[-1], admission, snapshot, scan), "RENEWAL_HEARTBEAT_MISSING")
    explain(scan, snapshot)
    require_decisions(snapshot)


def main():
    parser = argparse.ArgumentParser()
    action = parser.add_mutually_exclusive_group()
    action.add_argument("--check", action="store_true", help="Validate existing admission and runtime without writing")
    action.add_argument("--watch", action="store_true", help="Independent local journal alert without provider calls")
    action.add_argument("--accept", action="store_true", help="Read-only release acceptance including provider audit")
    action.add_argument("--enable-continuous", action="store_true",
                        help="Convert an approved, valid tenant window after full acceptance")
    action.add_argument("--stop", action="store_true", help="Stop this admission under the shared operator lock")
    action.add_argument("--export-payment-rechecks", action="store_true",
                        help="Private list of purchases requiring detail reads under STOP. Does not install it.")
    action.add_argument("--review-expired", action="store_true", help="Private candidate inventory under STOP")
    action.add_argument("--record-decision", action="store_true", help="Append an operator decision from stdin under STOP")
    action.add_argument("--check-stopped", action="store_true", help="Read-only reconciliation under STOP, no grant")
    args = parser.parse_args()
    require(SOURCE and MANIFEST_SHA and AUDITOR_SHA and SEED_SHA, "UNBOUND_RELEASE")
    require(os.geteuid() == 0, "ROOT_REQUIRED")
    for base in (GATE.parent, SEED.parent):
        info = base.lstat()
        require(stat.S_ISDIR(info.st_mode) and info.st_uid == 0
                and not info.st_mode & 0o022, "CONTROL_DIRECTORY_UNTRUSTED")
    if args.watch:
        # Observe the atomic admission snapshot without contending with renewal for its lock.
        state, admission, _ = prepare(read_private(SEED), read_private(GATE), now_utc())
        require(admission is not None, "ADMISSION_STOPPED")
        require(state == "valid", "RENEWAL_DUE")
        watch(admission, now_utc())
        return
    # stdin may block, so never hold the admission lock while reading.
    request = decision_input(sys.stdin.buffer) if args.record_decision else {}
    lock_fd = os.open(LOCK, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    with os.fdopen(lock_fd, "rb") as lock:
        info = os.fstat(lock.fileno())
        require(info.st_uid == 0 and stat.S_ISREG(info.st_mode)
                and stat.S_IMODE(info.st_mode) == 0o600, "LOCK_UNTRUSTED")
        fcntl.flock(lock, fcntl.LOCK_EX | (0 if args.stop else fcntl.LOCK_NB))
        seed = read_private(SEED)
        current = read_private(GATE)
        if args.stop:
            require(hashlib.sha256(seed).hexdigest() == SEED_SHA, "SEED_MISMATCH")
            if current.strip() != b"stop":
                require(json.loads(current).get("mode") == "autoactivate-paid", "UNMANAGED_ADMISSION")
                replace_checked(GATE, current, b"stop\n")
            print(json.dumps({"type": "residency_commercial_admission", "state": "operator_stop", "at": utc(now_utc())}))
            return
        state, admission, previous_expiry = prepare(seed, current, now_utc())
        if args.export_payment_rechecks:
            require(state == "operator_stop", "EXCEPTION_STOP_REQUIRED")
            approved = json.loads(seed)
            require(approved["version"] == 1 and approved["scope"] == "tenant"
                    and approved["mode"] == "autoactivate-paid", "INVALID_TENANT_SEED")
            purchases = payment_rechecks(ledger(now_utc())[2])
            document = json.dumps(dict(version=1, tenantId=approved["tenantId"], purchases=purchases),
                                  separators=(",", ":"), ensure_ascii=False)
            require(len(document.encode()) + 1 <= 65536, "PAYMENT_RECHECK_SIZE")
            print(document)
            return
        if args.review_expired or args.record_decision or args.check_stopped:
            require(state == "operator_stop", "EXCEPTION_STOP_REQUIRED")
            approved = json.loads(seed)
            require(approved["version"] == 1 and approved["scope"] == "tenant"
                    and approved["mode"] == "autoactivate-paid", "INVALID_TENANT_SEED")
            if request.get("action") == "REVOKE":
                # Revocation must work even during provider outages.
                response = record_decision(request, now_utc(), [])
            else:
                pid, source, scan = read_runtime_scan(approved["tenantId"])
                if args.check_stopped:
                    verify_overlap(approved, pid, source, current, acceptance=True)
                    response = dict(type="residency_stopped_check", state="operator_stop", source=source,
                                    **explain(scan, ledger(now_utc())[3]))
                else:
                    rows = verify_overlap(approved, pid, source, current, acceptance=True, review=True)
                    if args.record_decision:
                        response = record_decision(request, now_utc(), rows)
                    else:
                        response = dict(type="residency_private_review", revision=ledger(now_utc())[3][0], cases=rows)
            print(json.dumps(response, separators=(",", ":")))
            return
        payload = {"type": "residency_commercial_admission", "state": state, "at": utc(now_utc())}
        if args.accept or args.enable_continuous:
            require(admission is not None, "ADMISSION_STOPPED")
        if admission:
            snapshot = ledger(now_utc())[3]
            pid, source, scan = check_runtime(admission["tenantId"])
            payload.update(explain(scan, snapshot))
            state, admission, previous_expiry = prepare(seed, current, now_utc())
            payload.update(state=state, pid=pid, source=source, paidFrom=admission["paidFrom"],
                           issuedAt=admission["issuedAt"], expiresAt=admission["expiresAt"], scan=scan)
            def audit(acceptance):
                continuous = admission.get("version") == 2
                if continuous:
                    # Both v2 audits are read-only. STOP must not wait for provider I/O.
                    fcntl.flock(lock, fcntl.LOCK_UN)
                result, _ = verify_overlap(admission, pid, source, current, acceptance=acceptance)
                if continuous:
                    fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
                    require(read_private(GATE) == current, "CONCURRENT_CONTROL_CHANGE")
                return result

            if admission.get("version") == 2:
                if not (args.check or args.accept or args.enable_continuous) and not recent_audit(admission, 16, scan):
                    payload["cohortAuditSha256"] = hashlib.sha256(audit(False)).hexdigest()
            if args.accept or args.enable_continuous:
                require(state == "valid", "RENEWAL_DUE_BEFORE_CUTOVER")
                if args.enable_continuous:
                    require(admission.get("version") == 1, "NOT_TIMED_ADMISSION")
                    candidate = continuous_grant(json.loads(seed), admission)
                proof = audit(True)
                require_decisions(snapshot)
                require(prepare(seed, current, now_utc())[0] == "valid", "RENEWAL_DUE_BEFORE_CUTOVER")
                if args.enable_continuous:
                    data = (json.dumps(candidate, separators=(",", ":")) + "\n").encode()
                    require(prepare(seed, data, now_utc())[0] == "valid", "INVALID_CONTINUOUS_GRANT")
                    replace_checked(GATE, current, data, admission["expiresAt"], snapshot=snapshot)
                    require(read_private(GATE) == data, "CONTINUOUS_READBACK_FAILED")
                    payload.update(state="valid", expiresAt=None, cohortAuditSha256=hashlib.sha256(proof).hexdigest())
                    print(json.dumps(payload, separators=(",", ":")))
                    return
                print(json.dumps(dict(type="residency_acceptance", source=source, state="verified",
                                      cohortAuditSha256=hashlib.sha256(proof).hexdigest())))
                return
            if state == "renewed":
                proof, _ = verify_overlap(json.loads(current), pid, source, current)
                payload["cohortAuditSha256"] = hashlib.sha256(proof).hexdigest()
                state, admission, previous_expiry = prepare(seed, current, now_utc())
                require(state == "renewed", "WINDOW_DRIFT")
                payload.update(issuedAt=admission["issuedAt"], expiresAt=admission["expiresAt"])
            require_decisions(snapshot)
            if state == "renewed" and not args.check:
                data = (json.dumps(admission, separators=(",", ":")) + "\n").encode()
                payload["sha256"] = replace_checked(GATE, current, data, previous_expiry, snapshot=snapshot)
                payload["previousExpiresAt"] = previous_expiry
            elif state == "renewed":
                payload.update(state="would_renew", currentExpiresAt=previous_expiry)
        print(json.dumps(payload, separators=(",", ":")), flush=True)


if __name__ == "__main__":
    try:
        main()
    except GuardError as error:
        print(json.dumps({"type": "residency_commercial_admission", "state": "ALERT", "code": str(error)}))
        sys.exit(1)
    except (OSError, TypeError, ValueError, KeyError, subprocess.SubprocessError) as error:
        print(json.dumps({"type": "residency_commercial_admission", "state": "ALERT", "code": type(error).__name__}))
        sys.exit(1)
