import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { CUSTODY_FILES } from './cup-max-recovery-closure.mjs';
import ts from 'typescript';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';

export const MEDIA_RECOVERY_TS = Object.freeze([
  ...CUSTODY_FILES.map(n => `src/support/${n}.ts`),
  ...['support-media-auth', 'support-media.controller', 'support-media-download', 'support-media.interceptor',
    'support-media.service', 'support-media-store'].map(n => `src/support/${n}.ts`),
  'src/support/support.controller.ts', 'src/support/support.module.ts',
  'src/messenger/messenger.controller.ts', 'src/messenger/messenger.service.ts',
  'src/common/messages/message-attachment.types.ts',
  'src/integrations/viva/viva-request-governor.service.ts',
  'src/integrations/viva/viva-tournaments.service.ts'
]);
export const MEDIA_RECOVERY_SOURCES = Object.freeze([
  ...MEDIA_RECOVERY_TS,
  'client-sdk/phab-admin-panel.js', 'package.json', 'package-lock.json'
]);
const modules = MEDIA_RECOVERY_SOURCES.filter(p => p.startsWith('src/')).map(p => p.slice(4, -3));
const sdk = ['phab-admin-panel.js', 'client-sdk/phab-admin-panel.js'];
// The media recovery deliberately retains its reviewed historical SDK. Main also
// contains the independently released FPR artwork UI; neither arbitrary SDK drift
// nor server-module differences qualify for this exact compatibility pair.
export const MEDIA_RECOVERY_SDK_SHA256 = 'e67b6151067caffe5ee111c444ebe01d01e20274b681ee6b6ee566ff3f6609bb';
export const MEDIA_FPR_CANDIDATE_SDK_SHA256 = '3eec0814027643f0c26e15ad68d2f0e9d530eb5688b37ce2b39562eecbed9a65';
// Source #119 adds canonical level controls. The support recovery SDK remains byte-for-byte historical.
export const MEDIA_CUP_LEVEL_CANDIDATE_SDK_SHA256 = 'a8b2ed6c78ebd1c71c53b7e1a70e9dff959d408632a05e13f4afadbd8e329542';
// The reviewed staff-rating journal changes the candidate SDK only. Recovery keeps the historical SDK.
export const MEDIA_CUP_LEVEL_AUDIT_CANDIDATE_SDK_SHA256 = '7290b3cc35883e93981aa6452290c5b8b07a7600b2f1dc97f48ab32cff2a3426';
// Station-scoped rating edits add the acting station to the candidate SDK only.
export const MEDIA_CUP_LEVEL_STATION_CANDIDATE_SDK_SHA256 = '8eeb4c8d6f3ddf26ddb85c8a300065ccd6520468e9aceefa20d0a3bcfa5a1257';
// The tournament mechanics roster updates only the candidate SDK display.
export const MEDIA_CUP_MECHANICS_ROSTER_CANDIDATE_SDK_SHA256 = '49c9a53ba18a04010f4ff9b9c16b949126dbd0a3f445eb00fca7994d1292c06e';
// The 147 release preserves the already deployed tournament scale overlay.
const MEDIA_CUP_147_MECHANICS_ROSTER_SDK_SHA256 = '10ab675d206af455ec0e91bae1fe5c6e5326909a4e910b32f6d5ad6fc6cdc532';
// Viva selection opens the current CUP rating in the candidate SDK.
const MEDIA_CUP_VIVA_RATING_CARD_SDK_SHA256 = '8608e0052bbadd80b40825b1a907e57525e1e78c7298906134a3f135eadedae3';
const MEDIA_LOCATION_COURTS_147_SDK_SHA256 = 'a80b3f3af64e1cc211f0f774310575ab9be35a2acb5bcd5f691ce3fe8b492663';
const digest = body => createHash('sha256').update(body).digest('hex');

export function verifyMediaRecoveryCandidateHash(name, candidateSha256, recoverySha256) {
  if (sdk.includes(name)) {
    assert.equal(recoverySha256, MEDIA_RECOVERY_SDK_SHA256, 'Media recovery SDK drift');
    assert.ok([MEDIA_RECOVERY_SDK_SHA256, MEDIA_FPR_CANDIDATE_SDK_SHA256,
      MEDIA_CUP_LEVEL_CANDIDATE_SDK_SHA256, MEDIA_CUP_LEVEL_AUDIT_CANDIDATE_SDK_SHA256,
      MEDIA_CUP_LEVEL_STATION_CANDIDATE_SDK_SHA256,
      MEDIA_CUP_MECHANICS_ROSTER_CANDIDATE_SDK_SHA256,
      MEDIA_CUP_147_MECHANICS_ROSTER_SDK_SHA256,
      MEDIA_CUP_VIVA_RATING_CARD_SDK_SHA256,
      MEDIA_LOCATION_COURTS_147_SDK_SHA256].includes(candidateSha256), 'Unreviewed candidate SDK drift');
    return;
  }
  assert.equal(candidateSha256, recoverySha256, 'Candidate/media recovery compiled closure mismatch');
}

function canonicalDeclaration(body) {
  const file = ts.createSourceFile('declaration.d.ts', body, ts.ScriptTarget.Latest, true);
  assert.equal(file.parseDiagnostics.length, 0, 'Invalid recovery declaration');
  const printer = ts.createPrinter({ removeComments: true });
  const result = ts.transform(file, [context => node => {
    const visit = current => {
      const visited = ts.visitEachChild(current, visit, context);
      if (!ts.isUnionTypeNode(visited)) return visited;
      const types = [...visited.types].sort((a, b) => printer.printNode(ts.EmitHint.Unspecified, a, file)
        .localeCompare(printer.printNode(ts.EmitHint.Unspecified, b, file)));
      return ts.factory.updateUnionTypeNode(visited, types);
    };
    return ts.visitNode(node, visit);
  }]);
  try { return printer.printFile(result.transformed[0]); } finally { result.dispose(); }
}

/** Additional imports can reorder inferred type unions. Keep unrelated declaration bytes exact,
 * but only after AST equivalence (union order only) has been proved. Executables never qualify. */
export function restoreEquivalentRecoveryDeclarations(before, derivedDist) {
  const restored = [];
  for (const [name, body] of before) {
    if (modules.some(m => name === m + '.d.ts')) continue;
    const file = path.join(derivedDist, name), next = fs.readFileSync(file);
    if (body.equals(next)) continue;
    assert.equal(canonicalDeclaration(body.toString()), canonicalDeclaration(next.toString()), 'Unrelated declaration semantics changed');
    fs.writeFileSync(file, body); restored.push(name);
  }
  return restored;
}

export function verifyMediaRecoverySources(source, derived, changed) {
  assert.deepEqual([...changed].sort(), [...MEDIA_RECOVERY_SOURCES].sort(), 'Media recovery source closure expanded or incomplete');
  for (const name of changed) {
    const candidate = fs.readFileSync(path.join(source, name)), recovery = fs.readFileSync(path.join(derived, name));
    if (name === 'client-sdk/phab-admin-panel.js') verifyMediaRecoveryCandidateHash(name, digest(candidate), digest(recovery));
    else assert.ok(candidate.equals(recovery), 'Media recovery source drift');
  }
}
export function verifyMediaRecoveryCompilation(beforeRows, after) {
  const before = new Map(beforeRows.map(r => [r.path, r]));
  assert.ok(beforeRows.every(r => after.some(x => x.path === r.path)), 'Media recovery removed baseline file');
  const changed = after.filter(r => JSON.stringify(r) !== JSON.stringify(before.get(r.path)));
  const allowed = new Set([...modules.flatMap(m => ['js', 'd.ts', 'js.map'].map(ext => `${m}.${ext}`)), ...sdk]);
  assert.ok(changed.every(r => allowed.has(r.path)), 'Media recovery compiled closure expanded');
  const executable = changed.filter(r => r.path.endsWith('.js'));
  const required = [...modules.filter(m => m !== 'common/messages/message-attachment.types').map(m => m + '.js'), ...sdk].sort();
  assert.deepEqual(executable.map(r => r.path).sort(), required, 'Media recovery reader/custody closure incomplete');
  return executable;
}

const C06_RECOVERY_PROFILE = 'deploy/recovery/c06-media-recovery.json';
const C06_RECOVERY_SOURCE_DELTA = Object.freeze([
  'docs/support/c06-viva-durable-ack.md', 'src/support/support-persistence.service.ts',
  'src/support/support-viva-callback.ts', 'src/support/support.controller.ts',
  'src/support/support.service.ts', 'src/support/support.types.ts', 'test/support-viva-durable-ack.mongodb.test.ts'
].sort());
const C06_RECOVERY_TOOL_DELTA = new Set([
  C06_RECOVERY_PROFILE, 'docs/support/c06-media-recovery.md', 'scripts/lib/cup-media-recovery-closure.mjs',
  'scripts/prepare-cup-runtime-release.mjs', 'test/support-media-recovery-closure.test.mjs',
  'test/support-media-recovery.test.mjs', '.github/workflows/cup-c06-media-recovery.yml'
]);

/** Use a complete C06-capable runtime from its serving B21 base. The older overlay
 * has no C06 reader, and replacing only its files cannot preserve later Viva contracts. */
export function resolveC06MediaRecovery(source) {
  const profilePath = path.join(source, C06_RECOVERY_PROFILE);
  if (!fs.existsSync(profilePath)) return null;
  const profile = JSON.parse(fs.readFileSync(profilePath, 'utf8'));
  const { schema, baselineCommit, runtimeCommit, runtimeTree } = profile;
  assert.deepEqual(Object.keys(profile).sort(), ['baselineCommit', 'runtimeCommit', 'runtimeTree', 'schema']);
  assert.equal(schema, 'PHAB_CUP_C06_MEDIA_RECOVERY_PROFILE_V1');
  for (const hash of [baselineCommit, runtimeCommit, runtimeTree]) {
    assert.match(hash, /^[a-f0-9]{40}$/);
  }

  const git = (...args) => execFileSync('git', args, { cwd: source, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  assert.equal(git('rev-parse', runtimeCommit + '^{tree}'), runtimeTree, 'C06 recovery tree drift');
  assert.equal(git('merge-base', 'HEAD', runtimeCommit), runtimeCommit, 'C06 recovery must belong to candidate ancestry');
  assert.equal(git('show', '-s', '--format=%P', runtimeCommit), baselineCommit, 'C06 recovery parent drift');
  const files = text => text ? text.split('\n').sort() : [];
  assert.deepEqual(files(git('diff', '--name-only', baselineCommit, runtimeCommit)), C06_RECOVERY_SOURCE_DELTA,
    'C06 recovery runtime source closure drift');
  const changed = files(git('diff', '--name-only', runtimeCommit, '--'));
  assert.ok(changed.every(name => C06_RECOVERY_TOOL_DELTA.has(name)), 'C06 recovery candidate runtime drift');
  return profile;
}

export function verifyC06MediaRecoveryCompilation(candidate, recovery) {
  assert.deepEqual(candidate, recovery, 'C06 recovery compiled runtime differs from candidate');
  assert.ok(recovery.some(({ path }) => path === 'support/support-viva-callback.js'),
    'C06 recovery callback reader missing');
}
