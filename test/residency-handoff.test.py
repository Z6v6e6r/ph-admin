"""Offline gate tests. With two arguments, also exercise the exact Linux runtime and packaged tools."""
import datetime as dt
import json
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
seed = dict(paidFrom="2026-01-01T00:00:00.000Z", issuedAt="2026-02-01T00:00:00.000Z",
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

    def test_independent_watch(self):
        now = guard["parse_utc"](seed["issuedAt"])
        heartbeat = json.dumps(dict(type="residency_commercial_admission", state="valid", source=source,
                                    expiresAt=seed["expiresAt"]), separators=(",", ":"))
        scan = dict(confirmedPayments=1, activeRights=1, paidWithoutRights=0, withinGrace=0)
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
        scan = dict(confirmedPayments=1, activeRights=1, paidWithoutRights=0, withinGrace=0, competingClients=0)
        check = guard["require_sealed_cohort"]
        check(audit, seed, source, scan, now, now)
        for change in (dict(paidWithoutRights=1), dict(activeRights=0), dict(competingClients=1)):
            with self.assertRaises(guard["GuardError"]):
                check(audit, seed, source, dict(scan, **change), now, now)
        with self.assertRaisesRegex(guard["GuardError"], "STALE"):
            check(audit, seed, source, scan, now, now + dt.timedelta(minutes=1))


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
