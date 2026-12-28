"""Compose an isolated mirror update from the pinned coverage package and local build."""
import argparse
import os
from pathlib import Path

from coverage_overlay import NEW as PREVIOUS, RUNTIME, SCRIPT, UNIT, digest

NEW = '/opt/phab-zavidovo-mirror-feed-1228'
PINS = {
    UNIT: 'd5373146306f23b50c1ccb87d8bc75828e58f42d7a5c3c9b8a95c7734109d88d',
    SCRIPT: 'e6f2a73cbe3e92a4b4fd370b483d53f4d2b57c920ff0de44bde22a94beaff118',
    'lunda.js': 'f2410f64b3c569c6daa1b47912e14a5a4d046e831c8dff3c0749a6aa7469210c',
    'mirror-journal.js': 'ff96326529f9332f34c11161df4f79e3b21f29828bcbd652f8c1ac39dcc7f47b',
    'zavidovo-mirror.js': '7ffaa14d7b1d93698b8c18eedfc84d7567140bf0103e875965d33e8428418823',
}


def build(previous, stage):
    files = {name: (previous / name).read_bytes() for name in PINS}
    if any(digest(raw) != PINS[name] for name, raw in files.items()):
        raise ValueError('Unexpected coverage package')
    unit = files[UNIT].decode().replace(PREVIOUS, NEW)
    text = files[SCRIPT].decode().replace(PREVIOUS, NEW)
    for name in ('lunda.js', 'zavidovo-mirror.js'):
        raw = (Path('dist/scheduling') / name).read_bytes()
        mount = f'BindReadOnlyPaths={NEW}/{name}:{RUNTIME}/{name}\n'
        if not raw or unit.count(mount) != 1 or text.count(PINS[name]) != 1:
            raise ValueError('Unexpected overlay layout')
        text = text.replace(PINS[name], digest(raw))
        files[name] = raw
    compile(text, SCRIPT, 'exec')
    files.update({UNIT: unit.encode(), SCRIPT: text.encode()})
    stage.mkdir(mode=0o700)
    for name, raw in files.items():
        (stage / name).write_bytes(raw)
        print(digest(raw), name)


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('previous', type=Path)
    parser.add_argument('output', type=Path)
    args = parser.parse_args()
    os.umask(0o077)
    build(args.previous, args.output)
