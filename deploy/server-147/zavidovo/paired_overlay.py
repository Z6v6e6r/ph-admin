"""Build either Zavidovo comparison package offline from the pinned #373 release."""
import argparse
import os
from pathlib import Path

from coverage_overlay import SCRIPT, UNIT, digest
from date_overlay import once
from read_overlay import REVIEW
from shadow_overlay import PINS as PRIOR

LUNDA = '237a2428ef286210dc0fd6a11475a102a027d0b4ca1d56e4ad8d319d060f23d1'
PINS = {
    'mirror': {
        **PRIOR['mirror'],
        UNIT: '32280f1c5cda3589a930aa752377c753de7e3cc22ec54e08e3e118f4229b1d6c',
        SCRIPT: '899b1833a02d3aee312cc811bdb83d38502ed10902aec50613442142c37d1ed8',
        'lunda.js': LUNDA,
        'zavidovo-mirror.js': '7b35d14e164205f20c705c1447805e5775f651143b25a959fc315d6a21162692',
    },
    'review': {
        **PRIOR['review'],
        REVIEW: '495a9d0403ff659282a1cc0d8ca8d45b5ce1c7ed10e2280f91b9946d5d5f06d4',
        'start.py': 'bcc00ad9baf23976acf8c6bec628afe942b447df4e950704c112f0100c661f73',
        'lunda.js': LUNDA,
        'monitor.js': '31ce1b87235dfe1bc08c8c8729bc459f71bc41cd3cfedd0e25e98fb3eb820b24',
    },
}


def compose(role, previous):
    pins = PINS[role]
    files = {name: (previous / name).read_bytes() for name in pins}
    if any(digest(raw) != pins[name] for name, raw in files.items()):
        raise ValueError('Unexpected prior package')
    unit, script = (UNIT, SCRIPT) if role == 'mirror' else (REVIEW, 'start.py')
    old = f'/opt/phab-zavidovo-{role}-shadow-192'
    new = f'/opt/phab-zavidovo-{role}-paired-192'
    service = files[unit].decode().replace(old, new)
    launcher = files[script].decode().replace(old, new)
    data = Path('dist/scheduling/lunda.js').read_bytes()
    if not data or digest(data) == LUNDA:
        raise ValueError('Missing updated lunda.js')
    if service.count(f'BindReadOnlyPaths={new}/lunda.js:') != 1 or new not in launcher:
        raise ValueError('Unexpected mount')
    launcher = once(launcher, LUNDA, digest(data))
    compile(launcher, script, 'exec')
    files.update({unit: service.encode(), script: launcher.encode(), 'lunda.js': data})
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
