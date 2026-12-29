"""Compose only the standalone observer from the exact #374 package, offline."""
import argparse
import os
from pathlib import Path

from coverage_overlay import digest
from date_overlay import once
from paired_overlay import PINS as PRIOR
from read_overlay import REVIEW as UNIT, RUNTIME

SCRIPT = 'start.py'
MODULE = 'monitor.js'
OLD = '/opt/phab-zavidovo-review-paired-192'
NEW = '/opt/phab-zavidovo-review-quota-192'
PINS = {
    **PRIOR['review'],
    UNIT: '0dea774d9843bb1d959cc8d459a175395fe02135a312eb7173cb9bcae3a1e21a',
    SCRIPT: '98f6ebd1f73a7d2a37fbb9b92b72840ccd2d8d19b6b9417c7138cee764635891',
    'lunda.js': 'bae0143b940025213b5d0f3028a6cd8145f60697bc7a0f425b7a2ce525c4767e',
}


def compose(previous):
    files = {name: (previous / name).read_bytes() for name in PINS}
    if any(digest(raw) != PINS[name] for name, raw in files.items()):
        raise ValueError('Unexpected prior observer package')
    service = files[UNIT].decode().replace(OLD, NEW)
    launcher = files[SCRIPT].decode().replace(OLD, NEW)
    if service.count(f'BindReadOnlyPaths={NEW}/{MODULE}:{RUNTIME}/simulation/{MODULE}') != 1 or NEW not in launcher:
        raise ValueError('Unexpected observer mount')
    data = (Path('dist/scheduling/simulation') / MODULE).read_bytes()
    if not data or digest(data) == PINS[MODULE]:
        raise ValueError('Missing updated ' + MODULE)
    launcher = once(launcher, PINS[MODULE], digest(data))
    compile(launcher, SCRIPT, 'exec')
    files.update({UNIT: service.encode(), SCRIPT: launcher.encode(), MODULE: data})
    return files


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('previous', type=Path)
    parser.add_argument('output', type=Path)
    args = parser.parse_args()
    os.umask(0o077)
    package = compose(args.previous)
    args.output.mkdir(mode=0o700)
    for name, raw in package.items():
        (args.output / name).write_bytes(raw)
        print(digest(raw), name)
