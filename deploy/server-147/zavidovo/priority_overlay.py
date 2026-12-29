"""Offline-only observer priority comparison over mirror #383 and review #382."""
import argparse
import os
from pathlib import Path

from cancel_overlay import BASES, UPDATED
from card_overlay import PINS as RANGE
from coverage_overlay import SCRIPT, UNIT, digest
from date_overlay import once
from read_overlay import REVIEW, RUNTIME

PINS = {
    'mirror': {
        **BASES['cards'],
        **{Path(name).name: sha for name, sha in UPDATED.items()},
        UNIT: '7dd94e985461a947c111f4b78d7d8975ae81f2bd18d14a56fe716d6de00ae29d',
        SCRIPT: 'ae833ee02cd7bfa818155e0f7afe9f35d814f2f44fcb2640a735054b58d7f7bd',
    },
    'review': {
        **RANGE['review'],
        REVIEW: '732b0ac80aea67789cfbad5012687e47d0d7d79b93e56a41640d91ede97858d2',
        'start.py': '1587fb1aba2f7eaf9773c76579cef0155d0ebad66ebb205b0ef941e287cd0de9',
        'lunda.js': BASES['cards']['lunda.js'],
    },
}
REGISTRY = '82f85e6df572c032d1975fb5365acdc6af09d3f4739d1ba17936bf083001ca13'
LUNDA = '105266a61d3b4211abe2e085aee151eafe71c6cb9848f311eae3fc78dc366a30'
BUILDS = {
    'mirror': ('zavidovo-mirror.js', 'f985910c4f2d5b2916d5a07c1d3ffd6486581f5553917a502fcfadcbfea728de'),
    'review': ('simulation/registry.js', '54ea4af44702a80e9c2a4954fc7166aafbbeaddf01baf1e994c2dc559545bd0e'),
}


def compose(role, previous):
    pins = PINS[role]
    files = {name: (previous / name).read_bytes() for name in pins}
    if any(digest(raw) != pins[name] for name, raw in files.items()):
        raise ValueError('Unexpected prior package')
    mirror = role == 'mirror'
    old = '/opt/phab-zavidovo-mirror-cards-cancel-192' if mirror else '/opt/phab-zavidovo-review-cards-192'
    new = f'/opt/phab-zavidovo-{role}-priority-shadow-192'
    unit, script = (UNIT, SCRIPT) if mirror else (REVIEW, 'start.py')
    service = files[unit].decode().replace(old, new)
    launcher = files[script].decode().replace(old, new)
    # Both processes validate the same technical booking in the feed and day lists.
    files['lunda.js'] = Path('dist/scheduling/lunda.js').read_bytes()
    if digest(files['lunda.js']) != LUNDA:
        raise ValueError('Unexpected Lunda build')
    launcher = once(launcher, pins['lunda.js'], LUNDA)
    path, expected = BUILDS[role]
    name = Path(path).name
    data = (Path('dist/scheduling') / path).read_bytes()
    if digest(data) != expected or new not in launcher or service.count('User=phabsched\n') != 1:
        raise ValueError('Unexpected build or service')
    files[name] = data
    if mirror:
        entry = once(files['mirror.cjs'].decode(), 'rolling14:true,pollMs:5000,',
                     "rolling14:true,pollMs:5000,\n    priorityShadow:new M.MirrorPriorityShadow("
                     "'/run/phab-zavidovo-priority/dates.json'),")
        files['mirror.cjs'] = entry.encode()
        launcher = once(launcher, pins['mirror.cjs'], digest(files['mirror.cjs']))
        launcher = once(launcher, pins[name], expected)
    else:
        # Only the observer owns an ephemeral directory. No access to either
        # database or command files is added to the other service.
        service = once(service, '[Service]\n', '[Service]\nRuntimeDirectory=phab-zavidovo-priority\n'
                       'RuntimeDirectoryMode=0700\n'
                       f'BindReadOnlyPaths={new}/{name}:{RUNTIME}/{path}\n')
        anchor = '        path = root / name'
        launcher = once(launcher, anchor, anchor + f"""
        if name == 'dist/scheduling/{path}':
            require(digest == '{REGISTRY}')
            source = trusted(Path('{new}'), True) / '{name}'
            require(trusted(source).samefile(path))
            digest = '{expected}'
            require(checksum(source) == digest)""")
        launcher = once(launcher, "    env['ZAVIDOVO_REVIEW_DELTA']='1'",
                        "    env['ZAVIDOVO_REVIEW_DELTA']='1'\n    env['ZAVIDOVO_PRIORITY_SHADOW']='1'")
    if service.count(f'BindReadOnlyPaths={new}/{name}:') != 1:
        raise ValueError('Unexpected mount')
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
    for filename, raw in package.items():
        (args.output / filename).write_bytes(raw)
        print(digest(raw), args.role, filename)
