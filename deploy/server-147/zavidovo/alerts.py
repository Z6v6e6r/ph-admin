"""One bounded read of the two Zavidovo units. No booking or payment API."""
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
MSK = dt.timezone(dt.timedelta(hours=3))
GOOD = {'CURRENT', 'COVERED', 'SYNCED', 'ACTIVE_GAP'}
STOP = {'CONFLICT', 'UNKNOWN', 'REVIEW', 'BUSY'}
LABELS = {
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
REMIND = 1800


def command(*args):
    return subprocess.check_output(args, timeout=5, stderr=subprocess.DEVNULL, text=True)


def snapshot(unit):
    fields = 'ActiveState,SubState,InvocationID'
    info = dict(line.split('=', 1) for line in command(
        '/usr/bin/systemctl', 'show', unit, '-p', fields).splitlines())
    running = info['ActiveState'] == 'active' and info['SubState'] == 'running'
    rows = command('/usr/bin/journalctl', '-u', unit, '-n', '1200', '--no-pager',
                   '-o', 'json', '--output-fields=MESSAGE,_SYSTEMD_INVOCATION_ID,_SYSTEMD_UNIT')
    events = []
    for line in rows.splitlines():
        row = json.loads(line)
        if row.get('_SYSTEMD_UNIT') != unit:
            continue
        msg = row.get('MESSAGE')
        if not isinstance(msg, str) or len(msg) > 1024:
            continue
        parsed = parse(unit, msg)
        if parsed:
            events.append((int(row['__REALTIME_TIMESTAMP']) / 1e6,
                           row.get('_SYSTEMD_INVOCATION_ID', ''), *parsed))
    return running, info.get('InvocationID', ''), events


def parse(unit, msg):
    try:
        if unit == MIRROR and msg.startswith('MIRROR {'):
            data = json.loads(msg[7:])
            if data.get('event') == 'feed-error':
                return 'FEED', ''
            if data.get('event') == 'state':
                code = data['state']
                if code not in GOOD | STOP | {'UNAVAILABLE'}:
                    return 'CHECK', ''
                return code, dt.date.fromisoformat(data['date']).isoformat()
        elif unit == REVIEW and msg.startswith('{'):
            data = json.loads(msg)
            if data.get('event') == 'SCHEDULE_RECHECK_FAILURE':
                reason = data.get('reason')
                return 'READ', reason if isinstance(reason, str) and REASON.fullmatch(reason) else ''
        elif unit == REVIEW and 'SCHEDULE_DESK_OFFLINE' in msg:
            return 'READ', 'DESK'
    except (ValueError, KeyError, TypeError, AttributeError):
        return 'CHECK', ''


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
    for role, (running, invocation, events) in [('MIRROR', mirror), ('REVIEW', review)]:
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
        for stamp, source, code, detail in events:
            if stamp > now:
                continue
            if stamp > last and code not in {'CURRENT', 'COVERED', 'SYNCED'}:
                recent[key(code, detail)] = detail
            if running and source != invocation:
                continue
            if code in GOOD:
                heartbeat = stamp
                history.pop('FEED', None)
            if code == 'SYNCED' and history.get(detail, [0, None])[1] == 'ACTIVE_GAP':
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
            if code in {'ACTIVE_GAP', 'UNAVAILABLE'} and target < dt.datetime.fromtimestamp(now, MSK).date().isoformat():
                continue
            active[key(code, detail)] = detail
    # A failed Telegram delivery advances the scan cursor, but does not erase
    # positive evidence acquired since the last acknowledged incident report.
    def reported(k):
        return min(last, previous.get('sent', {}).get(k, last))

    # After restart, require positive evidence on the affected day before closing a stop.
    for k, detail in previous.get('active', {}).items():
        if k.split(':')[0] in STOP | {'ACTIVE_GAP', 'UNAVAILABLE'} and k not in active:
            if detail >= dt.datetime.fromtimestamp(now, MSK).date().isoformat() and not any(
                mirror[0] and source == mirror[1] and day == detail and code in {'CURRENT', 'COVERED'} and reported(k) < stamp <= now
                for stamp, source, code, day in mirror[2]):
                active[k] = detail
    # A running PID alone is not proof of resumption.
    for role, healthy in [('MIRROR', any(reported('MIRROR_DOWN') < t <= now and src == mirror[1] and c in GOOD
                                          for t, src, c, _ in mirror[2])),
                          ('REVIEW', observed > reported('REVIEW_DOWN'))]:
        k = role + '_DOWN'
        if k in previous.get('active', {}) and not healthy:
            active[k] = ''
    return active, recent, ids


def key(code, detail):
    return code + ':' + detail if code in STOP | {'ACTIVE_GAP', 'UNAVAILABLE'} else code


def line(k, detail):
    code = k.split(':')[0]
    if code not in LABELS:
        return LABELS['CHECK']
    extra = ''
    if re.fullmatch(r'\d{4}-\d\d-\d\d', detail):
        extra = ' ' + dt.date.fromisoformat(detail).strftime('%d.%m.%Y')
    elif REASON.fullmatch(detail) or detail in {'MIRROR', 'REVIEW'}:
        extra = ' ' + detail
    return f'{code}{extra} · {LABELS[code]}'


def notification(now, state, active, recent):
    sent = state.get('sent', {})
    due = {k: v for k, v in active.items() if k not in sent or now - sent[k] >= REMIND}
    closed = {k: v for k, v in state.get('active', {}).items() if k in sent and k not in active}
    brief = {k: v for k, v in recent.items() if k not in active and k not in sent}
    if not (due or closed or brief):
        return ''
    recovered = closed and all(k.startswith('RESTART:') for k in brief)
    title = '🔴 Требуется проверка' if active else (
        '🟢 Сигнал снят' if recovered or not brief else '🟠 Сбой за период')
    parts = ['Завидово · Viva ↔ Лунда', title + ' · ' + dt.datetime.fromtimestamp(now, MSK).strftime('%d.%m %H:%M МСК')]
    for group, prefix in [(active, ''), (brief, 'Зафиксировано · ')]:
        for k, detail in sorted(group.items(), key=lambda p: p[0].split(':')[0] not in STOP):
            parts.append(prefix + line(k, detail))
    if closed:
        parts.append('Больше не наблюдается · ' + ', '.join(sorted({k.split(':')[0] for k in closed})))
    text = '\n'.join(parts)
    return text if len(text) <= 3400 else text[:3300] + '\nОстальные события в журнале служб.'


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
        if path.stat().st_size > 65536:
            raise ValueError()
        state = json.loads(path.read_bytes())
        if not isinstance(state, dict) or not set(state) <= {
                'sent', 'active', 'pending', 'checked', 'since', 'ids', 'retry'}:
            raise ValueError()
        for name in ('checked', 'retry'):
            if not timestamp(state.get(name, 0)):
                raise ValueError()
        for name in ('since', 'sent', 'active', 'pending', 'ids'):
            group = state.get(name, {})
            if not isinstance(group, dict) or len(group) > 160:
                raise ValueError()
            for k, v in group.items():
                if name in ('sent', 'active', 'pending'):
                    code, _, suffix = k.partition(':')
                    if code not in LABELS or k != (key(code, suffix) if code != 'RESTART'
                                                   else 'RESTART:' + suffix):
                        raise ValueError()
                    if suffix and suffix not in ('MIRROR', 'REVIEW'):
                        dt.date.fromisoformat(suffix)
                elif k not in ('MIRROR', 'REVIEW'):
                    raise ValueError()
                if name in ('since', 'sent'):
                    if not timestamp(v):
                        raise ValueError()
                elif not isinstance(v, str) or len(v) > 40:
                    raise ValueError()
                elif name != 'ids' and v and v not in ('MIRROR', 'REVIEW') and not REASON.fullmatch(v):
                    dt.date.fromisoformat(v)
        return state
    except (ValueError, TypeError, RecursionError, OverflowError):
        path.replace(path.with_suffix('.bad-' + str(time.time_ns())))
        return {'pending': {'CHECK': ''}}


def process(path, now, samples, send):
    state = load_state(path, now)
    if samples:
        active, recent, ids = assess(now, state, *samples)
        state['ids'] = {r: ids[r] for r in ('MIRROR', 'REVIEW')}
        state['since'] = {r: ids[r + '_since'] for r in ('MIRROR', 'REVIEW')}
        state['checked'] = now
    else:
        active = dict(state.get('active', {}), CHECK='')
        recent = {}
    recent.update(state.get('pending', {}))
    message = notification(now, state, active, recent)
    if message:
        # Keep a sanitized event until accepted, even when it clears during backoff.
        state['pending'] = {**recent, **active}
        if now < state.get('retry', 0):
            save(path, state)
            return 'BACKOFF'
        state['retry'] = now + 900
        save(path, state)
        delay, status = send(message)
        state['retry'] = now + delay
        if delay:
            save(path, state)
            return status
        state['sent'] = {k: now for k in active}
        state['pending'] = {}
    state['active'] = active
    save(path, state)
    return 'ACCEPTED' if message else 'QUIET'
