"""Compose only the standalone mirror from the exact #376 package, offline."""
import argparse
import os
from pathlib import Path

from coverage_overlay import SCRIPT, UNIT, digest
from date_overlay import once
from mirror_quota_retry_overlay import MODULE, NEW as OLD, PINS as PRIOR

NEW = '/opt/phab-zavidovo-mirror-feed-retry-192'
PINS = {
    **PRIOR,
    UNIT: 'ee60a4e2cef96abdf1a0151b0df46eae49da36adb4f1d34e96d4c6fd1855e334',
    SCRIPT: '130390fbb324c219c77d9c54c75a5afd600c5139c75d95278fe641e998ac1c06',
    MODULE: 'b8cf88d7cf2c918a2fdc03e2722e0e74986185a9c25ad83bc6cc37a3b282b968',
}


def compose(previous):
    files = {name: (previous / name).read_bytes() for name in PINS}
    if any(digest(raw) != PINS[name] for name, raw in files.items()):
        raise ValueError('Unexpected prior mirror package')
    service = files[UNIT].decode().replace(OLD, NEW)
    launcher = files[SCRIPT].decode().replace(OLD, NEW)
    if service.count(f'BindReadOnlyPaths={NEW}/{MODULE}:') != 1 or NEW not in launcher:
        raise ValueError('Unexpected mirror mount')
    data = (Path('dist/scheduling') / MODULE).read_bytes()
    if not data or digest(data) == PINS[MODULE]:
        raise ValueError('Missing updated ' + MODULE)
    launcher = once(launcher, PINS[MODULE], digest(data))
    compile(launcher, SCRIPT, 'exec')
    files.update({UNIT: service.encode(), SCRIPT: launcher.encode(), MODULE: data})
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
        print(digest(raw), name)
