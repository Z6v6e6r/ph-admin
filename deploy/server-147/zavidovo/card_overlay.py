"""Offline per-card control update over #381. No live operations."""
import argparse
import os
from pathlib import Path

from coverage_overlay import SCRIPT, UNIT, digest
from date_overlay import once
from read_overlay import REVIEW

from range_overlay import PINS as RANGE

PINS = {
    'mirror': {
        **RANGE['mirror'],
        'lunda.js': 'febf64abb7ad8c390e0d7ff43fcaa74ede2deccb2ab64191b7f0cf19115b4d1f',
        'mirror-journal.js': '4b0389b83c01b7e5814dfc8c6f09eb5b7677b02c2de80f7e783bde9f5dbcc626',
        'phab-zavidovo-mirror.service': '04e396a56111507c64e2b28b0fb91b2f87084d850ee36d0b448564ab7a349410',
        'start-mirror.py': 'ebb73825fadadf79b11e4b87052f84677e0516ca76f8a5392ab667d6c3205e1b',
        'zavidovo-mirror.js': '68999b648653e4b0f237593d30a97309d85c7b8d8c9fd03c09648173e19273b4',
    },
    'review': {
        **RANGE['review'],
        'lunda.js': 'febf64abb7ad8c390e0d7ff43fcaa74ede2deccb2ab64191b7f0cf19115b4d1f',
        'phab-schedule-review.service': 'd665430689574692eb5dab53bed223d7457165aa304683717bcccb1a38d0913c',
        'start.py': 'c79ee53f333cf75a1765921231c9a7f0e0acd763acc0ad7d448dcae98d0c6b30',
    },
}


def compose(role, previous):
    pins = PINS[role]
    files = {name: (previous / name).read_bytes() for name in pins}
    if any(digest(raw) != pins[name] for name, raw in files.items()):
        raise ValueError('Unexpected prior package')
    mirror = role == 'mirror'
    old = f'/opt/phab-zavidovo-{role}-range-192'
    new = f'/opt/phab-zavidovo-{role}-cards-192'
    unit, script = (UNIT, SCRIPT) if mirror else (REVIEW, 'start.py')
    service = files[unit].decode().replace(old, new)
    launcher = files[script].decode().replace(old, new)
    for name in ('lunda.js',):
        data = (Path('dist/scheduling') / name).read_bytes()
        if not data or digest(data) == pins[name]:
            raise ValueError('Missing updated ' + name)
        if service.count(f'BindReadOnlyPaths={new}/{name}:') != 1 or new not in launcher:
            raise ValueError('Unexpected mount')
        launcher = once(launcher, pins[name], digest(data))
        files[name] = data
    compile(launcher, script, 'exec')
    files.update({unit: service.encode(), script: launcher.encode()})
    return files


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('role', choices=PINS)
    parser.add_argument('previous', type=Path)
    parser.add_argument('output', type=Path)
    args = parser.parse_args()
    os.umask(0o077)
    package = compose(args.role, args.previous)
    args.output.mkdir(mode=0o700)
    for name, raw in package.items():
        (args.output / name).write_bytes(raw)
        print(digest(raw), args.role, name)
