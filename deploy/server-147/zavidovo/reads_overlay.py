"""Build either standalone package offline, from the pinned #371 release only."""
import argparse
import os
from pathlib import Path

from coverage_overlay import SCRIPT, UNIT, digest
from date_overlay import once
from quota_lag_overlay import PINS as PRIOR
from read_overlay import REVIEW

STORE = '0f46d7602b8e685a137eb1bae8f994c53b650933151c99de23498850829eb99d'
PINS = {
    'mirror': {
        **PRIOR['mirror'],
        UNIT: '7b49640b720a44c75d46bb6ff512bad0a341232210f7ec8a011aeaf098bb45f8',
        SCRIPT: 'cd82a194ac1f92c61a9d2d1927684b06c679816bfa60ad3b1301d31379191cde',
        'scheduling.store.js': STORE,
    },
    'review': {
        **PRIOR['review'],
        REVIEW: 'f9d3e835b40467052ac4fd7d87489d39a3316947abc25586ab48c6b86b43dbfc',
        'start.py': '2ca99437f2d47e90524720df9885b2f6d3ee923551ff980ecf3bedad189ae711',
        'scheduling.store.js': STORE,
    },
}


def compose(role, previous):
    pins = PINS[role]
    files = {name: (previous / name).read_bytes() for name in pins}
    if any(digest(raw) != pins[name] for name, raw in files.items()):
        raise ValueError('Unexpected prior package')
    unit, script, worker = ((UNIT, SCRIPT, 'zavidovo-mirror.js') if role == 'mirror'
                            else (REVIEW, 'start.py', 'simulation/monitor.js'))
    old = f'/opt/phab-zavidovo-{role}-quota-adaptive-1229'
    new = f'/opt/phab-zavidovo-{role}-reads-191'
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
