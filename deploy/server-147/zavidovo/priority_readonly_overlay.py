"""Offline-only mirror package. Keep #395 intact and make /run read-only."""
import argparse
import os
from pathlib import Path

from coverage_overlay import SCRIPT, UNIT, digest
from date_overlay import once

OLD = '/opt/phab-zavidovo-mirror-priority-shadow-192'
NEW = '/opt/phab-zavidovo-mirror-priority-ro-192'
# Pin all nine files independently of new builds and future overlay revisions.
PINS = {
    'lunda.js': '105266a61d3b4211abe2e085aee151eafe71c6cb9848f311eae3fc78dc366a30',
    'mirror-journal.js': '4b0389b83c01b7e5814dfc8c6f09eb5b7677b02c2de80f7e783bde9f5dbcc626',
    'mirror.cjs': 'b42f946b57fdb923b1b94c68b51533a1cf08112b77bcf6c14f9df111344ba53f',
    UNIT: 'a356a4d9c6e1436dadc02f7544ba8baa9144cabc943b50c758a4542c23557dd2',
    'scheduling.store.js': '0f46d7602b8e685a137eb1bae8f994c53b650933151c99de23498850829eb99d',
    SCRIPT: '233e9c027c4d50b597c862e8b2ec00b1488d145c2882dd614ab6ab3296bc574d',
    'viva-break-command.js': '2e5971148c86e856e170e074a3ea624ffffd2dfef43e126c1e9e5b71608454c1',
    'zavidovo-mirror.js': 'f985910c4f2d5b2916d5a07c1d3ffd6486581f5553917a502fcfadcbfea728de',
    'zavidovo-schedule.js': '80cf0a0206dfb8f743c02f0dab8654bea1937bea0d45d8b183a35609e12859b0',
}


def compose(previous):
    if previous.is_symlink() or set(p.name for p in previous.iterdir()) != set(PINS):
        raise ValueError('Expected the complete #395 mirror package')
    files = {}
    for name, expected in PINS.items():
        path = previous / name
        if path.is_symlink() or not path.is_file():
            raise ValueError('Expected regular package files')
        data = path.read_bytes()
        if digest(data) != expected:
            raise ValueError('Unexpected #395 mirror content')
        files[name] = data

    # A bind of dates.json would pin its inode, and even its parent is
    # recreated when the observer restarts. The /run mount stays in place.
    service = files[UNIT].decode().replace(OLD, NEW)
    service = once(service, 'ProtectSystem=strict\n', 'ProtectSystem=strict\nReadOnlyPaths=/run\n')
    launcher = files[SCRIPT].decode().replace(OLD, NEW)
    if f'ExecStart=!/usr/bin/python3 -I -B {NEW}/{SCRIPT}\n' not in service or NEW not in launcher:
        raise ValueError('Unexpected mirror launcher')
    for name in files.keys() - {UNIT, SCRIPT}:
        if service.count(f'BindReadOnlyPaths={NEW}/{name}:') != 1:
            raise ValueError('Unexpected mirror mount')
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
