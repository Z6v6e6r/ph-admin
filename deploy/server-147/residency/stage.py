"""Offline preparation only. Never starts a service, writes an admission or contacts a provider."""
import argparse
import ast
import hashlib
import io
import json
import os
from pathlib import Path
import re
import runpy
import stat
import subprocess
import sys

HERE = Path(__file__).resolve().parent
TEMPLATE = HERE / "renew-commercial.py"
guard = runpy.run_path(str(TEMPLATE))
require = guard["require"]
sha = lambda data: hashlib.sha256(data).hexdigest()


def bind(incumbent, expected, source, digest, auditor, rotation=None):
    require(sha(incumbent) == expected, "INCUMBENT_DRIFT")
    require(re.fullmatch("[0-9a-f]{40}", source) and re.fullmatch("[0-9a-f]{64}", digest), "INVALID_PIN")
    # Read only approved literals. Never execute an incumbent script or infer exceptions from transactions.
    keys = {"SEED_SHA", "APPROVED_OVERLAP", "APPROVED_RIGHTS"}
    pins = {}
    for statement in ast.parse(incumbent).body:
        if isinstance(statement, ast.Assign) and len(statement.targets) == 1:
            name = getattr(statement.targets[0], "id", None)
            if name in keys or name == "EXCEPTION_ROTATION":
                require(name not in pins, "DUPLICATE_POLICY")
                pins[name] = ast.literal_eval(statement.value)
    existing = pins.pop("EXCEPTION_ROTATION", None)
    require(pins.keys() == keys and re.fullmatch("[0-9a-f]{64}", pins["SEED_SHA"])
            and isinstance(pins["APPROVED_OVERLAP"], list) and isinstance(pins["APPROVED_RIGHTS"], list),
            "MISSING_POLICY")
    if existing is not None:
        require(rotation is None or existing == rotation, "EXCEPTION_ROTATION_DRIFT")
        rotation = existing
    if rotation is not None:
        guard["validate_rotation"](rotation, pins["SEED_SHA"])
        pins["EXCEPTION_ROTATION"] = rotation
    pins.update(SOURCE=source, MANIFEST_SHA=digest, AUDITOR_SHA=sha(auditor))
    script = TEMPLATE.read_text()
    for key, value in pins.items():
        marker = f"\n{key} = None\n"
        require(script.count(marker) == 1, "TEMPLATE_DRIFT")
        script = script.replace(marker, f"\n{key} = {value!r}\n")
    compile(script, TEMPLATE.name, "exec")
    return script.encode()


def stage(root, source, digest, incumbent, expected, output, rotation=None):
    guard["verify_release"](root, source, digest, full=True)
    auditor = (HERE / "audit.cjs").read_bytes()
    script = bind(incumbent, expected, source, digest, auditor, rotation)
    output.mkdir(mode=0o700)
    for name, data in [(f"renewal-audit-{sha(auditor)}.cjs", auditor), (TEMPLATE.name, script)]:
        path = output / name
        with path.open("xb") as stream:
            os.fchmod(stream.fileno(), 0o600)
            stream.write(data)
        require(path.read_bytes() == data, "STAGE_READBACK")
    return {"source": source, "manifest": digest, "renewer": sha(script), "auditor": sha(auditor)}


def verify_reader(source, digest):
    # After enrollment, validate before staging. Only execute the verified artifact.
    installed = Path("/opt/ph-level/select-release.py")
    dropin = Path("/etc/systemd/system/ph-level-read@.service.d/zz-cup-level-reader.conf")
    if not any(os.path.lexists(path) for path in (installed, dropin)):
        return
    package = HERE.parent / "level-reader"
    for path, mode in ((installed, 0o444), (dropin, 0o600)):
        for directory in reversed(path.parents):
            info = directory.lstat()
            require(stat.S_ISDIR(info.st_mode) and info.st_uid == 0 and not info.st_mode & 0o022,
                    "READER_UNTRUSTED_PATH")
        info = path.lstat()
        require(stat.S_ISREG(info.st_mode) and info.st_uid == 0 and info.st_nlink == 1
                and stat.S_IMODE(info.st_mode) == mode,
                "READER_UNTRUSTED_FILE")
        data = path.read_bytes()
        require(data == (package / path.name).read_bytes(), "READER_INSTALLATION_DRIFT")
        if path == installed:
            selector = data
    subprocess.run(["/usr/bin/python3", "-IB", "-", "--verify-release", source, digest],
                   input=selector, check=True, timeout=30)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    for name in ("source", "manifest-sha", "incumbent-sha"):
        parser.add_argument("--" + name, required=True)
    parser.add_argument("--exception-rotation-sha", help="Reviewed checkpoint SHA-256, JSON supplied on stdin")
    args = parser.parse_args()
    require(os.geteuid() == 0, "ROOT_REQUIRED")
    require(re.fullmatch("[0-9a-f]{40}", args.source), "INVALID_SOURCE")
    root = Path("/opt/ph-admin-releases") / f"ph-admin-backend-{args.source}"
    base = guard["SEED"].parent
    for directory in (root, root.parent, base):
        info = directory.stat()
        require(directory.resolve() == directory and info.st_uid == 0 and not info.st_mode & 0o022,
                "DIRECTORY_UNTRUSTED")
    verify_reader(args.source, args.manifest_sha)
    previous = guard["read_managed"](base / TEMPLATE.name, 65536)
    rotation = None
    if args.exception_rotation_sha is not None:
        raw = sys.stdin.buffer.read(4097)
        require(sha(raw) == args.exception_rotation_sha, "EXCEPTION_ROTATION_DRIFT")
        rotation = guard["decision_input"](io.BytesIO(raw))
    print(json.dumps(stage(root, args.source, args.manifest_sha, previous, args.incumbent_sha,
                           base / f"staged-{args.source}", rotation)))
