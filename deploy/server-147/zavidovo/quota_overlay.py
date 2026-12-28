"""Offline Zavidovo fair quota overlay for the two pinned standalone services."""
import argparse
import os
from pathlib import Path

from coverage_overlay import SCRIPT, UNIT, digest
from date_overlay import once
from read_overlay import REVIEW
from active_move_overlay import NEW as WRITER

READER = '/opt/phab-zavidovo-review-rate-1228'
PINS = {
    'mirror': {
        'phab-zavidovo-mirror.service': 'c5715bcdd27f41a1403e11653b6fadeb40405a1afdc5fb252a7a581da5146a74',
        'start-mirror.py': '7b88c0c95bf429a8805f3537d416708bde90193889e4c12309b3aa8d724d270d',
        'lunda.js': 'eb26852f3873ad2ac041409f628f11de825e52d39ed8a54372235dbfc8343766',
        'mirror-journal.js': 'ff96326529f9332f34c11161df4f79e3b21f29828bcbd652f8c1ac39dcc7f47b',
        'zavidovo-mirror.js': '4a34009b837f53aa4aff8411800d422d473f892c799e905a90c24ab9c04b9286',
        'zavidovo-schedule.js': '72dafd5f691c97be14393714bac0f780288050b408dfd6dee2a96ef748253826',
        'viva-break-command.js': '2e5971148c86e856e170e074a3ea624ffffd2dfef43e126c1e9e5b71608454c1',
        'mirror.cjs': '14970a4be440cddaa08766ad8df145c731797a3ef33e6e5bc6cd3c2ed2111700',
        'scheduling.store.js': 'ef0c4901741a57f17330119b5f35c7032a972b8f47a0c810a8a0f2bf4c9ad8d4',
    },
    'review': {
        'phab-schedule-review.service': '10bc372f014dfac4aac328155d35b11fde9f4c39dc21b734802de023e652dc50',
        'start.py': 'c1a5f3cb2ae87ac49183a4532804fe005df5b13b213056736eaed5136edc3778',
        'lunda.js': 'eb26852f3873ad2ac041409f628f11de825e52d39ed8a54372235dbfc8343766',
        'zavidovo-schedule.js': '72dafd5f691c97be14393714bac0f780288050b408dfd6dee2a96ef748253826',
        'monitor.js': 'd06e9b93795fb4a5793c6cf5280c77df4a73deafaf10d7483391ca37fb0a9d38',
        'scheduling.store.js': 'ef0c4901741a57f17330119b5f35c7032a972b8f47a0c810a8a0f2bf4c9ad8d4',
    },
}


def compose(role, previous):
    pins = PINS[role]
    files = {name: (previous / name).read_bytes() for name in pins}
    if any(digest(raw) != pins[name] for name, raw in files.items()):
        raise ValueError('Unexpected prior package')
    old, script, unit = (WRITER, SCRIPT, UNIT) if role == 'mirror' else (READER, 'start.py', REVIEW)
    new = f'/opt/phab-zavidovo-{role}-quota-1229'
    service = files[unit].decode().replace(old, new)
    launcher = files[script].decode().replace(old, new)
    changes = ['lunda.js', 'scheduling.store.js']
    if role == 'review':
        changes.append('simulation/monitor.js')
    for path in changes:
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
