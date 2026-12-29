"""Offline opt-in over mirror #377 and independent review #374. No live operations."""
import argparse
import os
from pathlib import Path

from coverage_overlay import SCRIPT, UNIT, digest
from date_overlay import once
from mirror_feed_retry_overlay import NEW as WRITER, PINS as PRIOR
from paired_overlay import PINS as REVIEW_PRIOR
from read_overlay import REVIEW

PINS = {
    'mirror': {
        **PRIOR,
        UNIT: 'aeb55d092c81c0c404320be551e99a2f938637170397396cc97f0510f1ac83ad',
        SCRIPT: '89f1b826346830e3ae672a7dd71b4cdc91aa57992be85493271c7371d6da2e8d',
        'zavidovo-mirror.js': 'e900004bcc630b07af23f74d4074bff089804cf614d4caf80195a19a5fe4629f',
    },
    'review': {
        **REVIEW_PRIOR['review'],
        REVIEW: '0dea774d9843bb1d959cc8d459a175395fe02135a312eb7173cb9bcae3a1e21a',
        'start.py': '98f6ebd1f73a7d2a37fbb9b92b72840ccd2d8d19b6b9417c7138cee764635891',
        'lunda.js': 'bae0143b940025213b5d0f3028a6cd8145f60697bc7a0f425b7a2ce525c4767e',
    },
}


def compose(role, previous):
    pins = PINS[role]
    files = {name: (previous / name).read_bytes() for name in pins}
    if any(digest(raw) != pins[name] for name, raw in files.items()):
        raise ValueError('Unexpected prior package')
    mirror = role == 'mirror'
    old = WRITER if mirror else '/opt/phab-zavidovo-review-paired-192'
    new = f'/opt/phab-zavidovo-{role}-delta-192'
    unit, script = (UNIT, SCRIPT) if mirror else (REVIEW, 'start.py')
    service = files[unit].decode().replace(old, new)
    launcher = files[script].decode().replace(old, new)
    if mirror:
        entry = once(files['mirror.cjs'].decode(), 'rolling14:true,pollMs:8000', 'rolling14:true,pollMs:5000')
        entry = once(entry, 'file:conf.file,apiKey,', "file:conf.file,deltaFile:'/var/lib/phab-zavidovo-mirror/lunda-inbox.json',apiKey,")
        files['mirror.cjs'] = entry.encode()
        launcher = once(launcher, pins['mirror.cjs'], digest(files['mirror.cjs']))
    else:
        launcher = once(launcher, "    os.execve(base/'node',",
                        "    env['ZAVIDOVO_REVIEW_DELTA']='1'\n    os.execve(base/'node',")
    for path in ('lunda.js', 'zavidovo-mirror.js' if mirror else 'simulation/monitor.js'):
        data = (Path('dist/scheduling') / path).read_bytes()
        name = Path(path).name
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
