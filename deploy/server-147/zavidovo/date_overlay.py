"""Offline composition for the standalone rolling Zavidovo mirror only."""
import argparse
import os
from pathlib import Path

from coverage_overlay import RUNTIME, SCRIPT, UNIT, digest

OLD = '/opt/phab-zavidovo-mirror-minutes-1228'
NEW = '/opt/phab-zavidovo-mirror-expiry-1228'
ENTRY = 'mirror.cjs'
MODULE = 'zavidovo-mirror.js'
PINS = {
    UNIT: '69f88b7d475b15a9df6c6400b7d8f53e9806db0a99ae28e1d35aa0b0e221c9f2',
    SCRIPT: '614d930d15bad6736ce0cadf4bb1e5f5393c93b89e8bade03358c243be593a0f',
    'lunda.js': '5dd4c3916cddd38918e66aaacffba28572605c83fa7cc6eea2f3aa70b83a8f86',
    'mirror-journal.js': 'ff96326529f9332f34c11161df4f79e3b21f29828bcbd652f8c1ac39dcc7f47b',
    MODULE: 'a090e3e116ba288c3262768c4f97c15f2a857b6cdeec1ea0fcec9ff1f997898e',
    'zavidovo-schedule.js': '72dafd5f691c97be14393714bac0f780288050b408dfd6dee2a96ef748253826',
    'viva-break-command.js': '2e5971148c86e856e170e074a3ea624ffffd2dfef43e126c1e9e5b71608454c1',
}
ORIGINAL = 'fbd4e712a88de50121cbd8e4c515e2addace8b23bdd9ee7026f5289c120f34b7'


def once(text, old, new):
    if text.count(old) != 1:
        raise ValueError('Unexpected mirror layout')
    return text.replace(old, new)


def compose(previous, entry):
    files = {name: (previous / name).read_bytes() for name in PINS}
    source = entry.read_bytes()
    if digest(source) != ORIGINAL or any(digest(raw) != PINS[name] for name, raw in files.items()):
        raise ValueError('Unexpected mirror package')
    handler = once(source.decode(), 'transport:fetch,authorize}', 'transport:fetch,authorize,rollingDateMoves:true}')
    handler = once(handler, 'const ok=typeof date', 'const ok=!closing&&typeof date')
    handler = once(handler, '(!op.previous||op.previous.date===date)', """(!op.previous||op.previous.date===date||
      (op.target==='LUNDA'&&op.action==='MOVE'&&op.desired&&op.previous.courtId===op.desired.courtId&&
       currentDays().includes(op.previous.date)))""")
    files[ENTRY] = handler.encode()
    files[MODULE] = (Path('dist/scheduling') / MODULE).read_bytes()
    if not files[MODULE]:
        raise ValueError('Missing worker')
    target = Path(RUNTIME).parents[2] / ENTRY
    service = once(files[UNIT].decode().replace(OLD, NEW), '[Service]\n',
                   f'[Service]\nBindReadOnlyPaths={NEW}/{ENTRY}:{target}\n')
    text = once(files[SCRIPT].decode().replace(OLD, NEW), PINS[MODULE], digest(files[MODULE]))
    text = once(text, f"    require(checksum(release/'{ENTRY}')=='{ORIGINAL}')", f"""
    entry = trusted(Path('{NEW}'), True) / '{ENTRY}'
    require(trusted(entry).samefile(trusted(release/'{ENTRY}')))
    require(checksum(entry) == '{digest(files[ENTRY])}')""")
    compile(text, SCRIPT, 'exec')
    files.update({UNIT: service.encode(), SCRIPT: text.encode()})
    return files


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    for key in ('previous', 'entry', 'output'):
        parser.add_argument(key, type=Path)
    args = parser.parse_args()
    os.umask(0o077)
    package = compose(args.previous, args.entry)
    args.output.mkdir(mode=0o700)
    for name, raw in package.items():
        (args.output / name).write_bytes(raw)
        print(digest(raw), 'mirror', name)
