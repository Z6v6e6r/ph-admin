"""Build only the Zavidovo mirror overlay from the pinned adapter release."""
import argparse
import hashlib
import os
from pathlib import Path

UNIT = 'phab-zavidovo-mirror.service'
SCRIPT = 'start-mirror.py'
OLD = '/opt/phab-zavidovo-mirror-adapter-1227'
NEW = '/opt/phab-zavidovo-mirror-removal-1227'
RUNTIME = '/opt/phab-zavidovo-mirror-recovery-1227-r2/runtime/dist/scheduling'
PINS = {
    UNIT: 'b731684ce434340d737a6a6e22ff3d82301bfb203f1e7076f824f681ba51433e',
    SCRIPT: '058a492e792189fc83e1032d705d599029c3d7d7c0ef444a4c394b8b392b320c',
    'lunda.js': '92c329f9fea233488eb99b2fc98ad9a41811929ff764e4298cd2a8607871a3f4',
}
BASE = {
    'mirror-journal.js': 'd143f9161f3ed10b5d731913e287e43361ddda99411c3689ac3b82e49824c980',
    'zavidovo-mirror.js': '0c7422a996554bb9787cbab215200b30a19bfaef0733d25a541fc8e0dab549e2',
}


def digest(path):
    return hashlib.sha256(path.read_bytes()).hexdigest()


def build(previous, stage):
    for name, pin in PINS.items():
        if digest(previous / name) != pin:
            raise ValueError('Unexpected adapter release')
    unit = (previous / UNIT).read_text().replace(OLD, NEW)
    text = (previous / SCRIPT).read_text().replace(OLD, NEW)
    stage.mkdir(mode=0o700)
    for name in ['lunda.js', *BASE]:
        path = stage / name
        path.write_bytes((Path('dist/scheduling') / name).read_bytes())
        if name == 'lunda.js':
            text = text.replace(PINS[name], digest(path))
            continue
        mount = f'BindReadOnlyPaths={NEW}/{name}:{RUNTIME}/{name}'
        unit = unit.replace('[Service]\n', f'[Service]\n{mount}\n')
        anchor = '        path=runtime/name'
        text = text.replace(anchor, anchor + f"""
        if name == 'dist/scheduling/{name}':
            require(value == '{BASE[name]}')
            source = trusted(Path('{NEW}'), True) / '{name}'
            require(trusted(source).samefile(path))
            value = '{digest(path)}'
            require(checksum(source) == value)""")
    for name in ['lunda.js', *BASE]:
        if (unit.count(f'BindReadOnlyPaths={NEW}/{name}:{RUNTIME}/{name}\n') != 1
                or text.count(digest(stage / name)) != 1):
            raise ValueError('Unexpected overlay layout')
    compile(text, SCRIPT, 'exec')
    (stage / SCRIPT).write_text(text)
    (stage / UNIT).write_text(unit)


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('previous', type=Path)
    parser.add_argument('output', type=Path)
    args = parser.parse_args()
    os.umask(0o077)
    build(args.previous, args.output)
