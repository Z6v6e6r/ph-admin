"""Enable first-time holds for ongoing Viva bookings in the isolated writer package, offline."""
import argparse
import os
from pathlib import Path

from coverage_overlay import SCRIPT, UNIT, digest
from date_overlay import once

OLD = '/opt/phab-zavidovo-mirror-rate-1228'
NEW = '/opt/phab-zavidovo-mirror-active-1228'
MODULE = 'zavidovo-mirror.js'
PINS = {
    'phab-zavidovo-mirror.service': 'b3f311cfaba319c3d34df4391211238b7142a3043d9efe3f3ed12193257688e6',
    'start-mirror.py': 'e9d2a8db9e5a19732797c66cc71a21a9805400a35b0a6761048e6cbea7c12fa3',
    'lunda.js': 'eb26852f3873ad2ac041409f628f11de825e52d39ed8a54372235dbfc8343766',
    'mirror-journal.js': 'ff96326529f9332f34c11161df4f79e3b21f29828bcbd652f8c1ac39dcc7f47b',
    'zavidovo-mirror.js': 'f29089b997c17820c82217dc8f45f954a6af040e89eb3b6a3d67bf51c267982f',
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
