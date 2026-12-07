import assert from 'node:assert/strict';
import test from 'node:test';
import { buildMigrationPlan } from '../scripts/training-direction-migration-plan.mjs';

const tenantId = 'iSkq6G';
const catalogTypes = [
  {
    typeId: 605, name: 'Падел групповая тренировка', format: 'GROUP', deleted: false, showToUser: true,
    directionCount: 3,
    directions: [
      { directionId: 3107, name: 'Тренировка D', deleted: false },
      { directionId: 3137, name: 'Сплит D+', deleted: false },
      { directionId: 3686, name: 'Удалённое направление', deleted: true }
    ]
  },
  {
    typeId: 847, name: 'Игра+Тренер', format: 'GROUP', deleted: false, showToUser: true,
    directionCount: 1, directions: [{ directionId: 2680, name: 'Игра+Тренер D+', deleted: false }]
  },
  {
    typeId: 599, name: 'Игра в падел', format: 'PERSONAL', deleted: false, showToUser: true,
    directionCount: 0, directions: []
  }
];

test('copies a legacy category range to the existing directions only', () => {
  const plan = buildMigrationPlan({
    tenantId,
    legacyRules: [{ typeId: 605, minLevel: 2, maxLevel: 4, revision: 3 }],
    catalogTypes,
    directionRules: []
  });
  assert.deepEqual(plan.blocked, []);
  assert.equal(plan.entries.length, 2);
  assert.deepEqual(plan.entries.map((entry) => entry.directionId), [3107, 3137]);
  assert.equal(plan.entries[0].minLevel, 2);
  assert.equal(plan.entries[0].maxLevel, 4);
  assert.equal(
    plan.entries[0].idempotencyKey,
    'training-direction-migration:iSkq6G:605:3107:3',
    'the migration key is deterministic for safe reruns'
  );
  assert.ok(plan.skipped.some((entry) => entry.code === 'DIRECTION_DELETED' && entry.directionId === 3686));
});

test('a direction added later is not created by the migration', () => {
  const plan = buildMigrationPlan({
    tenantId,
    legacyRules: [{ typeId: 605, minLevel: 2, maxLevel: 4, revision: 3 }],
    catalogTypes,
    directionRules: []
  });
  assert.ok(plan.entries.every((entry) => entry.directionId !== 9999));
  assert.equal(plan.entries.length, 2);
});

test('already scoped directions are skipped, not overwritten', () => {
  const plan = buildMigrationPlan({
    tenantId,
    legacyRules: [{ typeId: 605, minLevel: 2, maxLevel: 4, revision: 3 }],
    catalogTypes,
    directionRules: [{
      tenantId, typeId: 605, directionId: 3107, minLevel: 1, maxLevel: 1, revision: 7
    }]
  });
  assert.equal(plan.entries.length, 1);
  assert.equal(plan.entries[0].directionId, 3137);
  assert.ok(plan.skipped.some((entry) => entry.code === 'ALREADY_DIRECTION_SCOPED' && entry.directionId === 3107));
});

test('a migrated direction reset later is not recreated on rerun', () => {
  const plan = buildMigrationPlan({
    tenantId,
    legacyRules: [{ typeId: 605, minLevel: 2, maxLevel: 4, revision: 3 }],
    catalogTypes,
    directionRules: [],
    migrationEvents: [{
      tenantId,
      idempotencyKey: 'training-direction-migration:iSkq6G:605:3107:3'
    }]
  });
  assert.equal(plan.entries.length, 1);
  assert.equal(plan.entries[0].directionId, 3137);
  assert.ok(plan.skipped.some((entry) => entry.code === 'ALREADY_MIGRATED' && entry.directionId === 3107));
});

test('missing direction lists block the migration instead of dropping the setting', () => {
  const plan = buildMigrationPlan({
    tenantId,
    legacyRules: [{ typeId: 605, minLevel: 2, maxLevel: 4, revision: 3 }],
    catalogTypes: [{ typeId: 605, name: 'Old', format: 'GROUP', directionCount: 24 }],
    directionRules: []
  });
  assert.equal(plan.entries.length, 0);
  assert.deepEqual(plan.blocked, [{ typeId: 605, code: 'CATALOG_DIRECTIONS_MISSING' }]);
});

test('invalid and non-group legacy targets are reported as blocked', () => {
  const plan = buildMigrationPlan({
    tenantId,
    legacyRules: [
      { typeId: 605, minLevel: 5, maxLevel: 2, revision: 1 },
      { typeId: 599, minLevel: 2, maxLevel: 4, revision: 1 },
      { typeId: 999, minLevel: 2, maxLevel: 4, revision: 1 }
    ],
    catalogTypes,
    directionRules: []
  });
  assert.ok(plan.blocked.some((entry) => entry.typeId === 605 && entry.code === 'LEGACY_RANGE_INVALID'));
  assert.ok(plan.blocked.some((entry) => entry.typeId === 599 && entry.code === 'CATALOG_TYPE_NOT_GROUP'));
  assert.ok(plan.blocked.some((entry) => entry.typeId === 999 && entry.code === 'CATALOG_TYPE_MISSING'));
});

test('foreign-tenant direction rules do not suppress this tenant migration', () => {
  const plan = buildMigrationPlan({
    tenantId,
    legacyRules: [{ typeId: 605, minLevel: 2, maxLevel: 4, revision: 3 }],
    catalogTypes,
    directionRules: [{
      tenantId: 'other-tenant', typeId: 605, directionId: 3107, minLevel: 1, maxLevel: 1, revision: 7
    }]
  });
  assert.equal(plan.entries.length, 2);
});
