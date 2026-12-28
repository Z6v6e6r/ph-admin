"""Move linked Lunda holds into ongoing Viva slots in the isolated writer package, offline."""
import argparse
import os
from pathlib import Path

from coverage_overlay import SCRIPT, UNIT, digest
from date_overlay import once

OLD = '/opt/phab-zavidovo-mirror-active-1228'
NEW = '/opt/phab-zavidovo-mirror-active-move-1228'
MODULE = 'zavidovo-mirror.js'
PINS = {
    'phab-zavidovo-mirror.service': 'b8419898cc149628f1290130b48a6344c91e88d78510bcfb59eeaf566449f560',
    'start-mirror.py': '275dda9622b7a0aaf4e732bc155c07f907e558fb66dd31924166e3f66ddcfd1a',
    'lunda.js': 'eb26852f3873ad2ac041409f628f11de825e52d39ed8a54372235dbfc8343766',
    'mirror-journal.js': 'ff96326529f9332f34c11161df4f79e3b21f29828bcbd652f8c1ac39dcc7f47b',
    'zavidovo-mirror.js': '8d604607832029cb8c1672e99fdb5cdfce6ab0df7ece685ba9a9085f83b857cd',
    'zavidovo-schedule.js': '72dafd5f691c97be14393714bac0f780288050b408dfd6dee2a96ef748253826',
    'viva-break-command.js': '2e5971148c86e856e170e074a3ea624ffffd2dfef43e126c1e9e5b71608454c1',
    'mirror.cjs': '14970a4be440cddaa08766ad8df145c731797a3ef33e6e5bc6cd3c2ed2111700',
    'scheduling.store.js': 'ef0c4901741a57f17330119b5f35c7032a972b8f47a0c810a8a0f2bf4c9ad8d4',
}


def compose(previous):
    files = {name: (previous / name).read_bytes() for name in PINS}
    if any(digest(raw) != PINS[name] for name, raw in files.items()):
        raise ValueError('Unexpected mirror package')
    mirror = (Path('dist/scheduling') / MODULE).read_bytes()
    if not mirror or digest(mirror) == PINS[MODULE]:
        raise ValueError('Missing updated mirror')
    text = once(files[SCRIPT].decode().replace(OLD, NEW), PINS[MODULE], digest(mirror))
    service = files[UNIT].decode().replace(OLD, NEW)
    compile(text, SCRIPT, 'exec')
    if service.count(f'BindReadOnlyPaths={NEW}/{MODULE}:') != 1 or NEW not in text:
        raise ValueError('Unexpected mirror layout')
    files.update({UNIT: service.encode(), SCRIPT: text.encode(), MODULE: mirror})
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
        print(digest(raw), 'mirror', name)
