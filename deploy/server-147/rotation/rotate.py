"""Conservative rotation on LK/CUP host 147. Without --apply only inspect."""
import argparse
import contextlib
import fcntl
import gzip
import hashlib
import json
import os
from pathlib import Path
import re
import stat
import subprocess
import tarfile
import time
from collections import Counter
from datetime import datetime
from typing import NamedTuple

WEB = Path('/var/www/html')
LK = WEB / 'lk-frontend-releases'
CUP = Path('/opt/ph-admin-releases')
NR = Path('/root/.node-red')
BACKUPS = NR / '.padlhub-reviewed-flow-backups'
STATE = Path('/var/lib/phab-release-rotation')
PINS = Path('/etc/phab-release-rotation/keep')
HANDOFF = Path('/var/lib/phab-cup206-handoff')
CUP_DROPINS = Path('/etc/systemd/system/phab-api-cup206.service.d')
ECP = Path('/root')
ECP_ID = re.compile(r'ecp-\d+-([a-f0-9]{7,40})(?:-[a-zA-Z0-9._-]+)?')
DAY, MIB = 86400, 1048576
OPT = Path('/opt')
SNAPSHOTS = Path('/var/backups')
UNITS = Path('/etc/systemd/system')
PROC = Path('/proc')
STATIONS = ('piter', 'lyubertsy', 'zavidovo')
MIRROR_ID = re.compile('phab-mirrors-([a-f0-9]{12})')
MIRROR_AGE = 2 * DAY
MIN_AGE, KEEP = 14 * DAY, 10
LK_ID = re.compile(r'[0-9a-f]{40}-[0-9a-f]{16}')
CUP_ID = re.compile(r'ph-admin-backend-([0-9a-f]{40})')
CUP_WINDOW = re.compile(r'ecp178-[0-9]+-window-[a-f0-9]{8}')
STAGE = re.compile(r'\.padlhub-reviewed-flow-stage-\d{8}T\d{6}[+-]\d{4}-\d+')
STATIC = {s + '.js' for s in (
    'bundle games tournaments tournament-signup group-schedule padel-day-schedule '
    'tournament-subscription tournament-subscription-referral onboarding levels-info communities'
).split()} | {'release.json'} | {'fonts/' + s + '.woff2' for s in (
    'rf-dewi-ultrabold rf-dewi-expanded-ultrabold-italic SourceCodePro-Medium SourceCodePro-Regular'
).split()}
CUP_REQUIRED = {'dist/main.js', 'package.json', 'package-lock.json',
                'dist/subscriptions/residency-provider-sync.service.js',
                'dist/tournaments/tournament-level-admission.js',
                'dist/tournaments/residency-fpr-v5.js', 'dist/integrations/viva/viva-admin.service.js'}
OWNER = 0


class Hold(Exception):
    pass


def require(condition, reason):
    if not condition:
        raise Hold(reason)


def emit(**data):
    print(json.dumps(data, sort_keys=True), flush=True)


def secure(path, directory=False):
    st = path.lstat()
    require((stat.S_ISDIR if directory else stat.S_ISREG)(st.st_mode)
            and st.st_uid == OWNER and not st.st_mode & 0o022
            and (directory or st.st_nlink == 1), 'ownership-link-or-mode')
    return st


def trusted(path, directory=False):
    require(path.resolve(strict=True) == path, 'indirect-path')
    return secure(path, directory)


def read(path):
    trusted(path)
    return json.loads(path.read_bytes())


def digest(path):
    secure(path)
    with path.open('rb') as f:
        return hashlib.file_digest(f, 'sha256').hexdigest()


def old(st, age=MIN_AGE):
    return max(st.st_mtime, st.st_ctime) <= time.time() - age


def entries(path):
    return list(path.iterdir())  # propagate inaccessible / missing roots


def absent(*paths):
    for p in paths:
        try:
            p.lstat()
        except FileNotFoundError:
            continue
        raise Hold('lease-or-transaction')


def pins():
    trusted(PINS)
    raw = PINS.read_text()
    require(raw.splitlines()[0] == '# host ' + os.uname().nodename, 'wrong-host')
    data = {x.strip() for x in raw.splitlines() if x.strip() and not x.startswith('#')}
    require(data and all(re.fullmatch(r'[.a-zA-Z0-9_+-]{7,180}', x) for x in data), 'invalid-pins')
    return data


def matches(name, source, protected):
    return any(s in (name, source) or source.startswith(s) for s in protected)


@contextlib.contextmanager
def locked(paths):
    with contextlib.ExitStack() as stack:
        for path in paths:
            st = trusted(path)
            fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW)
            stack.callback(os.close, fd)
            require(os.path.samestat(st, os.fstat(fd)), 'lock-changed')
            fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        yield


def locks(kind):
    if kind == 'lk':
        return [WEB / '.lk-frontend-bootstrap.lock', Path('/etc/nginx/.padlhub-nginx-writer.lock'), LK / '.lock']
    if kind == 'cup':
        return [Path('/run/lock') / (name + '.lock') for name in (
            'cup147-application-release', 'phab-api-release', 'phab-cup-release',
            'phab-cup206-handoff', 'phab-subscriptions-ops')]
    return [NR / '.padlhub-reviewed-flow-deploy.lock']


def fileset(d, kind, aged=True):
    """Verify every file and reject any non-release payload."""
    trusted(d, True)
    if kind == 'lk':
        require(LK_ID.fullmatch(d.name), 'invalid-id')
        receipt = read(LK / (d.name + '.receipt.json'))
        state = receipt['state']
        m = read(d / 'release.json')
        require(receipt['rolledBack'] is False
                and receipt['source'] == state['source'] == m['sourceCommit'] == d.name[:40]
                and state['version'] == m['version'] and m['sourceDirty'] is False
                and set(state['hashes']) == STATIC, 'unconfirmed-release')
        expected = state['hashes']
    elif kind == 'mirror':
        require(d.name == 'runtime', 'invalid-mirror-path')
        mirror_source(d.parent)
        m = read(d.parent / 'runtime-manifest.json')
        expected = {r['path']: r['sha256'] for r in m['files']}
        require(len(expected) == len(m['files']) and CUP_REQUIRED <= expected.keys(), 'manifest')
        for station in STATIONS:
            name = station + '.cjs'
            require(name not in expected, 'duplicate-mirror-host')
            expected[name] = digest(d / name)
            if os.path.lexists(d.parent / (station + '.py')):
                verify_host(d.parent, station, expected[name])
    else:
        f = d / 'runtime-manifest.json'
        m = read(f)
        require(CUP_ID.fullmatch(d.name) and m['schema'] == 'PHAB_CUP_RUNTIME_RELEASE_V1'
                and m['repository'] == 'Z6v6e6r/ph-admin' and m['sourceCommit'] == d.name[-40:]
                and m['configurationIncluded'] is False and m['databaseChanges'] is False, 'invalid-cup')
        expected = {r['path']: r['sha256'] for r in m['files']}
        require(len(expected) == len(m['files']) and 'runtime-manifest.json' not in expected
                and CUP_REQUIRED <= expected.keys(), 'manifest')
        expected[f.name] = digest(f)
    dirs = {'.'}
    for key in expected:
        p = Path(key)
        require(not p.is_absolute() and '..' not in p.parts and str(p) == key
                and not any(s.startswith('.env') for s in p.parts), 'invalid-member')
        dirs.update(str(parent) for parent in p.parents)
    inventory = {}
    def visit(path):
        name = str(path.relative_to(d))
        directory = name in dirs
        require(directory or name in expected, 'unknown-member')
        st = secure(path, directory)
        require(st.st_dev == d.stat().st_dev and (not aged or old(st, MIRROR_AGE if kind == 'mirror' else MIN_AGE)), 'young-or-mounted')
        require(not os.listxattr(path, follow_symlinks=False), 'extended-attributes')
        if directory:
            for child in sorted(entries(path)):
                visit(child)
        else:
            require(digest(path) == expected[name], 'hash-mismatch')
        inventory[name] = (st.st_ino, st.st_ctime_ns, st.st_size, st.st_mode, st.st_uid, st.st_gid,
                           None if directory else expected[name])
    visit(d)
    require(set(inventory) == dirs | expected.keys(), 'incomplete-tree')
    return inventory


def lk_policy():
    trusted(LK, True)
    absent(WEB / '.lk-frontend-bootstrap.lease.json', LK / '.lease.json')
    active = WEB / 'lk-frontend-current'
    require(active.is_symlink(), 'missing-current')
    current = active.resolve(strict=True)
    require(current.parent == LK and LK_ID.fullmatch(current.name), 'unknown-current')
    items = entries(LK)
    require(not any(p.name.startswith('.') and p.name not in ('.lock', '.bootstrap-evidence')
                    for p in items), 'unfinished-release')
    protected = {current.name[:40]}
    history = []
    returns = []
    for p in items:
        if not p.name.endswith('.receipt.json'):
            continue
        r = read(p)
        src = r['source']
        require(re.fullmatch('[a-f0-9]{40}', src) and r['state']['source'] == src, 'bad-receipt')
        if r['rolledBack'] is True:
            protected.add(src)
            protected.add(p.name[:40])
            returns.append((p.stat().st_ctime_ns, r['state']))
        elif r['rolledBack'] is False and LK_ID.fullmatch(p.name[:-13]):
            history.append((p.stat().st_ctime_ns, p.name[:-13]))
        else:
            raise Hold('unknown-receipt')
    history.sort(reverse=True)
    require(len(history) >= KEEP and history[0][1] == current.name, 'unknown-prior')
    previous = LK / history[1][1]
    require(previous != current, 'unknown-prior')
    fileset(current, 'lk', False)
    fileset(previous, 'lk', False)
    active_manifest = read(current / 'release.json')
    previous_manifest = read(previous / 'release.json')
    if {'inheritedRelease', 'inheritedManifestSha256', 'changedAssets'} & active_manifest.keys():
        require(active_manifest.get('inheritedRelease') == previous_manifest['version']
                and active_manifest.get('inheritedManifestSha256') == digest(previous / 'release.json'),
                'unknown-inherited-predecessor')
    else:
        # A full build never inherits files. Require complete, single-source widget
        # provenance and two distinct, ordered, verified publications under the LK lock.
        last, prior = history[0][0], history[1][0]
        require(history[2][0] < previous.stat().st_ctime_ns <= prior
                < current.stat().st_ctime_ns <= last, 'ambiguous-full-predecessor')
        receipts = {p.name[:-13] for p in items if p.name.endswith('.receipt.json')}
        require(all(p.name in receipts or p.lstat().st_ctime_ns < prior
                    for p in items if LK_ID.fullmatch(p.name)), 'missing-publication-receipt')
        current_state = read(LK / (current.name + '.receipt.json'))['state']
        prior_state = read(LK / (previous.name + '.receipt.json'))['state']
        require(all(stamp < prior or (prior < stamp < last and state == prior_state)
                    or (stamp > last and state == current_state)
                    for stamp, state in returns), 'ambiguous-rollback-history')
        assets = active_manifest.get('assetSources')
        widgets = {name for name in STATIC if name.endswith('.js')}
        require(isinstance(assets, dict) and set(assets) == widgets
                and all(isinstance(item, dict) and item.get('sourceCommit') == current.name[:40]
                        and item.get('sha256') == digest(current / name)
                        for name, item in assets.items()), 'unverified-full-release')
    for manifest in (active_manifest, previous_manifest):
        for entry in manifest.get('assetSources', {}).values():
            require(re.fullmatch(r'[a-f0-9]{40}', entry['sourceCommit']), 'invalid-asset-source')
            protected.add(entry['sourceCommit'])
    protected.update(name[:40] for _, name in history[:KEEP])
    return protected, [LK / name for _, name in reversed(history[KEEP:])
                       if (LK / name).is_dir() and old((LK / (name + '.receipt.json')).stat())]


def ecp_handoffs():
    trusted(ECP, True)
    for folder in entries(ECP):
        match = ECP_ID.fullmatch(folder.name)
        if match and folder.is_dir():
            yield folder, match[1]


def cup_dropins():
    """Only loaded, root-owned, direct service overrides can corroborate an old cwd."""
    paths = subprocess.check_output(['systemctl', 'show', 'phab-api-cup206.service',
                                     '-p', 'DropInPaths', '--value'], text=True, timeout=8)
    trusted(CUP_DROPINS, True)
    releases = []
    for path in map(Path, paths.split()):
        if path.parent != CUP_DROPINS or path.suffix != '.conf' or path.is_symlink():
            releases.append(None)  # cannot prove adjacency across an indirect override
            continue
        trusted(path)
        matches = re.findall(r'^[ \t]*WorkingDirectory[ \t]*=(.*)$', path.read_text(), re.MULTILINE)
        if matches:
            match = re.fullmatch('/opt/ph-admin-releases/ph-admin-backend-([a-f0-9]{40})', matches[-1])
            releases.append(match[1] if match and len(matches) == 1 else None)
    return releases


class CupStep(NamedTuple):
    start: float
    end: float
    before: str
    after: str
    from_gen: str
    gen: str
    pid: str
    rollback: bool
    intermediate: str = ''
    first_withdrawal_ns: int = 0


def window_step(folder, before, rollback=False):
    action = 'rollback' if rollback else 'switch'
    intent = read(folder / (action + '.intent'))
    receipt = read(folder / (action + '.receipt'))
    start, end = intent['at'], receipt['at']
    after = intent['restore' if rollback else 'source']
    origin = intent['gen' if rollback else 'fromGeneration']
    gen, pid = receipt['gen'], receipt['pid']
    require(type(start) in (float, int) and type(end) in (float, int)
            and 0 < start < end <= time.time(), 'invalid-cup-window-time')
    require(re.fullmatch('[a-f0-9]{40}', after) and before != after
            and all(re.fullmatch('[a-f0-9]{32}', g) for g in (origin, gen))
            and origin != gen and re.fullmatch('[1-9][0-9]*', pid), 'invalid-cup-window')
    return CupStep(start, end, before, after, origin, gen, pid, rollback)


def cup_window(folder):
    trusted(folder, True)
    files = {f.name for f in entries(folder)}
    require({'old.unit', 'stop.receipt', 'switch.intent', 'switch.receipt', 'open.intent', 'open.receipt'}
            <= files, 'incomplete-cup-window')
    unit = folder / 'old.unit'
    trusted(unit)
    # The saved drop-in must reset ExecStart and launch the same release as its cwd.
    match = re.fullmatch(
        r'\[Service\]\nWorkingDirectory=(/opt/ph-admin-releases/ph-admin-backend-([a-f0-9]{40}))\n'
        r'ExecStart=\nExecStart=/[a-zA-Z0-9_./-]+/node \1/dist/main\.js\n?', unit.read_text())
    require(match, 'ambiguous-cup-window-unit')
    switch = window_step(folder, match[2])
    stop = read(folder / 'stop.receipt')
    require(stop['type'] == 'residency_commercial_admission' and stop['state'] == 'operator_stop'
            and stop['at'].endswith('Z') and datetime.fromisoformat(stop['at']).timestamp() < switch.start,
            'invalid-cup-stop')
    steps = [switch]
    if any(name.startswith('rollback.') for name in files):
        require({'rollback.intent', 'rollback.receipt'} <= files, 'incomplete-cup-rollback')
        rollback = window_step(folder, switch.after, True)
        require(rollback.after == switch.before and rollback.from_gen == switch.gen
                and switch.end < rollback.start, 'invalid-cup-rollback')
        steps.append(rollback)
    opened = read(folder / 'open.intent')
    receipt = folder / 'open.receipt'
    trusted(receipt)
    require(opened['generation'] == steps[-1].gen and re.fullmatch('[0-9a-f]{64}', opened['grant'])
            and receipt.read_text().strip() == opened['grant'], 'unconfirmed-cup-window')
    return steps


def receipt_manifest(source_id, expected):
    name = 'ph-admin-backend-' + source_id
    release = CUP / name
    if os.path.lexists(release):
        trusted(release, True)
        manifest = release / 'runtime-manifest.json'
        require(digest(manifest) == expected and read(manifest)['sourceCommit'] == source_id,
                'cup-switch-manifest')
        return
    # Retired, non-current steps must still have a verifiable evidence chain.
    report = read(STATE / (name + '.json'))
    backup = STATE / (name + '.tar.gz')
    require(report['kind'] == 'cup' and report['name'] == name and digest(backup) == report['sha256'],
            'cup-switch-archive')
    with tarfile.open(backup, 'r:gz') as archive:
        record = archive.getmember(name + '/runtime-manifest.json')
        require(record.isfile() and record.size <= 16 * MIB, 'cup-switch-archive')
        data = archive.extractfile(record).read()
        require(hashlib.sha256(data).hexdigest() == expected and json.loads(data)['sourceCommit'] == source_id,
                'cup-switch-manifest')


def validate_switch_unit(unit, source_id, flag=None):
    path = '/opt/ph-admin-releases/ph-admin-backend-' + source_id
    feature = r'Environment=CUP_HOME_EVENTS_REFRESH_ENABLED='
    suffix = (feature + flag + '\n') if flag else '(?:' + feature + r'true\n)?'
    require(re.fullmatch(
        r'\[Service\]\nWorkingDirectory=' + re.escape(path) + r'\nExecStart=\n'
        r'ExecStart=/[a-zA-Z0-9_./-]+/node ' + re.escape(path) + r'/dist/main\.js\n'
        r'(?:EnvironmentFile=-?/[a-zA-Z0-9_./-]+\n)?' + suffix,
        unit.read_text()), 'ambiguous-cup-switch-unit')


def home_switch(folder):
    """Two process generations, one release transition. Staging alone is never evidence."""
    def phase(name):
        plan = read(folder / (name + '.intent'))
        result = read(folder / (name + '.done'))
        require(isinstance(plan, list) and len(plan) == 5 and isinstance(result, dict)
                and result['phase'] == name, 'invalid-cup-phase')
        before, after, manifest, origin, start = plan
        end, gen, pid = result['ts'], result['gen'], result['pid']
        require((after, manifest) == (result['src'], result['manifest'])
                and all(re.fullmatch('[a-f0-9]{40}', s) for s in (before, after)) and before != after
                and all(re.fullmatch('[a-f0-9]{32}', g) for g in (origin, gen)) and origin != gen
                and re.fullmatch('[1-9][0-9]*', pid) and type(start) in (float, int)
                and type(end) in (float, int) and 0 < start < end <= time.time(), 'invalid-cup-phase')
        return CupStep(start, end, before, after, origin, gen, pid, False), manifest

    install, checksum = phase('install')
    enable, final = phase('enable')
    require((install.before, install.after, checksum) == (enable.before, enable.after, final)
            and install.end < enable.start and install.gen == enable.from_gen
            and install.from_gen != enable.gen and install.pid != enable.pid
            and (folder / 'catalog.ok').read_bytes() == (install.after + checksum).encode()
            and all((folder / f).read_bytes() == install.gen.encode() for f in ('dark.ok', 'verified.ok')),
            'discontinuous-cup-phase')
    validate_switch_unit(folder / 'prev.unit', install.before)
    validate_switch_unit(folder / 'next.unit', install.after, 'false')
    validate_switch_unit(folder / 'enabled.unit', install.after, 'true')
    receipt_manifest(install.after, checksum)
    # An expired admission window may withdraw a prepared drop-in before
    # the operator records any stop intent. Require the exact same dark unit,
    # an earlier withdrawal and the unbroken incumbent process generation.
    withdrawn = [p for p in entries(folder) if p.name.startswith('withdrawn-')]
    timestamps = []
    for path in withdrawn:
        match = re.fullmatch(r'withdrawn-install(?:-([0-9]{19}))?\.conf', path.name)
        st = trusted(path)
        timestamps.append(st.st_mtime_ns)
        cutoff = min((folder / 'install.intent').lstat().st_ctime_ns, int(install.start * 10**9))
        require(match and stat.S_IMODE(st.st_mode) == 0o600
                and (folder / 'catalog.ok').lstat().st_ctime_ns <= st.st_mtime_ns <= st.st_ctime_ns < cutoff
                and (not match[1] or st.st_mtime_ns <= int(match[1]) < cutoff)
                and digest(path) == digest(folder / 'next.unit'), 'unverified-cup-withdrawal')
    return install._replace(gen=enable.gen, pid=enable.pid, end=enable.end,
                            intermediate=install.gen, first_withdrawal_ns=min(timestamps, default=0))


def receipt_switches():
    """Recognize the direct and dated cycle layouts of the CUP switch protocol."""
    trusted(ECP, True)
    direct = {'prior.unit', 'switch.intent', 'switch.receipt'}
    switching = {'install.intent', 'install.done', 'enable.intent', 'enable.done'}
    phased = switching | {'prev.unit', 'next.unit', 'enabled.unit', 'catalog.ok', 'dark.ok', 'verified.ok'}
    for base in entries(ECP):
        if not re.fullmatch(r'ecp-\d+-[a-zA-Z0-9._-]+', base.name) or not base.is_dir():
            continue
        folders = [base]
        for date in entries(base):
            if re.fullmatch('[a-z]{3}[0-9]{1,2}', date.name) and date.is_dir():
                folders.extend(f for f in entries(date) if re.fullmatch('cycle[0-9]+', f.name))
        for folder in folders:
            names = {p.name for p in entries(folder)}
            if not names & (direct | switching):
                require(not any(n.startswith('withdrawn-') for n in names), 'unverified-cup-withdrawal')
                continue
            fields = phased if names & switching else direct
            require(not (names & switching and names & direct), 'ambiguous-cup-switch')
            parent = folder
            while parent != ECP:
                require(stat.S_IMODE(trusted(parent, True).st_mode) == 0o700, 'cup-switch-owner')
                parent = parent.parent
            require(fields <= names and not any(n.startswith(('rollback.', 'restore.')) for n in names)
                    and (fields == phased or not any(n.startswith('withdrawn-') for n in names)),
                    'incomplete-cup-switch')
            for name in fields:
                st = trusted(folder / name)
                require(stat.S_IMODE(st.st_mode) == 0o600 and st.st_size <= MIB, 'cup-switch-mode')
            if fields == phased:
                yield home_switch(folder)
                continue
            plan = read(folder / 'switch.intent')
            result = read(folder / 'switch.receipt')
            require(isinstance(plan, list) and len(plan) == 5 and isinstance(result, list)
                    and len(result) == 6 and result[-1] is True, 'invalid-cup-switch')
            before, after, manifest, origin, start = plan
            dest, checksum, pid, gen, end, _ = result
            require(all(re.fullmatch('[a-f0-9]{40}', s) for s in (before, after))
                    and before != after and (after, manifest) == (dest, checksum)
                    and all(re.fullmatch('[a-f0-9]{32}', g) for g in (origin, gen))
                    and re.fullmatch('[1-9][0-9]*', pid) and origin != gen
                    and type(start) in (float, int) and type(end) in (float, int)
                    and 0 < start < end <= time.time(), 'invalid-cup-switch')
            validate_switch_unit(folder / 'prior.unit', before)
            receipt_manifest(after, manifest)
            yield CupStep(start, end, before, after, origin, gen, pid, False)


def cup_window_history(src, pid, invocation):
    trusted(HANDOFF, True)
    steps = []
    for folder in entries(HANDOFF):
        if folder.name.startswith('ecp178-') and '-window-' in folder.name:
            require(CUP_WINDOW.fullmatch(folder.name), 'unknown-cup-window')
            steps.extend(cup_window(folder))
    switches = list(receipt_switches())
    steps.extend(switches)
    if not steps:
        return set(), set()
    steps.sort(key=lambda step: step.start)
    require(not steps[0].first_withdrawal_ns, 'unanchored-cup-retry')
    installed = [steps[0].before]
    seen = {steps[0].from_gen}
    protected = set()
    prior = set()
    for i, step in enumerate(steps):
        if i:
            prev = steps[i - 1]
            if step.first_withdrawal_ns:
                require(prev.end * 10**9 < step.first_withdrawal_ns, 'unanchored-cup-retry')
            require(prev.end < step.start and prev.after == step.before
                    and prev.gen == step.from_gen, 'discontinuous-cup-history')
        if step.intermediate:
            require(step.intermediate not in seen, 'replayed-cup-generation')
            seen.add(step.intermediate)
        require(step.gen not in seen, 'replayed-cup-generation')
        seen.add(step.gen)
        if step.rollback:
            # Keep both ends of a rollback, but do not promote the rejected
            # release to predecessor of the version restored by that rollback.
            protected.update((step.before, step.after))
            installed.pop()
        else:
            installed.append(step.after)
            if step.after == src:
                prior = {step.before}
    last = steps[-1]
    if last.after != src:
        require(all(src not in (s.before, s.after) for s in steps), 'stale-cup-window')
        return set(), protected  # unrelated legacy handoff needs its own proof
    require(last.pid == str(pid) and last.gen == invocation, 'cup-window-process-mismatch')
    require(cup_dropins()[-len(installed):] == installed, 'cup-window-unit-drift')
    return prior, protected


def cup_predecessor(src, window_prior=()):
    prior = set(window_prior)
    for folder in entries(HANDOFF):
        if src[:12] not in folder.name or not folder.is_dir():
            continue
        f = folder / 'old-unit.before'
        if f.is_file() and read(folder / 'info.json')['source'] == src:
            trusted(f)
            found = set(re.findall(r'/opt/ph-admin-releases/ph-admin-backend-([a-f0-9]{40})\b', f.read_text()))
            require(len(found) == 1, 'unknown-cup-predecessor')
            prior.update(found)
    # Staged packages are not activation receipts. The ECP switch records both
    # manifest digests and the displaced unit in its own protected directory.
    for folder, prefix in ecp_handoffs():
        if not src.startswith(prefix) or not (folder / 'info.json').is_file():
            continue
        trusted(folder, True)
        info = read(folder / 'info.json')
        if info['source'] != src:
            continue
        state = read(folder / 'state.json')
        old_unit = folder / 'old-unit.before'
        trusted(old_unit)
        paths = re.findall(r'^[ \t]*WorkingDirectory[ \t]*=(.*)$', old_unit.read_text(), re.MULTILINE)
        require(CUP_ID.fullmatch(state['old']) and paths == ['/opt/ph-admin-releases/' + state['old']],
                'ambiguous-ecp-predecessor')
        previous = CUP / state['old']
        trusted(previous, True)
        require(info['manifest'] == digest(CUP / ('ph-admin-backend-' + src) / 'runtime-manifest.json')
                and state['manifest'] == digest(previous / 'runtime-manifest.json'), 'ecp-manifest-drift')
        prior.add(previous.name[-40:])
    require(len(prior) == 1 and src not in prior, 'unknown-cup-predecessor')
    for s in {src} | prior:
        d = CUP / ('ph-admin-backend-' + s)
        trusted(d, True)
        require(read(d / 'runtime-manifest.json')['sourceCommit'] == s, 'unverified-cup-chain')
    return prior


def cup_policy():
    trusted(CUP, True)
    unit = subprocess.check_output(['systemctl', 'show', 'phab-api-cup206.service',
        '-p', 'ActiveState', '-p', 'MainPID', '-p', 'WorkingDirectory', '-p', 'SubState', '-p', 'Job',
        '-p', 'NeedDaemonReload', '-p', 'InvocationID'], text=True, timeout=8)
    props = dict(s.split('=', 1) for s in unit.splitlines())
    require(not props['Job'] and props['SubState'] == 'running'
            and props['NeedDaemonReload'] == 'no', 'cup-transition')
    pid = int(props['MainPID'])
    current = Path(props['WorkingDirectory'])
    require(props['ActiveState'] == 'active' and pid > 0 and current.parent == CUP
            and CUP_ID.fullmatch(current.name) and current.resolve(strict=True) == current
            and Path('/proc', str(pid), 'cwd').resolve(strict=True) == current, 'cup-not-stable')
    src = current.name[-40:]
    window_prior, rollbacks = cup_window_history(src, pid, props['InvocationID'])
    prior = cup_predecessor(src, window_prior)
    prior.update(rollbacks)
    recent = sorted([d for d in entries(CUP) if CUP_ID.fullmatch(d.name)],
                    key=lambda p: p.lstat().st_ctime_ns, reverse=True)
    return prior | {src} | {d.name[-40:] for d in recent[:KEEP]}, list(reversed(recent[KEEP:]))


def nr_policy():
    trusted(NR, True)
    trusted(BACKUPS, True)
    lease = NR / '.padlhub-reviewed-flow-deploy.lease.json'
    require(not any(p.name.endswith(('.tmp', '.pending')) for p in entries(NR)), 'node-red-transition')
    if os.path.lexists(lease):
        l = read(lease)
        require(l['phase'] == 'soaking' and l['expiresAtMs'] < time.time() * 1000
                and l['candidateSha256'] == digest(NR / 'flows.json'), 'node-red-lease')
    contracts = sorted((p for p in entries(BACKUPS) if p.name.startswith('contract-')
                        and p.name.endswith('.json')), key=lambda p: p.lstat().st_ctime_ns, reverse=True)
    require(len(contracts) >= KEEP, 'missing-backups')
    live = digest(NR / 'flows.json')
    latest = read(contracts[0])
    if os.path.lexists(lease):
        require(l['formatVersion'] == 2 and latest['contractKind'] == 'exact-graph'
                and latest['formatVersion'] == 2 and l['acquiredAtMs'] < l['expiresAtMs']
                and all(l[key] == latest[key] for key in ('deploymentId', 'sourceSha256', 'candidateSha256')),
                'unconfirmed-soak')
    suffix = contracts[0].name[9:-5]
    require(live == latest['candidateSha256'] == digest(BACKUPS / ('candidate-' + suffix + '.flow.json'))
            and latest['sourceSha256'] == digest(BACKUPS / ('flows-pre-' + suffix + '.json')),
            'unknown-node-red-predecessor')
    protected = {live}
    for f in contracts[:KEEP]:
        r = read(f)
        protected.update([r['sourceSha256'], r['candidateSha256']])
    stages = sorted((p for p in entries(NR) if STAGE.fullmatch(p.name)),
                    key=lambda p: p.lstat().st_ctime_ns, reverse=True)
    return protected, [p for p in reversed(stages[KEEP:]) if (p / 'candidate.flow.json').is_file()]


def duplicate(stage):
    f = stage / 'candidate.flow.json'
    c = stage / 'contract.json'
    require(stat.S_IMODE(trusted(stage, True).st_mode) == 0o700 and old(secure(f))
            and stat.S_IMODE(secure(f).st_mode) == 0o600 and old(secure(c)), 'stage-mode')
    data = read(c)
    tag = data['deploymentId']
    sha = digest(f)
    require(data['contractKind'] == 'exact-graph' and data['formatVersion'] == 2
            and re.fullmatch('[a-z0-9._-]{1,140}', tag)
            and sha == data['candidateSha256'], 'stage-contract')
    for record in BACKUPS.glob('contract-' + tag + '-*.json'):
        suffix = record.name[9:-5]
        if (re.fullmatch(re.escape(tag) + r'-\d{8}T\d{6}[+-]\d{4}', suffix)
                and digest(record) == digest(c)):
            before = BACKUPS / ('flows-pre-' + suffix + '.json')
            after = BACKUPS / ('candidate-' + suffix + '.flow.json')
            require(digest(before) == data['sourceSha256'] and digest(after) == sha
                    and after.read_bytes() == f.read_bytes(), 'backup-mismatch')
            return sha, after
    raise Hold('no-completed-backup')


def verify_host(folder, station, checksum):
    launcher = folder / (station + '.py')
    trusted(launcher)
    lines = [line.strip() for line in launcher.read_text().splitlines()]
    require(lines.count(f"require(checksum(manifest)=='{digest(folder / 'runtime-manifest.json')}')") == 1
            and lines.count(f"require(checksum(runtime/'{station}.cjs')=='{checksum}')") == 1,
            'mirror-launcher-drift')


def displaced(folder, station, backups):
    unit = 'phab-' + station + '-mirror.service'
    require(mirror_unit(folder / unit, station)[0] == folder, 'mirror-launcher-path')
    attempt = trusted(SNAPSHOTS / folder.name / (station + '.attempt'))
    for backup in backups:
        copy = backup / station / unit
        if backup.name == folder.name or not copy.is_file() or digest(copy) != digest(folder / unit):
            continue
        trusted(backup / station, True)
        trusted(copy)
        later = backup / (station + '.attempt')
        if not later.is_file() or trusted(later).st_ctime_ns <= attempt.st_ctime_ns:
            continue
        if station != 'zavidovo':
            permit = backup / station / 'permit'
            trusted(permit)
            require(permit.read_bytes() == (mirror_source(folder) + ' run\n').encode(), 'mirror-permit-drift')
        return True
    return False


def mirror_source(folder):
    trusted(folder, True)
    manifest = read(folder / 'runtime-manifest.json')
    sha = manifest['sourceCommit']
    require(re.fullmatch('[a-f0-9]{40}', sha) and folder.name == 'phab-mirrors-' + sha[:12]
            and manifest['schema'] == 'PHAB_CUP_RUNTIME_RELEASE_V1'
            and manifest['repository'] == 'Z6v6e6r/ph-admin'
            and manifest['configurationIncluded'] is False and manifest['databaseChanges'] is False,
            'invalid-mirror-release')
    return sha


def mirror_unit(unit, station):
    trusted(unit)
    paths = re.findall(r'^ExecStart=!?/usr/bin/python3 -I -B (/opt/phab-mirrors-[a-f0-9]{12})/'
                       + station + (r'\.py$' if station == 'zavidovo' else r'\.py run$'), unit.read_text(), re.MULTILINE)
    require(len(paths) == 1, 'ambiguous-mirror-unit')
    folder = OPT / Path(paths[0]).name
    version = mirror_source(folder)
    require(digest(unit) == digest(folder / ('phab-' + station + '-mirror.service')), 'mirror-unit-drift')
    trusted(folder / (station + '.py'))
    trusted(folder / 'runtime', True)
    trusted(folder / 'runtime' / (station + '.cjs'))
    return folder, version


def station_pair(station):
    unit = 'phab-' + station + '-mirror.service'
    raw = subprocess.check_output(['systemctl', 'show', unit, '-p', 'Job,ActiveState,SubState,MainPID,'
                                   'NeedDaemonReload,FragmentPath,DropInPaths,ExecStart'], text=True, timeout=8)
    props = dict(line.split('=', 1) for line in raw.splitlines())
    require(not props['Job'] and props['ActiveState'] == 'active' and props['SubState'] == 'running'
            and props['NeedDaemonReload'] == 'no' and not props['DropInPaths']
            and props['FragmentPath'] == str(UNITS / unit) and int(props['MainPID']) > 0,
            'unstable-mirror')
    live, current = mirror_unit(UNITS / unit, station)
    proc = PROC / props['MainPID']
    require(str(live / (station + '.py')) in props['ExecStart']
            and (proc / 'cwd').resolve(strict=True) == live / 'runtime'
            and os.fsencode(live / 'runtime' / (station + '.cjs')) in (proc / 'cmdline').read_bytes().split(b'\0'),
            'mirror-process-mismatch')
    evidence = SNAPSHOTS / live.name
    trusted(evidence, True)
    trusted(evidence / station, True)
    trusted(evidence / (station + '.attempt'))
    old, prior = mirror_unit(evidence / station / unit, station)
    require(old != live, 'mirror-self-predecessor')
    if station != 'zavidovo':
        for permit, source_id in ((UNITS.parent.parent / ('phab-' + station + '-mirror.enabled'), current),
                                  (evidence / station / 'permit', prior)):
            trusted(permit)
            require(permit.read_bytes() == (source_id + ' run\n').encode(), 'mirror-permit-drift')
    return live, old


def mirror_backups():
    trusted(SNAPSHOTS, True)
    folders = sorted(SNAPSHOTS.glob('phab-mirrors-*'))
    for folder in folders:
        require(MIRROR_ID.fullmatch(folder.name) and stat.S_IMODE(trusted(folder, True).st_mode) == 0o700,
                'unknown-mirror-backup')
        require(not any(f.name.endswith('.restoring') for f in entries(folder)), 'mirror-restore')
    return folders


@contextlib.contextmanager
def mirror_locks():
    # The existing switch and recovery operators flock the new release's backup directory.
    snapshots = mirror_backups()
    with contextlib.ExitStack() as stack:
        for folder in snapshots:
            fd = os.open(folder, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
            stack.callback(os.close, fd)
            require(os.path.samestat(trusted(folder, True), os.fstat(fd)), 'mirror-lock-drift')
            fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        require(mirror_backups() == snapshots, 'mirror-deploy')
        yield snapshots


def mirror_candidates(owned=None):
    trusted(OPT, True)
    protected = {d for station in STATIONS for d in station_pair(station)}
    keep = pins()
    backups = set(mirror_backups())
    require(not any(f.name.endswith('.pending') and f != owned for f in entries(STATE)),
            'interrupted-rotation')
    choices = []
    for folder in sorted(OPT.glob('phab-mirrors-*')):
        if folder.name.endswith('.staging-interrupted') and MIRROR_ID.fullmatch(folder.name.split('.')[0]):
            trusted(folder, True)
            require(not entries(folder), 'mirror-staging')
            continue
        require(MIRROR_ID.fullmatch(folder.name), 'mirror-staging')
        trusted(folder, True)
        absent(folder / '.runtime.moving')
        if folder in protected:
            continue
        if not os.path.lexists(folder / 'runtime'):
            # A completed archive leaves the tiny launchers and manifest at their immutable name.
            receipt = read(STATE / (folder.name + '.json'))
            require(receipt['kind'] == 'mirror' and receipt['name'] == folder.name
                    and receipt['sha256'] == digest(STATE / (folder.name + '.tar.gz')), 'mirror-archive-drift')
            continue
        version = mirror_source(folder)
        snapshot = SNAPSHOTS / folder.name
        if (matches(folder.name, version, keep) or snapshot not in backups
                or not old(folder.lstat(), MIRROR_AGE)):
            continue
        # An attempt precedes start. A later switch must have saved this exact
        # unit (and its permit, where applicable) as its own predecessor.
        served = [s for s in STATIONS if (folder / ('phab-' + s + '-mirror.service')).is_file()]
        if not served or any(not (snapshot / (s + '.attempt')).is_file() for s in served):
            continue
        for station in served:
            trusted(snapshot / (station + '.attempt'))
            trusted(snapshot / station / ('phab-' + station + '-mirror.service'))
        if all(displaced(folder, s, backups) for s in served):
            choices.append(folder)
    return sorted(choices, key=lambda d: d.lstat().st_ctime_ns)


def mirror_plan():
    possible = mirror_candidates()
    veto = references('mirror', [d.name for d in possible], True)
    planned = []
    for folder in possible:
        if folder.name not in veto:
            fileset(folder / 'runtime', 'mirror')
            planned.append(folder.name)
            if len(planned) == 4:
                break
    emit(kind='mirror', planned=planned, referenced=len(veto))
    return planned


def mirror_recheck(folder, pending, snapshots):
    require(folder in mirror_candidates(pending) and not references('mirror', [folder.name], False)
            and mirror_backups() == snapshots, 'mirror-no-longer-eligible')


def archive_mirror(identifier):
    # Running as an instance unit, only this one version and the archive store are writable.
    require(re.fullmatch('[a-f0-9]{12}', identifier), 'invalid-mirror-id')
    folder = OPT / ('phab-mirrors-' + identifier)
    require(folder.name in mirror_plan(), 'mirror-no-longer-eligible')
    runtime = folder / 'runtime'
    tree = fileset(runtime, 'mirror')
    pending = STATE / (folder.name + '.pending')
    final = STATE / (folder.name + '.tar.gz')
    receipt = STATE / (folder.name + '.json')
    shadow = folder / '.runtime.moving'
    absent(pending, final, receipt, shadow)
    capacity = 1536 * MIB - sum(p.stat().st_size for p in entries(STATE))
    require(capacity > 0, 'archive-capacity-transfer-required')
    with pending.open('xb') as fd:
        try:
            checksum = prepare(runtime, tree, pending, fd)
            require(pending.stat().st_size + 4096 <= capacity, 'archive-capacity-transfer-required')
            with mirror_locks() as snapshots:
                require(fileset(runtime, 'mirror') == tree and digest(pending) == checksum, 'preimage-changed')
                mirror_recheck(folder, pending, snapshots)
                os.rename(pending, final)
                sync_dir(STATE)
                publish(receipt, json.dumps(dict(kind='mirror', name=folder.name, sha256=checksum,
                                                 source=mirror_source(folder), created=int(time.time()),
                                                 manifest=digest(folder / 'runtime-manifest.json'),
                                                 hosts={s: tree[s + '.cjs'][-1] for s in STATIONS})))
                os.rename(runtime, shadow)
                sync_dir(folder)
                try:
                    require(mirror_backups() == snapshots and
                            all(folder not in station_pair(station) for station in STATIONS),
                            'mirror-deploy')
                    verify_moved(shadow, tree)
                except Exception:
                    absent(runtime)
                    os.rename(shadow, runtime)
                    sync_dir(folder)
                    raise
                erase_moved(shadow, tree)
                sync_dir(folder)
            emit(kind='mirror', event='archived', name=folder.name, checksum=checksum)
        finally:
            if pending.is_file() and not pending.is_symlink():
                pending.unlink()


def source(kind, name):
    if kind == 'mirror':
        return MIRROR_ID.fullmatch(name)[1]
    return name[:40] if kind == 'lk' else name[-40:] if kind == 'cup' else name


def imported_vetoes(folder, prefix, installed):
    """Imported evidence can add exclusions only. It never authenticates a switch."""
    owner = folder.lstat().st_uid
    require(stat.S_IMODE(trusted(ECP, True).st_mode) == 0o700 and folder.parent == ECP
            and folder.resolve(strict=True) == folder and stat.S_IMODE(folder.stat().st_mode) == 0o700,
            'unsafe-imported-handoff')
    info = read(folder / 'info.json')
    src = info['source']
    require(re.fullmatch('[a-f0-9]{40}', src) and src.startswith(prefix), 'invalid-imported-source')
    # Bind the previous SHA independently, without relying on the imported owner's state.json.
    require(installed.count(src) == 1 and installed.index(src) > 0, 'unverified-imported-handoff')
    previous = installed[installed.index(src) - 1]
    require(previous and previous != src, 'unverified-imported-predecessor')
    path = folder / 'state.json'
    with os.fdopen(os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK), 'rb') as stream:
        st = os.fstat(stream.fileno())
        require(stat.S_ISREG(st.st_mode) and st.st_nlink == 1 and st.st_uid in (OWNER, owner)
                and stat.S_IMODE(st.st_mode) == 0o600 and st.st_size <= MIB, 'unsafe-imported-state')
        data = stream.read(MIB + 1)
        require(len(data) == st.st_size and os.path.samestat(path.lstat(), st)
                and os.fstat(stream.fileno()).st_ctime_ns == st.st_ctime_ns, 'changed-imported-state')
    state = json.loads(data)
    require(state['old'] == 'ph-admin-backend-' + previous, 'imported-predecessor-drift')
    pins = {src, previous}
    for sha, record in ((src, info), (previous, state)):
        release = CUP / ('ph-admin-backend-' + sha)
        trusted(release, True)
        manifest = release / 'runtime-manifest.json'
        st = manifest.lstat()
        if sha == previous and st.st_nlink == 2:
            # One legacy rollback directory shares its manifest with the original
            # build. Pin both names only if these are exactly the two read-only links.
            require(stat.S_ISREG(st.st_mode) and st.st_uid == OWNER and not st.st_mode & 0o222,
                    'unsafe-imported-manifest')
            raw = manifest.read_bytes()
            original = json.loads(raw)['sourceCommit']
            require(re.fullmatch('[a-f0-9]{40}', original) and original not in pins,
                    'invalid-imported-alias')
            other = CUP / ('ph-admin-backend-' + original)
            trusted(other, True)
            require(os.path.samestat((other / manifest.name).lstat(), st), 'unverified-imported-alias')
            pins.add(original)
        else:
            trusted(manifest)
            raw = manifest.read_bytes()
            require(json.loads(raw)['sourceCommit'] == sha, 'imported-source-drift')
        require(hashlib.sha256(raw).hexdigest() == record['manifest'], 'imported-manifest-drift')
    return pins, data


def references(kind, names, deep):
    """Match identifiers rather than evaluating scripts or sourcing environment files."""
    if not names:
        return set()
    tokens = {}
    for name in names:
        src = source(kind, name)
        for token in ([name] if kind == 'nr' else [name, src, src[:7]]):
            tokens.setdefault(token.encode(), set()).add(name)
    pattern = re.compile(b'|'.join(map(re.escape, tokens)))
    hit = set()

    def scan(data):
        for t in pattern.findall(data):
            hit.update(tokens[t])

    def scanfile(f):
        if f.name.startswith('.env') or f.resolve().name.startswith('.env') or not f.is_file():
            return
        with f.open('rb') as stream:
            tail = b''
            while block := stream.read(MIB):
                scan(tail + block)
                tail = block[-256:]

    for proc in entries(Path('/proc')):
        if not proc.name.isdigit() or proc.name == str(os.getpid()):
            continue
        try:
            for file in ('cmdline', 'maps'):
                data = (proc / file).read_bytes()
                if kind == 'mirror' and file == 'cmdline' and data in {
                        os.fsencode('systemctl\0start\0phab-mirror-rotation@' + source(kind, n) + '.service\0')
                        for n in names}:
                    continue
                scan(data)
            for f in [proc / 'exe', proc / 'cwd', *entries(proc / 'fd')]:
                try:
                    scan(os.readlink(f).encode(errors='surrogateescape'))
                except FileNotFoundError:
                    pass
        except (FileNotFoundError, ProcessLookupError):
            continue
    # The per-release sandbox bind-mounts the selected directory itself.
    scan(Path('/proc/1/mountinfo' if kind == 'mirror' else '/proc/self/mountinfo').read_bytes())
    # No release payloads are interpreted. Inspect live definitions and retained rollback files.
    roots = ['/usr/lib/systemd/system', '/etc/cron.daily', '/etc/cron.hourly', '/etc/cron.weekly',
             '/etc/cron.monthly', '/etc/systemd/system', '/run/systemd/system', '/etc/cron.d', '/var/spool/cron',
             '/etc/nginx', '/etc/phab-residency', '/etc/padlhub', '/etc/phab', '/etc/default',
             '/usr/local/bin', '/usr/local/sbin', '/opt/ph-admin-ops', '/opt/ph-admin-deployments']
    if kind == 'cup':
        roots.extend([str(HANDOFF), '/var/lib/ph-admin'])
        installed = None
        for folder, prefix in ecp_handoffs():
            if folder.lstat().st_uid != OWNER:
                if installed is None:
                    installed = cup_dropins()
                pins, data = imported_vetoes(folder, prefix, installed)
                for sha in pins:
                    scan(sha.encode())
                scan(data)
                evidence = ('old-unit.before', 'info.json')
            else:
                trusted(folder, True)
                evidence = ('old-unit.before', 'info.json', 'state.json')
            for name in evidence:
                path = folder / name
                if path.is_file():
                    trusted(path)
                    scanfile(path)
    roots += ['/opt/ph-admin-release-backups', '/var/backups', '/opt/ph-admin/deploy']
    for f in ['/etc/crontab', '/etc/rc.local', '/root/.pm2/dump.pm2', '/root/.node-red/flows.json']:
        scanfile(Path(f))

    def fail(error):
        raise error

    for folder in roots:
        try:
            os.stat(folder)
        except FileNotFoundError:
            continue
        for parent, dirs, files in os.walk(folder, onerror=fail):
            dirs[:] = [d for d in dirs if d not in ('node_modules', '.git', '__pycache__')]
            if kind == 'mirror' and Path(parent) == SNAPSHOTS:
                # Historical station snapshots are retained. The immediate rollback
                # dependencies were resolved from the actual live units above.
                dirs[:] = [d for d in dirs if not MIRROR_ID.fullmatch(d)]
            for dirname in dirs:
                if (Path(parent) / dirname).is_symlink():
                    scan(os.fsencode(os.path.realpath(Path(parent) / dirname)))
            for filename in files:
                f = Path(parent) / filename
                if f.is_symlink():
                    scan(os.fsencode(os.path.realpath(f)))
                    if f.suffix in ('.service', '.timer', '.conf', '.sh', '.py'):
                        scanfile(f)
                elif f.suffix not in ('.gz', '.tgz', '.tar', '.zst', '.zip', '.crt', '.key',
                                       '.pem', '.sqlite', '.log', '.png', '.pdf', '.db'):
                    scanfile(f)
    if kind == 'mirror':
        for d in {d for s in STATIONS for d in station_pair(s)}:
            for file in entries(d):
                if file.suffix in ('.service', '.py'):
                    scanfile(file)
            for station in STATIONS:
                scanfile(d / 'runtime' / (station + '.cjs'))
    for f in entries(Path('/root')):
        if f.suffix in ('.py', '.sh', '.mjs', '.cjs', '.service') and not f.is_symlink():
            scanfile(f)
    for root in (Path('/opt'), WEB, CUP, LK, NR, Path('/root'), Path('/var/lib')):
        for p in entries(root):
            if p.is_symlink():
                scan(os.fsencode(os.path.realpath(p)))
    # Initial whole-device inventory. Repeat within the transaction for the
    # roots that may publish a link, excluding immutable dependency payloads.
    roots = ['/'] if deep else ['/etc', '/opt', '/var/www', '/var/lib/phab-cup206-handoff',
                               '/root', '/usr/local', '/run/systemd/system']
    prune = [] if deep else ['(', '-name', 'node_modules', '-o', '-name', '.git', ')', '-prune', '-o']
    links = subprocess.check_output(['find', *roots, '-xdev', *prune, '-type', 'l', '-printf', '%l\\0'],
                                    timeout=240, stderr=subprocess.DEVNULL)
    scan(links)
    return hit


def sync_dir(d):
    fd = os.open(d, os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


def verify_archive(path, tree, name):
    found = set()
    # tar parsing alone stops at the zero blocks before the gzip CRC and length.
    with gzip.open(path, 'rb') as stream:
        while stream.read(MIB):
            pass
    with tarfile.open(path, 'r:gz') as archive:
        for record in archive:
            require(record.name == name or record.name.startswith(name + '/'), 'archive-root')
            key = '.' if record.name == name else record.name[len(name) + 1:]
            require(key in tree and key not in found, 'archive-path')
            found.add(key)
            _, _, size, mode, uid, gid, checksum = tree[key]
            require((record.mode, record.uid, record.gid) == (stat.S_IMODE(mode), uid, gid), 'archive-mode')
            if checksum is None:
                require(record.isdir(), 'archive-directory')
            else:
                require(record.isfile() and record.size == size
                        and hashlib.file_digest(archive.extractfile(record), 'sha256').hexdigest() == checksum,
                        'archive-hash')
    require(found == set(tree), 'incomplete-archive')


def prepare(d, tree, pending, f):
    require(sum(v[2] for v in tree.values()) < 400 * MIB, 'oversize')
    fs = os.statvfs(STATE)
    require(fs.f_bavail * fs.f_frsize > 1024 * MIB, 'low-space')
    with tarfile.open(fileobj=f, mode='w:gz', compresslevel=6, format=tarfile.PAX_FORMAT) as tar:
        for key in sorted(tree):
            tar.add(d / key, arcname=d.name if key == '.' else d.name + '/' + key, recursive=False)
    f.flush()
    os.fsync(f.fileno())
    sync_dir(STATE)
    verify_archive(pending, tree, d.name)
    return digest(pending)


def publish(path, text):
    with path.open('x') as out:
        out.write(text)
        out.flush()
        os.fsync(out.fileno())
    sync_dir(path.parent)


def verify_moved(shadow, tree):
    for key, row in tree.items():
        f = shadow / key
        st = secure(f, row[-1] is None)
        require(st.st_ino == row[0] and (key == '.' or st.st_ctime_ns == row[1]), 'quarantine-drift')


def erase_moved(shadow, tree):
    for key, row in tree.items():
        f = shadow / key
        if row[-1] is None:
            f.rmdir()
        else:
            require(secure(f).st_ino == row[0], 'inode-drift')
            f.unlink()


def retire(d, kind, tree, pending, checksum):
    final = STATE / (d.name + '.tar.gz')
    receipt = STATE / (d.name + '.json')
    shadow = d.parent / ('.' + d.name + '.moving')
    absent(final, receipt, shadow)
    require(digest(pending) == checksum and fileset(d, kind) == tree, 'preimage-changed')
    # Only the final switch overlaps the residency guard. Production deploy
    # locks are already held throughout the last inventory and link recheck.
    admission = [Path('/etc/phab-residency/.seven-recovery.lock')] if kind == 'cup' else []
    with locked(admission):
        if kind == 'cup':
            _, allowed, _ = choices(kind, pending)
            require(allowed.get(d) == 'archive', 'cup-guard-changed')
        os.rename(pending, final)
        sync_dir(STATE)
        publish(receipt, json.dumps(dict(name=d.name, kind=kind, sha256=checksum, created=int(time.time()))))
        os.rename(d, shadow)
    sync_dir(d.parent)
    sync_dir(STATE)
    # A renamed root gets a fresh ctime. All members must remain byte-for-byte identical.
    try:
        verify_moved(shadow, tree)
    except Exception:
        absent(d)
        os.rename(shadow, d)
        sync_dir(d.parent)
        raise
    erase_moved(shadow, tree)
    sync_dir(d.parent)
    emit(event='archived', name=d.name, checksum=checksum, kind=kind)


def choices(kind, owned=None):
    if kind == 'nr':
        protected, dirs = nr_policy()
    else:
        root, policy = (LK, lk_policy) if kind == 'lk' else (CUP, cup_policy)
        require(not any(p.name.endswith('.moving') for p in entries(root)), 'interrupted-rotation')
        protected, dirs = policy()
        require(not any(p.name.endswith('.pending') and p != owned for p in entries(STATE)),
                'interrupted-rotation')
    protected.update(pins())
    possible = {}
    counts = Counter()
    for d in dirs:
        if matches(d.name, source(kind, d.name), protected):
            counts['protected'] += 1
        elif not old(d.lstat()):
            counts['young'] += 1
        elif d.lstat().st_uid != OWNER:
            counts['owner'] += 1
        else:
            possible[d] = 'duplicate' if kind == 'nr' else 'archive'
    return protected, possible, counts


def rotate(kind, apply):
    protected, possible, counts = choices(kind)
    if possible and kind != 'nr':
        hit = references(kind, [d.name for d in possible], True)
        for d in list(possible):
            if d.name in hit:
                counts['referenced'] += 1
                del possible[d]
    batch = []
    for d, op in possible.items():
        if kind != 'nr' and len(batch) >= {'lk': 4, 'cup': 2}[kind]:
            break
        try:
            if op == 'duplicate':
                sha, after = duplicate(d)
                if matches(d.name, sha, protected):
                    counts['protected'] += 1
                    continue
                batch.append((d, op, (sha, after)))
            else:
                tree = fileset(d, kind)
                absent(STATE / (d.name + '.tar.gz'), STATE / (d.name + '.json'))
                batch.append((d, op, tree))
        except (Hold, KeyError, ValueError, FileNotFoundError) as exc:
            counts['unverified'] += 1
            emit(kind=kind, skipped=d.name, reason=str(exc) if isinstance(exc, Hold) else type(exc).__name__)
    if kind == 'nr' and batch:
        hit = references(kind, [d.name for d, _, _ in batch], True)
        counts['referenced'] += len(hit)
        batch = [entry for entry in batch if entry[0].name not in hit][:6]
    emit(kind=kind, apply=apply, counts=dict(counts), planned=[(d.name, op) for d, op, _ in batch])
    if not batch:
        return
    if not apply:
        with locked(locks(kind)):
            choices(kind)
        return
    for d, op, evidence in batch:
        pending = STATE / (d.name + '.pending')
        owned = None
        try:
            if op == 'archive':
                available = 1536 * MIB - sum(p.stat().st_size for p in entries(STATE))
                require(available > 0, 'archive-capacity-transfer-required')
                with pending.open('xb') as fd:
                    owned = pending
                    checksum = prepare(d, evidence, pending, fd)
                    require(pending.stat().st_size + 4096 <= available, "archive-capacity-transfer-required")
            with locked(locks(kind)):
                fresh, allowed, _ = choices(kind, owned)
                require(allowed.get(d) == op and not references(kind, [d.name], False), 'pin-or-policy-changed')
                if op == 'archive':
                    retire(d, kind, evidence, pending, checksum)
                else:
                    sha, after = duplicate(d)
                    require((sha, after) == evidence and not matches(d.name, sha, fresh), 'duplicate-changed')
                    (d / 'candidate.flow.json').unlink()
                    sync_dir(d)
                    emit(event='deduplicated', stage=d.name, sha256=sha, backup=after.name)
        finally:
            # Only disposable new copies, never the committed archive or recovery record.
            if owned and owned.is_file() and not owned.is_symlink():
                owned.unlink()


def main():
    parser = argparse.ArgumentParser()
    action = parser.add_mutually_exclusive_group()
    action.add_argument("--apply", action="store_true")
    action.add_argument("--plan", action="store_true")
    action.add_argument('--archive-mirror', metavar='SHA12')
    args = parser.parse_args()
    os.umask(0o077)
    require(os.getuid() == OWNER, 'wrong-host')
    require(stat.S_IMODE(trusted(STATE, True).st_mode) == 0o700, 'state-mode')
    status = 0
    planned = []
    fd = os.open(STATE, os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        if args.archive_mirror is not None:
            archive_mirror(args.archive_mirror)
            return 0
        for kind in ('lk', 'cup', 'nr', 'mirror'):
            try:
                if kind == 'mirror':
                    planned = mirror_plan()
                else:
                    rotate(kind, args.apply)
            except BlockingIOError:
                emit(kind=kind, skipped='busy')
            except Exception as exc:
                emit(kind=kind, blocked=str(exc) if isinstance(exc, Hold) else type(exc).__name__)
                status = 1
    finally:
        os.close(fd)
    if args.apply:
        # Child reacquires the state lock and repeats eligibility inside its own namespace.
        for name in planned:
            unit = 'phab-mirror-rotation@' + source('mirror', name) + '.service'
            if subprocess.run(['systemctl', 'start', unit]).returncode:
                emit(kind='mirror', blocked='mirror-instance-failed', name=name)
                return 1
    return status


if __name__ == '__main__':
    raise SystemExit(main())
