"""Select the verified CUP release per socket request. Never read stdin or the API environment."""
import ast
import hashlib
import json
import os
from pathlib import Path
import re
import stat
import subprocess
import sys

HANDOFF = Path("/var/lib/phab-cup206-handoff/renew-commercial.py")
RELEASES = Path("/opt/ph-admin-releases")
HELPERS = Path("/opt/ph-level")
READER = {
    "reader.py": "b8f881bbb73fd11571b71bbdb63b7c04a140ac94291596373e0d20af81f748a3",
    "read.js": "1f0022822335c97b209f440341ad4383696f4da850af12270eaa4347b77aadcd",
}
REQUIRED = {"dist/main.js", "dist/player-ratings/player-level-projection.service.js",
            "node_modules/mongodb/lib/index.js", "node_modules/mongodb/package.json",
            "package.json", "package-lock.json"}


def require(ok):
    if not ok:
        raise ValueError("unverified CUP release")


def trusted(path, directory=False, immutable=False):
    info = path.lstat()
    require(info.st_uid == 0 and not info.st_mode & (0o222 if immutable else 0o022))
    require(stat.S_ISDIR(info.st_mode) if directory else stat.S_ISREG(info.st_mode))
    return info


def pins():
    # The protected handoff is installed for both promotion and rollback. Never execute it.
    info = trusted(HANDOFF)
    require(info.st_size <= 65536 and stat.S_IMODE(info.st_mode) == 0o600)
    values = {}
    for statement in ast.parse(HANDOFF.read_bytes()).body:
        if isinstance(statement, ast.Assign) and len(statement.targets) == 1:
            key = getattr(statement.targets[0], "id", None)
            if key in ("SOURCE", "MANIFEST_SHA"):
                require(key not in values)
                values[key] = ast.literal_eval(statement.value)
    return values["SOURCE"], values["MANIFEST_SHA"]


def release_root(source, digest):
    require(re.fullmatch("[0-9a-f]{40}", source) and re.fullmatch("[0-9a-f]{64}", digest))
    root = RELEASES / ("ph-admin-backend-" + source)
    trusted(root, directory=True, immutable=True)
    return root


def generation(root):
    fields = dict(line.split("=", 1) for line in subprocess.check_output(
        ["/usr/bin/systemctl", "show", "phab-api-cup206.service", "-pMainPID",
         "-pInvocationID", "-pWorkingDirectory", "-pActiveState", "-pNeedDaemonReload"],
        stdin=subprocess.DEVNULL, stderr=subprocess.DEVNULL, text=True, timeout=2).splitlines())
    pid = int(fields["MainPID"])
    require(pid > 1 and fields["ActiveState"] == "active" and fields["NeedDaemonReload"] == "no")
    require(re.fullmatch("[0-9a-f]{32}", fields["InvocationID"]))
    proc = Path("/proc") / str(pid)
    require(fields["WorkingDirectory"] == str(root) and os.readlink(proc / "cwd") == str(root))
    return pid, fields["InvocationID"], (proc / "stat").read_text().rsplit(")", 1)[1].split()[19]


def verify_inventory(root, source, digest):
    manifest = root / "runtime-manifest.json"
    require(trusted(manifest, immutable=True).st_size <= 16 * 1024 * 1024)
    raw = manifest.read_bytes()
    require(hashlib.sha256(raw).hexdigest() == digest)
    data = json.loads(raw)
    require(data["schema"] == "PHAB_CUP_RUNTIME_RELEASE_V1" and data["sourceCommit"] == source
            and data["repository"] == "Z6v6e6r/ph-admin" and data["configurationIncluded"] is False
            and data["databaseChanges"] is False)
    remaining = {row["path"]: row for row in data["files"]}
    require(len(remaining) == len(data["files"]) and REQUIRED <= remaining.keys())
    # Walk the actual tree, never follow paths supplied by the manifest.
    pending = [root]
    while pending:
        parent = pending.pop()
        for item in parent.iterdir():
            if item == manifest:
                continue
            if stat.S_ISDIR(item.lstat().st_mode):
                trusted(item, directory=True, immutable=True)
                pending.append(item)
                continue
            row = remaining.pop(item.relative_to(root).as_posix())
            require(trusted(item, immutable=True).st_size == row["bytes"])
            require(hashlib.sha256(item.read_bytes()).hexdigest() == row["sha256"])
    require(not remaining)


def verify_installation():
    for path in (RELEASES, HELPERS, HANDOFF.parent):
        for parent in (*reversed(path.parents), path):
            trusted(parent, directory=True)
    for name, digest in READER.items():
        helper = HELPERS / name
        trusted(helper, immutable=True)
        require(hashlib.sha256(helper.read_bytes()).hexdigest() == digest)


def select_release():
    verify_installation()
    source, digest = pins()
    root = release_root(source, digest)
    before = generation(root)
    verify_inventory(root, source, digest)
    require(pins() == (source, digest) and generation(root) == before)
    return root


def main():
    require(os.geteuid() == 0 and sys.flags.isolated)
    if len(sys.argv) == 4 and sys.argv[1] == "--verify-release":
        verify_installation()
        source, digest = sys.argv[2:]
        root = release_root(source, digest)
        verify_inventory(root, source, digest)
        return
    root = select_release()
    if sys.argv[1:] == ["--check"]:
        print(root)
        return
    require(len(sys.argv) == 1)
    os.chdir(root)
    # reader.py independently checks the live PID/cwd before acquiring the connection,
    # then drops privileges before processing any client bytes.
    os.execv("/usr/bin/python3", ["/usr/bin/python3", "-I", "-B", str(HELPERS / "reader.py")])


if __name__ == "__main__":
    try:
        main()
    except Exception:
        sys.exit(1)
