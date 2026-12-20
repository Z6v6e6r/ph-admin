"""Offline preparation only. Never starts a service, writes an admission or contacts a provider."""
import argparse
import ast
import hashlib
import json
import os
from pathlib import Path
import re
import runpy

HERE = Path(__file__).resolve().parent
TEMPLATE = HERE / "renew-commercial.py"
guard = runpy.run_path(str(TEMPLATE))
require = guard["require"]
sha = lambda data: hashlib.sha256(data).hexdigest()


def bind(incumbent, expected, source, digest, auditor):
    require(sha(incumbent) == expected, "INCUMBENT_DRIFT")
    require(re.fullmatch("[0-9a-f]{40}", source) and re.fullmatch("[0-9a-f]{64}", digest), "INVALID_PIN")
    # Read only approved literals. Never execute an incumbent script or infer exceptions from transactions.
    keys = {"SEED_SHA", "APPROVED_OVERLAP", "APPROVED_RIGHTS"}
    pins = {}
    for statement in ast.parse(incumbent).body:
        if isinstance(statement, ast.Assign) and len(statement.targets) == 1:
            name = getattr(statement.targets[0], "id", None)
            if name in keys:
                require(name not in pins, "DUPLICATE_POLICY")
                pins[name] = ast.literal_eval(statement.value)
    require(pins.keys() == keys and re.fullmatch("[0-9a-f]{64}", pins["SEED_SHA"])
            and isinstance(pins["APPROVED_OVERLAP"], list) and isinstance(pins["APPROVED_RIGHTS"], list),
            "MISSING_POLICY")
    pins.update(SOURCE=source, MANIFEST_SHA=digest, AUDITOR_SHA=sha(auditor))
    script = TEMPLATE.read_text()
    for key, value in pins.items():
        marker = f"\n{key} = None\n"
        require(script.count(marker) == 1, "TEMPLATE_DRIFT")
        script = script.replace(marker, f"\n{key} = {value!r}\n")
    compile(script, TEMPLATE.name, "exec")
    return script.encode()


def stage(root, source, digest, incumbent, expected, output):
    guard["verify_release"](root, source, digest, full=True)
    auditor = (HERE / "audit.cjs").read_bytes()
    script = bind(incumbent, expected, source, digest, auditor)
    output.mkdir(mode=0o700)
    for name, data in [(f"renewal-audit-{sha(auditor)}.cjs", auditor), (TEMPLATE.name, script)]:
        path = output / name
        with path.open("xb") as stream:
            os.fchmod(stream.fileno(), 0o600)
            stream.write(data)
        require(path.read_bytes() == data, "STAGE_READBACK")
    return {"source": source, "manifest": digest, "renewer": sha(script), "auditor": sha(auditor)}


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    for name in ("source", "manifest-sha", "incumbent-sha"):
        parser.add_argument("--" + name, required=True)
    args = parser.parse_args()
    require(os.geteuid() == 0, "ROOT_REQUIRED")
    require(re.fullmatch("[0-9a-f]{40}", args.source), "INVALID_SOURCE")
    root = Path("/opt/ph-admin-releases") / f"ph-admin-backend-{args.source}"
    base = guard["SEED"].parent
    for directory in (root, root.parent, base):
        info = directory.stat()
        require(directory.resolve() == directory and info.st_uid == 0 and not info.st_mode & 0o022,
                "DIRECTORY_UNTRUSTED")
    previous = guard["read_managed"](base / TEMPLATE.name, 65536)
    print(json.dumps(stage(root, args.source, args.manifest_sha, previous, args.incumbent_sha,
                           base / f"staged-{args.source}")))
