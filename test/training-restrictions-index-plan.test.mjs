import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

const script = readFileSync(new URL('../scripts/training-restrictions-indexes.mjs', import.meta.url), 'utf8');
const repository = readFileSync(
  new URL('../src/training-restrictions/training-restrictions.repository.ts', import.meta.url),
  'utf8'
);

test('the operator index plan covers the direction rule and event collections', () => {
  for (const name of [
    'training_direction_rule_key_uq',
    'training_direction_rule_event_idem_uq',
    'training_direction_rule_event_time_id',
    'training_direction_rule_event_key_time_id'
  ]) {
    assert.ok(script.includes(name), name);
    assert.ok(repository.includes(name), 'runtime must verify the same index: ' + name);
  }
  assert.match(script, /'training_direction_rule'/);
  assert.match(script, /'training_direction_rule_event'/);
  assert.match(script, /tenantId: 1, typeId: 1, directionId: 1/);
  assert.match(script, /\{ tenantId: 1, idempotencyKey: 1 \}/, 'direction event keys are tenant-scoped');
});

test('the runtime still verifies the legacy and catalogue indexes', () => {
  for (const name of [
    'training_level_rule_type_uq',
    'training_level_rule_event_idem_uq',
    'training_level_rule_event_time_id',
    'training_level_rule_event_type_time_id',
    'training_type_catalog_tenant_uq'
  ]) {
    assert.ok(script.includes(name), name);
    assert.ok(repository.includes(name), 'runtime must verify the same index: ' + name);
  }
});

test('the index script is verification-only by default and requires explicit apply', () => {
  assert.match(script, /const mode = process\.argv\.includes\('--apply'\) \? 'apply' : 'check'/);
  assert.match(script, /TRAINING_RESTRICTIONS_INDEX_APPLY !== 'CONFIRM'/);
  assert.doesNotMatch(script, /dropIndex|dropCollection|deleteMany/);
});
