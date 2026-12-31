import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import { MEDIA_GAME_SALES_CANDIDATE_SDK_SHA256, MEDIA_GAME_WORKPLACE_CANDIDATE_SDK_SHA256 } from '../scripts/lib/cup-media-recovery-closure.mjs';
import { MEDIA_GAME_MVP1_CANDIDATE_SDK_SHA256, MEDIA_GAME_ROSTER_CANDIDATE_SDK_SHA256, MEDIA_GAME_ROSTER_LIST_CANDIDATE_SDK_SHA256 } from '../scripts/lib/cup-media-recovery-closure.mjs';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { MEDIA_TOURNAMENT_CLUBS_CANDIDATE_SDK_SHA256, MEDIA_COMMUNITY_POINTS_CANDIDATE_SDK_SHA256, MEDIA_ORGANIZER_CANDIDATE_SDK_SHA256, MEDIA_ORGANIZER_147_SDK_SHA256,
  MEDIA_STATION_DIALOGS_CANDIDATE_SDK_SHA256, MEDIA_CUSTOMER_SHIFT_CANDIDATE_SDK_SHA256, MEDIA_CUSTOMER_PILOT_CANDIDATE_SDK_SHA256, MEDIA_CUSTOMER_DIALOGS_CANDIDATE_SDK_SHA256, MEDIA_CUSTOMER_TEAM_CANDIDATE_SDK_SHA256, MEDIA_CUSTOMER_JOURNEY_CANDIDATE_SDK_SHA256, MEDIA_CUSTOMER_OVERVIEW_CANDIDATE_SDK_SHA256, MEDIA_CUSTOMER_CONSOLE_CANDIDATE_SDK_SHA256, MEDIA_CUSTOMER_PREVIEW_CANDIDATE_SDK_SHA256, MEDIA_RECOVERY_SOURCES, verifyMediaRecoverySources, verifyMediaRecoveryCompilation, restoreEquivalentRecoveryDeclarations, verifyMediaRecoveryCandidateHash, MEDIA_RECOVERY_SDK_SHA256, MEDIA_FPR_CANDIDATE_SDK_SHA256, MEDIA_FPR_V5_CANDIDATE_SDK_SHA256, MEDIA_CUP_LEVEL_CANDIDATE_SDK_SHA256, MEDIA_CUP_LEVEL_AUDIT_CANDIDATE_SDK_SHA256, MEDIA_CUP_LEVEL_STATION_CANDIDATE_SDK_SHA256, MEDIA_TOURNAMENT_SCALE_CANDIDATE_SDK_SHA256, MEDIA_DIALOG_EXPORT_CANDIDATE_SDK_SHA256, MEDIA_LOCATION_COURTS_CANDIDATE_SDK_SHA256, MEDIA_LEAGUE_EXPORT_CANDIDATE_SDK_SHA256, MEDIA_GIFT_CERTIFICATES_CANDIDATE_SDK_SHA256, MEDIA_SCHEDULE_MARKETING_CANDIDATE_SDK_SHA256 } from '../scripts/lib/cup-media-recovery-closure.mjs';
test('actual recovery patch derives 24 reviewed sources with the pinned historical photo SDK', t => {
  assert.equal(MEDIA_RECOVERY_SOURCES.length, 24);
  const root = path.resolve(import.meta.dirname, '..'), derived = fs.mkdtempSync(path.join(os.tmpdir(), 'media-recovery-source-'));
  t.after(() => fs.rmSync(derived, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', args, { cwd: derived, stdio: ['pipe', 'pipe', 'pipe'] });
  git('init', '--quiet');
  const baseline = '83b1c17bc4c5edaec65387b25b5695e48337c3cf';
  const baselineFiles = new Set(execFileSync('git', ['ls-tree', '-r', '--name-only', baseline], { cwd: root, encoding: 'utf8' }).trim().split('\n'));
  for (const file of MEDIA_RECOVERY_SOURCES) {
    if (!baselineFiles.has(file)) continue; // Only verified new reader modules may be absent.
    const body = execFileSync('git', ['show', `${baseline}:${file}`], { cwd: root, stdio: ['pipe', 'pipe', 'pipe'], maxBuffer: 16 * 1024 * 1024 });
    fs.mkdirSync(path.dirname(path.join(derived, file)), { recursive: true }); fs.writeFileSync(path.join(derived, file), body);
  }
  git('add', '.');
  git('apply', '--index', '--unidiff-zero', path.join(root, 'deploy/recovery/support-media-custody-83.patch'));
  verifyMediaRecoverySources(root, derived, MEDIA_RECOVERY_SOURCES);
  assert.throws(() => verifyMediaRecoverySources(root, derived, [...MEDIA_RECOVERY_SOURCES, 'src/foreign.ts']), /closure/);
  for (const file of ['src/integrations/viva/viva-request-governor.service.ts', 'src/integrations/viva/viva-tournaments.service.ts',
    'src/support/dto/confirm-max-station-contact.dto.ts']) {
    const target = path.join(derived, file), original = fs.readFileSync(target);
    fs.appendFileSync(target, '\n// stale governor\n');
    assert.throws(() => verifyMediaRecoverySources(root, derived, MEDIA_RECOVERY_SOURCES), /source drift/);
    fs.writeFileSync(target, original);
  }
});
test('tournament club filters do not replace the historical recovery panel', () => {
  const candidate = MEDIA_TOURNAMENT_CLUBS_CANDIDATE_SDK_SHA256;
  for (const name of ['phab-admin-panel.js', 'client-sdk/phab-admin-panel.js']) {
    verifyMediaRecoveryCandidateHash(name, candidate, MEDIA_RECOVERY_SDK_SHA256);
    assert.throws(() => verifyMediaRecoveryCandidateHash(name, candidate, candidate), /recovery SDK drift/);
    const drift = (candidate[0] === '0' ? '1' : '0') + candidate.slice(1);
    assert.throws(() => verifyMediaRecoveryCandidateHash(name, drift, MEDIA_RECOVERY_SDK_SHA256), /candidate SDK drift/);
  }
});

test('organizer candidate panels preserve the exact historical media rollback', () => {
  for (const name of ['phab-admin-panel.js', 'client-sdk/phab-admin-panel.js']) {
    for (const hash of [MEDIA_ORGANIZER_CANDIDATE_SDK_SHA256, MEDIA_ORGANIZER_147_SDK_SHA256]) {
      verifyMediaRecoveryCandidateHash(name, hash, MEDIA_RECOVERY_SDK_SHA256);
      assert.throws(() => verifyMediaRecoveryCandidateHash(name, hash, hash), /recovery SDK drift/);
      const drift = (hash.startsWith('0') ? '1' : '0') + hash.slice(1);
      assert.throws(() => verifyMediaRecoveryCandidateHash(name, drift, MEDIA_RECOVERY_SDK_SHA256), /candidate SDK drift/);
    }
  }
});

test('SDK compatibility permits only the exact historical, FPR, CUP level and rating journal candidates; backend parity remains exact', () => {
  for (const name of ['phab-admin-panel.js', 'client-sdk/phab-admin-panel.js']) {
    verifyMediaRecoveryCandidateHash(name, MEDIA_STATION_DIALOGS_CANDIDATE_SDK_SHA256, MEDIA_RECOVERY_SDK_SHA256);
    assert.throws(() => verifyMediaRecoveryCandidateHash(name, MEDIA_STATION_DIALOGS_CANDIDATE_SDK_SHA256,
      MEDIA_STATION_DIALOGS_CANDIDATE_SDK_SHA256), /recovery SDK drift/);
    verifyMediaRecoveryCandidateHash(name, MEDIA_GIFT_CERTIFICATES_CANDIDATE_SDK_SHA256, MEDIA_RECOVERY_SDK_SHA256);
    verifyMediaRecoveryCandidateHash(name, MEDIA_SCHEDULE_MARKETING_CANDIDATE_SDK_SHA256, MEDIA_RECOVERY_SDK_SHA256);
    verifyMediaRecoveryCandidateHash(name, MEDIA_COMMUNITY_POINTS_CANDIDATE_SDK_SHA256, MEDIA_RECOVERY_SDK_SHA256);
    assert.throws(() => verifyMediaRecoveryCandidateHash(name, MEDIA_COMMUNITY_POINTS_CANDIDATE_SDK_SHA256,
      MEDIA_COMMUNITY_POINTS_CANDIDATE_SDK_SHA256), /recovery SDK drift/);
    verifyMediaRecoveryCandidateHash(name, MEDIA_CUSTOMER_SHIFT_CANDIDATE_SDK_SHA256, MEDIA_RECOVERY_SDK_SHA256);
    assert.throws(() => verifyMediaRecoveryCandidateHash(name, MEDIA_CUSTOMER_SHIFT_CANDIDATE_SDK_SHA256,
      MEDIA_CUSTOMER_SHIFT_CANDIDATE_SDK_SHA256), /recovery SDK drift/);
    verifyMediaRecoveryCandidateHash(name, MEDIA_CUSTOMER_PILOT_CANDIDATE_SDK_SHA256, MEDIA_RECOVERY_SDK_SHA256);
    assert.throws(() => verifyMediaRecoveryCandidateHash(name, MEDIA_CUSTOMER_PILOT_CANDIDATE_SDK_SHA256,
      MEDIA_CUSTOMER_PILOT_CANDIDATE_SDK_SHA256), /recovery SDK drift/);
    verifyMediaRecoveryCandidateHash(name, MEDIA_CUSTOMER_DIALOGS_CANDIDATE_SDK_SHA256, MEDIA_RECOVERY_SDK_SHA256);
    assert.throws(() => verifyMediaRecoveryCandidateHash(name, MEDIA_CUSTOMER_DIALOGS_CANDIDATE_SDK_SHA256,
      MEDIA_CUSTOMER_DIALOGS_CANDIDATE_SDK_SHA256), /recovery SDK drift/);
    verifyMediaRecoveryCandidateHash(name, MEDIA_CUSTOMER_TEAM_CANDIDATE_SDK_SHA256, MEDIA_RECOVERY_SDK_SHA256);
    assert.throws(() => verifyMediaRecoveryCandidateHash(name, MEDIA_CUSTOMER_TEAM_CANDIDATE_SDK_SHA256,
      MEDIA_CUSTOMER_TEAM_CANDIDATE_SDK_SHA256), /recovery SDK drift/);
    verifyMediaRecoveryCandidateHash(name, MEDIA_CUSTOMER_JOURNEY_CANDIDATE_SDK_SHA256, MEDIA_RECOVERY_SDK_SHA256);
    assert.throws(() => verifyMediaRecoveryCandidateHash(name, MEDIA_CUSTOMER_JOURNEY_CANDIDATE_SDK_SHA256,
      MEDIA_CUSTOMER_JOURNEY_CANDIDATE_SDK_SHA256), /recovery SDK drift/);
    verifyMediaRecoveryCandidateHash(name, MEDIA_CUSTOMER_OVERVIEW_CANDIDATE_SDK_SHA256, MEDIA_RECOVERY_SDK_SHA256);
    assert.throws(() => verifyMediaRecoveryCandidateHash(name, MEDIA_CUSTOMER_OVERVIEW_CANDIDATE_SDK_SHA256,
      MEDIA_CUSTOMER_OVERVIEW_CANDIDATE_SDK_SHA256), /recovery SDK drift/);
    verifyMediaRecoveryCandidateHash(name, MEDIA_CUSTOMER_CONSOLE_CANDIDATE_SDK_SHA256, MEDIA_RECOVERY_SDK_SHA256);
    assert.throws(() => verifyMediaRecoveryCandidateHash(name, MEDIA_CUSTOMER_CONSOLE_CANDIDATE_SDK_SHA256,
      MEDIA_CUSTOMER_CONSOLE_CANDIDATE_SDK_SHA256), /recovery SDK drift/);
    verifyMediaRecoveryCandidateHash(name, MEDIA_CUSTOMER_PREVIEW_CANDIDATE_SDK_SHA256, MEDIA_RECOVERY_SDK_SHA256);
    assert.throws(() => verifyMediaRecoveryCandidateHash(name, MEDIA_CUSTOMER_PREVIEW_CANDIDATE_SDK_SHA256,
      MEDIA_CUSTOMER_PREVIEW_CANDIDATE_SDK_SHA256), /recovery SDK drift/);
    verifyMediaRecoveryCandidateHash(name, MEDIA_LEAGUE_EXPORT_CANDIDATE_SDK_SHA256, MEDIA_RECOVERY_SDK_SHA256);
    verifyMediaRecoveryCandidateHash(name, MEDIA_LOCATION_COURTS_CANDIDATE_SDK_SHA256, MEDIA_RECOVERY_SDK_SHA256);
    verifyMediaRecoveryCandidateHash(name, MEDIA_DIALOG_EXPORT_CANDIDATE_SDK_SHA256, MEDIA_RECOVERY_SDK_SHA256);
    verifyMediaRecoveryCandidateHash(name, MEDIA_TOURNAMENT_SCALE_CANDIDATE_SDK_SHA256, MEDIA_RECOVERY_SDK_SHA256);
    verifyMediaRecoveryCandidateHash(name, MEDIA_FPR_CANDIDATE_SDK_SHA256, MEDIA_RECOVERY_SDK_SHA256);
    verifyMediaRecoveryCandidateHash(name, MEDIA_FPR_V5_CANDIDATE_SDK_SHA256, MEDIA_RECOVERY_SDK_SHA256);
    assert.throws(() => verifyMediaRecoveryCandidateHash(name, MEDIA_FPR_V5_CANDIDATE_SDK_SHA256,
      MEDIA_FPR_V5_CANDIDATE_SDK_SHA256), /recovery SDK drift/);
    verifyMediaRecoveryCandidateHash(name, MEDIA_RECOVERY_SDK_SHA256, MEDIA_RECOVERY_SDK_SHA256);
    verifyMediaRecoveryCandidateHash(name, MEDIA_CUP_LEVEL_CANDIDATE_SDK_SHA256, MEDIA_RECOVERY_SDK_SHA256);
    verifyMediaRecoveryCandidateHash(name, MEDIA_CUP_LEVEL_AUDIT_CANDIDATE_SDK_SHA256, MEDIA_RECOVERY_SDK_SHA256);
    verifyMediaRecoveryCandidateHash(name, MEDIA_CUP_LEVEL_STATION_CANDIDATE_SDK_SHA256, MEDIA_RECOVERY_SDK_SHA256);
    assert.throws(() => verifyMediaRecoveryCandidateHash(name, MEDIA_RECOVERY_SDK_SHA256, MEDIA_CUP_LEVEL_AUDIT_CANDIDATE_SDK_SHA256), /recovery SDK drift/);
    assert.throws(() => verifyMediaRecoveryCandidateHash(name, MEDIA_CUP_LEVEL_CANDIDATE_SDK_SHA256, MEDIA_FPR_CANDIDATE_SDK_SHA256), /recovery SDK drift/);
    assert.throws(() => verifyMediaRecoveryCandidateHash(name, '0'.repeat(64), MEDIA_RECOVERY_SDK_SHA256), /candidate SDK drift/);
    assert.throws(() => verifyMediaRecoveryCandidateHash(name, MEDIA_FPR_CANDIDATE_SDK_SHA256, '0'.repeat(64)), /recovery SDK drift/);
  }
  assert.throws(() => verifyMediaRecoveryCandidateHash('support/support.service.js', MEDIA_FPR_CANDIDATE_SDK_SHA256, MEDIA_RECOVERY_SDK_SHA256), /compiled closure mismatch/);
  assert.throws(() => verifyMediaRecoveryCandidateHash('unrelated.js', MEDIA_FPR_CANDIDATE_SDK_SHA256, MEDIA_RECOVERY_SDK_SHA256), /compiled closure mismatch/);
});
test('media-aware recovery requires the explicit reader, custody and SDK closure and forbids unrelated changes', () => {
  const row = (path, sha256) => ({ path, bytes: 1, sha256 });
  const modules = MEDIA_RECOVERY_SOURCES.filter(p => p.startsWith('src/')).map(p => p.slice(4, -3));
  const executables = modules.filter(p => p !== 'common/messages/message-attachment.types').map(p => p + '.js')
    .concat('phab-admin-panel.js', 'client-sdk/phab-admin-panel.js');
  const before = [row('unrelated/payment.js', 'unchanged')];
  const after = before.concat(executables.map(p => row(p, 'new')));
  assert.equal(verifyMediaRecoveryCompilation(before, after).length, 22);
  assert.throws(() => verifyMediaRecoveryCompilation(before,
    after.filter(p => p.path !== 'support/dto/confirm-max-station-contact.dto.js')), /incomplete/);
  for (const module of ['support/lk2-station', 'support/dto/station-event.dto']) {
    assert.throws(() => verifyMediaRecoveryCompilation(before, after.filter(p => p.path !== module + '.js')), /incomplete/);
  }
  for (const name of ['viva-request-governor.service', 'viva-tournaments.service']) {
    assert.throws(() => verifyMediaRecoveryCompilation(before, after.filter(p => p.path !== `integrations/viva/${name}.js`)), /incomplete/);
  }
  assert.throws(() => verifyMediaRecoveryCompilation(before, after.filter(p => p.path !== 'support/support-media.service.js')), /incomplete/);
  assert.throws(() => verifyMediaRecoveryCompilation(before, after.concat(row('unrelated/payment.js', 'changed'))), /expanded/);
  assert.throws(() => verifyMediaRecoveryCompilation(before, after.filter(p => p.path !== 'unrelated/payment.js')), /removed/);
});
test('only semantically equivalent union-order declarations can be restored; runtime and changed types remain closed', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'media-recovery-declarations-')); t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const original = Buffer.from('export declare const permissions: ("read" | "write")[];\n');
  const before = new Map([['unrelated.d.ts', original]]);
  fs.writeFileSync(path.join(root, 'unrelated.d.ts'), 'export declare const permissions: ("write" | "read")[];\n');
  assert.deepEqual(restoreEquivalentRecoveryDeclarations(before, root), ['unrelated.d.ts']);
  assert(fs.readFileSync(path.join(root, 'unrelated.d.ts')).equals(original));
  fs.writeFileSync(path.join(root, 'unrelated.d.ts'), 'export declare const permissions: ("admin" | "read")[];\n');
  assert.throws(() => restoreEquivalentRecoveryDeclarations(before, root), /semantics changed/);
});

test('D10 schedule and D08 roster pin exact panels without replacing the historical recovery SDK', () => {
  assert.equal(MEDIA_GAME_ROSTER_CANDIDATE_SDK_SHA256, 'd11556b3b46d787a7210834baca0ac0b460285019ae241015c96b66b716c0230');
  assert.equal(MEDIA_GAME_ROSTER_LIST_CANDIDATE_SDK_SHA256, createHash('sha256').update(fs.readFileSync(
    new URL('../client-sdk/phab-admin-panel.js', import.meta.url))).digest('hex'));
  assert.notEqual(MEDIA_GAME_ROSTER_LIST_CANDIDATE_SDK_SHA256, MEDIA_GAME_ROSTER_CANDIDATE_SDK_SHA256);
  for (const hash of [MEDIA_GAME_ROSTER_CANDIDATE_SDK_SHA256, MEDIA_GAME_ROSTER_LIST_CANDIDATE_SDK_SHA256])
    checkRosterPanel(hash);
});

function checkRosterPanel(hash) {
  assert.notEqual(hash, MEDIA_GAME_MVP1_CANDIDATE_SDK_SHA256);
  const drift = (hash[0] === '0' ? '1' : '0') + hash.slice(1);
  for (const name of ['phab-admin-panel.js', 'client-sdk/phab-admin-panel.js']) {
    verifyMediaRecoveryCandidateHash(name, hash, MEDIA_RECOVERY_SDK_SHA256);
    assert.throws(() => verifyMediaRecoveryCandidateHash(name, drift, MEDIA_RECOVERY_SDK_SHA256), /candidate SDK drift/);
    assert.throws(() => verifyMediaRecoveryCandidateHash(name, hash, hash), /recovery SDK drift/);
  }
}

test('combined CUP pilot accepts its exact panel while preserving historical recovery', () => {
  const hash = MEDIA_GAME_MVP1_CANDIDATE_SDK_SHA256;
  assert.equal(hash, '8b82d33f6f9086458f0d65fd9aa63c8e2f3accf498077919b260f90d03f67689');
  assert.notEqual(hash, MEDIA_GAME_WORKPLACE_CANDIDATE_SDK_SHA256);
  for (const name of ['phab-admin-panel.js', 'client-sdk/phab-admin-panel.js']) {
    verifyMediaRecoveryCandidateHash(name, hash, MEDIA_RECOVERY_SDK_SHA256);
    const changed = (hash[0] === '0' ? '1' : '0') + hash.slice(1);
    assert.throws(() => verifyMediaRecoveryCandidateHash(name, changed, MEDIA_RECOVERY_SDK_SHA256), /candidate SDK drift/);
    assert.throws(() => verifyMediaRecoveryCandidateHash(name, hash, hash), /recovery SDK drift/);
  }
});

test('workplace panel pins one candidate without relaxing the historical media recovery hash', () => {
  const hash = MEDIA_GAME_WORKPLACE_CANDIDATE_SDK_SHA256;
  assert.notEqual(hash, MEDIA_GAME_SALES_CANDIDATE_SDK_SHA256);
  for (const name of ['phab-admin-panel.js', 'client-sdk/phab-admin-panel.js']) {
    verifyMediaRecoveryCandidateHash(name, hash, MEDIA_RECOVERY_SDK_SHA256);
    const changed = (hash.startsWith('0') ? '1' : '0') + hash.slice(1);
    assert.throws(() => verifyMediaRecoveryCandidateHash(name, changed, MEDIA_RECOVERY_SDK_SHA256), /candidate SDK drift/);
    assert.throws(() => verifyMediaRecoveryCandidateHash(name, hash, hash), /recovery SDK drift/);
  }
});

test('game sales panel accepts only the reviewed candidate with the historical photo SDK', () => {
  const hash = MEDIA_GAME_SALES_CANDIDATE_SDK_SHA256;
  const drift = (hash.startsWith('0') ? '1' : '0') + hash.slice(1);
  for (const name of ['phab-admin-panel.js', 'client-sdk/phab-admin-panel.js']) {
    verifyMediaRecoveryCandidateHash(name, hash, MEDIA_RECOVERY_SDK_SHA256);
    assert.throws(() => verifyMediaRecoveryCandidateHash(name, drift, MEDIA_RECOVERY_SDK_SHA256), /candidate SDK drift/);
    assert.throws(() => verifyMediaRecoveryCandidateHash(name, hash, hash), /recovery SDK drift/);
  }
});
