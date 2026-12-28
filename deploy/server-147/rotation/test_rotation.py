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
        self.lock = self.root / '.lock'
        self.lock.touch(mode=0o600)
        stack.enter_context(patch.object(r, 'locks', return_value=[self.lock]))
        self.ds = [self.release(i) for i in range(13)]
        self.current = r.WEB / 'lk-frontend-current'
        self.current.symlink_to(self.ds[-1])

    def release(self, i):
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

    def test_cup_mandatory_inventory(self):
        src = 'a' * 40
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


if __name__ == '__main__':
    unittest.main()
