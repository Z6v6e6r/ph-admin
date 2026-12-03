// Drift guard for the LEVEL/TRAINING install packet: the operator plan, the runtime
// index bootstrap, the documented collections/indexes and the env template must agree.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (relative) => readFileSync(path.join(root, relative), 'utf8');
const squash = (text) => text.replace(/\s+/g, ' ').trim();

function literalToJson(literal) {
  return JSON.parse(
    literal
      .replace(/'/g, '"')
      .replace(/([{,]\s*)([A-Za-z_$][\w$]*)\s*:/g, '$1"$2":')
  );
}

function scriptPlan() {
  const source = read('scripts/training-restrictions-indexes.mjs');
  const start = source.indexOf('const plan = [');
  assert.ok(start >= 0, 'plan block must exist in the operator index script');
  const end = source.indexOf('];', start);
  const block = squash(source.slice(start, end));
  const entries = [...block.matchAll(/\[\s*'([a-z_]+)'\s*,\s*(\{[^{}]*\})\s*,\s*(\{[^{}]*\})\s*\]/g)]
    .map((match) => {
      const options = literalToJson(match[3]);
      return {
        collection: match[1],
        name: options.name,
        key: literalToJson(match[2]),
        unique: options.unique === true
      };
    });
  assert.equal(entries.length, 5, 'operator plan must hold exactly five indexes');
  return entries;
}

function runtimePlan() {
  const source = read('src/training-restrictions/training-restrictions.repository.ts');
  const start = source.indexOf('private async ensureIndexes');
  assert.ok(start >= 0, 'ensureIndexes must exist');
  const block = squash(source.slice(start));
  const collections = new Map(
    [...block.matchAll(/const (\w+) = db\.collection<[^>]+>\('([^']+)'\)/g)]
      .map((match) => [match[1], match[2]])
  );
  const entries = [...block.matchAll(/ensureMongoIndex\(\s*(\w+)\s*,\s*(\{[^{}]*\})\s*,\s*(\{[^{}]*\})\s*\)/g)]
    .map((match) => {
      const options = literalToJson(match[3]);
      return {
        collection: collections.get(match[1]),
        name: options.name,
        key: literalToJson(match[2]),
        unique: options.unique === true
      };
    });
  assert.equal(entries.length, 5, 'runtime bootstrap must hold exactly five indexes');
  return entries;
}

const canonical = (entries) => entries
  .map((entry) => JSON.stringify({
    collection: entry.collection,
    name: entry.name,
    key: entry.key,
    unique: entry.unique
  }))
  .sort();

const PACKET = 'docs/level-03-cup-training-install-packet.md';
const ENV_EXAMPLE = 'deploy/server-147/env.147.example';
const CANDIDATE_SHA = 'aec045eccfbd1ea141b2903e3879f28d2d0fbee8';
const CANDIDATE_TREE = '77278f51f0b6e337f4eecfd3f476cc84e3e93090';
const COLLECTIONS = [
  'training_level_rule',
  'training_level_rule_event',
  'training_type_catalog',
  'training_restrictions_meta'
];
const ENV_NAMES = [
  'PLAYER_RATING_ADMIN_ENABLED',
  'TRAINING_RESTRICTIONS_ADMIN_ENABLED',
  'TRAINING_LEVEL_GUARD_ENABLED',
  'TRAINING_LEVEL_GUARD_SHADOW',
  'TRAINING_RESTRICTIONS_MONGODB_DB',
  'TRAINING_TYPE_CATALOG_MAX_STALENESS_MS',
  'VIVA_TENANT_ID'
];

test('operator plan and runtime bootstrap describe the same five indexes', () => {
  assert.deepEqual(canonical(scriptPlan()), canonical(runtimePlan()));
});

test('install packet documents every collection, index, env name and exact output', () => {
  const packet = read(PACKET);
  assert.match(packet, new RegExp(CANDIDATE_SHA));
  assert.match(packet, new RegExp(CANDIDATE_TREE));
  for (const collection of COLLECTIONS) {
    assert.ok(packet.includes(collection), 'packet must document collection ' + collection);
  }
  for (const entry of scriptPlan()) {
    assert.ok(packet.includes(entry.name), 'packet must document index ' + entry.name);
    assert.ok(packet.includes(entry.collection), 'packet must document collection ' + entry.collection);
  }
  for (const name of ENV_NAMES) {
    assert.ok(packet.includes(name), 'packet must document env ' + name);
  }
  assert.ok(packet.includes('training restrictions indexes: check OK'));
  assert.ok(packet.includes('training restrictions indexes: apply OK'));
  assert.ok(packet.includes('MONGO_INDEX_NOT_READY'));
  assert.ok(packet.includes('TRAINING_RESTRICTIONS_INDEX_APPLY=CONFIRM'));
  assert.ok(packet.includes('/api/internal/training-eligibility/evaluate'));
  assert.ok(packet.includes('GUARD_DISABLED'));
});

test('env template carries the LEVEL/TRAINING install keys', () => {
  const env = read(ENV_EXAMPLE);
  for (const name of ENV_NAMES) {
    assert.match(env, new RegExp('^' + name + '=', 'm'), 'env template must define ' + name);
  }
  assert.match(env, /^TRAINING_RESTRICTIONS_MONGODB_DB=games$/m);
  assert.match(env, /^PLAYER_RATING_ADMIN_ENABLED=false$/m);
  assert.doesNotMatch(env, /^TRAINING_ELIGIBILITY_INTEGRATION_TOKEN=./m);
});

test('documented shell blocks are syntactically valid bash', () => {
  const packet = read(PACKET);
  const blocks = [...packet.matchAll(/```(?:bash|sh)\n([\s\S]*?)```/g)].map((match) => match[1]);
  assert.ok(blocks.length >= 4, 'packet must contain the install command blocks');
  for (const block of blocks) {
    const result = spawnSync('bash', ['-n'], { input: block, encoding: 'utf8' });
    assert.equal(result.status, 0, 'bash syntax error: ' + (result.stderr || ''));
  }
});

test('install packet stays free of secrets and target credentials', () => {
  const packet = read(PACKET);
  assert.doesNotMatch(packet, /mongodb(\+srv)?:\/\/[^\s@]+@/);
  assert.doesNotMatch(packet, /CHANGE_ME/);
});
