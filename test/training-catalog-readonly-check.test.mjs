// LEVEL-02: end-to-end checks for the standalone catalogue reader CLI.
// The reader must accept both the raw provider shape (id) and the CUP shape (typeId),
// collapse duplicates, and never report a successful read for an empty/malformed answer.

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const repoRoot = fileURLToPath(new URL('..', import.meta.url));
const cli = join(repoRoot, 'scripts', 'training-catalog-readonly-check.mjs');
const work = mkdtempSync(join(tmpdir(), 'level02-reader-'));

function fixture(name, payload) {
  const path = join(work, name);
  writeFileSync(path, JSON.stringify(payload, null, 2));
  return path;
}

function run(args, env = {}) {
  const result = spawnSync(process.execPath, [cli, ...args], {
    cwd: repoRoot,
    encoding: 'utf8',
    env: { ...process.env, TRAINING_CATALOG_READONLY: '', ...env }
  });
  return {
    status: result.status,
    stdout: result.stdout ?? '',
    stderr: result.stderr ?? '',
    json: (() => {
      try {
        return JSON.parse(result.stdout);
      } catch {
        return null;
      }
    })(),
    errorJson: (() => {
      try {
        return JSON.parse(result.stderr);
      } catch {
        return null;
      }
    })()
  };
}

const providerTypes = {
  content: [
    { id: 605, name: 'Падел групповая тренировка', format: 'GROUP', deleted: false, showToUser: true, directions: [{}, {}] },
    { id: 599, name: 'Игра в падел', format: 'PERSONAL', deleted: false, showToUser: true, directions: [] },
    { id: 491, name: 'Футбольная Академия', format: 'GROUP', deleted: true, showToUser: true, directions: [{}] },
    { id: 605, name: 'Падел групповая тренировка (новое имя)', format: 'GROUP', deleted: false, showToUser: true, directions: [{}, {}] }
  ],
  observedAt: '2026-11-10T10:55:22.157Z'
};

const cupTypes = {
  types: [
    { typeId: 605, name: 'Падел групповая тренировка (новое имя)', format: 'GROUP', deleted: false, showToUser: true, directionCount: 2 },
    { typeId: 599, name: 'Игра в падел', format: 'PERSONAL', deleted: false, showToUser: true, directionCount: 0 },
    { typeId: 491, name: 'Футбольная Академия', format: 'GROUP', deleted: true, showToUser: true, directionCount: 1 }
  ],
  observedAt: '2026-11-10T10:55:22.157Z'
};

test('provider shape and CUP shape produce the same catalogue', () => {
  const fromProvider = run(['--fixture', fixture('provider.json', providerTypes)]);
  const fromCup = run(['--fixture', fixture('cup.json', cupTypes)]);
  assert.equal(fromProvider.status, 0, fromProvider.stderr);
  assert.equal(fromCup.status, 0, fromCup.stderr);
  assert.equal(fromProvider.json.totalTypes, 3);
  assert.equal(fromCup.json.totalTypes, 3, 'a typeId answer must not be read as zero types');
  assert.equal(fromProvider.json.groupTypes, 2);
  assert.equal(fromCup.json.groupTypes, 2);
  assert.equal(fromProvider.json.duplicatesCollapsed, 1, 'the repeated provider id is collapsed');
  assert.equal(fromCup.json.duplicatesCollapsed, 0);
  assert.equal(fromProvider.json.source, 'FIXTURE');
});

test('a new GROUP type is reported against a stored baseline', () => {
  const baseline = fixture('baseline.json', {
    types: [
      { typeId: 605, name: 'Падел групповая тренировка', format: 'GROUP', deleted: false, showToUser: true, directionCount: 2 },
      { typeId: 599, name: 'Игра в падел', format: 'PERSONAL', deleted: false, showToUser: true, directionCount: 0 }
    ],
    fetchedAt: new Date().toISOString()
  });
  const current = fixture('current.json', {
    types: [
      { typeId: 605, name: 'Падел групповая тренировка (новое имя)', format: 'GROUP', deleted: false, showToUser: true, directionCount: 2 },
      { typeId: 599, name: 'Игра в падел', format: 'PERSONAL', deleted: false, showToUser: true, directionCount: 0 },
      { typeId: 3002, name: 'Новый групповой тип', format: 'GROUP', deleted: false, showToUser: true, directionCount: 1 }
    ],
    fetchedAt: '2026-12-02T10:00:00.000Z'
  });
  const result = run(['--fixture', current, '--baseline', baseline]);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(result.json.diff.added, [3002]);
  assert.deepEqual(result.json.diff.renamed, [
    { typeId: 605, from: 'Падел групповая тренировка', to: 'Падел групповая тренировка (новое имя)' }
  ]);
  assert.equal(result.json.reviewRequired, true, 'a new GROUP type needs a product decision');
  assert.equal(result.json.baselineTypes, 2);
});

test('an empty or malformed answer is an error, never a successful read', () => {
  const empty = run(['--fixture', fixture('empty.json', { content: [] })]);
  assert.equal(empty.status, 1);
  assert.equal(empty.json, null, 'no success artifact is printed for an empty answer');
  assert.equal(empty.errorJson.ok, false);
  assert.match(empty.errorJson.code, /CATALOG_EMPTY/);

  const malformed = run(['--fixture', fixture('malformed.json', { content: [{ id: 'not-a-number', name: 'Битый тип' }] })]);
  assert.equal(malformed.status, 1);
  assert.equal(malformed.errorJson.ok, false);
  assert.match(malformed.errorJson.code, /CATALOG_RECORD_INVALID/);

  const unknownShape = run(['--fixture', fixture('unknown.json', { unexpected: true })]);
  assert.equal(unknownShape.status, 1);
  assert.match(unknownShape.errorJson.code, /CATALOG_SHAPE_INVALID/);
});

test('--out keeps a local evidence artifact and --live refuses without operator confirmation', () => {
  const out = join(work, 'evidence.json');
  const written = run(['--fixture', fixture('evidence-source.json', providerTypes), '--out', out]);
  assert.equal(written.status, 0, written.stderr);
  const artifact = JSON.parse(readFileSync(out, 'utf8'));
  assert.equal(artifact.totalTypes, 3);
  assert.equal(artifact.rawRecordCount, 4);
  assert.equal(artifact.duplicatesCollapsed, 1);
  assert.equal(artifact.providerRequest, null, 'a fixture run never claims a provider request');

  const refused = run(['--live']);
  assert.equal(refused.status, 3, 'a live read requires TRAINING_CATALOG_READONLY=CONFIRM');
});
