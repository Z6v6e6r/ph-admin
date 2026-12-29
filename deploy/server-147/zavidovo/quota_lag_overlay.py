"""Offline Zavidovo quota latency adjustment for the two pinned standalone services."""
import argparse
import os
from pathlib import Path

from coverage_overlay import SCRIPT, UNIT, digest
from date_overlay import once
from read_overlay import REVIEW

WRITER = '/opt/phab-zavidovo-mirror-quota-lag-1229'
READER = '/opt/phab-zavidovo-review-quota-lag-1229'
PINS = {
    'mirror': {
        'phab-zavidovo-mirror.service': '67dd2d756f0b49b97a4814bf449cbc30fe516e34b7b062a1810e0c04400f59e1',
        'start-mirror.py': 'f1ea725779269c59e31bf9d56b314c746eaf62583735c45799b296b3e062b7c7',
        'lunda.js': 'ab1eb93588e7edce94b7f3b3bb9123fb8561e35c2ad23d94ea7d7ecc357c5b59',
        'mirror-journal.js': 'ff96326529f9332f34c11161df4f79e3b21f29828bcbd652f8c1ac39dcc7f47b',
        'zavidovo-mirror.js': '4a34009b837f53aa4aff8411800d422d473f892c799e905a90c24ab9c04b9286',
        'zavidovo-schedule.js': '72dafd5f691c97be14393714bac0f780288050b408dfd6dee2a96ef748253826',
        'viva-break-command.js': '2e5971148c86e856e170e074a3ea624ffffd2dfef43e126c1e9e5b71608454c1',
        'mirror.cjs': '14970a4be440cddaa08766ad8df145c731797a3ef33e6e5bc6cd3c2ed2111700',
        'scheduling.store.js': '21511e6cb89fdcd0448d0e73b17298bfd9196e84af6701a1bac6a936c3740250',
    },
    'review': {
        'phab-schedule-review.service': 'e2f3045d49386f7cde3e80f1bddbff7dc0e77f95059319faf446dab1bdf97263',
        'start.py': 'a12e75ff23aa6cd0533cff145356821408605ca21e05f283e304e5582feeea5b',
        'lunda.js': 'ab1eb93588e7edce94b7f3b3bb9123fb8561e35c2ad23d94ea7d7ecc357c5b59',
        'zavidovo-schedule.js': '72dafd5f691c97be14393714bac0f780288050b408dfd6dee2a96ef748253826',
        'monitor.js': '3ac5205597ba886a0e38359f492d9114c9f9cdee5bfdf3cde92ef0efd6ada003',
        'scheduling.store.js': '21511e6cb89fdcd0448d0e73b17298bfd9196e84af6701a1bac6a936c3740250',
    },
}


def compose(role, previous):
    pins = PINS[role]
    files = {name: (previous / name).read_bytes() for name in pins}
    if any(digest(raw) != pins[name] for name, raw in files.items()):
        raise ValueError('Unexpected prior package')
    old, script, unit = (WRITER, SCRIPT, UNIT) if role == 'mirror' else (READER, 'start.py', REVIEW)
    new = f'/opt/phab-zavidovo-{role}-quota-adaptive-1229'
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
