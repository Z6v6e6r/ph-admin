"""Offline-only composition from the verified removal release and local build."""
import argparse
import hashlib
import os
from pathlib import Path

UNIT = 'phab-zavidovo-mirror.service'
SCRIPT = 'start-mirror.py'
OLD = '/opt/phab-zavidovo-mirror-removal-1227'
NEW = '/opt/phab-zavidovo-mirror-coverage-1228'
RUNTIME = '/opt/phab-zavidovo-mirror-recovery-1227-r2/runtime/dist/scheduling'
PINS = {
    UNIT: 'ac3f7273cec99c0011847a1215855a9a5e967244670c487ffee7c6f0731f7dd4',
    SCRIPT: '61ab4458bd4cb03c2925cdcf6476f12c55b839e68d9ca5bfcdc75947677e8263',
    'lunda.js': '69f4d1f121857ca52162fe5d91dcd7b778ef8a1cf10d70f921a848a5561d8bc2',
    'mirror-journal.js': 'fe086fb9991b71d7b3fd2d3e078be5eb26a4f24aef9cc837814d243278103ddd',
    'zavidovo-mirror.js': '53d87b994472638ca805b7daa88dd7461c624788988394eeff072cfab8544d27',
}


def digest(raw):
    return hashlib.sha256(raw).hexdigest()


def build(previous, stage):
    files = {name: (previous / name).read_bytes() for name in PINS}
    if any(digest(raw) != PINS[name] for name, raw in files.items()):
        raise ValueError('Unexpected removal release')
    unit = files[UNIT].decode().replace(OLD, NEW)
    text = files[SCRIPT].decode().replace(OLD, NEW)
    for name in ('lunda.js', 'mirror-journal.js', 'zavidovo-mirror.js'):
        raw = (Path('dist/scheduling') / name).read_bytes()
        mount = f'BindReadOnlyPaths={NEW}/{name}:{RUNTIME}/{name}\n'
        if not raw or unit.count(mount) != 1 or text.count(PINS[name]) != 1:
            raise ValueError('Unexpected overlay layout')
        text = text.replace(PINS[name], digest(raw))
        files[name] = raw
    compile(text, SCRIPT, 'exec')
    files.update({UNIT: unit.encode(), SCRIPT: text.encode()})
    stage.mkdir(mode=0o700)
    for name, raw in files.items():
        (stage / name).write_bytes(raw)
        print(digest(raw), name)


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('previous', type=Path)
    parser.add_argument('output', type=Path)
    args = parser.parse_args()
    os.umask(0o077)
    build(args.previous, args.output)
