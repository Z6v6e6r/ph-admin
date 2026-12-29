"""Offline-only rolling sweep update over the cards + cancellation mirror."""
import argparse
import os
from pathlib import Path

from cancel_overlay import BASES, UPDATED
from coverage_overlay import SCRIPT, UNIT, digest
from date_overlay import once

PINS = {
    **BASES['cards'],
    **{Path(name).name: checksum for name, checksum in UPDATED.items()},
    UNIT: '7dd94e985461a947c111f4b78d7d8975ae81f2bd18d14a56fe716d6de00ae29d',
    SCRIPT: 'ae833ee02cd7bfa818155e0f7afe9f35d814f2f44fcb2640a735054b58d7f7bd',
}
BUILD = {
    'lunda.js': '782a983f33ecf5b75273e451de021a1255499de5b5f5865bf9bdd43e4c927a44',
    'zavidovo-mirror.js': '47094eb123d05b195056c4cf7de66eaafcf752dd42fe79a8b2e4e3c790dd1301',
}


def compose(previous):
    files = {name: (previous / name).read_bytes() for name in PINS}
    if any(digest(raw) != PINS[name] for name, raw in files.items()):
        raise ValueError('Unexpected prior mirror package')
    old = '/opt/phab-zavidovo-mirror-cards-cancel-192'
    new = '/opt/phab-zavidovo-mirror-batch-192'
    service = files[UNIT].decode().replace(old, new)
    launcher = files[SCRIPT].decode().replace(old, new)
    for name, expected in BUILD.items():
        data = (Path('dist/scheduling') / name).read_bytes()
        if digest(data) != expected:
            raise ValueError('Unexpected build of ' + name)
        if service.count(f'BindReadOnlyPaths={new}/{name}:') != 1 or new not in launcher:
            raise ValueError('Unexpected mount')
        launcher = once(launcher, PINS[name], expected)
        files[name] = data
    compile(launcher, SCRIPT, 'exec')
    files.update({UNIT: service.encode(), SCRIPT: launcher.encode()})
    return files


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('previous', type=Path)
    parser.add_argument('output', type=Path)
    args = parser.parse_args()
    os.umask(0o077)
    package = compose(args.previous)
    args.output.mkdir(mode=0o700)
    for filename, raw in package.items():
        (args.output / filename).write_bytes(raw)
        print(digest(raw), 'mirror', filename)
