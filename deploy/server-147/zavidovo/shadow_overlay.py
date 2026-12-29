"""Build either standalone package offline, from the pinned #372 release only."""
import argparse
import os
from pathlib import Path

from coverage_overlay import SCRIPT, UNIT, digest
from date_overlay import once
from reads_overlay import PINS as PRIOR
from read_overlay import REVIEW

PINS = {
    'mirror': {
        **PRIOR['mirror'],
        UNIT: '4f6cda5c99da1aa97700a742035326b50551a8cb34b59cca368257215e41a8a7',
        SCRIPT: 'a1a72eed6f08edcaa166b2bf3bf6deaa492f233d422e50f8da548841b3f80ce6',
        'lunda.js': '3fae721ab99dfa5467536e1767bf7efc966a65a4f847c12b57e21f2144d002ac',
        'zavidovo-mirror.js': '8cd7b39bed4da07989fde1d50e07938e86cf242e8270c43204d00057a44a55d8',
    },
    'review': {
        **PRIOR['review'],
        REVIEW: '21ff339333240aad0a09175e294448931932df182990baa2f47b0233dd7a2022',
        'start.py': 'ee50ad6a1a116675668c73fb78021559254874ffdab78b74f6f07afc5c070a8a',
        'lunda.js': '3fae721ab99dfa5467536e1767bf7efc966a65a4f847c12b57e21f2144d002ac',
        'monitor.js': 'a0235bff69c2c4b8172d43502339106843039d8a0923f2c57f8610c9ddb1cce4',
    },
}


def compose(role, previous):
    pins = PINS[role]
    files = {name: (previous / name).read_bytes() for name in pins}
    if any(digest(raw) != pins[name] for name, raw in files.items()):
        raise ValueError('Unexpected prior package')
    unit, script, worker = ((UNIT, SCRIPT, 'zavidovo-mirror.js') if role == 'mirror'
                            else (REVIEW, 'start.py', 'simulation/monitor.js'))
    old = f'/opt/phab-zavidovo-{role}-reads-191'
    new = f'/opt/phab-zavidovo-{role}-shadow-192'
    service = files[unit].decode().replace(old, new)
    launcher = files[script].decode().replace(old, new)
    for path in ('lunda.js', worker):
        name = Path(path).name
        data = (Path('dist/scheduling') / path).read_bytes()
        if not data or digest(data) == pins[name]:
            raise ValueError('Missing updated ' + name)
        if service.count(f'BindReadOnlyPaths={new}/{name}:') != 1 or new not in launcher:
            raise ValueError('Unexpected mount')
        launcher = once(launcher, pins[name], digest(data))
        files[name] = data
    if old in service or old in launcher or new not in service:
        raise ValueError('Stale overlay path')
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
