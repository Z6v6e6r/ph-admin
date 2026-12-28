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


def samples(events=(), running=True, errors=(), observed=NOW, generation='a', review=True):
    return ((running, generation, events), (review, 'b', errors), observed)


def event(code, offset=0, day=DAY, generation='a'):
    return NOW + offset, generation, code, day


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

    def test_conflict_stop_dedupe_and_recovery(self):
        data = samples([event('CONFLICT')], False)
        self.assertEqual(self.step(0, data), 'ACCEPTED')
        self.assertIn('CONFLICT 27.12.2026', self.messages[-1])
        self.assertIn('MIRROR_DOWN', self.messages[-1])
        self.assertEqual(self.step(30, data), 'QUIET')
        self.step(60, samples([event('CURRENT', 50, '2026-12-28', 'c')], generation='c'))
        self.assertIn('CONFLICT', self.messages[-1])
        self.step(90, samples([event('CURRENT', 80, generation='c')], generation='c'))
        self.assertIn('🟢', self.messages[-1])
        self.assertEqual(self.step(120, samples([event('CURRENT', 80, generation='c')], generation='c')), 'QUIET')

    def test_verified_coverage_counts_as_reconciled(self):
        self.step(0, samples([event('CONFLICT')], False))
        self.step(30, samples([event('COVERED', 25, generation='c')], generation='c'))
        self.assertIn('🟢', self.messages[-1])
        self.assertEqual(json.loads(self.path.read_text())['active'], {})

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
        self.step(0, samples(errors=[event('READ', 0, 'PANORAMIC_SERVER', 'b')]))
        self.assertIn('PANORAMIC_SERVER', self.messages[-1])
        self.step(190, samples())
        self.assertIn('MIRROR_STALE', self.messages[-1])
        self.assertIn('REVIEW_STALE', self.messages[-1])
        self.step(220, samples([event('CURRENT', 210)], observed=NOW + 215))
        self.assertIn('🟢', self.messages[-1])
        self.step(250, samples(review=False))
        self.assertIn('REVIEW_DOWN', self.messages[-1])

    def test_transient_and_gap(self):
        data = samples([event('UNAVAILABLE', -10), event('CURRENT', -5), event('ACTIVE_GAP')])
        self.step(0, data)
        self.assertIn('ACTIVE_GAP', self.messages[-1])
        self.assertIn('UNAVAILABLE', self.messages[-1])
        self.assertEqual(self.step(30, data), 'QUIET')
        self.assertEqual(self.step(60, samples([event('ACTIVE_GAP', 55)])), 'QUIET')

    def test_restart_and_reminder(self):
        data = samples(running=False, review=False)
        self.step(0, data)
        for t in range(30, 1800, 30):
            self.assertEqual(self.step(t, data), 'QUIET')
        self.step(1800, data)
        self.assertEqual(len(self.messages), 2)

    def test_unknown_does_not_repeat_immediately(self):
        data = samples([event('UNKNOWN')], False)
        self.assertEqual(self.step(0, data, 900), 'UNKNOWN')
        for t in (30, 180, 600, 890):
            self.assertEqual(self.step(t, data), 'BACKOFF')
        self.assertEqual(len(self.messages), 1)
        self.assertEqual(self.step(901, data), 'ACCEPTED')
        self.assertIn('UNKNOWN', self.messages[-1])

    def test_monitor_failure(self):
        self.step(0, None)
        self.assertIn('CHECK', self.messages[-1])
        self.assertEqual(self.step(30, None), 'QUIET')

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
            self.assertEqual(runner.collect()[2], db.stat().st_mtime)
            use_path.assert_any_call(target + '/zavidovo-observed.sqlite')

    def test_recovery_survives_telegram_outage_between_day_checks(self):
        self.step(0, samples([event('UNKNOWN')], running=False))
        sweep = [event('CURRENT', 25, generation='c')]
        self.step(30, samples(sweep, generation='c'), 60)
        sweep.append(event('CURRENT', 50, day='2026-12-28', generation='c'))
        self.assertEqual(self.step(60, samples(sweep, generation='c')), 'BACKOFF')
        sweep.append(event('CURRENT', 75, day='2026-12-29', generation='c'))
        self.step(90, samples(sweep, generation='c'))
        self.assertEqual(json.loads(self.path.read_text())['active'], {})
        self.assertIn('🟢', self.messages[-1])
        self.assertNotIn('Результат записи неизвестен', self.messages[-1])
        self.assertIn('UNKNOWN', self.messages[-1])

    def test_bad_state(self):
        for raw in ('{', '[]', '{"pending": 1}', '{"sent":{"private": 3}}',
                    '{"pending":{"CONFLICT:private":"private"}}',
                    '{"retry":999999999999}', ' ' * 65537):
            self.path.write_text(raw)
            self.step(0, samples())
            self.assertIn('CHECK', self.messages[-1])
            self.assertNotIn('private', self.messages[-1])
        self.assertEqual(len(list(self.path.parent.glob('state.bad-*'))), 7)

    def test_cycle_and_clock(self):
        self.step(0, samples(observed=NOW + 900))
        self.assertIn('REVIEW_STALE', self.messages[-1])
        self.assertIn('CHECK', self.messages[-1])
        self.step(620, samples([event('CURRENT', 615)], observed=NOW + 618))
        self.assertIn('NO_SWEEP', self.messages[-1])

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
        self.assertEqual(self.step(0, samples()), 'QUIET')
        failure = a.parse(a.REVIEW, '{"event":"SCHEDULE_RECHECK_FAILURE","reason":"LUNDA_READ"}')
        self.assertEqual(failure, ('READ', 'LUNDA_READ'))
        data = samples(errors=[(NOW + 20, 'b', *failure)])
        self.assertEqual(self.step(30, data), 'ACCEPTED')
        self.assertEqual(self.step(60, data), 'QUIET')
        self.assertEqual(len(self.messages), 1)
        self.assertIn('LUNDA_READ', self.messages[0])

    def test_contract(self):
        self.assertEqual(a.parse(a.MIRROR, 'MIRROR {"event":"state","date":"2026-12-27","state":"CONFLICT"}'),
                         ('CONFLICT', DAY))
        self.assertEqual(a.parse(a.REVIEW, '{"event":"SCHEDULE_RECHECK_FAILURE","monitor":"simulation","reason":"SINGLE_SERVER","elapsedMs":4898}'),
                         ('READ', 'SINGLE_SERVER'))
        self.step(0, samples([event('CONFLICT')], running=False))
        self.step(30, samples([], generation='new'))
        self.assertIn('CONFLICT', self.messages[-1])
        self.assertNotIn('🟢', self.messages[-1])
        self.assertEqual(self.step(60, samples([], generation='new')), 'QUIET')

    def test_source_restart_and_failed_send(self):
        self.step(0, samples())
        self.step(30, samples([event('FEED', 25, '', 'c')], generation='c'), 60)
        self.assertEqual(self.step(60, samples([event('CURRENT', 55, generation='c')], generation='c')), 'BACKOFF')
        self.assertEqual(self.step(90, samples([event('CURRENT', 85, generation='c')], generation='c')), 'ACCEPTED')
        self.assertIn('FEED', self.messages[-1])
        self.assertIn('RESTART', self.messages[-1])


if __name__ == '__main__':
    unittest.main()
