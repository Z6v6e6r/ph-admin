// LEVEL-02/03: importing the already accepted Viva catalogue snapshot must not read
// Viva, must not invent metadata and must not touch restriction rules. These tests are
// Mongo-free; they exercise the same core the CLI uses.
//
// Run: node --test test/training-type-catalog-import.test.mjs
// package.json is a media-custody source, so this test is intentionally not a package script.
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  CatalogImportError,
  assertSnapshotWritable,
  buildReport,
  catalogWriteFilter,
  countFormats,
  diffSnapshots,
  mergeSnapshot,
  normalizeAcceptedCatalog,
  normalizeTenantId,
  parseLoopback,
  redactMongoUri,
  rulesFingerprint,
  validateSnapshot
} from '../scripts/training-type-catalog-import-core.mjs';

const OBSERVED_AT = '2026-12-03T11:32:34.800Z';

function acceptedTypes() {
  const rows = [];
  // 18 GROUP + 4 PERSONAL = the accepted 22-type catalog shape.
  for (let index = 0; index < 18; index += 1) {
    rows.push({
      id: 1000 + index,
      name: 'group-' + index,
      format: 'GROUP',
      deleted: false,
      active: true,
      showToUser: index !== 3
    });
  }
  for (let index = 0; index < 4; index += 1) {
    rows.push({
      id: 2000 + index,
      name: 'personal-' + index,
      format: 'PERSONAL',
      deleted: false,
      active: true,
      showToUser: true
    });
  }
  return rows;
}

function acceptedPayload(overrides = {}) {
  return {
    observedAt: OBSERVED_AT,
    completeness: {
      requests: [{ method: 'GET', path: '/api/v1/exercises/types', query: '?page=0&size=10' }]
    },
    types: acceptedTypes(),
    ...overrides
  };
}

test('normalizes the accepted 22-type catalog and keeps the GET-only provenance', () => {
  const accepted = normalizeAcceptedCatalog(acceptedPayload(), { tenantId: 'iSkq6G' });
  const counts = countFormats(accepted.types);
  assert.deepEqual(counts, { total: 22, GROUP: 18, PERSONAL: 4, other: 0 });
  assert.equal(accepted.tenantId, 'iSkq6G');
  assert.equal(accepted.observedAt, OBSERVED_AT);
  assert.deepEqual(accepted.providerRequest, {
    method: 'GET',
    path: '/api/v1/exercises/types',
    query: '?page=0&size=10'
  });
  assert.deepEqual(
    accepted.types.map((type) => type.typeId),
    [...accepted.types.map((type) => type.typeId)].sort((a, b) => a - b)
  );
  assert.equal(accepted.types.find((type) => type.typeId === 1003).showToUser, false);
});

test('rejects duplicate ids, empty names, malformed timestamps and non-GET provenance', () => {
  const duplicate = acceptedPayload();
  duplicate.types[1] = { ...duplicate.types[1], id: duplicate.types[0].id };
  assert.throws(
    () => normalizeAcceptedCatalog(duplicate),
    (error) => error instanceof CatalogImportError && error.code === 'CATALOG_TYPE_ID_DUPLICATE'
  );

  const emptyName = acceptedPayload();
  emptyName.types[0] = { ...emptyName.types[0], name: '   ' };
  assert.throws(
    () => normalizeAcceptedCatalog(emptyName),
    (error) => error.code === 'CATALOG_TYPE_NAME_INVALID'
  );

  assert.throws(
    () => normalizeAcceptedCatalog(acceptedPayload({ observedAt: 'not-a-date' })),
    (error) => error.code === 'CATALOG_OBSERVED_AT_INVALID'
  );

  assert.throws(
    () =>
      normalizeAcceptedCatalog(
        acceptedPayload({
          completeness: { requests: [{ method: 'POST', path: '/api/v1/exercises/types', query: '' }] }
        })
      ),
    (error) => error.code === 'CATALOG_NOT_GET_ONLY'
  );
});

test('selects the catalogue GET even when the first recorded request was the token POST', () => {
  const payload = acceptedPayload({
    completeness: {
      requests: [
        { method: 'POST', path: '/realms/prod/protocol/openid-connect/token', status: 200 },
        { method: 'GET', path: '/api/v1/exercises/types', query: '?page=0&size=500', status: 200 }
      ]
    }
  });
  const accepted = normalizeAcceptedCatalog(payload, { tenantId: 'iSkq6G' });
  assert.deepEqual(accepted.providerRequest, {
    method: 'GET',
    path: '/api/v1/exercises/types',
    query: '?page=0&size=500'
  });
  assert.equal(countFormats(accepted.types).GROUP, 18);
});

test('refuses a payload whose tenant differs from the target tenant', () => {
  assert.throws(
    () => normalizeAcceptedCatalog({ ...acceptedPayload(), tenantId: 'other-tenant' }, { tenantId: 'iSkq6G' }),
    (error) => error.code === 'TENANT_MISMATCH'
  );
  assert.equal(normalizeTenantId(undefined), 'iSkq6G');
});

test('merges directionCount from the stored snapshot instead of inventing it', () => {
  const accepted = normalizeAcceptedCatalog(acceptedPayload(), { tenantId: 'iSkq6G' });
  const existing = {
    tenantId: 'iSkq6G',
    source: 'VIVA',
    observedAt: '2026-11-10T10:55:22.157Z',
    fetchedAt: '2026-11-10T10:55:22.157Z',
    providerRequest: { method: 'GET', path: '/api/v1/exercises/types', query: '?page=0&size=500' },
    types: accepted.types.map((type) => ({ ...type, directionCount: type.typeId % 7 }))
  };
  const { snapshot, resolution } = mergeSnapshot({
    accepted,
    existing,
    fetchedAt: '2026-12-03T14:50:00.000Z'
  });
  assert.equal(snapshot.types.length, 22);
  assert.equal(resolution.unresolved.length, 0);
  assert.equal(resolution.resolvedFromExisting.length, 22);
  for (const type of snapshot.types) {
    assert.equal(type.directionCount, type.typeId % 7);
  }
  validateSnapshot(snapshot);
});

test('fails closed when directionCount is unknown and no target snapshot exists', () => {
  const accepted = normalizeAcceptedCatalog(acceptedPayload(), { tenantId: 'iSkq6G' });
  assert.throws(
    () => mergeSnapshot({ accepted, existing: null, fetchedAt: '2026-12-03T14:50:00.000Z' }),
    (error) =>
      error.code === 'DIRECTION_COUNT_UNRESOLVED' &&
      Array.isArray(error.details.typeIds) &&
      error.details.typeIds.length === 22
  );

  const { snapshot } = mergeSnapshot({
    accepted,
    existing: null,
    fetchedAt: '2026-12-03T14:50:00.000Z',
    unresolvedDirectionCount: 'zero'
  });
  assert.equal(snapshot.types.every((type) => type.directionCount === 0), true);
});

test('a stored snapshot that is not newer is never overwritten', () => {
  const accepted = normalizeAcceptedCatalog(acceptedPayload(), { tenantId: 'iSkq6G' });
  const { snapshot } = mergeSnapshot({
    accepted,
    existing: null,
    fetchedAt: '2026-12-03T14:50:00.000Z',
    unresolvedDirectionCount: 'zero'
  });
  const newer = { ...snapshot, fetchedAt: '2026-12-03T15:00:00.000Z' };
  assert.throws(
    () => assertSnapshotWritable(newer, snapshot),
    (error) => error.code === 'SNAPSHOT_NOT_NEWER'
  );
  assert.equal(assertSnapshotWritable(null, snapshot), true);
});

test('a later import timestamp cannot replace a fresher catalog observation', () => {
  const accepted = normalizeAcceptedCatalog(acceptedPayload(), { tenantId: 'iSkq6G' });
  const { snapshot } = mergeSnapshot({
    accepted,
    existing: null,
    fetchedAt: '2026-12-03T14:00:00.000Z',
    unresolvedDirectionCount: 'zero'
  });
  const existing = {
    ...snapshot,
    observedAt: '2026-12-03T12:00:00.000Z',
    fetchedAt: '2026-12-03T13:00:00.000Z'
  };
  assert.throws(
    () => assertSnapshotWritable(existing, snapshot),
    (error) => error.code === 'SNAPSHOT_NOT_NEWER'
  );
});

test('diff reports added, removed, renamed and changed types', () => {
  const accepted = normalizeAcceptedCatalog(acceptedPayload(), { tenantId: 'iSkq6G' });
  const { snapshot } = mergeSnapshot({
    accepted,
    existing: null,
    fetchedAt: '2026-12-03T14:50:00.000Z',
    unresolvedDirectionCount: 'zero'
  });
  const previous = {
    ...snapshot,
    types: snapshot.types
      .filter((type) => type.typeId !== 1000)
      .map((type) =>
        type.typeId === 1001
          ? { ...type, name: 'old-name', deleted: true }
          : type
      )
      .concat([{ typeId: 999, name: 'gone', format: 'GROUP', deleted: false, showToUser: true, directionCount: 1 }])
  };
  const diff = diffSnapshots(previous, snapshot);
  assert.deepEqual(diff.added, [1000]);
  assert.deepEqual(diff.removed, [999]);
  assert.deepEqual(diff.renamed, [{ typeId: 1001, from: 'old-name', to: 'group-1' }]);
  assert.deepEqual(diff.changed, [{ typeId: 1001, fields: ['deleted'] }]);
});

test('rules fingerprint is order-independent and changes with the rule content', () => {
  const rule = (typeId, minLevel, maxLevel) => ({
    typeId,
    minLevel,
    maxLevel,
    revision: 3,
    schemaVersion: 1,
    updatedAt: '2026-12-01T00:00:00.000Z',
    updatedBy: { id: 'admin-1' },
    lastEventId: 'event-' + typeId
  });
  const first = rulesFingerprint([rule(605, 2, 4), rule(847, 1, 5)]);
  const reordered = rulesFingerprint([rule(847, 1, 5), rule(605, 2, 4)]);
  assert.equal(first, reordered);
  assert.notEqual(first, rulesFingerprint([rule(605, 2, 4.5), rule(847, 1, 5)]));
});

test('the write guard targets exactly the inspected catalog row', () => {
  assert.deepEqual(catalogWriteFilter('iSkq6G', { fetchedAt: '2026-12-03T11:00:00.000Z' }), {
    tenantId: 'iSkq6G',
    fetchedAt: '2026-12-03T11:00:00.000Z'
  });
  assert.deepEqual(catalogWriteFilter('iSkq6G', null), {
    tenantId: 'iSkq6G',
    $or: [{ fetchedAt: { $exists: false } }, { fetchedAt: null }]
  });
  assert.throws(
    () => catalogWriteFilter('iSkq6G', { fetchedAt: 'nope' }),
    (error) => error.code === 'STORED_SNAPSHOT_INVALID'
  );
});

test('report keeps rules metadata visible and marks the snapshot hash', () => {
  const accepted = normalizeAcceptedCatalog(acceptedPayload(), { tenantId: 'iSkq6G' });
  const { snapshot, resolution } = mergeSnapshot({
    accepted,
    existing: null,
    fetchedAt: '2026-12-03T14:50:00.000Z',
    unresolvedDirectionCount: 'zero'
  });
  const report = buildReport({
    mode: 'check',
    database: 'games',
    snapshot,
    existing: null,
    diff: { added: [], removed: [], renamed: [], changed: [] },
    resolution,
    rules: [],
    metaRevision: 7,
    rulesSha256: 'f'.repeat(64),
    provenance: null
  });
  assert.equal(report.totalTypes, 22);
  assert.equal(report.groupTypes, 18);
  assert.equal(report.personalTypes, 4);
  assert.equal(report.existing.present, false);
  assert.equal(report.rules.revision, 7);
  assert.equal(report.applied, false);
  assert.match(report.snapshotSha256, /^[0-9a-f]{64}$/);
});

test('loopback detection and URI redaction never expose credentials', () => {
  assert.equal(parseLoopback('mongodb://127.0.0.1:27017/?replicaSet=rs0'), true);
  assert.equal(parseLoopback('mongodb://localhost:27017/games'), true);
  assert.equal(parseLoopback('mongodb://db.example.com:27017/games'), false);
  assert.equal(redactMongoUri('mongodb://user:secret@db.example.com/games'), 'mongodb://***:***@db.example.com/games');
  assert.doesNotMatch(redactMongoUri('mongodb://user:secret@db.example.com/games'), /secret/);
});
