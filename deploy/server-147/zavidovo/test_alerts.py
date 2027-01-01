import datetime as dt
import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

import alerts as a
import alert_runner as runner
import package_alerts as package
import hashlib
import os
import types

NOW = dt.datetime(2026, 12, 27, 13, tzinfo=a.MSK).timestamp()
DAY = '2026-12-27'
NEXT = '2026-12-28'
OTHER = '2026-12-29'


def samples(events=(), running=True, errors=(), observed=NOW, generation='a', review=True):
    return ((running, generation, events), (review, 'b', errors), observed)


def event(code, offset=0, day=DAY, generation='a'):
    return NOW + offset, generation, code, day


def grid(t=0, rows=((1, 840, 900),), day=DAY, generation='a', unit=a.MIRROR):
    data = dict(date=day, conflicts=rows, customer='private')
    return NOW + t, generation, *a.parse(unit, 'MIRROR_GRID ' + json.dumps(data))


def move(t=0, generation='a', unit=a.MIRROR, **changes):
    data = dict(date=DAY, previousDate=DAY, fromCourt=2, toCourt=1, fromStart=780, fromEnd=900,
                start=780, end=900, reason='REVIEW', customer='private')
    data.update(changes)
    return NOW + t, generation, *a.parse(unit, 'MIRROR_ACTIVE_MOVE ' + json.dumps(data))


class AlertsTest(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.path = Path(temp.name) / 'state.json'
        self.messages = []

    def step(self, offset, data, delay=0):
        def send(text):
            self.messages.append(text)
            return (delay, 'UNKNOWN') if delay else (0, 'ACCEPTED')

        return a.process(self.path, NOW + offset, data, send)

    def test_move_immediate_fleet_once_until_resolved(self):
        t = 98 * 60  # A 13:00 to 15:00 game moved at 14:38.
        data = {unit: samples([move(t, unit=unit, reason='NO_WINDOW')]) for unit in a.STATIONS}
        send = lambda text: (self.messages.append(text) or (0, 'ACCEPTED'))
        self.assertEqual(a.fleet(self.path.parent, NOW+t, data, send), 'ACCEPTED')
        for label, _ in a.STATIONS.values():
            self.assertIn(label, self.messages[0])
        for label in ('Перенос в Лунду не подтверждён', 'корт №2 13:00–15:00 → 27.12 корт №1 13:00–15:00',
                      'Нет полного получаса.'):
            self.assertEqual(self.messages[0].count(label), 3)
        self.assertNotIn('private', self.messages[0])
        self.assertEqual(a.fleet(self.path.parent, NOW+t+1, data, send), 'QUIET')
        for unit in data:
            data[unit] = samples([move(t+2, 'new', unit)], generation='new')
        self.assertEqual(a.fleet(self.path.parent, NOW+t+2, data, send), 'QUIET')
        for unit in data:
            data[unit][0][2].append(move(t+3, 'new', unit, reason='RESOLVED'))
        self.assertEqual(a.fleet(self.path.parent, NOW+t+3, data, send), 'QUIET')
        for _, name in a.STATIONS.values():
            self.assertFalse(a.load_state(self.path.parent / name, NOW+t+3)['active'])
        self.assertEqual(len(self.messages), 1)
        self.assertFalse(list(self.path.parent.glob('*.bad-*')))

    def test_move_malformed_stale_and_wrong_run_are_silent(self):
        for invalid in [dict(fromCourt=True), dict(toCourt=7), dict(start=-1), dict(previousDate='private'),
                        dict(fromCourt=1), dict(reason='private'), dict(reason='CANDIDATE', remainingStart=811),
                        dict(reason='CANDIDATE', remainingStart=810, remainingEnd=930), dict(end=1441)]:
            self.assertEqual(move(**invalid)[2:], ('CHECK', ''))
        self.assertEqual(self.step(601, samples([move(600, 'old'), move(602), move(0),
                                                 move(601, start=840), move(601, end=790)])), 'QUIET')
        self.assertEqual(self.step(602, samples([move(602), move(602, reason='RESOLVED')])), 'QUIET')
        self.assertFalse(self.messages)

    def test_move_candidate_must_be_fresh_and_respect_delivery_gate(self):
        candidate = move(reason='CANDIDATE', remainingStart=810, remainingEnd=900, end=915, ageMs=29000)
        self.assertEqual(self.step(0, samples([candidate]), 2), 'UNKNOWN')
        self.assertIn('13:30–15:00', self.messages[0])
        self.assertEqual(self.step(1, samples([candidate])), 'BACKOFF')
        self.assertEqual(self.step(2, samples([candidate])), 'ACCEPTED')
        self.assertNotIn('13:30', self.messages[-1])
        self.assertIn('Сверьте обе сетки', self.messages[-1])
        self.assertEqual(self.step(70, samples([move(70, end=915, reason='OCCUPIED', ageMs=100)])), 'QUIET')

    def test_move_old_conflict_is_not_current_occupancy(self):
        stale = move(reason='OCCUPIED', ageMs=24500)
        self.assertEqual(self.step(6, samples([stale])), 'ACCEPTED')
        self.assertIn('Сверьте обе сетки', self.messages[0])
        self.assertNotIn('Остаток занят', self.messages[0])

    def test_move_expiry_and_resolution_during_backoff(self):
        self.assertEqual(self.step(0, samples([move(end=781)]), 90), 'UNKNOWN')
        self.assertEqual(self.step(60, samples([move(end=781)])), 'QUIET')
        self.assertEqual(self.step(70, samples([move(70)])), 'BACKOFF')
        self.assertEqual(self.step(90, samples([move(70), move(85, reason='RESOLVED')])), 'QUIET')
        self.assertEqual(len(self.messages), 1)

    def test_move_bounded_fleet_with_overflow(self):
        data = {unit: samples([move(unit=unit, fromStart=700+i) for i in range(25)]) for unit in a.STATIONS}
        for t in range(6):
            if a.fleet(self.path.parent, NOW+t, data,
                       lambda text: (self.messages.append(text) or (0, 'ACCEPTED'))) == 'QUIET':
                break
            self.assertLessEqual(len(self.messages[-1].encode('utf-16-le')), 2*4096)
        self.assertEqual(sum(m.count('Перенос в Лунду') for m in self.messages), 75)
        self.assertFalse(list(self.path.parent.glob('*.bad-*')))

    def test_journal_wakeup_and_polling_fallback(self):
        with patch.object(runner, 'alerts', a, create=True), patch.object(runner.subprocess, 'Popen') as popen, \
                patch.object(runner.select, 'select', return_value=([1], [], [])), patch.object(runner.time, 'sleep') as sleep:
            runner.wait_for_move(NOW, 30)
            cmd = popen.call_args[0][0]
            self.assertIn('^MIRROR_ACTIVE_MOVE ', cmd)
            self.assertTrue(set(a.STATIONS).issubset(cmd))
            reader = popen.return_value.__enter__.return_value
            reader.stdout.read.assert_called_once_with(1)
            reader.kill.assert_called_once()
            sleep.assert_not_called()
            popen.side_effect = OSError()
            runner.wait_for_move(NOW, 30)
            self.assertTrue(0 < sleep.call_args[0][0] <= 30)

    def test_day_deadline_is_per_date_and_only_full_results_reset_it(self):
        self.assertEqual(self.step(0, samples([event('CURRENT'), event('COVERED', 0, NEXT)])), 'QUIET')
        for t in (30, 600, 899, 900, 930):
            data = [event('CURRENT', t, OTHER), event('CURRENT', t, NEXT), grid(t, []),
                    event('WAIT_DAY', t), event('UNAVAILABLE', t), event('SYNCED', t),
                    event('CURRENT', t, generation='obsolete'), event('CURRENT', t + 60)]
            self.assertEqual(self.step(t, samples(data)), 'ACCEPTED' if t == 900 else 'QUIET')
        self.assertIn('27.12.2026', self.messages[0])
        self.assertIn('15 мин', self.messages[0])
        self.assertNotIn('28.12.2026', self.messages[0])
        self.assertNotIn('остановилась', self.messages[0])
        self.assertEqual(self.step(950, samples([event('COVERED', 945), event('CURRENT', 945, NEXT)])), 'QUIET')
        self.assertEqual(self.step(1845, samples([event('CURRENT', 1844, NEXT)])), 'ACCEPTED')
        self.assertEqual(len(self.messages), 2)

    def test_first_poll_uses_recent_verified_history(self):
        data = [event('COVERED', -900, NEXT), event('CURRENT'), event('CURRENT', -920, NEXT)]
        self.assertEqual(self.step(0, samples(data)), 'ACCEPTED')
        self.assertIn('28.12.2026', self.messages[0])
        self.assertNotIn('27.12.2026', self.messages[0])
        self.assertEqual(self.step(30, samples(data)), 'QUIET')

    def test_day_missing_restart_rotation_and_midnight(self):
        t = 11 * 3600 - 910
        self.assertEqual(self.step(t, samples([event('CURRENT', t)])), 'QUIET')
        rotated = lambda n: samples([event('CURRENT', n, OTHER, 'new')], generation='new')
        self.assertEqual(self.step(t+890, rotated(t+890)), 'QUIET')
        self.assertEqual(self.step(t+900, rotated(t+900)), 'ACCEPTED')
        self.assertIn('27.12.2026', self.messages[0])
        self.assertIn('28.12.2026', self.messages[0])
        self.assertEqual(self.step(t+920, rotated(t+920)), 'QUIET')
        state = a.load_state(self.path, NOW+t+920)
        self.assertEqual(set(state['daySince']), {NEXT, OTHER})
        self.assertEqual(set(state['sent']), {'DAY_STALE:' + NEXT})
        self.assertEqual(self.step(t+1820, samples([event('CURRENT', t+1820, NEXT, 'new')],
                                                  generation='new')), 'ACCEPTED')
        self.assertIn('29.12.2026', self.messages[-1])
        self.assertNotIn('28.12.2026', self.messages[-1])

    def test_stale_recovery_during_backoff_and_station_down(self):
        self.step(0, samples([event('CURRENT')]))
        self.assertEqual(self.step(900, samples([event('CURRENT', 900, NEXT)]), 900), 'UNKNOWN')
        self.assertEqual(self.step(930, samples([event('UNAVAILABLE', 925)])), 'BACKOFF')
        self.assertEqual(self.step(960, samples([event('CURRENT', 950)])), 'QUIET')
        self.assertEqual(self.step(1800, samples([event('CURRENT', 1790, NEXT)])), 'QUIET')
        self.assertEqual(self.step(1850, samples(running=False)), 'ACCEPTED')
        self.assertIn('остановилась', self.messages[-1])
        self.assertNotIn('сверки', self.messages[-1])
        self.assertEqual(len(self.messages), 2)

    def test_stale_receipt_survives_disk_error_and_bounded_fleet(self):
        def step(t, send):
            return a.fleet(self.path.parent, NOW+t, {unit: samples([event('CURRENT', t, OTHER)])
                                                   for unit in a.STATIONS}, send)
        self.assertEqual(step(0, None), 'QUIET')
        original = a.save

        def fail_receipt(path, state):
            if path.name == 'piter.json' and state.get('sent'):
                raise OSError()
            original(path, state)

        with patch.object(a, 'save', side_effect=fail_receipt):
            self.assertEqual(step(900, lambda text: (self.messages.append(text) or (0, 'ACCEPTED'))), 'STATE_FAILURE')
        self.assertEqual(self.messages[0].count('нет полной сверки'), 6)
        self.assertEqual(step(930, None), 'QUIET')
        self.assertFalse(list(self.path.parent.glob('*.bad-*')))
        self.assertEqual(len(self.messages), 1)

    def test_brief_station_outage_preserves_day_deadline(self):
        self.assertEqual(self.step(0, samples([event('CURRENT'), event('CURRENT', 0, NEXT)])), 'QUIET')
        self.assertEqual(self.step(870, samples(running=False)), 'ACCEPTED')
        self.assertIn('остановилась', self.messages[-1])
        self.assertEqual(self.step(900, samples([event('CURRENT', 899, NEXT, 'new')], generation='new')), 'ACCEPTED')
        self.assertIn('27.12.2026', self.messages[-1])
        self.assertNotIn('28.12.2026', self.messages[-1])
        self.assertEqual(self.step(930, samples([event('CURRENT', 929, NEXT, 'new')], generation='new')), 'QUIET')

    def test_day_state_rejects_bad_keys_and_dates(self):
        for value in ({'daySince': {DAY: 'bad'}}, {'daySince': {'hidden': NOW}},
                      {'sent': {'DAY_STALE:bad': NOW}},
                      {'receipts': {a.PITER: {'DAY_STALE:bad': NOW}}}):
            self.path.write_text(json.dumps(value))
            self.assertEqual(self.step(0, samples()), 'QUIET')
        self.assertEqual(len(list(self.path.parent.glob('*.bad-*'))), 4)

    def test_fixed_unit_tags_and_grace(self):
        for unit, name in [(a.PITER, 'PITER'), (a.LYUBERTSY, 'LYUBERTSY')]:
            day = name + '_MIRROR ' + json.dumps(dict(state='STARTED_UNLINKED', date=DAY, contact='private'))
            self.assertEqual(a.parse(unit, day), ('STARTED_UNLINKED', DAY))
            self.assertIsNone(a.parse(a.MIRROR, day))
            for reason, kind in [('HTTP_401', 'FEED'), ('CURSOR', 'FEED'), ('HTTP_503', 'WAIT_FEED')]:
                msg = name + '_FEED ' + json.dumps(dict(reason=reason, stopped=False))
                self.assertEqual(a.parse(unit, msg), (kind, ''))
            self.assertEqual(a.parse(unit, 'MIRROR_HELD {"count":1}'), ('HELD', '1'))
            self.assertEqual(a.parse(unit, 'MIRROR_HELD {"count":false}'), ('CHECK', ''))
            self.assertIsNone(a.parse(a.REVIEW, day))

    def test_fleet_one_delivery_separate_recovery(self):
        def step(t, p, l, delay=0):
            def send(message):
                self.messages.append(message)
                return (delay, 'RATE_LIMIT') if delay else (0, 'ACCEPTED')

            return a.fleet(self.path.parent, NOW + t, {
                a.MIRROR: samples([event('UNAVAILABLE', t)], observed=NOW+t),
                a.PITER: samples(p),
                a.LYUBERTSY: samples(running=l)}, send)
        p = [grid(rows=[[10, 850, 915]], unit=a.PITER)]
        self.assertEqual(step(0, p, False, 60), 'RATE_LIMIT')
        self.assertEqual(step(30, p, False), 'BACKOFF')
        self.assertEqual(step(60, p, False), 'ACCEPTED')
        self.assertEqual(len(self.messages), 2)
        for label in ('Питер', 'Люберцы', 'корт №10', '14:10–15:15', 'остановилась', '27.12.2026'):
            self.assertIn(label, self.messages[-1])
        for quiet in ('Завидово', 'UNAVAILABLE', 'CHECK', 'private'):
            self.assertNotIn(quiet, self.messages[-1])
        self.assertEqual(step(90, p, False), 'QUIET')
        p.append(grid(100, []))
        self.assertEqual(step(120, p, True), 'QUIET')
        p.append(grid(130, [[10, 850, 915]], unit=a.PITER))
        self.assertEqual(step(150, p, True), 'ACCEPTED')
        self.assertIn('Питер', self.messages[-1])
        self.assertNotIn('Люберцы', self.messages[-1])

    def test_unconfirmed_after_restart_requires_fresh_evidence(self):
        self.assertEqual(self.step(0, samples([grid()]), 60), 'UNKNOWN')
        for t in (30, 60, 90):
            data = samples([grid(), event('CURRENT', t, generation='new')], generation='new')
            self.assertEqual(self.step(t, data), 'QUIET')
        self.assertEqual(self.step(120, samples([grid(110, generation='new')], generation='new')), 'ACCEPTED')
        self.assertEqual(self.step(150, samples([grid(140, generation='new')], generation='new')), 'QUIET')

    def test_one_state_write_failure_and_shared_retry(self):
        original = a.save

        def write(path, data):
            if path.name == 'piter.json':
                raise OSError('private')
            original(path, data)
        data = {a.PITER: samples(running=False), a.MIRROR: samples(), a.LYUBERTSY: samples([grid()])}
        with patch.object(a, 'save', side_effect=write):
            self.assertEqual(a.fleet(self.path.parent, NOW, data,
                lambda text: (self.messages.append(text) or (90, 'RATE_LIMIT'))), 'STATE_FAILURE')
        self.assertIn('Люберцы', self.messages[0])
        self.assertNotIn('Питер', self.messages[0])
        self.assertNotIn('private', self.messages[0])
        self.assertEqual(a.fleet(self.path.parent, NOW + 30, data, None), 'BACKOFF')

    def test_independent_file_alerts(self):
        data = {unit: samples() for unit in a.STATIONS}
        with patch.object(a, 'save', side_effect=OSError()):
            self.assertEqual(a.fleet(self.path.parent, NOW, data, None), 'STATE_FAILURE')
        self.assertFalse(self.messages)

    def test_fresh_mirror_status_for_release(self):
        with patch.object(runner, 'alerts', a, create=True):
            self.assertFalse(runner.fresh_status(samples(), NOW))
            self.assertFalse(runner.fresh_status(samples([event('CURRENT', -181)]), NOW))
            self.assertFalse(runner.fresh_status(samples([event('CURRENT', generation='other')]), NOW))
            self.assertTrue(runner.fresh_status(samples([event('CURRENT')]), NOW))

    def test_long_fleet_message_preserves_stations_and_defers_overflow(self):
        rows = [[1, 840+i, 900+i] for i in range(52)]
        data = {unit: samples([grid(rows=rows)]) for unit in a.STATIONS}
        for t in (0, 30, 60):
            self.assertEqual(a.fleet(self.path.parent, NOW+t, data,
                lambda text: (self.messages.append(text) or (0, 'ACCEPTED'))), 'ACCEPTED')
            self.assertLess(len(self.messages[-1]), 4096)
            for name, _ in a.STATIONS.values():
                self.assertIn(name, self.messages[-1])
        self.assertEqual(sum(m.count('корт №') for m in self.messages), 52*3)
        self.assertEqual(a.fleet(self.path.parent, NOW+90, data, None), 'QUIET')

    def test_new_overlap_while_another_remains_and_silent_recovery(self):
        data = [grid()]
        self.assertEqual(self.step(0, samples(data)), 'ACCEPTED')
        data.extend([event('CONFLICT', 10), event('UNAVAILABLE', 15), event('COVERED', 19, '2026-12-28')])
        self.assertEqual(self.step(30, samples(data)), 'QUIET')
        data.append(grid(40, [[1, 840, 900], [2, 1380, 1440]]))
        self.assertEqual(self.step(60, samples(data)), 'ACCEPTED')
        self.assertNotIn('корт №1', self.messages[-1])
        self.assertIn('корт №2 · 23:00–24:00', self.messages[-1])
        data.append(grid(70, []))
        self.assertEqual(self.step(90, samples(data)), 'QUIET')
        self.assertEqual(json.loads(self.path.read_text())['active'], {})
        data.append(grid(95))
        self.assertEqual(self.step(120, samples(data)), 'ACCEPTED')

    def test_grid_bounds_and_redaction(self):
        for unit, court in a.COURTS.items():
            for rows in (None, {}, [[court+1, 0, 60]], [[True, 1, 60]], [[1, 5, 5]],
                         [[1, -1, 8]], [[1, 20, 1441]], [[1, 20, 'private']], [[1, 20, 40]]*1001):
                self.assertEqual(grid(rows=rows, unit=unit)[2:], ('CHECK', ''))
        self.assertIsNone(a.parse(a.REVIEW, 'MIRROR_GRID {"conflicts":[]}'))
        self.assertEqual(self.step(0, samples([grid(rows=[[1,720,780]]),
            grid(day='2027-01-10'), grid(generation='other'), grid(60)])), 'QUIET')
        self.assertEqual(self.step(60, samples([grid(55)])), 'ACCEPTED')
        self.assertNotIn('private', self.messages[0])

    def test_restart_after_legacy_pending(self):
        self.path.write_text(json.dumps({'active': {'CONFLICT:'+DAY: DAY, 'HELD': '2'},
            'unconfirmed': {'READ': 'SINGLE_SERVER'}, 'pending': {'CHECK': '', 'FEED': ''},
            'sent': {'CONFLICT:'+DAY: NOW}, 'retry': NOW+50}))
        self.assertEqual(self.step(0, samples([event('CONFLICT')])), 'QUIET')
        self.assertEqual(self.step(30, samples([grid(15)])), 'BACKOFF')
        self.assertEqual(self.step(60, samples([grid(15)])), 'ACCEPTED')
        self.assertNotIn('CHECK', self.messages[0])
        self.assertNotIn('CONFLICT', self.messages[0])
        self.assertIn('Двойная бронь', self.messages[0])
        self.assertFalse(list(self.path.parent.glob('*.bad-*')))

    def test_all_states_and_redaction(self):
        for state in a.STOP | a.GOOD | {'UNAVAILABLE'}:
            msg = 'MIRROR ' + json.dumps(dict(event='state', date=DAY, state=state, customer='private'))
            self.assertEqual(a.parse(a.MIRROR, msg), (state, DAY))
        self.assertEqual(a.parse(a.MIRROR, 'MIRROR {"event":"feed-error","willStop":true}'), ('FEED', ''))
        self.assertEqual(a.parse(a.REVIEW, '{"event":"SCHEDULE_RECHECK_FAILURE","reason":"private"}'), ('READ', ''))
        self.assertEqual(a.parse(a.MIRROR, 'MIRROR {"event":"state","date":"private","state":"CONFLICT"}'), ('CHECK', ''))
        self.assertIsNone(a.parse(a.REVIEW, 'secret'))
        self.assertNotIn('private', a.line('READ', 'private'))

    def test_review_failures_and_silence(self):
        data = samples(errors=[event('READ', 0, 'PANORAMIC_SERVER', 'b')], review=False)
        self.assertIn('REVIEW_DOWN', a.assess(NOW, {}, *data)[0])
        self.assertEqual(self.step(0, data), 'QUIET')
        self.assertEqual(self.step(180, samples([event('UNAVAILABLE', 175)])), 'QUIET')
        self.assertEqual(self.step(181, samples([event('UNAVAILABLE', 180)])), 'ACCEPTED')
        self.assertIn('остановилась', self.messages[-1])
        self.assertEqual(self.step(220, samples([event('CURRENT', 210)])), 'QUIET')
        self.assertEqual(self.step(250, samples(review=False)), 'QUIET')
        self.assertEqual(self.step(280, samples(running=False)), 'ACCEPTED')

    def test_transient_and_gap(self):
        codes = sorted(a.STOP | a.DAY_ERRORS | {'FEED', 'HELD', 'CHECK', 'WAIT_DAY', 'WAIT_FEED'})
        for t in (0, 40, 130, 300, 2400):
            events = [event('CURRENT', t, NEXT), event('CURRENT', t)]
            events += [event(code, t) for code in codes] + [grid(t, [])]
            self.assertEqual(self.step(t, samples(events, review=False)), 'QUIET')
        self.assertFalse(self.messages)

    def test_restart_and_no_reminder(self):
        data = samples(running=False, review=False)
        self.assertEqual(self.step(0, data), 'ACCEPTED')
        for t in range(30, 3600, 30):
            self.assertEqual(self.step(t, data), 'QUIET')
        self.assertEqual(self.step(3600, samples(generation='new')), 'QUIET')
        self.assertEqual(self.step(3630, samples([grid(3620, [], generation='new')], generation='new')), 'QUIET')
        self.assertEqual(len(self.messages), 1)
        self.assertEqual(self.step(3660, data), 'ACCEPTED')

    def test_unknown_does_not_repeat_immediately(self):
        data = samples([event('UNKNOWN')], False)
        self.assertEqual(self.step(0, data, 900), 'UNKNOWN')
        for t in (30, 180, 600, 890):
            self.assertEqual(self.step(t, data), 'BACKOFF')
        self.assertEqual(len(self.messages), 1)
        self.assertEqual(self.step(901, data), 'ACCEPTED')
        self.assertNotIn('UNKNOWN', self.messages[-1])

    def test_monitor_failure(self):
        self.assertEqual(self.step(0, None), 'STATE_FAILURE')
        self.assertFalse(self.messages)
        with patch.object(a, 'command', return_value='ActiveState=failed\nSubState=failed\nInvocationID=') as call:
            self.assertFalse(a.snapshot(a.PITER)[0])
            self.assertEqual(call.call_count, 1)
        with patch.object(a, 'command', return_value='ActiveState=activating\nSubState=start\nInvocationID='):
            self.assertEqual(self.step(1, (a.snapshot(a.PITER), None, 0)), 'QUIET')

    def test_telegram_receipt(self):
        with patch.object(a.http.client, 'HTTPSConnection') as factory:
            response = factory.return_value.getresponse.return_value
            response.status = 200
            response.read.return_value = b'{"ok":true,"result":{"message_id":1,"chat":{"type":"private","id":-11111}}}'
            self.assertEqual(a.telegram('test', '-11111', 'test'), (0, 'ACCEPTED'))
            self.assertEqual(a.telegram('test', '-22222', 'test'), (900, 'UNKNOWN'))
            response.status = 429
            response.read.return_value = b'{"parameters":{"retry_after":340}}'
            self.assertEqual(a.telegram('test', '-11111', 'test'), (340, 'RATE_LIMIT'))
            response.read.side_effect = TimeoutError('secret')
            self.assertEqual(a.telegram('test', '-11111', 'test'), (900, 'UNKNOWN'))


    def test_review_mount(self):
        target = '/run/phab-zavidovo-observed'
        unit = (Path(__file__).parent / 'phab-zavidovo-alerts.service').read_text()
        self.assertIn('BindReadOnlyPaths=-/var/lib/private/phab-schedule-review:' + target, unit)
        db = self.path.parent / 'zavidovo-observed.sqlite'
        db.touch()
        with patch.object(runner, 'Path', return_value=db) as use_path, patch.object(
                runner, 'alerts', a, create=True), patch.object(a, 'snapshot', return_value=(True, 'x', [])):
            self.assertEqual(runner.collect(a.MIRROR)[2], db.stat().st_mtime)
            use_path.assert_any_call(target + '/zavidovo-observed.sqlite')

    def test_recovery_survives_telegram_outage_between_day_checks(self):
        self.assertEqual(self.step(0, samples([grid()]), 60), 'UNKNOWN')
        self.assertEqual(self.step(30, samples([grid(25, [])])), 'QUIET')
        self.assertEqual(self.step(60, samples([event('CURRENT', 55)])), 'QUIET')
        self.assertEqual(self.step(90, samples([grid(75)])), 'ACCEPTED')
        self.assertEqual(len(self.messages), 2)

    def test_bad_state(self):
        bad = ('{', '[]', '{"pending": 1}', '{"sent":{"private": 3}}',
               '{"pending":{"CONFLICT:private":"private"}}', '{"active":{"DOUBLE:bad":"private"}}',
               '{"retry":999999999999}', ' ' * 2621441)
        for raw in bad:
            self.path.write_text(raw)
            self.assertEqual(self.step(0, samples()), 'QUIET')
        self.assertFalse(self.messages)
        self.assertEqual(len(list(self.path.parent.glob('state.bad-*'))), len(bad))

    def test_cycle_and_clock(self):
        data = samples(observed=NOW + 900)
        self.assertIn('REVIEW_STALE', a.assess(NOW, {}, *data)[0])
        self.assertEqual(self.step(0, data), 'QUIET')
        data = samples([event('CURRENT', 615)], observed=NOW + 618)
        self.assertIn('NO_SWEEP', a.assess(NOW+620, {'ids':{'MIRROR':'a'},'since':{'MIRROR':NOW}}, *data)[0])
        self.assertEqual(self.step(620, data), 'QUIET')

    def test_reject_unsafe_privileges(self):
        ok = 'CapEff: 00000000\nCapPrm: 00000000\nNoNewPrivs: 1\n'
        self.assertTrue(runner.restricted(ok))
        for bad in (ok.replace('00000000', '00000001'), ok.replace('1', '0'), ''):
            self.assertFalse(runner.restricted(bad))

    def test_package_identity(self):
        base = self.path.parent / 'pkg'
        with patch('builtins.print'):
            package.build(base)
        module = base / 'alerts.py'
        digest = hashlib.sha256(module.read_bytes()).hexdigest()
        self.assertIn(digest, (base / 'alert_runner.py').read_text())
        def local_stat(path):
            st = os.lstat(path)
            return types.SimpleNamespace(st_mode=st.st_mode, st_uid=0)
        with patch.object(Path, 'lstat', local_stat):
            self.assertEqual(runner.module('alerts', base, digest).STOP, a.STOP)
            with self.assertRaises(RuntimeError):
                runner.module('alerts', base, 'invalid')
            base.chmod(0o777)
            with self.assertRaises(RuntimeError):
                runner.module('alerts', base, digest)
            base.chmod(0o700)
            module.rename(base / 'renamed')
            module.symlink_to('renamed')
            with self.assertRaises(RuntimeError):
                runner.module('alerts', base, digest)

    def test_limit_and_network(self):
        with patch.object(a.http.client, 'HTTPSConnection') as factory:
            response = factory.return_value.getresponse.return_value
            response.status = 429
            for value, expected in [(999999999, 3600), (-1, 60), ('bad', 60)]:
                response.read.return_value = json.dumps({'parameters': {'retry_after': value}}).encode()
                self.assertEqual(a.telegram('test', '-11111', 'test'), (expected, 'RATE_LIMIT'))
            factory.reset_mock()
            factory.return_value.connect.side_effect = TimeoutError()
            self.assertEqual(a.telegram('test', '-11111', 'test'), (60, 'OFFLINE'))
            factory.return_value.request.assert_not_called()

    def test_failure_after_acceptance(self):
        real_save = a.save
        def fail_receipt(path, state):
            if state.get('sent'):
                raise OSError()
            real_save(path, state)
        with patch.object(a, 'save', fail_receipt), self.assertRaises(OSError):
            self.step(0, samples(running=False))
        self.assertEqual(self.step(30, samples(running=False)), 'BACKOFF')
        self.assertEqual(len(self.messages), 1)

    def test_daily_read_retry_is_diagnostic_only(self):
        for outcome in ('RETRY', 'RECOVERED', 'FAILED'):
            msg = json.dumps(dict(event='SCHEDULE_LUNDA_DAY', monitor='simulation', date=DAY,
                                  phase='DETAIL', reason='HTTP_503', attempt=2, outcome=outcome))
            self.assertIsNone(a.parse(a.REVIEW, msg))
        failure = a.parse(a.REVIEW, '{"event":"SCHEDULE_RECHECK_FAILURE","reason":"LUNDA_READ"}')
        self.assertEqual(failure, ('READ', 'LUNDA_READ'))
        data = samples(errors=[(NOW + 20, 'b', *failure)])
        self.assertEqual(self.step(30, data), 'QUIET')
        self.assertEqual(self.step(60, data), 'QUIET')
        self.assertIn('READ', a.assess(NOW+30, {}, *data)[0])

    def test_isolated_reads_across_checkpoints_and_between_polls(self):
        for state, data, parsed in [
                (a.MIRROR, dict(event='feed-error', willStop=False), ('WAIT_FEED', '')),
                (a.MIRROR, dict(event='state', date=DAY, state='UNAVAILABLE'), ('WAIT_DAY', DAY)),
                (a.REVIEW, dict(event='SCHEDULE_RECHECK_FAILURE', monitor='simulation',
                                reason='LUNDA_READ', date=DAY), ('WAIT_READ', DAY)),
                (a.REVIEW, dict(event='SCHEDULE_RECHECK_FAILURE', monitor='simulation',
                                reason='LUNDA_CHANGES'), ('WAIT_READ', ''))]:
            msg = ('MIRROR ' if state == a.MIRROR else '') + json.dumps(dict(data, transient=True))
            self.assertEqual(a.parse(state, msg), parsed)
        self.assertEqual(a.parse(a.MIRROR, 'MIRROR {"event":"feed-error","willStop":true,"transient":true}'),
                         ('FEED', ''))
        m = [event('WAIT_FEED', 0, ''), event('WAIT_DAY')]
        r = [event('WAIT_READ', 1, DAY, 'b'), event('WAIT_READ', 1, '', 'b')]
        self.assertEqual(self.step(10, samples(m, errors=r)), 'QUIET')
        m.append(event('CURRENT', 85))
        r.extend([event('READ_OK', 80, DAY, 'b'), event('READ_OK', 88, '', 'b')])
        self.assertEqual(self.step(100, samples(m, errors=r)), 'QUIET')
        m.extend([event('WAIT_FEED', 101, ''), event('COVERED', 110)])
        self.assertEqual(self.step(130, samples(m, errors=r, observed=NOW+125)), 'QUIET')
        self.assertFalse(self.messages)

    def test_wait_for_matching_day_and_real_recovery(self):
        r = [event('WAIT_READ', 0, DAY, 'b'), event('READ_OK', 10, '2026-12-28', 'b')]
        m = [event('WAIT_DAY'), event('CURRENT', 20, '2026-12-28')]
        self.assertEqual(self.step(119, samples(m, errors=r, observed=NOW+115)), 'QUIET')
        self.assertEqual(self.step(120, samples(m, errors=r, observed=NOW+118)), 'QUIET')
        self.assertEqual(a.assess(NOW+120, {}, *samples(m, errors=r))[0],
                         {'READ': 'LUNDA_READ', 'UNAVAILABLE:'+DAY: DAY})
        r.append(event('READ_OK', 121, DAY, 'b'))
        m.append(event('CURRENT', 125))
        self.assertFalse(a.assess(NOW+140, {}, *samples(m, errors=r))[0])
        self.assertEqual(self.step(140, samples(m, errors=r, observed=NOW+138)), 'QUIET')

    def test_second_failure_promotes_only_locally(self):
        r = [event('WAIT_READ', 0, DAY, 'b'), event('WAIT_READ', 12, DAY, 'b')]
        self.assertEqual(self.step(15, samples(errors=r)), 'QUIET')
        self.assertIn('READ', a.assess(NOW+15, {}, *samples(errors=r))[0])
        r.append(event('READ', 20, 'REGISTRY', 'b'))
        self.assertEqual(self.step(30, samples(errors=r)), 'QUIET')
        self.assertEqual(a.assess(NOW+30, {}, *samples(errors=r))[0]['READ'], 'REGISTRY')

    def test_no_silencing_stop(self):
        m = [event('WAIT_FEED', 0, ''), event('WAIT_FEED', 10, ''), event('CURRENT', 12)]
        self.assertEqual(self.step(15, samples(m)), 'QUIET')
        m.extend([event('WAIT_DAY', 17), event('UNKNOWN', 19)])
        self.assertEqual(self.step(20, samples(m, False)), 'ACCEPTED')
        self.assertEqual(self.messages, ['Завидово · Viva ↔ Лунда\n🔴 Синхронизация станции остановилась.'])

    def test_midnight_and_restart(self):
        end = NOW + 11*3600
        m = [(end-50, 'a', 'WAIT_DAY', DAY), (end-20, 'old', 'WAIT_FEED', '')]
        r = [(end-50, 'b', 'WAIT_READ', DAY)]
        active, recent, _ = a.assess(end+90, {'checked':end+50}, *samples(m, errors=r, observed=end+85))
        self.assertFalse(active or recent)
        r.insert(0, (end-200, 'b', 'WAIT_READ', DAY))
        active, recent, _ = a.assess(end+20, {'checked':end-100}, *samples(m, errors=r, observed=end+15))
        self.assertFalse(active)
        self.assertEqual(recent, {'READ':'LUNDA_READ'})

    def test_rotation_during_restart_requires_fresh_read(self):
        self.step(0, samples([grid()]))
        self.assertEqual(self.step(30, samples([], generation='new')), 'QUIET')
        self.assertEqual(self.step(60, samples([grid(50, generation='new')], generation='new')), 'QUIET')
        self.assertEqual(len(self.messages), 1)

    def test_contract(self):
        self.assertEqual(a.parse(a.MIRROR, 'MIRROR {"event":"state","date":"2026-12-27","state":"CONFLICT"}'),
                         ('CONFLICT', DAY))
        self.assertEqual(a.parse(a.REVIEW, '{"event":"SCHEDULE_RECHECK_FAILURE","monitor":"simulation","reason":"SINGLE_SERVER","elapsedMs":4898}'),
                         ('READ', 'SINGLE_SERVER'))
        self.assertEqual(self.step(0, samples([event('CONFLICT')])), 'QUIET')
        self.assertEqual(self.step(30, samples([], generation='new')), 'QUIET')
        self.assertEqual(self.step(60, samples([], generation='new')), 'QUIET')

    def test_old_start_time_not_failure_on_upgrade_or_restart_loop(self):
        self.path.write_text(json.dumps({'ids': {'MIRROR': 'old'}, 'since': {'MIRROR': NOW-86400},
                                         'checked': NOW-30, 'sent': {}, 'active': {}}))
        self.assertEqual(self.step(0, samples(generation='new')), 'QUIET')
        self.assertEqual(self.step(30, samples([event('CURRENT', 25, generation='new')], generation='new')), 'QUIET')
        for t in (60, 120, 180):
            self.assertEqual(self.step(t, samples(generation=str(t))), 'QUIET')
        self.assertEqual(self.step(210, samples(generation='again')), 'ACCEPTED')
        self.assertIn('остановилась', self.messages[-1])

    def test_stale_pending_waits_for_matching_grid(self):
        day = '2026-12-28'
        self.assertEqual(self.step(0, samples([grid(day=day)]), 900), 'UNKNOWN')
        self.assertEqual(self.step(900, samples([event('CURRENT', 840), event('CURRENT', 850, day),
                                           grid(890, []), event('UNAVAILABLE', 895, day)])), 'QUIET')
        self.assertEqual(self.step(930, samples([grid(925, day=day)])), 'ACCEPTED')
        self.assertIn('28.12.2026', self.messages[-1])

    def test_shared_receipt_survives_station_disk_error(self):
        saved = a.save
        def fail_receipt(path, state):
            if path.name == 'piter.json' and state.get('sent'):
                raise OSError()
            saved(path, state)

        def step(t, healthy):
            good = [event('CURRENT', t), event('CURRENT', t, NEXT)]
            data = {a.PITER: samples(good + [grid(t, day=NEXT)]), a.MIRROR: samples(good + [grid(t, [])]),
                    a.LYUBERTSY: samples(running=healthy)}
            return a.fleet(self.path.parent, NOW+t, data, lambda text: (self.messages.append(text) or (0, 'ACCEPTED')))
        with patch.object(a, 'save', side_effect=fail_receipt):
            self.assertEqual(step(0, True), 'STATE_FAILURE')
        self.assertEqual(step(30, False), 'ACCEPTED')
        self.assertIn('Люберцы', self.messages[1])
        self.assertNotIn('Питер', self.messages[1])
        self.assertEqual(step(901, False), 'QUIET')
        self.assertEqual(len(self.messages), 2)

    def test_full_journal_grid(self):
        rows = [[10, i, i+30] for i in range(400)]
        msg = 'MIRROR_GRID ' + json.dumps(dict(date=DAY, conflicts=rows))
        self.assertGreater(len(msg), 4096)
        row = dict(_SYSTEMD_UNIT=a.PITER, _SYSTEMD_INVOCATION_ID='a',
                   __REALTIME_TIMESTAMP=int(NOW * 1000000), MESSAGE=msg)
        with patch.object(a, 'command', side_effect=[
                'ActiveState=active\nSubState=running\nInvocationID=a', json.dumps(row)]) as call:
            self.assertEqual(a.snapshot(a.PITER)[2], [(NOW, 'a', 'GRID', (DAY, rows))])
            self.assertIn('--all', call.call_args.args)

    def test_grid_more_than_two_hundred_overlaps(self):
        rows = [[1, i, i+30] for i in range(201)]
        sample = samples([grid(rows=rows, day='2026-12-28')])
        for t in range(0, 270, 30):
            self.assertEqual(self.step(t, sample), 'ACCEPTED')
        self.assertEqual(self.step(270, sample), 'QUIET')
        self.assertEqual(sum(m.count('корт №1') for m in self.messages), 201)
        self.assertIn('03:20–03:50', self.messages[-1])

    def test_event_between_log_read_and_state_save(self):
        self.assertEqual(self.step(5, samples([grid(1, [])])), 'QUIET')
        self.assertEqual(self.step(35, samples([grid(3)])), 'ACCEPTED')
        self.assertEqual(self.step(65, samples([grid(3)])), 'QUIET')


if __name__ == '__main__':
    unittest.main()
