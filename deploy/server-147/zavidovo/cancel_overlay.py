"""Offline-only Zavidovo mirror update. Preserve the installed Lunda reader."""
import argparse
import os
from pathlib import Path

from card_overlay import PINS as RANGE
from coverage_overlay import SCRIPT, UNIT, digest
from date_overlay import once

BASES = {
    'range': RANGE['mirror'],  # #381
    'cards': {  # #382
        **RANGE['mirror'],
        'lunda.js': 'aa636ad6f2aaa9112e691f12e021d11b333e92d0cd9b2a07a0ce18378c22ef01',
        UNIT: '843cb3788eda9f6cd17d101c1bf003c2d6e74b086da292876424e79477c5a693',
        SCRIPT: '39042b323d7d045bd5a56053376accc51d6bf5a2aad9d7effc79e5bc33959b90',
    },
}
UPDATED = {
    'scheduling/zavidovo-mirror.js': '5e3207b038cdb9e277331f91662a683564f57ed1044827d82e93160b98dfc9f0',
    'integrations/viva/zavidovo-schedule.js': '80cf0a0206dfb8f743c02f0dab8654bea1937bea0d45d8b183a35609e12859b0',
}


def compose(base, previous):
    pins = BASES[base]
    files = {name: (previous / name).read_bytes() for name in pins}
    if any(digest(raw) != pins[name] for name, raw in files.items()):
        raise ValueError('Unexpected prior mirror package')
    old = f'/opt/phab-zavidovo-mirror-{base}-192'
    new = f'/opt/phab-zavidovo-mirror-{base}-cancel-192'
    service = files[UNIT].decode().replace(old, new)
    launcher = files[SCRIPT].decode().replace(old, new)
    for relative, expected in UPDATED.items():
        name = Path(relative).name
        data = (Path('dist') / relative).read_bytes()
        if digest(data) != expected:
            raise ValueError('Unexpected build of ' + name)
        if service.count(f'BindReadOnlyPaths={new}/{name}:') != 1 or new not in launcher:
            raise ValueError('Unexpected mount')
        launcher = once(launcher, pins[name], expected)
        files[name] = data
    compile(launcher, SCRIPT, 'exec')
    files.update({UNIT: service.encode(), SCRIPT: launcher.encode()})
    return files


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('base', choices=BASES)
    parser.add_argument('previous', type=Path)
    parser.add_argument('output', type=Path)
    args = parser.parse_args()
    os.umask(0o077)
    package = compose(args.base, args.previous)
    args.output.mkdir(mode=0o700)
    for filename, raw in package.items():
        (args.output / filename).write_bytes(raw)
        print(digest(raw), 'mirror', filename)
