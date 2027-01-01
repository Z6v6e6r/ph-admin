"""One bounded read of the three mirrors and the Zavidovo review unit. No booking or payment API."""
import datetime as dt
import http.client
import json
import math
import os
import re
import subprocess
import time
from pathlib import Path

MIRROR = 'phab-zavidovo-mirror.service'
REVIEW = 'phab-schedule-review.service'
PITER = 'phab-piter-mirror.service'
LYUBERTSY = 'phab-lyubertsy-mirror.service'
STATIONS = {MIRROR: ('Завидово', 'state.json'), PITER: ('Питер', 'piter.json'),
            LYUBERTSY: ('Люберцы', 'lyubertsy.json')}
TAGS = {PITER: 'PITER', LYUBERTSY: 'LYUBERTSY'}
MSK = dt.timezone(dt.timedelta(hours=3))
GOOD = {'CURRENT', 'COVERED', 'SYNCED', 'ACTIVE_GAP', 'STARTED_UNLINKED'}
STOP = {'CONFLICT', 'UNKNOWN', 'REVIEW', 'BUSY'}
DAY_ERRORS = STOP | {'ACTIVE_GAP', 'STARTED_UNLINKED', 'UNAVAILABLE'}
LABELS = {
    'HELD': 'Команда без подтверждения изолирована. Проверьте журнал и обе сетки. Не повторяйте запись.',
    'STARTED_UNLINKED': 'Занятие уже началось без блока. Сверьте корт вручную.',
    'COVERED': 'Занятость подтверждена прежними техническими блоками.',
    'CONFLICT': 'Конфликт бронирований. Сверьте занятость в обеих системах.',
    'UNKNOWN': 'Результат записи неизвестен. Проверьте обе сетки, не повторяйте запись.',
    'REVIEW': 'Нужна ручная проверка исходной брони и техблока.',
    'BUSY': 'Обработчик занят. Проверьте владельца записи.',
    'ACTIVE_GAP': 'Занятие уже началось без техблока. Исключите повторную продажу.',
    'UNAVAILABLE': 'Не удалось сверить расписания.',
    'FEED': 'Ошибка чтения изменений Лунды.',
    'READ': 'Ошибка контрольной сверки.',
    'MIRROR_DOWN': 'Синхронизация остановлена. Проверьте журнал перед запуском.',
    'REVIEW_DOWN': 'Служба контрольной сверки остановлена.',
    'MIRROR_STALE': 'Нет свежего результата синхронизации более трёх минут.',
    'REVIEW_STALE': 'Контрольная сверка не обновляет данные более трёх минут.',
    'NO_SWEEP': 'Нет полного прохода по 14 датам за последние 10 минут.',
    'RESTART': 'Обнаружен перезапуск службы.',
    'CHECK': 'Нет достоверных данных о состоянии служб. Проверьте мониторинг.',
}
REASON = re.compile(r'(?:(?:VIVA|CLOSURES|PANORAMIC|SINGLE)_(?:TIMEOUT|BACKOFF|BUSY|NETWORK|INVALID|LIMIT|ACCESS|SERVER|FAILED)|LUNDA_READ|LUNDA_CHANGES|STALE|CUP_READ|DESK|REGISTRY)')
COURTS = {PITER: 10, LYUBERTSY: 7, MIRROR: 6}
STALL_SECONDS = 180
DAY_STALE_SECONDS = 15 * 60
MAX_CONFLICTS = 1000

READ_GRACE = 120


def command(*args):
    return subprocess.check_output(args, timeout=5, stderr=subprocess.DEVNULL, text=True)


def snapshot(unit):
    fields = 'ActiveState,SubState,InvocationID'
    info = dict(line.split('=', 1) for line in command(
        '/usr/bin/systemctl', 'show', unit, '-p', fields).splitlines())
    running = info['ActiveState'] == 'active' and info['SubState'] == 'running'
    # A missing log must not hide a stopped mirror. Do not equate an
    # in-progress systemd restart with a confirmed outage.
    if unit in STATIONS and not running:
        if info['ActiveState'] in ('inactive', 'failed'):
            return False, info.get('InvocationID', ''), []
        if info['ActiveState'] not in ('activating', 'deactivating', 'reloading', 'active'):
            raise ValueError('unknown service state')
        return True, info.get('InvocationID', ''), []
    rows = command('/usr/bin/journalctl', '-u', unit, '-n', '1200', '--no-pager', '--all',
                   '-o', 'json', '--output-fields=MESSAGE,_SYSTEMD_INVOCATION_ID,_SYSTEMD_UNIT')
    events = []
    for line in rows.splitlines():
        row = json.loads(line)
        if row.get('_SYSTEMD_UNIT') != unit:
            continue
        msg = row.get('MESSAGE')
        if not isinstance(msg, str) or len(msg) > (16384 if msg.startswith('MIRROR_GRID ') else 1024):
            continue
        parsed = parse(unit, msg)
        if parsed:
            events.append((int(row['__REALTIME_TIMESTAMP']) / 1e6,
                           row.get('_SYSTEMD_INVOCATION_ID', ''), *parsed))
    return running, info.get('InvocationID', ''), events


def parse(unit, msg):
    try:
        tag, _, body = msg.partition(' ')
        if unit in STATIONS:
            if tag == 'MIRROR_ACTIVE_MOVE':
                return move_event(unit, json.loads(body))
            if tag == 'MIRROR_GRID':
                data = json.loads(body)
                day = dt.date.fromisoformat(data['date']).isoformat()
                rows = data['conflicts']
                if day != data['date'] or not isinstance(rows, list) or len(rows) > MAX_CONFLICTS:
                    raise ValueError()
                for row in rows:
                    if not (isinstance(row, list) and len(row) == 3 and all(type(i) is int for i in row)
                            and 1 <= row[0] <= COURTS[unit] and 0 <= row[1] < row[2] <= 1440):
                        raise ValueError()
                return 'GRID', (day, rows)
            if tag == 'MIRROR_HELD':
                count = json.loads(body)['count']
                if type(count) is not int or not 0 <= count <= 999999:
                    return 'CHECK', ''
                return ('HELD', str(count)) if count else ('CLEAR_HELD', '')
            if unit in TAGS and tag == TAGS[unit] + '_FEED':
                data = json.loads(body)
                reason = data.get('reason')
                if data.get('stopped') is False and isinstance(reason, str) and re.fullmatch(
                        r'TIMEOUT|TRANSPORT|COOLDOWN|QUOTA_WAIT|HTTP_(408|429|5[0-9]{2})', reason):
                    return 'WAIT_FEED', ''
                return 'FEED', ''
            if unit == MIRROR and tag == 'MIRROR':
                data = json.loads(body)
                if data.get('event') == 'feed-error':
                    if data.get('transient') is True and data.get('willStop') is False:
                        return 'WAIT_FEED', ''
                    return 'FEED', ''
                if data.get('event') != 'state':
                    return
            elif unit in TAGS and tag == TAGS[unit] + '_MIRROR':
                data = json.loads(body)
            else:
                return
            code = data['state']
            if code not in GOOD | DAY_ERRORS:
                return 'CHECK', ''
            if code == 'UNAVAILABLE' and data.get('transient') is True:
                code = 'WAIT_DAY'
            return code, dt.date.fromisoformat(data['date']).isoformat()
        elif unit == REVIEW and msg.startswith('{'):
            data = json.loads(msg)
            if data.get('event') == 'SCHEDULE_LUNDA_OK' and data.get('monitor') == 'simulation':
                return 'READ_OK', dt.date.fromisoformat(data['date']).isoformat() if 'date' in data else ''
            if data.get('event') == 'SCHEDULE_RECHECK_FAILURE':
                reason = data.get('reason')
                if data.get('transient') is True and data.get('monitor') == 'simulation':
                    if reason == 'LUNDA_READ':
                        return 'WAIT_READ', dt.date.fromisoformat(data['date']).isoformat()
                    if reason == 'LUNDA_CHANGES' and 'date' not in data:
                        return 'WAIT_READ', ''
                return 'READ', reason if isinstance(reason, str) and REASON.fullmatch(reason) else ''
        elif unit == REVIEW and 'SCHEDULE_DESK_OFFLINE' in msg:
            return 'READ', 'DESK'
    except (ValueError, KeyError, TypeError, AttributeError):
        return 'CHECK', ''


def read_incidents(events, invocation, now, last, active, recent, previous):
    """Replay the bounded journal. A successful other date or a DB mtime is not recovery."""
    pending = {}

    def signal(pair, stamp, resolved=False):
        code, day = pair
        if day:
            if day < dt.datetime.fromtimestamp(stamp, MSK).date().isoformat():
                return
            resolved = resolved or day < dt.datetime.fromtimestamp(now, MSK).date().isoformat()
        if code == 'WAIT_READ':
            k, detail = 'READ', 'LUNDA_READ' if day else 'LUNDA_CHANGES'
        elif code == 'WAIT_DAY':
            k, detail = key('UNAVAILABLE', day), day
        else:
            k, detail = 'FEED', ''
        if not resolved:
            active.setdefault(k, detail)
        if stamp > last:
            recent.setdefault(k, detail)

    def complete(pair, stamp):
        incident = pending.pop(pair, None)
        if incident:
            first, second = incident
            due = min(first + READ_GRACE, second)
            if due <= stamp:
                signal(pair, due, True)

    # Carry over already reported incidents until their matching positive
    # read, including the first one from the new process after a restart.
    reported = {**previous.get('active', {}), **previous.get('pending', {})}
    for stamp, source, code, detail in events:
        if stamp > now:
            continue
        if code in ('WAIT_FEED', 'WAIT_DAY', 'WAIT_READ'):
            if source != invocation:
                if code == 'WAIT_DAY' or (code == 'WAIT_FEED' and 'FEED' not in reported):
                    continue
                if code == 'WAIT_READ' and 'READ' not in reported:
                    continue
            pair = code, detail
            first, second = pending.get(pair, (stamp, float('inf')))
            if pair in pending:
                second = min(stamp, second)
            pending[pair] = first, second
        elif code == 'READ_OK':
            complete(('WAIT_READ', detail), stamp)
        elif code in GOOD:
            complete(('WAIT_FEED', ''), stamp)
            if code in ('CURRENT', 'COVERED'):
                complete(('WAIT_DAY', detail), stamp)
    for pair, (first, second) in pending.items():
        due = min(first + READ_GRACE, second)
        if due <= now:
            signal(pair, due)


def assess(now, previous, mirror, review, observed):
    """Keep incident keys finite. A later successful date cannot clear a different date."""
    active, recent, ids = {}, {}, {}
    last = previous.get('checked', now - 60)
    if observed > now + 5:
        observed = 0
        active['CHECK'] = ''
        active['REVIEW_STALE'] = ''
    if last > now or now - last > 600:
        recent['CHECK'] = ''
    roles = [('MIRROR', mirror)]
    if review is not None:
        roles.append(('REVIEW', review))
    for role, (running, invocation, events) in roles:
        old = previous.get('ids', {}).get(role)
        ids[role] = invocation
        if not running:
            active[role + '_DOWN'] = ''
        elif old and old != invocation:
            recent['RESTART:' + role] = role
        started = previous.get('since', {}).get(role, now) if old == invocation else now
        ids[role + '_since'] = started
        history = {}
        heartbeat = 0
        read_incidents(events, invocation, now, last, active, recent, previous)
        for stamp, source, code, detail in events:
            if stamp > now or code in ('GRID', 'ACTIVE_MOVE', 'WAIT_FEED', 'WAIT_DAY', 'WAIT_READ', 'READ_OK'):
                continue
            if code == 'CLEAR_HELD':
                if running and source == invocation:
                    history.pop('HELD', None)
                continue
            if stamp > last and code not in {'CURRENT', 'COVERED', 'SYNCED'}:
                recent[key(code, detail)] = detail
            if running and source != invocation:
                continue
            if code in GOOD:
                heartbeat = stamp
                history.pop('FEED', None)
            if code == 'SYNCED' and history.get(detail, [0, None])[1] in DAY_ERRORS:
                continue
            if code in GOOD | STOP | {'UNAVAILABLE'}:
                history[detail] = (stamp, code)
            else:
                history[code] = (stamp, code, detail)
        if role == 'REVIEW':
            heartbeat = observed
        if running and now - max(heartbeat, started) > 180:
            active[role + '_STALE'] = ''
        if role == 'MIRROR' and running and now - started > 600:
            today = dt.datetime.fromtimestamp(now, MSK).date()
            days = {(today + dt.timedelta(days=i)).isoformat() for i in range(14)}
            if any((d not in history or now - history[d][0] > 600) and
                   (d != max(days) or dt.datetime.fromtimestamp(now, MSK).time() >= dt.time(0, 10)) for d in days):
                active['NO_SWEEP'] = ''
        for target, event in history.items():
            stamp, code = event[:2]
            detail = target if len(event) == 2 else event[2]
            if code in {'CURRENT', 'COVERED', 'SYNCED'}:
                continue
            if code == 'READ' and now - stamp > 120 and observed > stamp and running:
                continue
            if code == 'CHECK' and now - stamp > 180:
                continue
            if code in DAY_ERRORS and target < dt.datetime.fromtimestamp(now, MSK).date().isoformat():
                continue
            active[key(code, detail)] = detail
    # A failed Telegram delivery advances the scan cursor, but does not erase
    # positive evidence acquired since the last acknowledged incident report.
    def reported(k):
        return min(last, previous.get('sent', {}).get(k, last))

    # After restart, require positive evidence on the affected day before closing a stop.
    for k, detail in previous.get('active', {}).items():
        if k.split(':')[0] in DAY_ERRORS and k not in active:
            if detail >= dt.datetime.fromtimestamp(now, MSK).date().isoformat() and not any(
                mirror[0] and source == mirror[1] and day == detail and code in {'CURRENT', 'COVERED'} and reported(k) < stamp <= now
                for stamp, source, code, day in mirror[2]):
                active[k] = detail
    # Journal rotation may have removed the failed date. Keep the prior
    # alert and require a matching kind of successful read after restart.
    reason = previous.get('active', {}).get('READ')
    if review is not None and reason in ('LUNDA_READ', 'LUNDA_CHANGES') and 'READ' not in active:
        day = reason == 'LUNDA_READ'
        evidence = any(review[0] and source == review[1] and code == 'READ_OK'
                       and bool(detail) == day and reported('READ') < stamp <= now
                       for stamp, source, code, detail in review[2])
        known = any(stamp <= reported('READ') and (
            (code == 'WAIT_READ' and bool(detail) == day) or (code == 'READ' and detail == reason))
            for stamp, _, code, detail in review[2])
        if not evidence and (not known or 'CHECK' in previous['active']):
            active['READ'] = reason
            active['CHECK'] = ''
    if 'HELD' in previous.get('active', {}) and not any(
            mirror[0] and source == mirror[1] and code == 'CLEAR_HELD' and reported('HELD') < stamp <= now
            for stamp, source, code, _ in mirror[2]):
        active.setdefault('HELD', previous['active']['HELD'])
    if 'FEED' in previous.get('active', {}) and not any(
            mirror[0] and source == mirror[1] and code in GOOD and reported('FEED') < stamp <= now
            for stamp, source, code, _ in mirror[2]):
        active['FEED'] = ''
    # A running PID alone is not proof of resumption.
    for role, healthy in [('MIRROR', any(reported('MIRROR_DOWN') < t <= now and src == mirror[1] and c in GOOD
                                          for t, src, c, _ in mirror[2])),
                          ('REVIEW', observed > reported('REVIEW_DOWN'))]:
        k = role + '_DOWN'
        if k in previous.get('active', {}) and not healthy:
            active[k] = ''
    return active, recent, ids


def key(code, detail):
    return code + ':' + detail if code in DAY_ERRORS else code


def line(k, detail):
    code = k.split(':')[0]
    if code not in LABELS:
        return LABELS['CHECK']
    extra = ''
    if code == 'HELD' and re.fullmatch(r'[1-9][0-9]{0,5}', detail):
        extra = ' ×' + detail
    elif re.fullmatch(r'\d{4}-\d\d-\d\d', detail):
        extra = ' ' + dt.date.fromisoformat(detail).strftime('%d.%m.%Y')
    elif REASON.fullmatch(detail) or detail in {'MIRROR', 'REVIEW'}:
        extra = ' ' + detail
    return f'{code}{extra} · {LABELS[code]}'


def double_slot(key):
    """The persisted identity contains only the date, court and intersection in Moscow minutes."""
    day, court, start, end = key.removeprefix('DOUBLE:').split('/')
    if dt.date.fromisoformat(day).isoformat() != day:
        raise ValueError()
    numbers = tuple(map(int, (court, start, end)))
    if not (1 <= numbers[0] <= 10 and 0 <= numbers[1] < numbers[2] <= 1440 and
            key == 'DOUBLE:' + day + '/%d/%d/%d' % numbers):
        raise ValueError()
    return day, *numbers


def stale_day(k):
    day = dt.date.fromisoformat(k.removeprefix('DAY_STALE:'))
    if k != 'DAY_STALE:' + day.isoformat():
        raise ValueError()
    return day


def move_slot(key, limit=10):
    # No provider or customer identity is needed for deduplication.
    previous, day, *raw = key.removeprefix('MOVE:').split('/')
    a, b, left, right, start, end = map(int, raw)
    src, dst = dt.date.fromisoformat(previous), dt.date.fromisoformat(day)
    if not (1 <= a <= limit and 1 <= b <= limit and 0 <= left < right <= 1440 and
            0 <= start < end <= 1440 and abs((dst - src).days) < 14 and
            (src, a, left, right) != (dst, b, start, end) and
            key == f'MOVE:{src}/{dst}/{a}/{b}/{left}/{right}/{start}/{end}'):
        raise ValueError()
    return src, dst, a, b, left, right, start, end


def move_event(unit, data):
    fields = ('previousDate', 'date', 'fromCourt', 'toCourt', 'fromStart', 'fromEnd', 'start', 'end')
    if not all(type(data[k]) is str for k in fields[:2]) or not all(type(data[k]) is int for k in fields[2:]):
        raise ValueError()
    key = 'MOVE:' + '/'.join(str(data[k]) for k in fields)
    *_, start, end = move_slot(key, COURTS[unit])
    reason = data['reason']
    if reason not in ('REVIEW', 'NO_WINDOW', 'CANDIDATE', 'OCCUPIED', 'RESOLVED'):
        raise ValueError()
    candidate = data.get('remainingStart')
    until = data.get('remainingEnd')
    if reason == 'CANDIDATE':
        if not (type(candidate) is int and type(until) is int and start < candidate < until
                and candidate % 30 == 0 and until == end // 30 * 30):
            raise ValueError()
    elif candidate is not None or until is not None:
        raise ValueError()
    age = data.get('ageMs')
    if reason in ('CANDIDATE', 'OCCUPIED'):
        if type(age) is not int or not 0 <= age < 30000:
            raise ValueError()
    elif age is not None:
        raise ValueError()
    return 'ACTIVE_MOVE', (key, reason, candidate, age)


def move_message(k, hint):
    previous, day, a, b, left, right, start, end = move_slot(k)

    def label(date, court, begin, until):
        return '%s корт №%d %02d:%02d–%02d:%02d' % (
            date.strftime('%d.%m'), court, *divmod(begin, 60), *divmod(until, 60))

    reason, candidate = hint
    note = {'NO_WINDOW': 'Нет полного получаса.', 'OCCUPIED': 'Остаток занят.'}.get(reason, 'Сверьте обе сетки.')
    if reason == 'CANDIDATE':
        note = 'Проверьте блокировку %02d:%02d–%02d:%02d.' % (*divmod(candidate, 60), *divmod(end // 30 * 30, 60))
    return '🔴 Перенос в Лунду не подтверждён · МСК\n%s → %s\n%s' % (
        label(previous, a, left, right), label(day, b, start, end), note)


def notification(unit, due, hints=None):
    # No status dump, recovery, periodic reminder or unrelated diagnostic.
    lines = [STATIONS[unit][0] + ' · Viva ↔ Лунда']
    if 'MIRROR_DOWN' in due:
        lines.append('🔴 Синхронизация станции остановилась.')
    for k in due:
        if k.startswith('MOVE:'):
            lines.append(move_message(k, (hints or {}).get(k, ('REVIEW', None))))
    for day in sorted(stale_day(k) for k in due if k.startswith('DAY_STALE:')):
        lines.append('🟠 %s · нет полной сверки уже %d мин или дольше. Проверьте расписания.' %
                     (day.strftime('%d.%m.%Y'), DAY_STALE_SECONDS // 60))
    slots = sorted(double_slot(k) for k in due if k.startswith('DOUBLE:'))
    if slots:
        lines.append('🔴 Двойная бронь в Viva и Лунде · МСК')
        for day, court, start, end in slots:
            lines.append('%s · корт №%d · %02d:%02d–%02d:%02d' % (
                dt.date.fromisoformat(day).strftime('%d.%m.%Y'), court, *divmod(start, 60), *divmod(end, 60)))
    return '\n'.join(lines) if len(lines) > 1 else ''


def telegram(token, chat, text):
    """No proxy, redirects, provider bodies or tokens in logs. No inline replay."""
    conn = http.client.HTTPSConnection('api.telegram.org', timeout=7)
    try:
        payload = json.dumps({'chat_id': chat, 'text': text, 'protect_content': True}).encode()
        try:
            conn.connect()
        except OSError:
            return 60, 'OFFLINE'
        conn.request('POST', '/bot' + token + '/sendMessage', payload,
                     {'Content-Type': 'application/json'})
        response = conn.getresponse()
        data = json.loads(response.read(65536))
        if response.status == 429:
            retry = data.get('parameters', {}).get('retry_after', 60)
            return min(3600, max(60, retry if type(retry) is int else 60)), 'RATE_LIMIT'
        if 400 <= response.status < 500:
            return 900, 'REJECTED'
        result = data.get('result', {})
        if (response.status == 200 and data.get('ok') is True and
                result['chat'].get('type') == 'private' and str(result['chat']['id']) == chat and int(result['message_id']) > 0):
            return 0, 'ACCEPTED'
        return 900, 'UNKNOWN'
    except Exception:
        return 900, 'UNKNOWN'
    finally:
        conn.close()


def save(path, data):
    tmp = path.with_suffix('.tmp')
    with tmp.open('w') as stream:
        json.dump(data, stream, sort_keys=True)
        stream.flush()
        os.fsync(stream.fileno())
    tmp.replace(path)
    fd = os.open(path.parent, os.O_RDONLY)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


def load_state(path, now):
    if not path.exists():
        return {}
    def timestamp(t):
        return type(t) in (float, int) and math.isfinite(t) and 0 <= t <= now + 3600
    try:
        if path.stat().st_size > 2621440:
            raise ValueError()
        state = json.loads(path.read_bytes())
        if not isinstance(state, dict) or not set(state) <= {
                'sent', 'active', 'unconfirmed', 'pending', 'checked', 'since', 'ids', 'retry', 'failures', 'gridAt', 'receipts', 'daySince'}:
            raise ValueError()
        for name in ('checked', 'retry', 'gridAt'):
            if not timestamp(state.get(name, 0)):
                raise ValueError()
        watched = state.get('daySince', {})
        if not isinstance(watched, dict) or len(watched) > 2:
            raise ValueError()
        for day, stamp in watched.items():
            if dt.date.fromisoformat(day).isoformat() != day or not timestamp(stamp):
                raise ValueError()
        receipts = state.get('receipts', {})
        if not isinstance(receipts, dict):
            raise ValueError()
        for unit, batch in receipts.items():
            if unit not in STATIONS or not isinstance(batch, dict) or len(batch) > 25:
                raise ValueError()
            for k, stamp in batch.items():
                if not timestamp(stamp):
                    raise ValueError()
                if k.startswith('DAY_STALE:'):
                    stale_day(k)
                elif k.startswith('MOVE:'):
                    move_slot(k, COURTS[unit])
                elif k != 'MIRROR_DOWN':
                    double_slot(k)
        for name in ('since', 'sent', 'active', 'unconfirmed', 'pending', 'ids', 'failures'):
            group = state.get(name, {})
            if not isinstance(group, dict) or len(group) > (14 * MAX_CONFLICTS + 3 if name in ('active', 'pending', 'sent') else 160):
                raise ValueError()
            for k, v in group.items():
                if name in ('sent', 'active', 'unconfirmed', 'pending'):
                    if k.startswith(('DOUBLE:', 'DAY_STALE:', 'MOVE:')):
                        if k.startswith('MOVE:'):
                            move_slot(k)
                        elif k.startswith('DOUBLE:'):
                            double_slot(k)
                        else:
                            stale_day(k)
                        if not (v == '' if name == 'pending' else timestamp(v)):
                            raise ValueError()
                        continue
                    code, _, suffix = k.partition(':')
                    if code not in LABELS or k != (key(code, suffix) if code != 'RESTART'
                                                   else 'RESTART:' + suffix):
                        raise ValueError()
                    if suffix and suffix not in ('MIRROR', 'REVIEW'):
                        dt.date.fromisoformat(suffix)
                elif name == 'failures':
                    if k not in STATIONS:
                        raise ValueError()
                elif k not in ('MIRROR', 'REVIEW'):
                    raise ValueError()
                if name in ('since', 'sent', 'failures'):
                    if not timestamp(v):
                        raise ValueError()
                elif not isinstance(v, str) or len(v) > 40:
                    raise ValueError()
                elif k == 'HELD' and v:
                    if not re.fullmatch(r'[1-9][0-9]{0,5}', v):
                        raise ValueError()
                elif name != 'ids' and v and v not in ('MIRROR', 'REVIEW') and not REASON.fullmatch(v):
                    dt.date.fromisoformat(v)
        return state
    except (ValueError, TypeError, RecursionError, OverflowError):
        path.replace(path.with_suffix('.bad-' + str(time.time_ns())))
        return {'pending': {'CHECK': ''}}


def prepare(path, now, samples, unit, receipt):
    """Delivery policy is narrower than assess(), which remains available for local diagnostics."""
    old = load_state(path, now)
    if not samples:
        # Loss of observability alone does not establish a stopped station.
        return old, {}, ''
    running, invocation, events = samples[0]
    local = dt.datetime.fromtimestamp(now, MSK)
    today = local.date()
    minutes = local.hour * 60 + local.minute
    days = {(today + dt.timedelta(days=i)).isoformat() for i in range(14)}
    active = {}
    sent = old.get('sent', {})
    # The shared receipt covers precisely the saved pre-send generation.
    # A failed per-station acknowledgement must not replay an accepted batch.
    for k, stamp in receipt.items():
        if old.get('checked') == stamp and k in old.get('pending', {}):
            sent[k] = stamp

    def live(day, end):
        return day in days and (day > today.isoformat() or end > minutes)

    same_run = running and invocation and invocation == old.get('ids', {}).get('MIRROR')
    hints = {}
    for k, detail in old.get('active', {}).items():
        if k.startswith('MOVE:'):
            _, day, a, b, _, _, _, end = move_slot(k)
            if max(a, b) <= COURTS[unit] and day == today and minutes < end:
                active[k] = detail if same_run else 0
        if k.startswith('DOUBLE:'):
            day, court, _, end = double_slot(k)
            if court <= COURTS[unit] and live(day, end):
                active[k] = detail if same_run else 0

    # A verified grid also demonstrates progress when the planner has a
    # conflict. A single unavailable date or the review PID cannot stop a mirror.
    # In #403 'since' meant process start, not last progress. Grant one
    # startup window on upgrade, never renew it on every crash-loop restart.
    progress = min(now, old.get('since', {}).get('MIRROR', now)) if 'gridAt' in old else now
    checked = old.get('checked', 0)
    # Poll completion is later than journalctl's snapshot. Advance only
    # to an actual grid timestamp so events in that interval survive.
    cursor = old.get('gridAt', 0) if same_run else 0
    last_grid = cursor
    watched = (today.isoformat(), (today + dt.timedelta(days=1)).isoformat())
    verified = {}
    for stamp, source, code, detail in events:
        if not running or not invocation or source != invocation or stamp > now:
            continue
        if code == 'ACTIVE_MOVE':
            k, reason, candidate, age = detail
            _, day, _, _, _, _, start, end = move_slot(k, COURTS[unit])
            issued = dt.datetime.fromtimestamp(stamp, MSK)
            if reason == 'RESOLVED':
                active.pop(k, None)
                hints.pop(k, None)
            elif (day == today == issued.date() and start <= issued.hour * 60 + issued.minute <= minutes < end
                  and now - stamp <= 600):
                active[k] = stamp
                if ((age is not None and age + (now - stamp) * 1000 >= 30000)
                        or (candidate is not None and candidate <= minutes)):
                    reason, candidate = 'REVIEW', None
                hints[k] = reason, candidate
            continue
        if code in GOOD or code == 'GRID':
            progress = max(progress, stamp)
        # A grid precedes reconciliation. SYNCED confirms a single operation.
        # Neither can clear an overdue date or another station's incident.
        if code in ('CURRENT', 'COVERED') and detail in watched:
            verified[detail] = max(verified.get(detail, 0), stamp)
        if code != 'GRID' or stamp <= cursor or now - stamp > 600:
            continue
        last_grid = max(last_grid, stamp)
        day, slots = detail
        if day not in days:
            continue
        prefix = 'DOUBLE:' + day + '/'
        current = {prefix + '%d/%d/%d' % (c, a, b) for c, a, b in slots if live(day, b)}
        for k in list(active):
            if k.startswith(prefix) and k not in current:
                del active[k]
                sent.pop(k, None)
        active.update(dict.fromkeys(current, stamp))

    prior_down = 'MIRROR_DOWN' in old.get('active', {})
    stopped = not running or now - progress > STALL_SECONDS
    if stopped or (prior_down and progress <= checked):
        active['MIRROR_DOWN'] = ''
    day_since = {}
    for day in watched:
        k = 'DAY_STALE:' + day
        previous = old.get('daySince', {}).get(day)
        # Recover an actual successful timestamp on first install. A new
        # tomorrow cannot be overdue before it enters the two-day window.
        if previous is None:
            if 'MIRROR_DOWN' in active and day not in verified:
                continue
            entered = dt.datetime.combine(dt.date.fromisoformat(day) - dt.timedelta(days=1),
                                          dt.time(), MSK).timestamp()
            previous = max(entered, verified.get(day, now))
        if verified.get(day, 0) > previous:
            sent.pop(k, None)
        since = min(now, max(previous, verified.get(day, 0)))
        day_since[day] = since
        if now - since >= DAY_STALE_SECONDS:
            active[k] = since
    sent = {k: stamp for k, stamp in sent.items() if k in active}
    # Re-evaluate the pending set on every sample. Superseded alerts from
    # the previous policy, and incidents resolved during backoff, expire silently.
    eligible = set(active) - sent.keys()
    if not stopped:
        eligible.discard('MIRROR_DOWN')

    def priority(k):
        if k == 'MIRROR_DOWN':
            return (0,)
        if k.startswith('MOVE:'):
            return (1, 0, *move_slot(k))
        if k.startswith('DAY_STALE:'):
            return (1, 1, stale_day(k))
        return (2, *double_slot(k))

    eligible = {k for k in eligible if k == 'MIRROR_DOWN' or
                (k.startswith('DAY_STALE:') and 'MIRROR_DOWN' not in active) or
                (k.startswith(('DOUBLE:', 'MOVE:')) and active[k] and 0 <= now - active[k] <= 600)}
    pending = dict.fromkeys(sorted(eligible, key=priority), '')
    batch = dict(list(pending.items())[:24])
    # Reserve room for all three stations in the shared Telegram message.
    while len(notification(unit, batch, hints).encode('utf-16-le')) > 2 * 1350:
        batch.popitem()
    state = dict(active=active, sent=sent, pending=pending, checked=now, gridAt=last_grid, daySince=day_since,
                 since={'MIRROR': progress}, ids={'MIRROR': invocation}, retry=old.get('retry', 0))
    return state, batch, notification(unit, batch, hints)


def process(path, now, samples, send):
    return deliver({MIRROR: (path, samples)}, now, send)


def fleet(directory, now, samples, send):
    return deliver({unit: (directory / name, samples.get(unit))
                    for unit, (_, name) in STATIONS.items()}, now, send, directory / 'delivery.json')


def deliver(inputs, now, send, gate=None):
    # Never acknowledge a different station or an incident outside this batch.
    jobs = []
    failed = False
    shared = load_state(gate, now) if gate else {}
    retry = shared.get('retry', 0)
    receipts = shared.get('receipts', {})
    for unit, (path, samples) in inputs.items():
        try:
            state, batch, message = prepare(path, now, samples, unit, receipts.get(unit, {}))
            retry = max(retry, state.get('retry', 0))
            if message:
                jobs.append((unit, path, state, batch, message))
            elif samples:
                save(path, state)
            else:
                failed = True
        except OSError:
            failed = True
    ready = []
    for unit, path, state, batch, message in jobs:
        if not gate:
            state['retry'] = retry if now < retry else now + 900
        try:
            save(path, state)
            ready.append((unit, path, state, batch, message))
        except OSError:
            failed = True
    if not ready:
        return 'STATE_FAILURE' if failed else 'QUIET'
    if now < retry:
        return 'BACKOFF'
    if gate:
        save(gate, {'retry': now + 900, 'receipts': receipts})
    delay, status = send('\n\n'.join(job[4] for job in ready))
    if gate:
        if status == 'ACCEPTED':
            for unit, _, _, batch, _ in ready:
                receipts[unit] = dict.fromkeys(batch, now)
        try:
            save(gate, {'retry': now + delay, 'receipts': receipts})
        except OSError:
            # The pre-send gate is still closed. Persist individual receipts too.
            failed = True
    for _, path, state, batch, _ in ready:
        if not gate:
            state['retry'] = now + delay
        if status == 'ACCEPTED':
            state['sent'].update(dict.fromkeys(batch, now))
            for k in batch:
                del state['pending'][k]
        try:
            save(path, state)
        except OSError:
            if not gate:
                raise
            failed = True
    return 'STATE_FAILURE' if failed else status
