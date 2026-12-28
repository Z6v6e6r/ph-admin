"""Offline-only composition for the two pinned standalone Zavidovo services."""
import argparse
import os
from pathlib import Path

from coverage_overlay import RUNTIME, SCRIPT, UNIT, digest
from date_overlay import once
from move_overlay import NEW as WRITER
from read_overlay import NEW as READER, RUNTIME as REVIEW_RUNTIME, REVIEW

STORE = '17797579261b86ef1ba365e1c77d344e23bb26795cf783c5183f1ab98ea493c0'
PINS = {
    'mirror': {
        'phab-zavidovo-mirror.service': '068e29b96d592438e2b5d0bd5965cb2b9f78f59339caa7417ba3a3f7e398222f',
        'start-mirror.py': '6361f2cc2dd3c011422c943cc10a4ff250554d31282c430a4e8cdf595c6e98af',
        'lunda.js': 'd5776ceb27855bbcc7b4bedf782c3367a5eef84c398689daafe76111927af2ee',
        'mirror-journal.js': 'ff96326529f9332f34c11161df4f79e3b21f29828bcbd652f8c1ac39dcc7f47b',
        'zavidovo-mirror.js': '61fc28125bd5861af0ce9ac7ee0ce13d40a65358d3aa7bf2698f393fef1b3c49',
        'zavidovo-schedule.js': '72dafd5f691c97be14393714bac0f780288050b408dfd6dee2a96ef748253826',
        'viva-break-command.js': '2e5971148c86e856e170e074a3ea624ffffd2dfef43e126c1e9e5b71608454c1',
        'mirror.cjs': '6123aab3e70e651ddc9d3fc4825977f9798c6276f8310c19ab5f7a7081ccabfb',
    },
    'review': {
        'phab-schedule-review.service': '9e06e1247d267344aae663081d52b6c3c3ed43a715254f85df4aea0668822f5a',
        'start.py': 'ae812586d421c52026110e36004767db147cc2ce729d1f3a3bf14d4aae0bdc7e',
        'lunda.js': '3429bc0e1b0b1700e671c2a1b68ac84bd183c3937f57533be1ac88714deae2d3',
        'zavidovo-schedule.js': '72dafd5f691c97be14393714bac0f780288050b408dfd6dee2a96ef748253826',
        'monitor.js': '25f755ddf21664c09ae298840186de12f0e679c4ae4dfe14772134360b06423d',
    },
}


def entry(raw):
    text = once(raw.decode(), 'rolling14:true,pollMs:5000', 'rolling14:true,pollMs:8000')
    text = once(text, '(date,state)=>{', '(date,state,transient)=>{')
    text = once(text, "out('state',{date,state})", "out('state',{date,state,transient})")
    text = once(text, "onFeedError:(error,willStop)=>{ out('feed-error',{willStop})",
                "onFeedError:(error,willStop,transient)=>{ out('feed-error',{willStop,transient})")
    return text.encode()


def compose(role, previous):
    pins = PINS[role]
    files = {name: (previous / name).read_bytes() for name in pins}
    if any(digest(raw) != pins[name] for name, raw in files.items()):
        raise ValueError('Unexpected prior package')
    if role == 'mirror':
        old, runtime, script, unit = WRITER, RUNTIME, SCRIPT, UNIT
        anchor, variable = '        path=runtime/name', 'value'
        module = 'zavidovo-mirror.js'
    else:
        old, runtime, script, unit = READER, REVIEW_RUNTIME, 'start.py', REVIEW
        anchor, variable = '        path = root / name', 'digest'
        module = 'simulation/monitor.js'
    new = f'/opt/phab-zavidovo-{role}-rate-1228'
    service = files[unit].decode().replace(old, new)
    launcher = files[script].decode().replace(old, new)
    dist = Path('dist/scheduling')
    files['scheduling.store.js'] = (dist / 'scheduling.store.js').read_bytes()
    for path in ('lunda.js', module):
        files[Path(path).name] = (dist / path).read_bytes()
    changed = ['lunda.js', Path(module).name]
    if role == 'mirror':
        files['mirror.cjs'] = entry(files['mirror.cjs'])
        changed.append('mirror.cjs')
    for name in changed:
        if digest(files[name]) == pins[name]:
            raise ValueError('Missing updated ' + name)
        launcher = once(launcher, pins[name], digest(files[name]))
    store = digest(files['scheduling.store.js'])
    if store == STORE or not all(files.values()):
        raise ValueError('Missing updated build')
    launcher = once(launcher, anchor, anchor + f"""
        if name == 'dist/scheduling/scheduling.store.js':
            require({variable} == '{STORE}')
            source = trusted(Path('{new}'), True) / 'scheduling.store.js'
            require(trusted(source).samefile(path))
            {variable} = '{store}'
            require(checksum(source) == {variable})""")
    service = once(service, '[Service]\n',
                   f'[Service]\nBindReadOnlyPaths={new}/scheduling.store.js:{runtime}/scheduling.store.js\n')
    for name in changed + ['scheduling.store.js']:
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
    for name, data in package.items():
        (args.output / name).write_bytes(data)
        print(digest(data), args.role, name)
