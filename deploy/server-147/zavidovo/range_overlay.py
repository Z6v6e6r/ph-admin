"""Offline update over the combined #378 / #379 installation. No live operations."""
import argparse
import os
from pathlib import Path

from coverage_overlay import SCRIPT, UNIT, digest
from date_overlay import once
from read_overlay import REVIEW

PINS = {
    'mirror': {
        'lunda.js': 'f7d034f3067b89db77185b690c1ad032df196a6d94edc468cf9e748d612227e2',
        'mirror-journal.js': 'ff96326529f9332f34c11161df4f79e3b21f29828bcbd652f8c1ac39dcc7f47b',
        'mirror.cjs': '50f83a17a6b7475e51079eea1ad87fa099375fcb823b3f1d6fd8667bc7f52cab',
        'phab-zavidovo-mirror.service': '86d2f695d5af04493cccd822d9b0dd40a9744efc5608d458893bc49e35d8c608',
        'scheduling.store.js': '0f46d7602b8e685a137eb1bae8f994c53b650933151c99de23498850829eb99d',
        'start-mirror.py': '02c1214db78f9772e5b898c2ae51fabc7f396d7ada50db1fb6b148c3e45fa1b5',
        'viva-break-command.js': '2e5971148c86e856e170e074a3ea624ffffd2dfef43e126c1e9e5b71608454c1',
        'zavidovo-mirror.js': 'c4f492f85b0d1c8e607e54219d4a075ef7583eba948de9d9d7e92fb86be4b6c6',
        'zavidovo-schedule.js': '72dafd5f691c97be14393714bac0f780288050b408dfd6dee2a96ef748253826',
    },
    'review': {
        'lunda.js': 'f7d034f3067b89db77185b690c1ad032df196a6d94edc468cf9e748d612227e2',
        'monitor.js': '15a252984165b9a8146964c984e07904ed4682e0e8d61563f054fc80c96b6514',
        'phab-schedule-review.service': '54d59630245748016aa9ac7d92e03b150f7df99acc1f82eeefab39eb846c05fc',
        'scheduling.store.js': '0f46d7602b8e685a137eb1bae8f994c53b650933151c99de23498850829eb99d',
        'start.py': '87a0755cbe449105c9bf27a789833880d9cbb47b2ab56002f298e8e69f147d88',
        'zavidovo-schedule.js': '72dafd5f691c97be14393714bac0f780288050b408dfd6dee2a96ef748253826',
    },
}


def compose(role, previous):
    pins = PINS[role]
    files = {name: (previous / name).read_bytes() for name in pins}
    if any(digest(raw) != pins[name] for name, raw in files.items()):
        raise ValueError('Unexpected prior package')
    mirror = role == 'mirror'
    old = f'/opt/phab-zavidovo-{role}-delta-192'
    new = f'/opt/phab-zavidovo-{role}-range-192'
    unit, script = (UNIT, SCRIPT) if mirror else (REVIEW, 'start.py')
    service = files[unit].decode().replace(old, new)
    launcher = files[script].decode().replace(old, new)
    for name in (['lunda.js', 'mirror-journal.js', 'zavidovo-mirror.js'] if mirror else ['lunda.js']):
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
