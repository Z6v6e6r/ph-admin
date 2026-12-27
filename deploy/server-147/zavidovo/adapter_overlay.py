"""Generate pinned service-local adapter overlays. No changes to the shared runtime."""
import argparse
import hashlib
import os
from pathlib import Path


def digest(path):
    return hashlib.sha256(path.read_bytes()).hexdigest()


def build(previous, stage):
    adapter = Path('dist/scheduling/lunda.js')
    stage.mkdir(mode=0o700)
    (stage / adapter.name).write_bytes(adapter.read_bytes())
    original = '7d0e280023d7f97102632f9a1c99b463fa7ce2fa7469442a82fc2ef3890a975f'
    for role, name, script, unit_hash in [
        ('review', 'phab-schedule-review.service', 'start.py',
         'b4de23a227ec9a4d78c4f13a1f7ad13164dd20a50bcafd055d77ac947aa4e352'),
        ('mirror', 'phab-zavidovo-mirror.service', 'start-mirror.py',
         'e4cfcad870cc9f96584b75bf9fc353e645cdcc00d1bef348cc8b8dbede86e230'),
    ]:
        if digest(previous / name) != unit_hash:
            raise ValueError('Unexpected unit')
        if digest(previous / script) != LAUNCHERS[role]:
            raise ValueError('Unexpected launcher')
        target = '/opt/phab-zavidovo-' + role + '-adapter-1227'
        prior = '/opt/phab-zavidovo-' + role + '-recovery-1227'
        if role == 'mirror':
            prior += '-r2'
        root = prior if role == 'mirror' else '/opt/phab-schedule-023bba27-lunda-read'
        unit = (previous / name).read_text().replace(prior + '/' + script, target + '/' + script)
        unit = unit.replace('[Service]\n', f'[Service]\nBindReadOnlyPaths={target}/lunda.js:{root}/runtime/{adapter}\n')
        text = (previous / script).read_text()
        # The mirror uses the original base for donor checks and the R2 copy for imports.
        anchor = '        path=runtime/name' if role == 'mirror' else '        path = root / name'
        field = 'value' if role == 'mirror' else 'digest'
        sub = f"""
        if name == '{adapter}':
            require({field} == '{original}')
            source = trusted(Path('{target}'), True) / 'lunda.js'
            require(trusted(source).samefile(path))
            {field} = '{digest(stage / adapter.name)}'
            require(checksum(source) == {field})"""
        if text.count(anchor) != 1 or target + '/' + script not in unit:
            raise ValueError('Unknown package layout')
        text = text.replace(anchor, anchor + sub)
        compile(text, script, 'exec')
        (stage / script).write_text(text)
        (stage / name).write_text(unit)


LAUNCHERS = {'review': '86e641327928fbf6a6492c7a9a4c76d6486100d7ab2a5a57062ff572a655d599', 'mirror': '3d968e5b1ff776e619ef10b7fe7382ddba5879d18ad03f532031b5420e964879'}

if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('previous', type=Path)
    parser.add_argument('output', type=Path)
    args = parser.parse_args()
    os.umask(0o077)
    build(args.previous, args.output)
