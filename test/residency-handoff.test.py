"""Offline gate tests. With two arguments, also exercise the exact Linux runtime and packaged tools."""
import datetime as dt
import contextlib
import io
import fcntl
import subprocess
import json
import os
from pathlib import Path
import runpy
import sys
import tempfile
import unittest
from unittest.mock import patch

artifact = len(sys.argv) == 3
tools = Path(sys.argv[2]) / "residency" if artifact else Path("deploy/server-147/residency")
module = runpy.run_path(str(tools / "stage.py"))
guard, sha, stage = (module[key] for key in ("guard", "sha", "stage"))
seed = dict(version=1, scope="tenant", policyDigest="sha256:" + "b" * 64,
            paidFrom="2026-01-01T00:00:00.000Z", issuedAt="2026-02-01T00:00:00.000Z",
            expiresAt="2026-02-01T20:00:00.000Z", tenantId="fixture", mode="autoactivate-paid")
data = json.dumps(seed).encode()
previous = f"SEED_SHA = '{sha(data)}'\nAPPROVED_OVERLAP = []\nAPPROVED_RIGHTS = []\n".encode()
source = "a" * 40


class Handoff(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        rows = []
        for name in ("dist/main.js", "dist/subscriptions/residency-provider-sync.service.js",
                     "dist/tournaments/tournament-level-admission.js", "dist/tournaments/residency-fpr-v5.js",
                     "dist/integrations/viva/viva-admin.service.js", "package.json", "package-lock.json"):
            file = self.root / name
            file.parent.mkdir(parents=True, exist_ok=True)
            file.write_bytes(b"fixture")
            rows.append(dict(path=name, sha256=sha(b"fixture")))
        raw = json.dumps(dict(schema="PHAB_CUP_RUNTIME_RELEASE_V1", repository="Z6v6e6r/ph-admin",
                              sourceCommit=source, configurationIncluded=False, databaseChanges=False, files=rows)).encode()
        (self.root / "runtime-manifest.json").write_bytes(raw)
        self.digest = sha(raw)

    def test_auditor_limits(self):
        subprocess.run(["node", "--test", "test/residency-audit.test.cjs"], check=True)

    def test_audit_process_timeout(self):
        verify = guard["verify_overlap"]
        proc = self.root / "probe"
        proc.mkdir()
        (proc / "environ").write_bytes(b"")
        with patch.dict(verify.__globals__, service_identity=lambda pid: "fixture",
                        ledger=lambda now: (None, None, [], []), APPROVED_RIGHTS=[],
                        read_managed=lambda *_: data, AUDITOR_SHA=sha(data)):
            for version, current, expected in [(1, data, 150), (2, b"continuous", 245), (1, b"stop", 150)]:
                with patch.object(subprocess, "run", side_effect=subprocess.TimeoutExpired("audit", expected)) as run:
                    with self.assertRaises(subprocess.TimeoutExpired):
                        verify(dict(seed, version=version), str(proc), source, current)
                    self.assertEqual(run.call_args.kwargs["timeout"], expected)

    def test_independent_watch(self):
        now = guard["parse_utc"](seed["issuedAt"])
        heartbeat = json.dumps(dict(type="residency_commercial_admission", state="valid", source=source,
                                    issuedAt=seed["issuedAt"], paidFrom=seed["paidFrom"],
                                    scan=dict(workerGeneration="fixture"), approvedExceptions=0,
                                    exceptionRevision=guard["decisions"]([], now)[0],
                                    expiresAt=seed["expiresAt"]), separators=(",", ":"))
        scan = dict(workerGeneration="fixture", confirmedPayments=1, activeRights=1, paidWithoutRights=0, withinGrace=0)
        watch = guard["watch"]
        with patch.dict(watch.__globals__, SOURCE=source, check_runtime=lambda tenant: (2, source, scan),
                        command=lambda argv: "active" if "is-active" in argv else heartbeat):
            watch(seed, now)
            with self.assertRaisesRegex(guard["GuardError"], "RENEWAL_DUE"):
                watch(seed, now + dt.timedelta(hours=17))
            scan["paidWithoutRights"] = 1
            with self.assertRaisesRegex(guard["GuardError"], "UNRECONCILED"):
                watch(seed, now)
            heartbeat = ""
            with self.assertRaisesRegex(guard["GuardError"], "HEARTBEAT"):
                watch(seed, now)

    def test_pinned_seed_rotation(self):
        digest, decide = guard["digest"], guard["decisions"]
        old, current = sha(b"previous"), sha(data)
        now = guard["parse_utc"](seed["issuedAt"])
        case = dict(purchase=digest("order"), proof=digest("initial"), until=seed["expiresAt"])
        review = dict(previous=digest(["residency-exceptions-v1", old]), action="REVIEW",
                      case=case, actorDigest=digest("operator"), basisDigest=digest("review"),
                      at=seed["issuedAt"], validUntil=None)
        confirm = dict(review, previous=digest(review), action="CONFIRM_EARLY_EXPIRY",
                       basisDigest=digest("confirm"), validUntil=case["until"])
        history = [review, confirm]
        pin = dict(previousSeed=old, currentSeed=current, length=2, revision=digest(confirm))
        bind = module["bind"]
        staged = bind(previous, sha(previous), source, self.digest, b"audit", pin)
        self.assertEqual(staged, bind(staged, sha(staged), source, self.digest, b"audit"))
        with self.assertRaisesRegex(guard["GuardError"], "ROTATION_DRIFT"):
            bind(staged, sha(staged), source, self.digest, b"audit", dict(pin, length=1))
        for override in (dict(length=True), dict(currentSeed=old), dict(previousSeed=current), dict(revision="")):
            with self.assertRaises(guard["GuardError"]):
                bind(previous, sha(previous), source, self.digest, b"audit", dict(pin, **override))
        with patch.dict(decide.__globals__, SEED_SHA=current):
            with self.assertRaisesRegex(guard["GuardError"], "CHAIN"):
                decide(history, now)
        with patch.dict(decide.__globals__, SEED_SHA=current, EXCEPTION_ROTATION=pin):
            head, active = decide(history, now)
            self.assertNotEqual(head, pin["revision"])
            self.assertEqual(active, [])
            for invalid in ([], [review], [dict(review, basisDigest=digest("edited")), confirm],
                            [review, dict(confirm, basisDigest=digest("other"))],
                            history + [dict(review, previous=pin["revision"])],
                            history + [dict(confirm, previous=head)]):
                with self.assertRaises(guard["GuardError"]):
                    decide(invalid, now)
            updated = dict(case, proof=digest("changed"))
            fresh = dict(review, case=updated, previous=head)
            final = dict(confirm, case=updated, previous=digest(fresh))
            self.assertEqual(decide(history + [fresh, final], now)[1], [guard["proof_key"](updated)])

    def test_decision_lifecycle_and_exact_set(self):
        decide = guard["decisions"]
        digest = guard["digest"]
        now = guard["parse_utc"](seed["issuedAt"])
        deadline = now + dt.timedelta(hours=1)
        case = dict(purchase=digest("order"), proof=digest("one"), until=seed["expiresAt"])
        before = decide([], now)
        review = dict(previous=before[0], case=case, actorDigest=digest("operator"),
                      basisDigest=digest("opened"), action="REVIEW", at=seed["issuedAt"], validUntil=None)
        pending = decide([review], now)
        self.assertEqual(pending[1], [])
        confirm = dict(review, action="CONFIRM_EARLY_EXPIRY", previous=pending[0],
                       basisDigest=digest("owner decision"), validUntil=guard["utc"](deadline))
        journal = [review, confirm]
        approved = decide(journal, now)
        self.assertEqual(approved[1], [guard["proof_key"](case)])
        revoked = decide(journal + [dict(review, previous=approved[0], action="REVOKE")], now)
        self.assertEqual(revoked[1], [])
        self.assertEqual(decide(journal, deadline)[1], [])
        for bad in ([confirm], [review, review], journal + [confirm],
                    [review, dict(confirm, previous=before[0])],
                    [review, dict(confirm, validUntil=guard["utc"](now + dt.timedelta(days=2)))],
                    [review, dict(confirm, basisDigest=review["basisDigest"])],
                    [review, dict(confirm, case=dict(case, proof=digest("two")))],
                    [dict(review, actorDigest="raw name")], [dict(review, more="untrusted")]):
            with self.assertRaises(guard["GuardError"]):
                decide(bad, now)
        scan = dict(confirmedPayments=369, activeRights=368, paidWithoutRights=1,
                    withinGrace=0, competingClients=0, expiredCandidates=1, expiredSet=digest(approved[1]))
        audit = dict(version=1, source=source, expectedStudios=28, startedAt=seed["issuedAt"],
                     completedAt=seed["issuedAt"], paidFrom=seed["paidFrom"], oldExpiry=seed["expiresAt"],
                     counts=dict(errors=0, confirmed=369, references=384, excluded=15, active=368),
                     expired=[case], overlapping=[], verifiedRights=[])
        check = guard["require_sealed_cohort"]
        with patch.dict(check.__globals__, APPROVED_OVERLAP=[], APPROVED_RIGHTS=[]):
            check(audit, seed, source, scan, now, now, approved)
            for ledger in (before, pending, revoked, decide(journal, deadline)):
                with self.assertRaises(guard["GuardError"]):
                    check(audit, seed, source, scan, now, now, ledger)
            for change in (dict(expired=[]), dict(expired=[case, case]),
                           dict(expired=[dict(case, proof=digest("other"))]),
                           dict(counts=dict(audit["counts"], errors=1)), dict(overlapping=[[]])):
                with self.assertRaises(guard["GuardError"]):
                    check(dict(audit, **change), seed, source, scan, now, now, approved)
            for change in (dict(paidWithoutRights=2, confirmedPayments=370), dict(withinGrace=1),
                           dict(expiredSet=digest(["replacement"])), dict(expiredCandidates=True)):
                with self.assertRaises(guard["GuardError"]):
                    check(audit, seed, source, dict(scan, **change), now, now, approved)

    def test_payment_rechecks_only_veto_shortcuts(self):
        digest, check = guard["digest"], guard["check_settlements"]
        a, b = digest("a"), digest("b")
        events = [dict(action=action, case=dict(purchase=purchase)) for action, purchase in (
            ("REVIEW", b), ("CONFIRM_EARLY_EXPIRY", b), ("REVOKE", b), ("REVIEW", a))]
        self.assertEqual(guard["payment_rechecks"](events), sorted([a, b]))
        check(dict(activeRights=1), events)
        check(dict(activeRights=1, settledPayments=0), events)
        scan = dict(activeRights=462, settledPayments=461, paymentRecheckDigest=digest(sorted([a, b])))
        check(scan, events)
        for invalid in [True, -1, 463, 0.1, "1"]:
            with self.assertRaisesRegex(guard["GuardError"], "SETTLEMENT_COUNT"):
                check(dict(scan, settledPayments=invalid), events)
        for invalid in (None, digest([]), digest([a]), digest([b])):
            with self.assertRaisesRegex(guard["GuardError"], "PAYMENT_RECHECK_DRIFT"):
                check(dict(scan, paymentRecheckDigest=invalid), events)

    def test_decision_input_and_locked_history(self):
        now = guard["parse_utc"](seed["issuedAt"])
        digest, record = guard["digest"], guard["record_decision"]
        case = dict(purchase=digest("order"), proof=digest("fixture"), until=seed["expiresAt"])
        for raw in (b'{"case":1,"case":2}', b'[]', b'{}' + b' ' * 4095):
            with self.assertRaises(guard["GuardError"]):
                guard["decision_input"](io.BytesIO(raw))
        gate = self.root / "control"
        gate.write_bytes(b"stop\n")
        path = self.root / "expired-decisions.json"
        def read(target, limit):
            self.assertEqual(target.stat().st_mode & 0o777, 0o600)
            return target.read_bytes()
        with patch.dict(record.__globals__, SEED=self.root / "seed", GATE=gate,
                        read_managed=read, read_private=Path.read_bytes):
            previous = guard["ledger"](now)[3][0]
            request = dict(previous=previous, case=case, actorDigest=digest("operator"),
                           basisDigest=digest("review"), action="REVIEW", validUntil=None)
            with self.assertRaises(guard["GuardError"]):
                record(request, now, [])
            head = record(request, now, [case])["revision"]
            with self.assertRaises(guard["GuardError"]):
                record(request, now, [case])
            grant = dict(request, previous=head, action="CONFIRM_EARLY_EXPIRY",
                         basisDigest=digest("decision"), validUntil=case["until"])
            gate.write_bytes(data)
            with self.assertRaises(guard["GuardError"]):
                record(grant, now, [case])
            self.assertEqual(guard["ledger"](now)[3][0], head)
            gate.write_bytes(b"stop\n")
            ack = record(grant, now, [case])
            self.assertEqual(ack["approvedExceptions"], 1)
            snapshot = guard["ledger"](now)[3]
            self.assertEqual(record(dict(request, previous=ack["revision"], action="REVOKE"),
                                    now, [])["approvedExceptions"], 0)
            with self.assertRaisesRegex(guard["GuardError"], "DECISIONS_CHANGED"):
                guard["replace_checked"](gate, b"stop\n", data, snapshot=snapshot)
            self.assertEqual(gate.read_bytes(), b"stop\n")
            self.assertEqual(len(json.loads(path.read_bytes())), 3)
            path.write_bytes(path.read_bytes().replace(b"REVIEW", b"OTHER"))
            with self.assertRaises(guard["GuardError"]):
                guard["ledger"](now)

    def test_stale_exception_receipt(self):
        now = guard["parse_utc"](seed["issuedAt"])
        head = guard["decisions"]([], now)[0]
        record = dict(type="residency_commercial_admission", state="valid", source=source,
                      exceptionRevision=head, approvedExceptions=0, issuedAt=seed["issuedAt"],
                      paidFrom=seed["paidFrom"], expiresAt=None, scan=dict(workerGeneration="fixture"),
                      cohortAuditSha256="a"*64)
        recent = guard["recent_audit"]
        for change in (dict(state="ALERT"), dict(state="operator_stop"), dict(source="other"),
                       dict(exceptionRevision="other"), dict(approvedExceptions=1),
                       dict(scan=dict(workerGeneration="different"))):
            newer = dict(record, **change)
            log = json.dumps(record) + "\n" + json.dumps(newer)
            with patch.dict(recent.__globals__, SOURCE=source, command=lambda argv: log):
                self.assertFalse(recent(dict(seed, expiresAt=None), 16, record["scan"]))


    def test_inventory(self):
        verify = guard["verify_release"]
        verify(self.root, source, self.digest, full=True)
        for wrong, digest in [(source, "a"*64), ("b"*40, self.digest)]:
            with self.assertRaises(guard["GuardError"]):
                verify(self.root, wrong, digest)
        file = self.root / "dist/main.js"
        file.write_text("changed")
        with self.assertRaisesRegex(guard["GuardError"], "FILE_DRIFT"):
            verify(self.root, source, self.digest)
        file.unlink()
        with self.assertRaisesRegex(guard["GuardError"], "INCOMPLETE"):
            verify(self.root, source, self.digest)
        file.symlink_to(self.root / "package.json")
        with self.assertRaisesRegex(guard["GuardError"], "UNTRUSTED"):
            verify(self.root, source, self.digest)

    def test_explicit_continuous_admission(self):
        prepare = guard["prepare"]
        grant = guard["continuous_grant"](seed, seed)
        later = guard["parse_utc"](seed["expiresAt"]) + dt.timedelta(days=90)
        with patch.dict(prepare.__globals__, SEED_SHA=sha(data)):
            self.assertEqual(prepare(data, json.dumps(grant).encode(), later), ("valid", grant, None))
            self.assertEqual(prepare(data, b"stop", later)[0], "operator_stop")
            for change in (dict(version=1), dict(version=3), dict(expiresAt=seed["expiresAt"]),
                           dict(scope="order"), dict(paidFrom=seed["issuedAt"]), dict(policyDigest="changed"),
                           dict(tenantId="another"), dict(issuedAt="2099-01-01T00:00:00.000Z")):
                with self.assertRaises(guard["GuardError"]):
                    prepare(data, json.dumps(dict(grant, **change)).encode(), later)
        with self.assertRaises(guard["GuardError"]):
            guard["continuous_grant"](dict(seed, scope="canary"), seed)

        watch = guard["watch"]
        record = dict(type="residency_commercial_admission", state="valid", source=source,
                      issuedAt=grant["issuedAt"], paidFrom=grant["paidFrom"], expiresAt=None,
                      scan=dict(workerGeneration="fixture"), approvedExceptions=0,
                      exceptionRevision=guard["decisions"]([], later)[0], cohortAuditSha256="a"*64)
        scan = dict(workerGeneration="fixture", confirmedPayments=1, activeRights=1, paidWithoutRights=0, withinGrace=0)
        with patch.dict(watch.__globals__, SOURCE=source, check_runtime=lambda tenant: (2, source, scan),
                        command=lambda argv: "active" if "is-active" in argv else json.dumps(record, separators=(",", ":"))):
            watch(grant, later)
            del record["cohortAuditSha256"]
            with self.assertRaisesRegex(guard["GuardError"], "AUDIT_STALE"):
                watch(grant, later)

    @unittest.skipUnless(os.geteuid() == 0, "root-owned Linux control fixture")
    def test_operator_switch_and_recurring_checks(self):
        main = guard["main"]
        gate, baseline, lock = [self.root / name for name in ("gate", "seed", "lock")]
        for path in (gate, baseline, lock):
            path.write_bytes(data)
            path.chmod(0o600)
        now = guard["parse_utc"](seed["issuedAt"])
        scan = dict(workerGeneration="fixture", confirmedPayments=2, activeRights=2, paidWithoutRights=0, withinGrace=0)
        audits = []

        def verify(*args, acceptance=False):
            audits.append(acceptance)
            return b"fixture", now

        def invoke(*args):
            output = io.StringIO()
            with patch.object(sys, "argv", ["guard", *args]), contextlib.redirect_stdout(output):
                main()
            return json.loads(output.getvalue())

        with patch.dict(main.__globals__, SOURCE=source, MANIFEST_SHA=self.digest, AUDITOR_SHA=self.digest,
                        SEED_SHA=sha(data), GATE=gate, SEED=baseline, LOCK=lock, now_utc=lambda: now,
                        check_runtime=lambda tenant: ("2", source, scan), verify_overlap=verify,
                        recent_audit=lambda admission, hours, scan: False):
            self.assertEqual(invoke()["state"], "valid")
            self.assertEqual(gate.read_bytes(), data)
            with patch.dict(main.__globals__, verify_overlap=lambda *a, **k: guard["require"](False, "AUDIT_FAILED")):
                with self.assertRaisesRegex(guard["GuardError"], "AUDIT_FAILED"):
                    invoke("--enable-continuous")
            self.assertEqual(gate.read_bytes(), data)
            self.assertIsNone(invoke("--enable-continuous")["expiresAt"])
            v2 = gate.read_bytes()
            self.assertEqual(json.loads(v2), dict(seed, version=2, expiresAt=None))
            now += dt.timedelta(days=7)
            self.assertEqual(invoke("--check")["state"], "valid")
            self.assertEqual(audits, [True])
            self.assertEqual(invoke()["state"], "valid")
            self.assertEqual(audits, [True, False])
            self.assertEqual(invoke("--accept")["state"], "verified")
            self.assertEqual(audits, [True, False, True])
            self.assertEqual(gate.read_bytes(), v2)

            def stop(*args, acceptance):
                with lock.open("rb") as operator:
                    fcntl.flock(operator, fcntl.LOCK_EX | fcntl.LOCK_NB)
                    gate.write_bytes(b"stop\n")
                return b"discard", now

            with patch.dict(main.__globals__, verify_overlap=stop):
                for args in [(), ("--accept",)]:
                    with self.assertRaisesRegex(guard["GuardError"], "CONCURRENT_CONTROL_CHANGE"):
                        invoke(*args)
                    self.assertEqual(gate.read_bytes(), b"stop\n")
                    gate.write_bytes(v2)
            scan["paidWithoutRights"] = 1
            with self.assertRaisesRegex(guard["GuardError"], "UNRECONCILED"):
                invoke()
            with self.assertRaisesRegex(guard["GuardError"], "EXCEPTION_STOP_REQUIRED"):
                invoke("--export-payment-rechecks")
            self.assertEqual(gate.read_bytes(), v2)
            self.assertEqual(invoke("--stop")["state"], "operator_stop")
            self.assertEqual(invoke("--export-payment-rechecks"),
                             dict(version=1, tenantId=seed["tenantId"], purchases=[]))
            self.assertEqual(gate.read_bytes(), b"stop\n")
            with self.assertRaisesRegex(guard["GuardError"], "ADMISSION_STOPPED"):
                invoke("--enable-continuous")
            self.assertEqual(gate.read_bytes(), b"stop\n")

    def test_repin_and_window(self):
        with tempfile.TemporaryDirectory() as output:
            dest = Path(output) / "new"
            with self.assertRaisesRegex(guard["GuardError"], "INCUMBENT_DRIFT"):
                stage(self.root, source, self.digest, previous, "a"*64, dest)
            pins = stage(self.root, source, self.digest, previous, sha(previous), dest)
            file = dest / "renew-commercial.py"
            self.assertEqual(file.stat().st_mode & 0o777, 0o600)
            self.assertEqual(pins["renewer"], sha(file.read_bytes()))
            self.assertEqual(pins["auditor"], sha(next(dest.glob("*.cjs")).read_bytes()))
            newer = module["bind"](file.read_bytes(), pins["renewer"], "b"*40, "c"*64, b"audit")
            self.assertIn(sha(data).encode(), newer)
            self.assertNotIn(self.digest.encode(), newer)
            bound = runpy.run_path(str(file))
            prepare = bound["prepare"]
            start, end = [bound["parse_utc"](seed[k]) for k in ("issuedAt", "expiresAt")]
            self.assertEqual(prepare(data, b"stop\n", start)[0], "operator_stop")
            self.assertEqual(prepare(data, data, start)[0], "valid")
            state, updated, prior = prepare(data, data, start + dt.timedelta(hours=16))
            self.assertEqual((state, prior), ("renewed", seed["expiresAt"]))
            self.assertEqual(updated["expiresAt"], "2026-02-02T12:00:00.000Z")
            with self.assertRaisesRegex(bound["GuardError"], "EXPIRED"):
                prepare(data, data, end)
            with self.assertRaisesRegex(bound["GuardError"], "SCOPE_DRIFT"):
                prepare(data, json.dumps(dict(seed, tenantId="other")).encode(), start)

    def test_no_unreconciled_or_new_overlap(self):
        now = guard["parse_utc"](seed["issuedAt"])
        audit = dict(version=1, source=source, expectedStudios=28, startedAt=seed["issuedAt"],
                     completedAt=seed["issuedAt"], paidFrom=seed["paidFrom"], oldExpiry=seed["expiresAt"],
                     counts=dict(errors=0, confirmed=1, references=1, excluded=0, active=1),
                     overlapping=[], verifiedRights=[])
        scan = dict(workerGeneration="fixture", confirmedPayments=1, activeRights=1, paidWithoutRights=0, withinGrace=0, competingClients=0)
        check = guard["require_sealed_cohort"]
        with patch.dict(check.__globals__, APPROVED_OVERLAP=[], APPROVED_RIGHTS=[]):
            check(audit, seed, source, scan, now, now)
            for change in (dict(paidWithoutRights=1), dict(activeRights=0), dict(competingClients=1)):
                with self.assertRaises(guard["GuardError"]):
                    check(audit, seed, source, dict(scan, **change), now, now)
        with self.assertRaisesRegex(guard["GuardError"], "STALE"):
            check(audit, seed, source, scan, now, now + dt.timedelta(minutes=1))
        pairs = [[dict(holder=i, ref=i+j, until=seed["expiresAt"]) for j in "ab"] for i in "xyz"]
        rights = sum(pairs, [])
        audit.update(overlapping=pairs[::-1], verifiedRights=rights[::-1])
        with patch.dict(check.__globals__, APPROVED_OVERLAP=pairs, APPROVED_RIGHTS=rights):
            check(audit, seed, source, dict(scan, competingClients=3), now, now)
            with self.assertRaisesRegex(guard["GuardError"], "UNAPPROVED"):
                check(dict(audit, overlapping=[pairs[0]]*3), seed, source, dict(scan, competingClients=3), now, now)
            pairs[0][0]["until"] = seed["issuedAt"]
            check(dict(audit, overlapping=pairs[1:], verifiedRights=rights[1:]), seed, source,
                  dict(scan, competingClients=2), now, now)
            with self.assertRaisesRegex(guard["GuardError"], "UNAPPROVED"):
                check(dict(audit, overlapping=[], verifiedRights=[]), seed, source, scan, now, now)


if artifact:
    runtime = Path(sys.argv[1])
    raw = (Path(sys.argv[2]) / "runtime-manifest.json").read_bytes()
    marker = runtime / "runtime-manifest.json"
    with marker.open("xb") as stream:
        stream.write(raw)
    try:
        with tempfile.TemporaryDirectory() as temp:
            stage(runtime, json.loads(raw)["sourceCommit"], sha(raw), previous, sha(previous), Path(temp) / "test")
    finally:
        marker.unlink()
else:
    unittest.main()
