"""Offline-only composition for the two pinned Zavidovo processes."""
import argparse
import os
from pathlib import Path

from coverage_overlay import RUNTIME, SCRIPT, UNIT, digest
from feed_overlay import NEW as FEED

REVIEW = 'phab-schedule-review.service'
READER = '/opt/phab-zavidovo-review-adapter-1227'
PINS = {
    'mirror': {
        UNIT: 'a384fa4ff8e07495597cca138487714d0934e90a696e579baa0942915430e2cf',
        SCRIPT: 'acef249ccd95b5fd3bf5aec2d935de5a93d1bb077037b5f07998e6065d101863',
        'lunda.js': 'cee3f6002d2a875c034d869fdae0e305dfe6a4463c28b5215f16e6780c824de1',
        'mirror-journal.js': 'ff96326529f9332f34c11161df4f79e3b21f29828bcbd652f8c1ac39dcc7f47b',
        'zavidovo-mirror.js': '17dc2d3ece54ae1f8a6f663b27b1216bab4d1e08d1feb1828bf29ea2e863affb',
    },
    'review': {
        REVIEW: '865f46dc3f95530d5dabc37cb5cee14372cd227d77b82339d26384e3d453acd5',
        'start.py': '20ec5f64399917d9c99fad663dead9702554985a21049e810f58f42c4e638a2d',
        'lunda.js': '92c329f9fea233488eb99b2fc98ad9a41811929ff764e4298cd2a8607871a3f4',
    },
}


def compose(role, previous):
    pins = PINS[role]
    files = {name: (previous / name).read_bytes() for name in pins}
    if any(digest(raw) != pins[name] for name, raw in files.items()):
        raise ValueError('Unexpected ' + role + ' package')
    mirror = role == 'mirror'
    old, launcher, unit = (FEED, SCRIPT, UNIT) if mirror else (READER, 'start.py', REVIEW)
    new = '/opt/phab-zavidovo-' + role + '-minutes-1228'
    service = files[unit].decode().replace(old, new)
    text = files[launcher].decode().replace(old, new)
    modules = ['lunda.js']
    if mirror:
        modules.append('zavidovo-mirror.js')
    anchor = '        path=runtime/name' if mirror else '        path = root / name'
    field = 'value' if mirror else 'digest'
    root = RUNTIME.removesuffix('/scheduling') if mirror else '/opt/phab-schedule-023bba27-lunda-read/runtime/dist'
    additions = {'integrations/viva/zavidovo-schedule.js':
                 'c99a8484e6082e3913588142844b059e9581ab087467b8759777ed5fdac95f9c'}
    if mirror:
        additions['scheduling/viva-break-command.js'] = 'c452e34d119a35e1fa65b0dafcd1d3f75b826d2c5a5a4333b87941c72923295a'
    for relative, original in additions.items():
        name = Path(relative).name
        files[name] = (Path('dist') / relative).read_bytes()
        if not files[name] or text.count(anchor) != 1 or service.count('[Service]\n') != 1:
            raise ValueError('Unexpected runtime layout')
        text = text.replace(anchor, anchor + f"""
        if name == 'dist/{relative}':
            require({field} == '{original}')
            source = trusted(Path('{new}'), True) / '{name}'
            require(trusted(source).samefile(path))
            {field} = '{digest(files[name])}'
            require(checksum(source) == {field})""")
        service = service.replace('[Service]\n', f'[Service]\nBindReadOnlyPaths={new}/{name}:{root}/{relative}\n')
    for name in modules:
        raw = (Path('dist/scheduling') / name).read_bytes()
        if not raw or service.count(f'BindReadOnlyPaths={new}/{name}:') != 1 or text.count(pins[name]) != 1:
            raise ValueError('Unexpected module layout')
        text = text.replace(pins[name], digest(raw))
        files[name] = raw
    compile(text, launcher, 'exec')
    files.update({unit: service.encode(), launcher: text.encode()})
    return files


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    for key in ('mirror', 'review', 'output'):
        parser.add_argument(key, type=Path)
    args = parser.parse_args()
    os.umask(0o077)
    packages = {role: compose(role, getattr(args, role)) for role in PINS}
    args.output.mkdir(mode=0o700)
    for role, files in packages.items():
        dest = args.output / role
        dest.mkdir(mode=0o700)
        for name, raw in files.items():
            (dest / name).write_bytes(raw)
            print(digest(raw), role, name)
