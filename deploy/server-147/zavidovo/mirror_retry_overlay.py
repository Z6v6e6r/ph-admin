"""Compose only the standalone mirror from the exact #374 package, offline."""
import argparse
import os
from pathlib import Path

from coverage_overlay import SCRIPT, UNIT, digest
from date_overlay import once
from paired_overlay import PINS as PRIOR

OLD = '/opt/phab-zavidovo-mirror-paired-192'
NEW = '/opt/phab-zavidovo-mirror-read-retry-192'
PINS = {
    **PRIOR['mirror'],
    UNIT: '906ac8e19313f1e8a72a1b1d9b39217caa9eccf7c4795f4762f18f9dfe268e46',
    SCRIPT: '9d52b2372f525ef9acce41f07f9e6a03a847a8f84c7c510f134d3d1c219bb002',
    'lunda.js': 'bae0143b940025213b5d0f3028a6cd8145f60697bc7a0f425b7a2ce525c4767e',
}


def compose(previous):
    files = {name: (previous / name).read_bytes() for name in PINS}
    if any(digest(raw) != PINS[name] for name, raw in files.items()):
        raise ValueError('Unexpected prior mirror package')
    service = files[UNIT].decode().replace(OLD, NEW)
    launcher = files[SCRIPT].decode().replace(OLD, NEW)
    for name in ('lunda.js', 'zavidovo-mirror.js'):
        data = (Path('dist/scheduling') / name).read_bytes()
        if not data or digest(data) == PINS[name]:
            raise ValueError('Missing updated ' + name)
        if service.count(f'BindReadOnlyPaths={NEW}/{name}:') != 1 or NEW not in launcher:
            raise ValueError('Unexpected mount')
        launcher = once(launcher, PINS[name], digest(data))
        files[name] = data
    compile(launcher, SCRIPT, 'exec')
    files.update({UNIT: service.encode(), SCRIPT: launcher.encode()})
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
