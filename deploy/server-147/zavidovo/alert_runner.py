"""Independent systemd watchdog. Collect local status, then irrevocably drop privilege before HTTP."""
import fcntl
import hashlib
import socket
import select
import subprocess
import stat
import types
import json
import os
import pwd
import re
import sys
import time
from pathlib import Path

BASE = Path(__file__).parent
ROUTE = Path('/opt/phab-zavidovo-alerts/route')
STATE = Path('/var/lib/phab-zavidovo-alerts')

# Replaced at packaging time with the exact two source digests.
PINS = {}


def module(name, base, expected):
    for directory in (base.parent, base):
        st = directory.lstat()
        if st.st_uid != 0 or st.st_mode & 0o022 or not stat.S_ISDIR(st.st_mode):
            raise RuntimeError('directory')
    path = base / (name + '.py')
    st = path.lstat()
    if st.st_uid != 0 or st.st_mode & 0o022 or not stat.S_ISREG(st.st_mode):
        raise RuntimeError('module')
    raw = path.read_bytes()
    if hashlib.sha256(raw).hexdigest() != expected:
        raise RuntimeError('digest')
    obj = types.ModuleType(name)
    exec(compile(raw, str(path), 'exec'), obj.__dict__)
    return obj


def restricted(status):
    return all(re.search(r'^' + k + r':\s+' + value + r'$', status, re.M)
               for k, value in [('CapEff', '0+'), ('CapPrm', '0+'), ('NoNewPrivs', '1')])


def notify(address, value):
    with socket.socket(socket.AF_UNIX, socket.SOCK_DGRAM) as sock:
        sock.sendto(value.encode(), ('\0' + address[1:]) if address.startswith('@') else address)


def read_bot():
    pid = alerts.command('/usr/bin/systemctl', 'show', 'phab-api-cup206.service',
                         '-p', 'MainPID', '--value').strip()
    require(pid.isdecimal() and int(pid) > 1)
    proc = Path('/proc') / pid
    before = source_identity(proc)
    value, = [v.split(b'=', 1)[1] for v in (proc / 'environ').read_bytes().split(b'\0')
              if v.startswith(b'TELEGRAM_BOT_TOKEN=')]
    require(source_identity(proc) == before)
    return value.decode('ascii')


def collect(unit, diagnostics=True):
    try:
        mirror = alerts.snapshot(unit)
        if unit != alerts.MIRROR or not diagnostics:
            return mirror, None, 0
        review = alerts.snapshot(alerts.REVIEW)
        db = Path('/run/phab-zavidovo-observed/zavidovo-observed.sqlite')
        stamp = max((f.stat().st_mtime for f in (db, Path(str(db) + '-wal')) if f.is_file() and not f.is_symlink()), default=0)
        return mirror, review, stamp
    except Exception:
        return None


def fresh_status(sample, now):
    if not sample or not sample[0][0] or not sample[0][1]:
        return False
    (_, invocation, events), _, _ = sample
    return any(source == invocation and 0 <= now - stamp <= 180 and code in alerts.GOOD | alerts.DAY_ERRORS
               for stamp, source, code, _ in events)


def deliver(user, samples, chat, bot, mode):
    os.setgroups([])
    os.setgid(user.pw_gid)
    os.setuid(user.pw_uid)
    require(os.getresuid() == (user.pw_uid,) * 3 and os.getresgid() == (user.pw_gid,) * 3
            and not os.getgroups() and STATE.stat().st_uid == user.pw_uid
            and restricted(Path('/proc/self/status').read_text()))
    now = time.time()

    def send(text):
        return alerts.telegram(bot, chat, text)

    with (STATE / 'lock').open('a') as lock:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        if mode == '--test':
            # No retry of a manual smoke message with an uncertain receipt.
            with (STATE / 'test-three-attempted').open('x') as marker:
                marker.write(str(int(now)))
                marker.flush()
                os.fsync(marker.fileno())
            result = send('Питер · Люберцы · Завидово · Viva ↔ Лунда\nПроверка оповещений. Это тест, никаких действий не требуется.')[1]
            if result == 'OFFLINE':
                # connect() failed before any request bytes could be sent.
                (STATE / 'test-three-attempted').unlink()
        elif mode == '--check':
            for unit, sample in samples.items():
                require(fresh_status(sample, now))
                if unit == alerts.MIRROR:
                    require(sample[1][0] and 0 <= now - sample[2] <= 180)
                active, _, _ = alerts.assess(now, {}, *sample)
                print('ALERT_CHECK', unit, json.dumps(sorted(active)), flush=True)
            return
        else:
            result = alerts.fleet(STATE, now, samples, send)
        if result != 'QUIET':
            print('ALERT_DELIVERY', result, flush=True)
        if mode:
            require(result == 'ACCEPTED')


def wait_for_move(since, seconds):
    """Wake normal delivery on an urgent event, retaining its shared retry gate."""
    deadline = time.monotonic() + seconds
    args = ['/usr/bin/journalctl', '--follow', '--quiet', '--no-pager', '-o', 'cat',
            '--since', '@%.6f' % since, '--grep', '^MIRROR_ACTIVE_MOVE ']
    for unit in alerts.STATIONS:
        args.extend(('-u', unit))
    try:
        with subprocess.Popen(args, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL) as reader:
            try:
                if select.select([reader.stdout], [], [], seconds)[0] and reader.stdout.read(1):
                    return
            finally:
                reader.kill()
    except OSError:
        pass
    # Fall back to the original cadence if follow/grep is unavailable.
    time.sleep(max(0, deadline - time.monotonic()))


def main():
    global require, trusted, source_identity, alerts
    guard = module('source_guard', BASE, PINS['source_guard'])
    alerts = module('alerts', BASE, PINS['alerts'])
    require, trusted, source_identity = guard.require, guard.trusted, guard.source_identity
    require(os.getuid() == 0 and sys.flags.isolated)
    require(sys.argv[1:] in ([], ['--check'], ['--test']))
    mode = sys.argv[1] if len(sys.argv) > 1 else ''
    user = pwd.getpwnam('phabalerts')
    require(61184 <= user.pw_uid <= 65519 and user.pw_gid > 0)
    route = json.loads(trusted(trusted(ROUTE.parent, True) / ROUTE.name).read_text())
    chat = route['chat']
    require(re.fullmatch(r'[1-9][0-9]{4,18}', chat))
    address = os.environ.pop('NOTIFY_SOCKET', '')
    require(mode or address)
    bot = read_bot()
    require(re.fullmatch(r'[1-9][0-9]{4,15}:[A-Za-z0-9_-]{30,100}', bot)
            and bot.split(':')[0] == route['bot'])
    first = True
    while True:
        started = time.monotonic()
        since = time.time()
        samples = {unit: collect(unit, diagnostics=mode == '--check') for unit in alerts.STATIONS}
        child = os.fork()
        if child == 0:
            try:
                deliver(user, samples, chat, bot, mode)
            except Exception as error:
                print('ALERT_CHILD_FAILURE', type(error).__name__, flush=True)
                os._exit(1)
            os._exit(0)
        require(os.waitpid(child, 0)[1] == 0)
        if mode:
            return
        notify(address, 'READY=1\nWATCHDOG=1' if first else 'WATCHDOG=1')
        first = False
        wait_for_move(since, max(1, 30 - (time.monotonic() - started)))


if __name__ == '__main__':
    try:
        main()
    except Exception as error:
        print('ALERT_FAILURE', type(error).__name__, flush=True)
        sys.exit(1)
