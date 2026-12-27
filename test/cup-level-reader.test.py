"""Offline selector and packaged Linux runtime checks. Never execute the installed reader."""
import hashlib
import json
import os
from pathlib import Path
import runpy
import stat
import sys
import tempfile
import unittest
from unittest.mock import patch

packaged = len(sys.argv) == 3
tools = Path(sys.argv[2]) / "level-reader" if packaged else Path("deploy/server-147/level-reader")
select = runpy.run_path(str(tools / "select-release.py"))["select_release"]
mod = select.__globals__


def sha(data):
    return hashlib.sha256(data).hexdigest()


class Reader(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.base = Path(temp.name).resolve()
        self.handoff = self.base / "handoff"
        self.helpers = self.base / "helpers"
        self.helpers.mkdir()
        for name in mod["READER"]:
            (self.helpers / name).write_bytes(b"test")
        self.before = self.runtime("a" * 40)
        self.after = self.runtime("b" * 40)
        self.activate(self.before)
        self.live = self.before[0]
        self.identity = (12, "0" * 32, "1")
        self.patch = patch.dict(mod, RELEASES=self.base, HANDOFF=self.handoff, HELPERS=self.helpers,
                                READER={key: sha(b"test") for key in mod["READER"]},
                                trusted=self.fixture_path, generation=self.generation)
        self.patch.start()
        self.addCleanup(self.patch.stop)

    def fixture_path(self, path, directory=False, immutable=False):
        info = path.lstat()
        self.assertFalse(stat.S_ISLNK(info.st_mode))
        self.assertEqual(directory, stat.S_ISDIR(info.st_mode))
        return info

    def runtime(self, source):
        root = self.base / ("ph-admin-backend-" + source)
        rows = []
        for name in mod["REQUIRED"]:
            path = root / name
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_bytes(b"code")
            rows.append(dict(path=name, bytes=4, sha256=sha(b"code")))
        raw = json.dumps(dict(schema="PHAB_CUP_RUNTIME_RELEASE_V1", repository="Z6v6e6r/ph-admin",
                              sourceCommit=source, configurationIncluded=False, databaseChanges=False,
                              files=rows)).encode()
        (root / "runtime-manifest.json").write_bytes(raw)
        return root, source, sha(raw)

    def activate(self, release):
        _, source, digest = release
        self.handoff.write_text(f"SOURCE = '{source}'\nMANIFEST_SHA = '{digest}'\nraise SystemExit\n")
        self.handoff.chmod(0o600)

    def generation(self, path):
        mod["require"](path == self.live)
        return self.identity

    def test_promote_abort_retry_and_rollback(self):
        self.assertEqual(select(), self.before[0])
        self.activate(self.after)
        with self.assertRaises(ValueError):
            select()
        self.live = self.after[0]
        self.assertEqual(select(), self.live)
        self.assertEqual(select(), self.live)
        self.live = self.before[0]
        with self.assertRaises(ValueError):
            select()
        self.activate(self.before)
        self.assertEqual(select(), self.live)

    def test_mismatch_and_duplicate_pins(self):
        data = self.handoff.read_text()
        for bad in (data + data, data.replace("a" * 40, "../"), data.replace(self.before[2], "0" * 64)):
            self.handoff.write_text(bad)
            with self.assertRaises(ValueError):
                select()

    def test_generation_changes_during_check(self):
        with patch.dict(mod, generation=lambda path: object()):
            with self.assertRaises(ValueError):
                select()
        def rotate(path):
            self.activate(self.after)
            return self.identity
        with patch.dict(mod, generation=rotate):
            with self.assertRaises(ValueError):
                select()

    def test_missing_extra_or_corrupt_file(self):
        for name, data in [("dist/main.js", b"evil"), ("node_modules/x.js", b"evil"),
                           ("package.json", None), ("runtime-manifest.json", b"{}")]:
            path = self.live / name
            old = path.read_bytes() if path.exists() else None
            path.write_bytes(data) if data else path.unlink()
            with self.assertRaises((KeyError, ValueError)):
                select()
            path.write_bytes(old) if old else path.unlink()

    def test_reader_drift(self):
        (self.helpers / "reader.py").write_bytes(b"changed")
        with self.assertRaises(ValueError):
            select()

    def test_candidate_check_independent_of_serving_release(self):
        _, source, digest = self.after
        with patch.object(os, "geteuid", return_value=0), patch.object(os, "execv") as execute, \
                patch.object(sys, "argv", ["select-release.py", "--verify-release", source, digest]):
            mod["main"]()
            sys.argv[-1] = self.before[2]
            with self.assertRaises(ValueError):
                mod["main"]()
            execute.assert_not_called()

    def test_exec_only_after_validation(self):
        with patch.object(os, "geteuid", return_value=0), patch.object(os, "chdir") as cd, \
                patch.object(os, "execv") as execute, patch.object(sys, "argv", ["select-release.py"]):
            self.activate(self.after)
            with self.assertRaises(ValueError):
                mod["main"]()
            execute.assert_not_called()
            self.live = self.after[0]
            mod["main"]()
            cd.assert_called_once_with(self.live)
            execute.assert_called_once_with("/usr/bin/python3",
                ["/usr/bin/python3", "-I", "-B", str(self.helpers / "reader.py")])

    @unittest.skipUnless(packaged, "requires packaged Linux runtime")
    def test_real_artifact(self):
        root = Path(sys.argv[1])
        raw = (tools.parent / "runtime-manifest.json").read_bytes()
        manifest = root / "runtime-manifest.json"
        with manifest.open("xb") as out:
            out.write(raw)
        self.addCleanup(manifest.unlink)
        mod["verify_inventory"](root, json.loads(raw)["sourceCommit"], sha(raw))


class Staging(unittest.TestCase):
    def test_enrollment_and_partial_config(self):
        verify = runpy.run_path(str(tools.parent / "residency/stage.py"))["verify_reader"]
        with patch.object(os.path, "lexists", return_value=False), \
                patch("subprocess.run") as run:
            verify("a" * 40, "b" * 64)
            run.assert_not_called()
        with patch.object(os.path, "lexists", return_value=True), \
                patch.object(Path, "lstat", side_effect=FileNotFoundError), \
                patch("subprocess.run") as run:
            with self.assertRaises(FileNotFoundError):
                verify("a" * 40, "b" * 64)
            run.assert_not_called()

    def test_staged_command_and_drift(self):
        verify = runpy.run_path(str(tools.parent / "residency/stage.py"))["verify_reader"]
        def info(path):
            mode = {"select-release.py": stat.S_IFREG | 0o444,
                    "zz-cup-level-reader.conf": stat.S_IFREG | 0o600}.get(path.name, stat.S_IFDIR | 0o755)
            return os.stat_result((mode, 0, 0, 1, 0, 0, 1, 0, 0, 0))

        with patch.object(os.path, "lexists", return_value=True), \
                patch.object(Path, "lstat", info), patch.object(Path, "read_bytes") as read, \
                patch("subprocess.run") as run:
            read.side_effect = [b"code", b"code", b"unit", b"unit"]
            verify("a" * 40, "b" * 64)
            run.assert_called_once_with(["/usr/bin/python3", "-IB", "-", "--verify-release",
                                         "a" * 40, "b" * 64], input=b"code", check=True, timeout=30)
            read.side_effect = [b"old", b"new"]
            with self.assertRaisesRegex(Exception, "READER_INSTALLATION_DRIFT"):
                verify("a" * 40, "b" * 64)
            with patch.object(Path, "lstat", return_value=info(Path("select-release.py"))):
                with self.assertRaisesRegex(Exception, "READER_UNTRUSTED_PATH"):
                    verify("a" * 40, "b" * 64)
            for mode, links in [(0o644, 1), (0o444, 2)]:
                bad = os.stat_result((stat.S_IFREG | mode, 0, 0, links, 0, 0, 1, 0, 0, 0))
                with patch.object(Path, "lstat", lambda p: bad if p.name == "select-release.py" else info(p)):
                    with self.assertRaisesRegex(Exception, "READER_UNTRUSTED_FILE"):
                        verify("a" * 40, "b" * 64)
            run.assert_called_once()


class Trust(unittest.TestCase):
    def test_reject_unsafe_paths(self):
        for mode, uid in [(stat.S_IFLNK | 0o444, 0), (stat.S_IFREG | 0o444, 1),
                          (stat.S_IFREG | 0o644, 0), (stat.S_IFIFO | 0o444, 0)]:
            with patch.object(Path, "lstat", return_value=os.stat_result((mode, 0, 0, 1, uid, 0, 1, 0, 0, 0))):
                with self.assertRaises(ValueError):
                    mod["trusted"](Path("fixture"), immutable=True)

    def test_live_process_contract(self):
        good = "MainPID=4\nInvocationID=" + "a" * 32 + "\nWorkingDirectory=/verified\nActiveState=active\nNeedDaemonReload=no"
        with patch.object(os, "readlink", return_value="/verified") as cwd, \
                patch.object(Path, "read_text", return_value="4 (CUP) " + "1 " * 20), \
                patch.object(mod["subprocess"], "check_output", return_value=good) as show:
            self.assertEqual(mod["generation"](Path("/verified")), (4, "a" * 32, "1"))
            for key, bad in [("=4", "=0"), ("=active", "=activating"), ("=no", "=yes"), ("/verified", "/stale")]:
                show.return_value = good.replace(key, bad)
                with self.assertRaises(ValueError):
                    mod["generation"](Path("/verified"))
            show.return_value = good
            cwd.return_value = "/stale"
            with self.assertRaises(ValueError):
                mod["generation"](Path("/verified"))

    def test_dropin(self):
        self.assertEqual((tools / "zz-cup-level-reader.conf").read_text().splitlines(), [
            "[Service]", "WorkingDirectory=/opt/ph-level", "ExecStart=",
            "ExecStart=/usr/bin/python3 -I -B /opt/ph-level/select-release.py"])


if __name__ == "__main__":
    unittest.main(argv=[sys.argv[0]], verbosity=2)
