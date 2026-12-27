"""Embedded in the isolated launchers before their existing environment allowlist."""
import hashlib
import json
import re
import stat
import subprocess
from pathlib import Path


def require(ok):
    if not ok:
        raise RuntimeError('SCHEDULE_SOURCE_INVALID')


def trusted(path, directory=False):
    st = path.lstat()
    require(st.st_uid == 0 and not st.st_mode & 0o022)
    require(stat.S_ISDIR(st.st_mode) if directory else stat.S_ISREG(st.st_mode))
    return path


def checksum(path):
    return hashlib.sha256(trusted(path).read_bytes()).hexdigest()


def validate_manifest(path):
    release = trusted(path, True)
    manifest = json.loads(trusted(release / 'runtime-manifest.json').read_bytes())
    commit = manifest['sourceCommit']
    require(manifest['schema'] == 'PHAB_CUP_RUNTIME_RELEASE_V1' and
            manifest['repository'] == 'Z6v6e6r/ph-admin' and
            manifest['configurationIncluded'] is False and
            re.fullmatch('[a-f0-9]{40}', commit) and
            release.name == 'ph-admin-backend-' + commit)
    trusted(release / 'dist', True)
    for name in ('dist/main.js', 'dist/app.module.js', 'package.json'):
        entry, = [f for f in manifest['files'] if f['path'] == name]
        require(checksum(release / name) == entry['sha256'])


def source_identity(proc):
    unit = 'phab-api-cup206.service'
    fields = ['ActiveState', 'MainPID', 'ControlGroup', 'WorkingDirectory',
              'InvocationID', 'FragmentPath']
    output = subprocess.check_output(['/usr/bin/systemctl', 'show', unit,
                                      '--property=' + ','.join(fields)], timeout=5, text=True)
    data = dict(line.split('=', 1) for line in output.splitlines())
    group = '/system.slice/' + unit
    require(data['ActiveState'] == 'active' and data['MainPID'] == proc.name and
            data['ControlGroup'] == group and re.fullmatch('[a-f0-9]{32}', data['InvocationID']) and
            data['FragmentPath'] == '/etc/systemd/system/' + unit)
    trusted(Path(data['FragmentPath']))
    require('0::' + group in (proc / 'cgroup').read_text().splitlines())
    require((proc / 'comm').read_text().strip() == 'node' and
            re.search(r'^Uid:\s+0\s+0\s+0\s+0$', (proc / 'status').read_text(), re.M))
    trusted(Path('/opt'), True)
    root = trusted(Path('/opt/ph-admin-releases'), True)
    cwd = (proc / 'cwd').resolve(strict=True)
    require(cwd.parent == root and str(cwd) == data['WorkingDirectory'])
    validate_manifest(cwd)
    exe = trusted((proc / 'exe').resolve(strict=True))
    require(exe.is_relative_to(root))
    for parent in exe.parents:
        trusted(parent, True)
    require(exe.name == 'node' and exe.samefile(proc / 'exe'))
    return data['InvocationID'], cwd, exe, (proc / 'stat').read_text().split()[21]


def verify_package(base, expected):
    trusted(base, True)
    for path in (base / 'node', base / 'runtime/node_modules'):
        target = path.resolve(strict=True)
        require(target.is_relative_to('/opt'))
        for parent in target.parents:
            trusted(parent, True)
        trusted(target, path.name == 'node_modules')
    index = base / 'standalone.json'
    require(checksum(index) == expected)
    root = trusted(base / 'runtime', True)
    for name, digest in json.loads(index.read_bytes()).items():
        path = root / name
        require(path.is_relative_to(root) and path.resolve(strict=True) == path)
        require(checksum(path) == digest)
