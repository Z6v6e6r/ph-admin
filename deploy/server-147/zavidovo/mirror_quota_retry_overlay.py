"""Compose only the standalone mirror from the exact #375 package, offline."""
import argparse
import os
from pathlib import Path

from coverage_overlay import SCRIPT, UNIT, digest
from date_overlay import once
from mirror_retry_overlay import NEW as OLD, PINS as PRIOR

NEW = '/opt/phab-zavidovo-mirror-quota-retry-192'
MODULE = 'zavidovo-mirror.js'
PINS = {
    **PRIOR,
    UNIT: '9e5f9bd2201a59ca3cbaa62381bb5da83e8892acef4a503a7bd2da7ad51bc0ab',
    SCRIPT: '1ba7bee6f633a6015d38cf4e017aedbd57eb9302043fc6767fc1b2eef9c170a5',
    'lunda.js': 'cf3bd8ebc37cb413d3faaf3cb5717f70a3b508e9693ffd71587c1ab28da274f0',
    MODULE: '127ae887976c4fb380c079404afddf7b7551fca07949b1d5d5adf8303cd7f0b0',
}


def compose(previous):
    files = {name: (previous / name).read_bytes() for name in PINS}
    if any(digest(raw) != PINS[name] for name, raw in files.items()):
        raise ValueError('Unexpected prior mirror package')
    service = files[UNIT].decode().replace(OLD, NEW)
    launcher = files[SCRIPT].decode().replace(OLD, NEW)
    if service.count(f'BindReadOnlyPaths={NEW}/{MODULE}:') != 1 or NEW not in launcher:
        raise ValueError('Unexpected mirror mount')
    data = (Path('dist/scheduling') / MODULE).read_bytes()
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
