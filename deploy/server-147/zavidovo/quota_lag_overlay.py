"""Offline Zavidovo quota latency adjustment for the two pinned standalone services."""
import argparse
import os
from pathlib import Path

from coverage_overlay import SCRIPT, UNIT, digest
from date_overlay import once
from read_overlay import REVIEW

WRITER = '/opt/phab-zavidovo-mirror-quota-1229'
READER = '/opt/phab-zavidovo-review-quota-1229'
PINS = {
    'mirror': {
        'phab-zavidovo-mirror.service': '622ae1ba6826be5b5c4963d40e976e5aeb2d75b6a12181fa29dc404fcd4f9553',
        'start-mirror.py': '5c16c89675a6240b1ede326ead8f9302d2f984b20668b6c4041c4fe08fc9458b',
        'lunda.js': 'ab1eb93588e7edce94b7f3b3bb9123fb8561e35c2ad23d94ea7d7ecc357c5b59',
        'mirror-journal.js': 'ff96326529f9332f34c11161df4f79e3b21f29828bcbd652f8c1ac39dcc7f47b',
        'zavidovo-mirror.js': '4a34009b837f53aa4aff8411800d422d473f892c799e905a90c24ab9c04b9286',
        'zavidovo-schedule.js': '72dafd5f691c97be14393714bac0f780288050b408dfd6dee2a96ef748253826',
        'viva-break-command.js': '2e5971148c86e856e170e074a3ea624ffffd2dfef43e126c1e9e5b71608454c1',
        'mirror.cjs': '14970a4be440cddaa08766ad8df145c731797a3ef33e6e5bc6cd3c2ed2111700',
        'scheduling.store.js': '252282f6b33a635645c215a0806269191fa656e8a4e13225441193574edcd49c',
    },
    'review': {
        'phab-schedule-review.service': 'ee45a1110f9335d937ddc434d8f94b5c8179c15283e916c3d5f0849d334f273b',
        'start.py': 'b6d4a7974a344dc95a95f8e2c72b5894f8ea95cd9b0dcf048070fbe21fc0c1c8',
        'lunda.js': 'ab1eb93588e7edce94b7f3b3bb9123fb8561e35c2ad23d94ea7d7ecc357c5b59',
        'zavidovo-schedule.js': '72dafd5f691c97be14393714bac0f780288050b408dfd6dee2a96ef748253826',
        'monitor.js': '3ac5205597ba886a0e38359f492d9114c9f9cdee5bfdf3cde92ef0efd6ada003',
        'scheduling.store.js': '252282f6b33a635645c215a0806269191fa656e8a4e13225441193574edcd49c',
    },
}


def compose(role, previous):
    pins = PINS[role]
    files = {name: (previous / name).read_bytes() for name in pins}
    if any(digest(raw) != pins[name] for name, raw in files.items()):
        raise ValueError('Unexpected prior package')
    old, script, unit = (WRITER, SCRIPT, UNIT) if role == 'mirror' else (READER, 'start.py', REVIEW)
    new = f'/opt/phab-zavidovo-{role}-quota-lag-1229'
    service = files[unit].decode().replace(old, new)
    launcher = files[script].decode().replace(old, new)
    name = 'scheduling.store.js'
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
