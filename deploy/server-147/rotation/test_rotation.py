"""Synthetic release trees only. No host paths or services are modified."""
import contextlib
import hashlib
import json
import os
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

import rotate as r


def dump(p, data):
    p.write_text(json.dumps(data))


class Rotation(unittest.TestCase):
    def setUp(self):
        stack = contextlib.ExitStack()
        self.addCleanup(stack.close)
        self.root = Path(stack.enter_context(tempfile.TemporaryDirectory())).resolve()
        for name in ['LK', 'CUP', 'NR', 'BACKUPS', 'STATE', 'HANDOFF', 'ECP']:
            d = self.root / name
            d.mkdir(mode=0o700)
            stack.enter_context(patch.object(r, name, d))
        stack.enter_context(patch.object(r, 'OWNER', os.getuid()))
        if not hasattr(os, "listxattr"):
            stack.enter_context(patch.object(os, "listxattr", create=True, return_value=[]))
        stack.enter_context(patch.object(r, 'WEB', self.root))
        stack.enter_context(patch.object(r, 'PINS', self.root / 'keep'))
        r.PINS.write_text('# host ' + os.uname().nodename + '\nprotect-this\n')
        stack.enter_context(patch.object(r, 'emit'))
        self.clock = stack.enter_context(patch.object(r.time, 'time', return_value=2000000000))
        self.clock.return_value = os.stat(self.root).st_ctime + 20 * r.DAY
        stack.enter_context(patch.object(r, 'references', return_value=set()))
        self.read_dropins = r.cup_dropins
        self.installed = []
        stack.enter_context(patch.object(r, 'cup_dropins', return_value=self.installed))
        self.lock = self.root / '.lock'
        self.lock.touch(mode=0o600)
        stack.enter_context(patch.object(r, 'locks', return_value=[self.lock]))
        self.ds = [self.release(i) for i in range(13)]
        self.current = r.WEB / 'lk-frontend-current'
        self.current.symlink_to(self.ds[-1])

    def next_tick(self):
        # Linux can assign the very same ctime to consecutive writes. Advance
        # the fixture's filesystem clock without weakening the production checks.
        probe = self.root / 'timestamp-probe'
        probe.touch()
        stamp = probe.stat().st_ctime_ns
        for _ in range(100):
            r.time.sleep(0.002)
            probe.touch()
            if probe.stat().st_ctime_ns > stamp:
                return
        self.fail('fixture filesystem clock did not advance')

    def release(self, i):
        if i >= 10:
            self.next_tick()
        source = hashlib.sha1(str(i).encode()).hexdigest()
        d = r.LK / (source + '-' + '0' * 16)
        d.mkdir()
        (d / 'fonts').mkdir()
        for key in r.STATIC:
            (d / key).write_text(key)
        prior = {} if i == 0 else dict(inheritedRelease='v1', inheritedManifestSha256=r.digest(self.last))
        self.last = d / 'release.json'
        dump(self.last, dict(sourceCommit=source, sourceDirty=False, version='v1', **prior))
        hashes = {k: r.digest(d / k) for k in r.STATIC}
        dump(r.LK / (d.name + '.receipt.json'), dict(source=source, rolledBack=False,
             state=dict(version='v1', source=source, hashes=hashes)))
        return d

    def full(self, **fields):
        self.next_tick()
        d = self.ds[-1]
        assets = {k: dict(sourceCommit=d.name[:40], sha256=r.digest(d / k))
                  for k in r.STATIC if k.endswith('.js')}
        manifest = dict(version='v1', sourceCommit=d.name[:40], sourceDirty=False, assetSources=assets)
        manifest.update(fields)
        dump(d / 'release.json', manifest)
        receipt = r.LK / (d.name + '.receipt.json')
        record = r.read(receipt)
        record['state']['hashes']['release.json'] = r.digest(d / 'release.json')
        dump(receipt, record)
        return assets

    def test_full_with_verified_return_and_protected_sources(self):
        prior = self.ds[-2]
        record = r.read(r.LK / (prior.name + '.receipt.json'))
        record['rolledBack'] = True
        dump(r.LK / (self.ds[0].name[:40] + '-' + '4' * 16 + '.receipt.json'), record)
        self.full()
        protected, candidates = r.lk_policy()
        self.assertTrue({d.name[:40] for d in [self.ds[0], prior, self.ds[-1]]} <= protected)
        self.assertIn(self.ds[1], candidates)
        record['state']['version'] = 'wrong'
        dump(r.LK / ('b' * 40 + '-' + '4' * 16 + '.receipt.json'), record)
        with self.assertRaisesRegex(r.Hold, 'ambiguous-rollback-history'):
            r.lk_policy()

    def test_partial_cannot_fall_back_to_full(self):
        self.full(changedAssets=[])
        with self.assertRaisesRegex(r.Hold, 'unknown-inherited'):
            r.lk_policy()

    def test_full_requires_complete_single_source_and_hashes(self):
        assets = self.full()
        for change in (dict(sourceCommit='c' * 40), dict(sha256='0' * 64)):
            self.full(assetSources={**assets, 'games.js': {**assets['games.js'], **change}})
            with self.assertRaisesRegex(r.Hold, 'unverified-full'):
                r.lk_policy()
        del assets['games.js']
        self.full(assetSources=assets)
        with self.assertRaisesRegex(r.Hold, 'unverified-full'):
            r.lk_policy()

    def test_full_rejects_reordered_and_missing_receipts(self):
        self.full()
        gap = r.LK / ('1' * 40 + '-' + '3' * 16)
        gap.mkdir()
        with self.assertRaisesRegex(r.Hold, 'missing-publication-receipt'):
            r.lk_policy()
        gap.rmdir()
        self.next_tick()
        (r.LK / (self.ds[1].name + '.receipt.json')).touch()
        self.full()
        with self.assertRaisesRegex(r.Hold, 'ambiguous-full-predecessor'):
            r.lk_policy()

    def handoff(self):
        src, old = 'a' * 40, 'b' * 40
        current, previous = [r.CUP / ('ph-admin-backend-' + s) for s in (src, old)]
        for d in [current, previous]:
            d.mkdir()
            dump(d / 'runtime-manifest.json', dict(sourceCommit=d.name[-40:]))
        stage = r.HANDOFF / ('staged-' + src[:12])
        stage.mkdir()
        folder = r.ECP / ('ecp-188-' + src[:9] + '-r3')
        folder.mkdir()
        dump(folder / 'state.json', dict(old=previous.name, manifest=r.digest(previous / 'runtime-manifest.json')))
        with self.assertRaisesRegex(r.Hold, 'unknown-cup-predecessor'):
            r.cup_predecessor(src)
        dump(folder / 'info.json', dict(source=src, manifest=r.digest(current / 'runtime-manifest.json')))
        (folder / 'old-unit.before').write_text('WorkingDirectory=/opt/ph-admin-releases/' + previous.name)
        return src, old, folder, stage

    def test_cup_ecp_chain_and_digest(self):
        src, old, folder, stage = self.handoff()
        self.assertEqual(r.cup_predecessor(src), {old})
        dump(folder / 'info.json', dict(source=src, manifest='0' * 64))
        with self.assertRaisesRegex(r.Hold, 'ecp-manifest-drift'):
            r.cup_predecessor(src)

    def test_cup_duplicate_working_directory(self):
        src, old, folder, stage = self.handoff()
        with (folder / 'old-unit.before').open('a') as unit:
            unit.write('\n WorkingDirectory = /other')
        with self.assertRaisesRegex(r.Hold, 'ambiguous-ecp-predecessor'):
            r.cup_predecessor(src)

    def test_cup_legacy_conflict(self):
        src, old, folder, stage = self.handoff()
        dump(stage / 'info.json', dict(source=src))
        unit = stage / 'old-unit.before'
        unit.write_text('WorkingDirectory=/opt/ph-admin-releases/ph-admin-backend-' + 'c' * 40)
        with self.assertRaisesRegex(r.Hold, 'unknown-cup-predecessor'):
            r.cup_predecessor(src)
        unit.write_text((folder / 'old-unit.before').read_text())
        folder.rename(r.ECP / 'other')
        self.assertEqual(r.cup_predecessor(src), {old})

    def window(self, n, before, after, rollback=False, start=None):
        folder = r.HANDOFF / f'ecp178-{n}-window-1234abcd'
        folder.mkdir(mode=0o700)
        for sha in (before, after):
            release = r.CUP / ('ph-admin-backend-' + sha)
            release.mkdir(exist_ok=True)
            dump(release / 'runtime-manifest.json', dict(sourceCommit=sha))
        path = '/opt/ph-admin-releases/ph-admin-backend-' + before
        (folder / 'old.unit').write_text(
            f'[Service]\nWorkingDirectory={path}\nExecStart=\nExecStart=/opt/demo/runtime/node {path}/dist/main.js\n')
        if not self.installed:
            self.installed.append(before)
        if not rollback:
            self.installed.append(after)
        dump(folder / 'stop.receipt', dict(type='residency_commercial_admission', state='operator_stop',
                                           at='1970-01-01T00:00:01.000Z'))
        start = start or 100 * n
        old, new, restored = (f'{i:032x}' for i in range(n, n + 3))
        dump(folder / 'switch.intent', dict(at=start, source=after, fromGeneration=old))
        dump(folder / 'switch.receipt', dict(at=start + 1, gen=new, pid=str(100 + n)))
        if rollback:
            dump(folder / 'rollback.intent', dict(at=start + 2, restore=before, gen=new))
            dump(folder / 'rollback.receipt', dict(at=start + 3, gen=restored, pid=str(101 + n)))
            (folder / 'rollback.restart').write_text('recorded')
        dump(folder / 'open.intent', dict(generation=restored if rollback else new, grant='e' * 64))
        (folder / 'open.receipt').write_text('e' * 64)
        return folder

    def test_only_direct_loaded_dropins_confirm_adjacency(self):
        root = self.root / 'overrides'
        root.mkdir()
        a, b = 'a' * 40, 'b' * 40
        paths = [root / f'{i}.conf' for i in range(5)]
        wd = 'WorkingDirectory=/opt/ph-admin-releases/ph-admin-backend-'
        paths[0].write_text(wd + a)
        paths[1].symlink_to(paths[0])
        paths[2].write_text(wd + a + '\n' + wd + b)
        paths[3].write_text('Restart=always')
        paths[4].write_text(wd + b)
        with patch.object(r, 'CUP_DROPINS', root), \
                patch.object(r.subprocess, 'check_output', return_value=' '.join(map(str, paths))):
            self.assertEqual(self.read_dropins(), [a, None, None, b])
            paths[4].chmod(0o666)
            with self.assertRaisesRegex(r.Hold, 'ownership-link-or-mode'):
                self.read_dropins()

    def test_window_chain_after_rollback_and_new_release(self):
        a, b, c, d = (x * 40 for x in 'abcd')
        self.window(1, a, b)
        self.window(2, b, c, rollback=True)
        proof, protected = r.cup_window_history(b, 103, f'{4:032x}')
        self.assertEqual(r.cup_predecessor(b, proof), {a})
        self.assertEqual(protected, {b, c})
        self.window(4, b, d)
        proof, protected = r.cup_window_history(d, 104, f'{5:032x}')
        self.assertEqual(r.cup_predecessor(d, proof), {b})
        self.assertIn(c, protected)
        with self.assertRaisesRegex(r.Hold, 'stale-cup-window'):
            r.cup_window_history(c, 102, f'{3:032x}')

    def test_window_policy_protects_rollback_outside_recent_releases(self):
        unused = self.complete_cup_release('e' * 40)
        inventory = r.fileset(unused, 'cup')
        a, b, c, d = (x * 40 for x in 'abcd')
        self.window(1, a, b)
        self.window(2, b, c, rollback=True)
        self.window(4, b, d)
        current = r.CUP / ('ph-admin-backend-' + d)
        props = (f'ActiveState=active\nSubState=running\nJob=\nNeedDaemonReload=no\n'
                 f'MainPID=104\nInvocationID={5:032x}\nWorkingDirectory={current}\n')
        original = Path.resolve

        def resolve(p, *args, **kwargs):
            if p == Path('/proc/104/cwd'):
                return current
            if p == Path('/proc/105/cwd'):
                return self.root
            return original(p, *args, **kwargs)

        with patch.object(r.subprocess, 'check_output', return_value=props), \
                patch.object(Path, 'resolve', resolve), patch.object(r, 'KEEP', 1):
            protected, possible, _ = r.choices('cup')
            self.assertTrue({b, c, d} <= protected)
            self.assertNotIn(r.CUP / ('ph-admin-backend-' + c), possible)
            with patch.object(r, 'locked', return_value=contextlib.nullcontext()):
                r.rotate('cup', False)
                self.assertEqual(r.emit.call_args.kwargs['planned'], [(unused.name, 'archive')])
                self.assertTrue(unused.is_dir())
                r.rotate('cup', True)
            self.assertFalse(unused.exists())
            r.verify_archive(r.STATE / (unused.name + '.tar.gz'), inventory, unused.name)
            self.assertTrue(all((r.CUP / ('ph-admin-backend-' + sha)).is_dir() for sha in (a, b, c, d)))
            with patch.object(r.subprocess, 'check_output', return_value=props.replace('MainPID=104', 'MainPID=105')):
                with self.assertRaisesRegex(r.Hold, 'cup-not-stable'):
                    r.cup_policy()

    def test_window_process_and_old_unit_must_agree(self):
        src = 'b' * 40
        folder = self.window(1, 'a' * 40, src)
        for pid, gen in [(102, 2), (101, 3)]:
            with self.assertRaisesRegex(r.Hold, 'cup-window-process-mismatch'):
                r.cup_window_history(src, pid, f'{gen:032x}')
        unit = folder / 'old.unit'
        saved = unit.read_text()
        for bad in [saved + 'WorkingDirectory=/other\n', saved.replace('a' * 40, 'f' * 40, 1)]:
            unit.write_text(bad)
            with self.assertRaisesRegex(r.Hold, 'ambiguous-cup-window-unit'):
                r.cup_window_history(src, 101, f'{2:032x}')

    def test_window_missing_or_untrusted_evidence(self):
        src = 'b' * 40
        folder = self.window(1, 'a' * 40, src)
        for name in ['stop.receipt', 'switch.intent', 'switch.receipt', 'old.unit', 'open.intent', 'open.receipt']:
            p = folder / name
            p.rename(self.root / 'saved')
            with self.assertRaisesRegex(r.Hold, 'incomplete-cup-window'):
                r.cup_window_history(src, 101, f'{2:032x}')
            p.symlink_to(self.root / 'saved')
            with self.assertRaisesRegex(r.Hold, 'indirect-path'):
                r.cup_window_history(src, 101, f'{2:032x}')
            p.unlink()
            (self.root / 'saved').rename(p)
        (folder / 'open.receipt').write_text('f' * 64)
        with self.assertRaisesRegex(r.Hold, 'unconfirmed-cup-window'):
            r.cup_window_history(src, 101, f'{2:032x}')

    def test_window_incomplete_or_wrong_rollback(self):
        a, b, c = (x * 40 for x in 'abc')
        self.window(1, a, b)
        folder = self.window(2, b, c, rollback=True)
        for name in ('rollback.intent', 'rollback.receipt'):
            f = folder / name
            f.rename(self.root / 'saved')
            with self.assertRaisesRegex(r.Hold, 'incomplete-cup-rollback'):
                r.cup_window_history(b, 103, f'{4:032x}')
            (self.root / 'saved').rename(f)
        intent = folder / 'rollback.intent'
        data = r.read(intent)
        for bad in [dict(restore=a), dict(gen='a' * 32), dict(at=200.5)]:
            dump(intent, {**data, **bad})
            with self.assertRaisesRegex(r.Hold, 'invalid-cup-rollback'):
                r.cup_window_history(b, 103, f'{4:032x}')

    def test_discontinuous_or_replayed_window_chain(self):
        a, b, c = (x * 40 for x in 'abc')
        self.window(1, a, b)
        folder = self.window(2, b, c)
        first = folder / 'switch.intent'
        data = r.read(first)
        for bad in [dict(at=101), dict(fromGeneration='a' * 32)]:
            dump(first, {**data, **bad})
            with self.assertRaisesRegex(r.Hold, 'discontinuous-cup-history'):
                r.cup_window_history(c, 102, f'{3:032x}')
        dump(first, data)
        dump(folder / 'switch.receipt', dict(at=201, gen=f'{1:032x}', pid='102'))
        dump(folder / 'open.intent', dict(generation=f'{1:032x}', grant='e' * 64))
        with self.assertRaisesRegex(r.Hold, 'replayed-cup-generation'):
            r.cup_window_history(c, 102, f'{1:032x}')

    def test_window_and_legacy_conflict_or_missing_original(self):
        src, old, _, _ = self.handoff()
        self.window(1, 'c' * 40, src)
        proof, _ = r.cup_window_history(src, 101, f'{2:032x}')
        with self.assertRaisesRegex(r.Hold, 'unknown-cup-predecessor'):
            r.cup_predecessor(src, proof)
        self.assertEqual(r.cup_window_history('f' * 40, 1, 'unused'), (set(), set()))
        self.window(2, src, old, rollback=True)
        with self.assertRaisesRegex(r.Hold, 'stale-cup-window'):
            r.cup_window_history(old, 102, f'{3:032x}')

    def test_coherent_replacement_of_both_old_paths_is_not_proof(self):
        a, b, c = (x * 40 for x in 'abc')
        folder = self.window(1, a, b)
        unit = folder / 'old.unit'
        unit.write_text(unit.read_text().replace(a, c))
        with self.assertRaisesRegex(r.Hold, 'cup-window-unit-drift'):
            r.cup_window_history(b, 101, f'{2:032x}')
        self.installed[:] = [c, b]
        stop = folder / 'stop.receipt'
        dump(stop, dict(type='residency_commercial_admission', state='operator_stop', at='2020-01-01T00:00:00Z'))
        with self.assertRaisesRegex(r.Hold, 'invalid-cup-stop'):
            r.cup_window_history(b, 101, f'{2:032x}')

    def test_restart_between_rollback_and_switch_is_not_assumed_safe(self):
        a, b, c, d = (x * 40 for x in 'abcd')
        self.window(1, a, b)
        self.window(2, b, c, rollback=True)
        self.window(5, b, d)
        with self.assertRaisesRegex(r.Hold, 'discontinuous-cup-history'):
            r.cup_window_history(d, 105, f'{6:032x}')

    def test_imported_evidence_requires_independent_source_and_protected_parent(self):
        src, old, folder, _ = self.handoff()
        prefix = src[:9]
        state = folder / 'state.json'
        state.chmod(0o600)
        folder.chmod(0o700)
        self.assertEqual(r.imported_vetoes(folder, prefix, [old, src]), ({src, old}, state.read_bytes()))
        for installed in ([src], [old, src, src], ['c' * 40, src]):
            with self.assertRaises(r.Hold):
                r.imported_vetoes(folder, prefix, installed)
        state.chmod(0o666)
        with self.assertRaisesRegex(r.Hold, 'unsafe-imported-state'):
            r.imported_vetoes(folder, prefix, [old, src])
        state.chmod(0o600)
        data = r.read(state)
        dump(state, {**data, 'manifest': '0' * 64})
        with self.assertRaisesRegex(r.Hold, 'imported-manifest-drift'):
            r.imported_vetoes(folder, prefix, [old, src])
        folder.chmod(0o777)
        with self.assertRaisesRegex(r.Hold, 'unsafe-imported-handoff'):
            r.imported_vetoes(folder, prefix, [old, src])

    def test_imported_alias_pins_both_names_but_cannot_authenticate_switch(self):
        src, old, folder, _ = self.handoff()
        folder.chmod(0o700)
        state = folder / 'state.json'
        state.chmod(0o600)
        original = 'f' * 40
        manifest = r.CUP / ('ph-admin-backend-' + old) / 'runtime-manifest.json'
        alias = r.CUP / ('ph-admin-backend-' + original) / manifest.name
        alias.parent.mkdir()
        dump(manifest, dict(sourceCommit=original))
        dump(state, {**r.read(state), 'manifest': r.digest(manifest)})
        installed = [old, src]
        with self.assertRaisesRegex(r.Hold, 'imported-source-drift'):
            r.imported_vetoes(folder, src[:9], installed)
        os.link(manifest, alias)
        with self.assertRaisesRegex(r.Hold, 'unsafe-imported-manifest'):
            r.imported_vetoes(folder, src[:9], installed)
        manifest.chmod(0o444)
        pins, _ = r.imported_vetoes(folder, src[:9], installed)
        self.assertEqual(pins, {src, old, original})
        with self.assertRaisesRegex(r.Hold, 'ownership-link-or-mode'):
            r.cup_predecessor(src)
        alias.rename(self.root / 'wrong-link')
        alias.write_bytes(manifest.read_bytes())
        with self.assertRaisesRegex(r.Hold, 'unverified-imported-alias'):
            r.imported_vetoes(folder, src[:9], installed)

    def test_standalone_rollback_requires_other_proof_of_original_predecessor(self):
        src, old, folder, _ = self.handoff()
        rejected = 'c' * 40
        self.window(1, src, rejected, rollback=True)
        proof, pins = r.cup_window_history(src, 102, f'{3:032x}')
        self.assertEqual(proof, set())
        self.assertEqual(pins, {src, rejected})
        self.assertEqual(r.cup_predecessor(src, proof), {old})
        folder.rename(self.root / 'unavailable')
        with self.assertRaisesRegex(r.Hold, 'unknown-cup-predecessor'):
            r.cup_predecessor(src, proof)

    def test_missing_rollback_window_breaks_generation_chain(self):
        a, b, c, d = (x * 40 for x in 'abcd')
        self.window(1, a, b)
        self.window(2, b, c, rollback=True).rename(self.root / 'missing')
        self.window(4, b, d)
        with self.assertRaisesRegex(r.Hold, 'discontinuous-cup-history'):
            r.cup_window_history(d, 104, f'{5:032x}')

    def test_roundtrip(self):
        d = self.ds[0]
        before = r.fileset(d, 'lk')
        r.rotate('lk', False)
        self.assertTrue(d.is_dir())
        self.assertEqual(list(r.STATE.iterdir()), [])
        r.rotate('lk', True)
        self.assertFalse(d.exists())
        self.assertTrue(all(x.is_dir() for x in self.ds[-10:]))
        self.assertTrue((r.LK / (d.name + '.receipt.json')).exists())
        archive = r.STATE / (d.name + '.tar.gz')
        r.verify_archive(archive, before, d.name)
        with r.tarfile.open(archive, 'r:gz') as f:
            f.extractall(self.root / 'recovery', filter='data')
        recovered = self.root / 'recovery' / d.name
        self.assertTrue(all(r.digest(recovered / k) == v[-1] for k, v in before.items() if v[-1]))
        r.rotate('lk', True)
        self.assertTrue(archive.exists())
        self.clock.return_value += 35 * r.DAY
        with r.PINS.open('a') as f:
            print(d.name, file=f)
        r.rotate('lk', True)
        self.assertTrue(archive.exists())
        self.assertEqual(len(list(r.STATE.glob('*.tar.gz'))), 3)

    def test_untrusted_or_busy(self):
        for path in [r.LK / '.lease.json', r.WEB / '.lk-frontend-bootstrap.lease.json',
                     r.STATE / 'test.pending', r.LK / '.switch.moving']:
            path.touch()
            with self.assertRaises(r.Hold):
                r.rotate('lk', True)
            path.unlink()
        with r.locked([self.lock]), self.assertRaises(BlockingIOError):
            r.rotate('lk', True)
        self.assertTrue(all(d.exists() for d in self.ds))

    def test_unknown_predecessor_and_rollback(self):
        d = self.ds[-2]
        (d / 'games.js').write_text('drift')
        with self.assertRaises(r.Hold):
            r.rotate('lk', True)
        self.assertTrue(all(d.exists() for d in self.ds))

    def test_pending_switch(self):
        self.current.unlink()
        self.current.symlink_to(self.ds[0])
        with self.assertRaises(r.Hold):
            r.rotate('lk', True)

    def test_bad_inventory(self):
        a, b, c = self.ds[:3]
        (a / 'games.js').write_text('invalid')
        (b / 'unexpected').write_text('new')
        (c / 'games.js').unlink()
        (c / 'games.js').symlink_to(self.ds[-1] / 'games.js')
        r.rotate('lk', True)
        self.assertTrue(all(d.exists() for d in self.ds))

    def test_link_pin_and_recent(self):
        r.references.return_value = {self.ds[0].name}
        with r.PINS.open('a') as f:
            print(self.ds[1].name[:40], file=f)
        os.link(self.ds[2] / 'games.js', self.root / 'outside')
        r.rotate('lk', True)
        self.assertTrue(all(d.exists() for d in self.ds))
        self.clock.return_value -= 19 * r.DAY
        self.assertFalse(r.choices('lk')[1])

    def test_recheck_before_rename(self):
        r.references.side_effect = [set(), {self.ds[0].name}]
        with self.assertRaises(r.Hold):
            r.rotate('lk', True)
        self.assertTrue(all(d.exists() for d in self.ds))
        self.assertEqual(list(r.STATE.iterdir()), [])

    def test_corrupt_archive_never_committed(self):
        with patch.object(r, 'verify_archive', side_effect=r.Hold('bad')), self.assertRaises(r.Hold):
            r.rotate('lk', True)
        self.assertTrue(all(d.exists() for d in self.ds))
        self.assertEqual(list(r.STATE.iterdir()), [])

    def complete_cup_release(self, src):
        d = r.CUP / ('ph-admin-backend-' + src)
        d.mkdir()
        (d / 'dist').mkdir()
        files = []
        for n in r.CUP_REQUIRED:
            (d / n).parent.mkdir(parents=True, exist_ok=True)
            (d / n).write_text('build')
            files.append(dict(path=n, sha256=r.digest(d / n)))
        dump(d / 'runtime-manifest.json', dict(sourceCommit=src, configurationIncluded=False,
             databaseChanges=False, files=files, repository='Z6v6e6r/ph-admin', schema='PHAB_CUP_RUNTIME_RELEASE_V1'))
        return d

    def test_cup_mandatory_inventory(self):
        d = self.complete_cup_release('a' * 40)
        self.assertTrue(r.CUP_REQUIRED <= set(r.fileset(d, 'cup')))
        (d / 'extra').touch()
        with self.assertRaises(r.Hold):
            r.fileset(d, 'cup')

    def test_abort_if_current_does_not_inherit_the_recorded_predecessor(self):
        d = self.ds[-1]
        f = d / 'release.json'
        m = r.read(f)
        m['inheritedManifestSha256'] = r.digest(self.ds[1] / 'release.json')
        dump(f, m)
        receipt = r.LK / (d.name + '.receipt.json')
        data = r.read(receipt)
        data['state']['hashes']['release.json'] = r.digest(f)
        dump(receipt, data)
        with self.assertRaisesRegex(r.Hold, 'unknown-inherited'):
            r.rotate('lk', True)

    def test_capacity_guard(self):
        with patch.object(r.os, 'statvfs') as space:
            space.return_value.f_bavail = 10
            space.return_value.f_frsize = 4096
            with self.assertRaisesRegex(r.Hold, 'low-space'):
                r.rotate('lk', True)
        self.assertTrue(all(d.exists() for d in self.ds))
        self.assertFalse(list(r.STATE.iterdir()))

    def test_rollback_receipt_pins_source(self):
        d = self.ds[0]
        record = r.read(r.LK / (d.name + '.receipt.json'))
        record['rolledBack'] = True
        dump(r.LK / ('b' * 40 + '-' + '4' * 16 + '.receipt.json'), record)
        self.assertNotIn(d, r.choices('lk')[1])

    def test_quarantine_drift_restores_source(self):
        rename = os.rename
        def move(src, dst):
            rename(src, dst)
            if dst.name.endswith('.moving'):
                (dst / 'games.js').write_text('drift')
        with patch.object(os, 'rename', side_effect=move), self.assertRaisesRegex(r.Hold, 'quarantine-drift'):
            r.rotate('lk', True)
        self.assertTrue(all(d.exists() for d in self.ds))
        self.assertEqual(len(list(r.STATE.glob('*.tar.gz'))), 1)

    def test_ambiguous_cup_predecessor_blocks(self):
        with patch.object(r.subprocess, 'check_output', return_value=(
                'ActiveState=active\nSubState=running\nJob=busy\nNeedDaemonReload=no\n')):
            with self.assertRaisesRegex(r.Hold, 'cup-transition'):
                r.cup_policy()

    def test_busy_admission_does_not_publish_archive(self):
        target = self.ds[0]
        inventory = r.fileset(target, 'lk')
        pending = r.STATE / 'test.pending'
        with pending.open('xb') as f:
            checksum = r.prepare(target, inventory, pending, f)
        with patch.object(r, 'fileset', return_value=inventory), \
                patch.object(r, 'locked', side_effect=BlockingIOError), self.assertRaises(BlockingIOError):
            r.retire(target, 'cup', inventory, pending, checksum)
        self.assertEqual(list(r.STATE.iterdir()), [pending])
        self.assertTrue(target.is_dir())

    def test_referenced_head_does_not_block_safe_tail(self):
        possible = {x: 'duplicate' for x in self.ds[:8]}
        r.references.return_value = {x.name for x in self.ds[:6]}
        with patch.object(r, 'choices', return_value=(set(), possible, r.Counter())), \
                patch.object(r, 'duplicate', return_value=('1234567', self.lock)):
            r.rotate('nr', False)
        planned = r.emit.call_args.kwargs['planned']
        self.assertEqual([x[0] for x in planned], [d.name for d in self.ds[6:8]])

    def test_incomplete_nr_lease_blocks(self):
        dump(r.NR / '.padlhub-reviewed-flow-deploy.lease.json',
             dict(phase='applying', expiresAtMs=1))
        with self.assertRaisesRegex(r.Hold, 'node-red-lease'):
            r.nr_policy()

    def test_node_red_requires_complete_triplet(self):
        d = r.NR / '.padlhub-reviewed-flow-stage-20260101T000000+0000-1'
        d.mkdir(mode=0o700)
        candidate = d / 'candidate.flow.json'
        candidate.write_bytes(b'new')
        candidate.chmod(0o600)
        after = r.BACKUPS / 'candidate-demo-20260101T000000+0000.flow.json'
        after.write_bytes(b'new')
        before = r.BACKUPS / 'flows-pre-demo-20260101T000000+0000.json'
        before.write_bytes(b'old')
        data = dict(deploymentId='demo', contractKind='exact-graph', formatVersion=2,
                    sourceSha256=r.digest(before), candidateSha256=r.digest(candidate))
        dump(d / 'contract.json', data)
        with self.assertRaises(r.Hold):
            r.duplicate(d)
        dump(r.BACKUPS / 'contract-demo-20260101T000000+0000.json', data)
        self.assertEqual(r.duplicate(d), (r.digest(candidate), after))
        before.write_bytes(b'changed')
        with self.assertRaises(r.Hold):
            r.duplicate(d)
        self.assertTrue(candidate.exists())

    def list_switch(self, n, before, after, *, nested=False):
        folder = r.ECP / ('ecp-' + str(n) + '-example')
        folder.mkdir(mode=0o700)
        if nested:
            for step in ('dec30', 'cycle2'):
                folder /= step
                folder.mkdir(mode=0o700)
        path = '/opt/ph-admin-releases/ph-admin-backend-' + before
        prior = folder / 'prior.unit'
        prior.write_text(f'[Service]\nWorkingDirectory={path}\nExecStart=\n'
                         f'ExecStart=/opt/demo/runtime/node {path}/dist/main.js\nEnvironmentFile=/etc/demo\n')
        release = self.complete_cup_release(after)
        manifest = r.digest(release / 'runtime-manifest.json')
        dump(folder / 'switch.intent', [before, after, manifest, f'{n:032x}', n * 100])
        dump(folder / 'switch.receipt', [after, manifest, str(n + 100), f'{n+1:032x}', n * 100 + 1, True])
        for p in folder.iterdir():
            p.chmod(0o600)
        self.installed.append(after)
        return folder

    def phased_switch(self, retries=False):
        a, b, c = (s * 40 for s in 'abc')
        self.window(1, a, b)
        folder = self.list_switch(2, b, c)
        prior = folder / 'prev.unit'
        (folder / 'prior.unit').rename(prior)
        for name, flag in [('next', 'false'), ('enabled', 'true')]:
            (folder / (name + '.unit')).write_text(
                prior.read_text().replace(b, c) + 'Environment=CUP_HOME_EVENTS_REFRESH_ENABLED=' + flag + '\n')
        plan = r.read(folder / 'switch.intent')
        (folder / 'switch.intent').unlink()
        (folder / 'switch.receipt').unlink()
        self.assertEqual(list(r.receipt_switches()), [])
        catalog = folder / 'catalog.ok'
        catalog.write_text(c + plan[2])
        catalog.chmod(0o600)
        if retries:
            self.next_tick()
            for numbered in (False, True):
                p = folder / 'prepared.conf'
                p.write_bytes((folder / 'next.unit').read_bytes())
                p.chmod(0o600)
                suffix = '-' + str(p.stat().st_mtime_ns) if numbered else ''
                p.rename(folder / ('withdrawn-install' + suffix + '.conf'))
            self.next_tick()
            plan[-1] = r.time.time_ns() / 10**9
        for i, name in enumerate(('install', 'enable')):
            if i:
                with self.assertRaisesRegex(r.Hold, 'incomplete-cup-switch'):
                    list(r.receipt_switches())
            dump(folder / (name + '.intent'), plan[:3] + [f'{2+i:032x}', plan[-1] + 10*i])
            dump(folder / (name + '.done'), dict(src=c, manifest=plan[2], pid=str(102+i),
                                                  gen=f'{3+i:032x}', ts=plan[-1]+1+10*i, phase=name))
        for name in ('dark.ok', 'verified.ok'):
            (folder / name).write_text(f'{3:032x}')
        for f in folder.iterdir():
            if not f.name.startswith('withdrawn-') and f != catalog:
                f.chmod(0o600)
        return folder

    def test_enable_is_not_its_own_predecessor(self):
        folder = self.phased_switch()
        b, c = 'b' * 40, 'c' * 40
        self.assertEqual(r.cup_window_history(c, 103, f'{4:032x}')[0], {b})
        with self.assertRaisesRegex(r.Hold, 'process-mismatch'):
            r.cup_window_history(c, 102, f'{3:032x}')
        (folder / 'dark.ok').write_text('0' * 32)
        with self.assertRaisesRegex(r.Hold, 'discontinuous-cup-phase'):
            list(r.receipt_switches())
        (folder / 'dark.ok').write_text(f'{3:032x}')
        transition = ('install.done', 'enable.intent', 'dark.ok', 'verified.ok')
        for f in transition:
            p = folder / f
            p.write_text(p.read_text().replace(f'{3:032x}', f'{1:032x}'))
        with self.assertRaisesRegex(r.Hold, 'replayed-cup-generation'):
            r.cup_window_history(c, 103, f'{4:032x}')
        (folder / 'withdrawn-enable.conf').touch()
        with self.assertRaisesRegex(r.Hold, 'unverified-cup-withdrawal'):
            list(r.receipt_switches())

    def test_earlier_withdrawals_require_continuous_generation(self):
        folder = self.phased_switch(retries=True)
        proof, _ = r.cup_window_history('c' * 40, 103, f'{4:032x}')
        self.assertEqual(proof, {'b' * 40})
        intent = folder / 'install.intent'
        record = r.read(intent)
        record[3] = 'f' * 32
        dump(intent, record)
        with self.assertRaisesRegex(r.Hold, 'discontinuous-cup-history'):
            r.cup_window_history('c' * 40, 103, f'{4:032x}')

    def test_orphan_withdrawal_is_not_staging(self):
        folder = r.ECP / 'ecp-23-stage'
        folder.mkdir(mode=0o700)
        (folder / 'withdrawn-enable.conf').touch(mode=0o600)
        with self.assertRaisesRegex(r.Hold, 'unverified-cup-withdrawal'):
            list(r.receipt_switches())

    def test_withdrawal_predating_incumbent_blocks(self):
        folder = self.phased_switch(retries=True)
        prior = next(r.HANDOFF.glob('ecp178-*/switch.receipt'))
        record = r.read(prior)
        record['at'] = r.read(folder / 'install.intent')[-1] - 0.0001
        dump(prior, record)
        with self.assertRaisesRegex(r.Hold, 'unanchored-cup-retry'):
            r.cup_window_history('c' * 40, 103, f'{4:032x}')

    def test_early_withdrawal_requires_private_regular_file(self):
        folder = self.phased_switch(retries=True)
        marker = folder / 'withdrawn-install.conf'
        marker.chmod(0o644)
        with self.assertRaisesRegex(r.Hold, 'unverified-cup-withdrawal'):
            list(r.receipt_switches())
        marker.unlink()
        marker.symlink_to(folder / 'next.unit')
        with self.assertRaisesRegex(r.Hold, 'indirect-path'):
            list(r.receipt_switches())

    def test_retry_cannot_start_history(self):
        self.phased_switch(retries=True)
        next(r.HANDOFF.glob('ecp178-*')).rename(self.root / 'missing')
        self.installed.pop(0)
        with self.assertRaisesRegex(r.Hold, 'unanchored-cup-retry'):
            r.cup_window_history('c' * 40, 103, f'{4:032x}')

    def test_later_or_replaced_withdrawal_blocks(self):
        folder = self.phased_switch(retries=True)
        self.next_tick()
        (folder / 'withdrawn-install.conf').touch()
        with self.assertRaisesRegex(r.Hold, 'unverified-cup-withdrawal'):
            list(r.receipt_switches())

    def test_changed_withdrawn_program_blocks(self):
        folder = self.phased_switch(retries=True)
        (folder / 'next.unit').write_text((folder / 'next.unit').read_text().replace('/demo/', '/other/'))
        with self.assertRaisesRegex(r.Hold, 'unverified-cup-withdrawal'):
            list(r.receipt_switches())

    def test_receipt_continues_window_across_layouts(self):
        a, b, c, d = (s * 40 for s in 'abcd')
        self.window(1, a, b)
        self.list_switch(2, b, c, nested=True)
        self.list_switch(3, c, d)
        prior, _ = r.cup_window_history(d, 103, f'{4:032x}')
        self.assertEqual(r.cup_predecessor(d, prior), {c})
        with self.assertRaisesRegex(r.Hold, 'process-mismatch'):
            r.cup_window_history(d, 100, f'{4:032x}')
        self.installed[-2] = a
        with self.assertRaisesRegex(r.Hold, 'unit-drift'):
            r.cup_window_history(d, 103, f'{4:032x}')

    def test_unconfirmed_or_inconsistent_switch_never_authorizes(self):
        a, b, c = (s * 40 for s in 'abc')
        self.window(1, a, b)
        f = self.list_switch(2, b, c)
        for key, index, value in [('receipt', -1, 1), ('receipt', 0, a), ('receipt', 1, 'f' * 64),
                                  ('receipt', 4, 195), ('intent', 3, 'd' * 32), ('intent', 0, c)]:
            p = f / ('switch.' + key)
            saved = r.read(p)
            broken = saved.copy()
            broken[index] = value
            dump(p, broken)
            with self.assertRaises(r.Hold):
                r.cup_window_history(c, 102, f'{3:032x}')
            dump(p, saved)
        (f / 'rollback.intent').touch()
        with self.assertRaisesRegex(r.Hold, 'incomplete-cup-switch'):
            list(r.receipt_switches())
        (f / 'rollback.intent').unlink()
        (f / 'switch.receipt').unlink()
        with self.assertRaisesRegex(r.Hold, 'incomplete-cup-switch'):
            list(r.receipt_switches())

    def test_saved_switch_unit_and_manifest_are_verified(self):
        f = self.list_switch(1, 'a' * 40, 'b' * 40, nested=True)
        unit = f / 'prior.unit'
        orig = unit.read_text()
        unit.write_text(orig + 'WorkingDirectory=/other\n')
        with self.assertRaisesRegex(r.Hold, 'ambiguous-cup-switch-unit'):
            list(r.receipt_switches())
        unit.write_text(orig)
        f.parent.chmod(0o755)
        with self.assertRaisesRegex(r.Hold, 'cup-switch-owner'):
            list(r.receipt_switches())
        f.parent.chmod(0o700)
        (r.CUP / ('ph-admin-backend-' + 'b' * 40) / 'runtime-manifest.json').write_text('{}')
        with self.assertRaisesRegex(r.Hold, 'cup-switch-manifest'):
            list(r.receipt_switches())

    def fleet(self):
        stack = contextlib.ExitStack()
        self.addCleanup(stack.close)
        for attr, name in [('OPT', 'opt'), ('UNITS', 'etc/systemd/system'), ('PROC', 'proc'),
                           ('SNAPSHOTS', 'mirror-history')]:
            path = self.root / name
            path.mkdir(mode=0o700, parents=True)
            stack.enter_context(patch.object(r, attr, path))
        self.versions = []
        for digit in 'abcdef':
            sha = digit * 40
            folder = r.OPT / ('phab-mirrors-' + sha[:12])
            folder.mkdir()
            self.versions.append(folder)
            snapshot = r.SNAPSHOTS / folder.name
            snapshot.mkdir(mode=0o700)
            payload = self.complete_cup_release(sha)
            (payload / 'runtime-manifest.json').rename(folder / 'runtime-manifest.json')
            payload.rename(folder / 'runtime')
            for station in r.STATIONS:
                unit = 'phab-' + station + '-mirror.service'
                suffix = '' if station == 'zavidovo' else ' run'
                (folder / unit).write_text('ExecStart=!/usr/bin/python3 -I -B /opt/' + folder.name
                                           + '/' + station + '.py' + suffix + '\n')
                host = folder / 'runtime' / (station + '.cjs')
                host.write_text('pass')
                man = r.digest(folder / 'runtime-manifest.json')
                (folder / (station + '.py')).write_text(
                    f"require(checksum(manifest)=='{man}')\n"
                    f"require(checksum(runtime/'{station}.cjs')=='{r.digest(host)}')\n")
                (snapshot / station).mkdir()
                (snapshot / (station + '.attempt')).write_text('previous')
                (snapshot / station / unit).write_text('previous')
        # A single-station bundle still ships three runtime hosts.
        candidate = self.versions[-1]
        for station in ('lyubertsy', 'zavidovo'):
            (candidate / (station + '.py')).unlink()
            (candidate / ('phab-' + station + '-mirror.service')).unlink()
            (r.SNAPSHOTS / candidate.name / (station + '.attempt')).unlink()
        self.next_tick()
        successor = r.SNAPSHOTS / self.versions[3].name
        (successor / 'piter.attempt').write_text('started later')
        (successor / 'piter/phab-piter-mirror.service').write_bytes(
            (candidate / 'phab-piter-mirror.service').read_bytes())
        (successor / 'piter/permit').write_text('f' * 40 + ' run\n')
        services = {}
        for j, station in enumerate(r.STATIONS):
            # Shared predecessor of Zavidovo is still the active Lyubertsy version.
            active, previous = [(0, 3), (1, 4), (2, 1)][j]
            now, before = self.versions[active], self.versions[previous]
            unit = 'phab-' + station + '-mirror.service'
            live = r.UNITS / unit
            live.write_bytes((now / unit).read_bytes())
            snap = r.SNAPSHOTS / now.name / station
            (snap / unit).write_bytes((before / unit).read_bytes())
            if station != 'zavidovo':
                gate = r.UNITS.parent.parent / ('phab-' + station + '-mirror.enabled')
                gate.write_text(now.name[-1] * 40 + ' run\n')
                (snap / 'permit').write_text(before.name[-1] * 40 + ' run\n')
            pid = str(500 + j)
            proc = r.PROC / pid
            proc.mkdir()
            (proc / 'cwd').symlink_to(now / 'runtime')
            (proc / 'cmdline').write_bytes(os.fsencode(now / 'runtime' / (station + '.cjs')) + b'\0')
            services[unit] = ('Job=\nActiveState=active\nSubState=running\nNeedDaemonReload=no\n'
                              f'MainPID={pid}\nFragmentPath={live}\nDropInPaths=\n'
                              f'ExecStart={now}/{station}.py\n')
        stack.enter_context(patch.object(r.subprocess, 'check_output', side_effect=lambda argv, **_: services[argv[2]]))
        return self.versions[-1]

    def test_attempt_without_later_displacement_is_not_eligible(self):
        target = self.fleet()
        successor = r.SNAPSHOTS / self.versions[3].name
        (successor / 'piter/phab-piter-mirror.service').write_text('different')
        self.assertEqual(r.mirror_plan(), [])
        self.assertTrue((target / 'runtime').exists())

    def test_changed_mirror_host_never_archived(self):
        d = self.fleet()
        (d / 'runtime/piter.cjs').write_text('broken')
        with self.assertRaisesRegex(r.Hold, 'mirror-launcher-drift'):
            r.mirror_plan()

    def test_truncated_gzip_trailer_refused(self):
        target = self.fleet()
        tree = r.fileset(target / 'runtime', 'mirror')
        archive = self.root / 'truncated.tar.gz'
        with archive.open('xb') as f:
            r.prepare(target / 'runtime', tree, archive, f)
        archive.write_bytes(archive.read_bytes()[:-8])
        with self.assertRaises(EOFError):
            r.verify_archive(archive, tree, 'runtime')

    def test_archived_historical_switch_can_still_be_verified(self):
        src = 'f' * 40
        self.list_switch(1, 'a' * 40, src)
        d = r.CUP / ('ph-admin-backend-' + src)
        name = d.name
        archive = r.STATE / (name + '.tar.gz')
        with archive.open('xb') as f:
            checksum = r.prepare(d, r.fileset(d, 'cup'), archive, f)
        dump(r.STATE / (name + '.json'), dict(kind='cup', name=name, sha256=checksum))
        d.rename(self.root / 'away')
        self.assertEqual([x.after for x in r.receipt_switches()], [src])
        archive.write_bytes(b'changed')
        with self.assertRaisesRegex(r.Hold, 'cup-switch-archive'):
            list(r.receipt_switches())

    def test_mirror_scope_and_pins(self):
        target = self.fleet()
        self.assertEqual(r.mirror_plan(), [target.name])
        with patch.object(r, 'references', return_value={target.name}):
            self.assertEqual(r.mirror_plan(), [])
        with patch.object(r, 'MIRROR_AGE', 30 * r.DAY):
            self.assertEqual(r.mirror_plan(), [])
        for token in [target.name, 'f' * 40, 'f' * 7]:
            r.PINS.write_text('# host ' + os.uname().nodename + '\n' + token + '\n')
            self.assertEqual(r.mirror_plan(), [])

    def test_mirror_preserves_unknown_and_unstarted_versions(self):
        d = self.fleet()
        (r.SNAPSHOTS / d.name / 'piter.attempt').unlink()
        self.assertEqual(r.mirror_plan(), [])
        (r.OPT / (d.name + '.staging')).mkdir()
        with self.assertRaisesRegex(r.Hold, 'mirror-staging'):
            r.mirror_plan()

    def test_mirror_pid_and_permit(self):
        self.fleet()
        (r.PROC / '500/cmdline').write_bytes(b'wrong')
        with self.assertRaisesRegex(r.Hold, 'mirror-process-mismatch'):
            r.mirror_plan()
        permit = r.SNAPSHOTS / self.versions[1].name / 'lyubertsy/permit'
        permit.write_text('other')
        with self.assertRaisesRegex(r.Hold, 'mirror-permit-drift'):
            r.station_pair('lyubertsy')

    def test_mirror_attempt_with_unknown_predecessor(self):
        self.fleet()
        (r.SNAPSHOTS / self.versions[2].name / 'zavidovo/phab-zavidovo-mirror.service').write_text('invalid')
        with self.assertRaisesRegex(r.Hold, 'ambiguous-mirror-unit'):
            r.mirror_plan()

    def test_mirror_extra_payload_and_bad_hash_veto(self):
        target = self.fleet()
        extra = target / 'runtime/extra'
        extra.write_text('extra')
        with self.assertRaisesRegex(r.Hold, 'unknown-member'):
            r.mirror_plan()
        extra.unlink()
        (target / 'runtime/dist/main.js').write_text('changed')
        with self.assertRaisesRegex(r.Hold, 'hash-mismatch'):
            r.mirror_plan()

    def test_mirror_switch_busy(self):
        d = self.fleet()
        with r.mirror_locks(), self.assertRaises(BlockingIOError):
            r.archive_mirror(d.name[-12:])
        self.assertTrue((d / 'runtime').is_dir())
        self.assertFalse(list(r.STATE.iterdir()))

    def test_mirror_archives_only_runtime_and_proves_restore(self):
        target = self.fleet()
        inventory = r.fileset(target / 'runtime', 'mirror')
        r.archive_mirror(target.name[-12:])
        self.assertFalse((target / 'runtime').exists())
        self.assertTrue((target / 'runtime-manifest.json').exists())
        for d in self.versions[:-1]:
            self.assertTrue((d / 'runtime/dist/main.js').exists())
        r.verify_archive(r.STATE / (target.name + '.tar.gz'), inventory, 'runtime')
        self.assertEqual(r.mirror_plan(), [])
        (r.STATE / (target.name + '.tar.gz')).write_bytes(b'broken')
        with self.assertRaisesRegex(r.Hold, 'mirror-archive-drift'):
            r.mirror_plan()

    def test_mirror_qc_failure_preserves_original(self):
        target = self.fleet()
        with patch.object(r, 'verify_moved', side_effect=r.Hold('drift')), self.assertRaises(r.Hold):
            r.archive_mirror(target.name[-12:])
        self.assertTrue((target / 'runtime/dist/main.js').is_file())
        self.assertFalse((target / '.runtime.moving').exists())

    def test_mirror_late_pin_stops_cleanup(self):
        target = self.fleet()
        with patch.object(r, 'references', side_effect=[set(), {target.name}]), self.assertRaises(r.Hold):
            r.archive_mirror(target.name[-12:])
        self.assertTrue((target / 'runtime').is_dir())
        self.assertFalse(list(r.STATE.iterdir()))


if __name__ == '__main__':
    unittest.main()
