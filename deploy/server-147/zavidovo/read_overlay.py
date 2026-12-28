"""Offline update of the isolated observer. No mirror or alert service changes."""
import argparse
import os
from pathlib import Path

from coverage_overlay import digest
from minute_overlay import REVIEW

OLD = '/opt/phab-zavidovo-review-minutes-1228'
NEW = '/opt/phab-zavidovo-review-read-1228'
RUNTIME = '/opt/phab-schedule-023bba27-lunda-read/runtime/dist/scheduling'
PINS = {
    REVIEW: 'fb7feeeb0c494b87d304ad8a01b4ac3ba82a41880e94269138a9bee7cec613f5',
    'start.py': '07be276f381f45e5f296b2c612b7f353ea5663d19bc15c91191dba9a2f395e81',
    'lunda.js': '5dd4c3916cddd38918e66aaacffba28572605c83fa7cc6eea2f3aa70b83a8f86',
    'zavidovo-schedule.js': '72dafd5f691c97be14393714bac0f780288050b408dfd6dee2a96ef748253826',
}
MONITOR = 'ee824a73c8ac9e72d8f52d31cf408e56b7e8c1a23133f3d24519973b60585457'


def compose(previous):
    files = {name: (previous / name).read_bytes() for name in PINS}
    if any(digest(raw) != PINS[name] for name, raw in files.items()):
        raise ValueError('Unexpected observer package')
    dist = Path('dist/scheduling')
    files['lunda.js'] = (dist / 'lunda.js').read_bytes()
    files['monitor.js'] = (dist / 'simulation/monitor.js').read_bytes()
    service = files[REVIEW].decode().replace(OLD, NEW)
    text = files['start.py'].decode().replace(OLD, NEW)
    anchor = '        path = root / name'
    if (not all(files.values()) or service.count('[Service]\n') != 1 or text.count(anchor) != 1 or
            text.count(PINS['lunda.js']) != 1 or service.count(f'BindReadOnlyPaths={NEW}/lunda.js:') != 1):
        raise ValueError('Unexpected observer layout')
    service = service.replace('[Service]\n',
                              f'[Service]\nBindReadOnlyPaths={NEW}/monitor.js:{RUNTIME}/simulation/monitor.js\n')
    text = text.replace(PINS['lunda.js'], digest(files['lunda.js']))
    text = text.replace(anchor, anchor + f"""
        if name == 'dist/scheduling/simulation/monitor.js':
            require(digest == '{MONITOR}')
            source = trusted(Path('{NEW}'), True) / 'monitor.js'
            require(trusted(source).samefile(path))
            digest = '{digest(files["monitor.js"])}'
            require(checksum(source) == digest)""")
    compile(text, 'start.py', 'exec')
    files.update({REVIEW: service.encode(), 'start.py': text.encode()})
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
        print(digest(raw), 'review', name)
