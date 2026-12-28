"""Install move diagnostics in the isolated writer package, offline."""
import argparse
import os
from pathlib import Path

from coverage_overlay import SCRIPT, UNIT, digest
from date_overlay import NEW as OLD, once

NEW = '/opt/phab-zavidovo-mirror-move-1228'
PINS = {
    'phab-zavidovo-mirror.service': '0f6ad9a340ce52f45d7eb75d7e13ca4eeacc2d241c050f3ba81a34238b1b1e16',
    'start-mirror.py': '4b412e6e87e1d8320f293a1ab33d12b31cb2b58fc522291995aa3267fe4cc645',
    'lunda.js': '5dd4c3916cddd38918e66aaacffba28572605c83fa7cc6eea2f3aa70b83a8f86',
    'mirror-journal.js': 'ff96326529f9332f34c11161df4f79e3b21f29828bcbd652f8c1ac39dcc7f47b',
    'zavidovo-mirror.js': '61fc28125bd5861af0ce9ac7ee0ce13d40a65358d3aa7bf2698f393fef1b3c49',
    'zavidovo-schedule.js': '72dafd5f691c97be14393714bac0f780288050b408dfd6dee2a96ef748253826',
    'viva-break-command.js': '2e5971148c86e856e170e074a3ea624ffffd2dfef43e126c1e9e5b71608454c1',
    'mirror.cjs': '6123aab3e70e651ddc9d3fc4825977f9798c6276f8310c19ab5f7a7081ccabfb',
}


def compose(previous):
    files = {name: (previous / name).read_bytes() for name in PINS}
    if any(digest(raw) != PINS[name] for name, raw in files.items()):
        raise ValueError('Unexpected mirror package')
    adapter = Path('dist/scheduling/lunda.js').read_bytes()
    if not adapter or b'MIRROR_MOVE ' not in adapter:
        raise ValueError('Missing move diagnostics')
    text = once(files[SCRIPT].decode().replace(OLD, NEW), PINS['lunda.js'], digest(adapter))
    service = files[UNIT].decode().replace(OLD, NEW)
    compile(text, SCRIPT, 'exec')
    if service.count(f'BindReadOnlyPaths={NEW}/lunda.js:') != 1 or NEW not in text:
        raise ValueError('Unexpected mirror layout')
    files.update({UNIT: service.encode(), SCRIPT: text.encode(), 'lunda.js': adapter})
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
        print(digest(raw), 'mirror', name)
