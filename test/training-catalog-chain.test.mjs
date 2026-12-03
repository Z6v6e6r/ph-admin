// LEVEL-02: the real adapter -> standalone reader -> catalogue chain, exercised against a
// synthetic Viva provider. No provider, CUP or Mongo state is touched.
//
// Run after a build: npx tsc -p tsconfig.build.json && node --test test/training-catalog-chain.test.mjs

import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import {
  assertLiveCatalog,
  normalizeCatalog
} from '../scripts/training-catalog-readonly-core.mjs';

process.env.VIVA_ADMIN_API_BASE_URL = 'https://viva.test';
process.env.VIVA_ADMIN_API_TOKEN = 'synthetic-read-only-token';
process.env.MONGODB_URI = '';

const require = createRequire(import.meta.url);
const { VivaAdminService } = require('../dist/integrations/viva/viva-admin.service.js');
const { TrainingTypeCatalogService } = require('../dist/training-restrictions/training-type-catalog.service.js');

const originalFetch = globalThis.fetch;

function type(id, name, format, extra = {}) {
  return { id, name, format, deleted: false, showToUser: true, directions: [], ...extra };
}

function page(content, index, totalPages, totalElements, last) {
  return { content, number: index, size: 500, totalPages, totalElements, last };
}

function createProvider(pages) {
  const calls = [];
  const fetchImpl = async (input, init = {}) => {
    const url = new URL(String(input));
    assert.equal(url.pathname, '/api/v1/exercises/types', 'the adapter must only read the catalogue path');
    const pageIndex = Number(url.searchParams.get('page') ?? '0');
    calls.push({ method: init.method ?? 'GET', page: pageIndex, query: url.search });
    const body = pages[pageIndex];
    if (!body) {
      return new Response(JSON.stringify({ content: [], totalElements: 0, last: true }), { status: 200 });
    }
    return new Response(JSON.stringify(body), {
      status: 200,
      headers: { 'content-type': 'application/json' }
    });
  };
  return { calls, fetchImpl };
}

function createRepository(seed = null) {
  const calls = [];
  const state = { snapshot: seed, saves: 0 };
  return {
    calls,
    state,
    repository: {
      connect: async () => { calls.push('connect'); },
      saveCatalog: async (snapshot) => {
        calls.push('saveCatalog');
        state.saves += 1;
        state.snapshot = snapshot;
      },
      markCatalogRefreshFailed: async (tenantId, refreshFailure) => {
        state.snapshot = { tenantId, ...state.snapshot, refreshFailure };
      },
      latestCatalog: async () => {
        calls.push('latestCatalog');
        return state.snapshot;
      }
    }
  };
}

function useProvider(provider) {
  globalThis.fetch = provider.fetchImpl;
}

function restoreFetch() {
  globalThis.fetch = originalFetch;
}

test.after(() => {
  restoreFetch();
});

test('the adapter pages through the whole catalogue and treats typeId as the same id as id', async () => {
  const provider = createProvider([
    page([type(605, 'Падел групповая тренировка', 'GROUP'), type(847, 'Игра+Тренер', 'GROUP')], 0, 3, 7, false),
    page([type(599, 'Игра в падел', 'PERSONAL'), type(3002, 'Новый групповой тип', 'group')], 1, 3, 7, false),
    page([
      type(491, 'Футбольная Академия', 'GROUP', { deleted: true }),
      type(2572, 'Резидентство', 'GROUP'),
      type(605, 'Падел групповая тренировка (новое имя)', 'GROUP')
    ], 2, 3, 7, true)
  ]);
  useProvider(provider);

  const adapter = new VivaAdminService();
  const catalog = await adapter.listExerciseTypes();

  assert.equal(provider.calls.length, 3, 'a three-page catalogue needs three GET requests');
  assert.deepEqual(provider.calls.map((call) => call.page), [0, 1, 2]);
  assert.ok(provider.calls.every((call) => call.method === 'GET'), 'LEVEL-D03: every catalogue request is GET-only');
  assert.equal(catalog.request.method, 'GET');
  assert.equal(catalog.request.pages, 3);
  assert.equal(catalog.request.pageSize, 500);
  assert.equal(catalog.request.query, '?page=0&size=500');
  assert.equal(catalog.types.length, 7, 'the adapter keeps every provider record for the snapshot rule');

  // The standalone reader consumes the CUP shape (typeId) and must not see zero types.
  const normalized = normalizeCatalog(catalog);
  assert.equal(normalized.rawCount, 7);
  assert.equal(normalized.duplicateCount, 1, 'the repeated provider id is counted, not duplicated');
  assert.equal(normalized.types.length, 6);
  const ids = normalized.types.map((entry) => entry.typeId);
  assert.deepEqual(ids, [...ids].sort((left, right) => left - right));
  assert.equal(new Set(ids).size, ids.length, 'no duplicate typeId survives normalisation');
  const renamed = normalized.types.find((entry) => entry.typeId === 605);
  assert.equal(renamed.name, 'Падел групповая тренировка (новое имя)', 'the newest provider record wins');
  const added = normalized.types.find((entry) => entry.typeId === 3002);
  assert.equal(added.format, 'GROUP', 'a new GROUP type is recognised from the provider format');
  assert.equal(normalized.types.filter((entry) => entry.format === 'GROUP').length, 5);
  assert.ok(assertLiveCatalog(catalog));

  // Same records in the raw provider shape must normalise to the identical catalogue.
  const fromProviderShape = normalizeCatalog({ content: [
    type(605, 'Падел групповая тренировка', 'GROUP'),
    type(847, 'Игра+Тренер', 'GROUP')
  ] });
  const fromCupShape = normalizeCatalog({ types: [
    { typeId: 605, name: 'Падел групповая тренировка', format: 'GROUP' },
    { typeId: 847, name: 'Игра+Тренер', format: 'GROUP' }
  ] });
  assert.deepEqual(fromProviderShape.types, fromCupShape.types, 'reader id and adapter typeId must agree');

  // The catalogue consumes the adapter output and persists exactly one deduped snapshot.
  const fake = createRepository();
  const catalogue = new TrainingTypeCatalogService(fake.repository, adapter);
  const result = await catalogue.refreshCatalog();
  assert.equal(result.view.source, 'LIVE');
  assert.equal(result.view.stale, false);
  assert.equal(result.view.errorCode, null);
  assert.equal(result.types.length, 6);
  assert.equal(fake.state.saves, 1);
  assert.equal(fake.state.snapshot.providerRequest.method, 'GET');
  assert.equal(fake.state.snapshot.providerRequest.pages, 3);
  assert.equal(new Set(fake.state.snapshot.types.map((entry) => entry.typeId)).size, 6);
  assert.deepEqual(fake.calls, ['connect', 'saveCatalog', 'latestCatalog'], 'a catalogue refresh never touches rule storage');
  assert.equal((await catalogue.requireAdmissionGroupType(605)).name, 'Падел групповая тренировка (новое имя)');
  assert.equal((await catalogue.requireAdmissionGroupType(3002)).format, 'GROUP');
  restoreFetch();
});

test('a truncated provider answer fails closed instead of becoming a LIVE catalogue', async () => {
  const provider = createProvider([
    page([type(605, 'Падел групповая тренировка', 'GROUP'), type(847, 'Игра+Тренер', 'GROUP')], 0, 3, 5, false),
    page([type(599, 'Игра в падел', 'PERSONAL')], 1, 3, 5, true)
  ]);
  useProvider(provider);

  const adapter = new VivaAdminService();
  await assert.rejects(
    () => adapter.listExerciseTypes(),
    (error) => error?.code === 'VIVA_CATALOG_INCOMPLETE',
    'a provider that reports 5 records and delivers 3 is incomplete'
  );
  assert.ok(provider.calls.every((call) => call.method === 'GET'));

  const fake = createRepository();
  const catalogue = new TrainingTypeCatalogService(fake.repository, adapter);
  const missing = await catalogue.refreshCatalog();
  assert.equal(missing.view.source, 'UNAVAILABLE');
  assert.equal(missing.view.errorCode, 'VIVA_CATALOG_INCOMPLETE');
  assert.equal(fake.state.saves, 0, 'an incomplete answer never replaces the stored snapshot');

  const seeded = createRepository({
    tenantId: 'iSkq6G',
    observedAt: '2026-11-10T10:55:22.157Z',
    fetchedAt: '2026-11-10T10:55:23.000Z',
    source: 'VIVA',
    providerRequest: { method: 'GET', path: '/api/v1/exercises/types', query: '?page=0&size=500' },
    types: [
      { typeId: 605, name: 'Падел групповая тренировка', format: 'GROUP', deleted: false, showToUser: true, directionCount: 24 }
    ]
  });
  const cached = new TrainingTypeCatalogService(seeded.repository, adapter);
  const cachedResult = await cached.refreshCatalog();
  assert.equal(cachedResult.view.source, 'CACHED');
  assert.equal(cachedResult.view.errorCode, 'VIVA_CATALOG_INCOMPLETE');
  assert.equal(cachedResult.types.length, 1, 'the last accepted snapshot is preserved');
  restoreFetch();
});

test('an empty or malformed provider answer is never a LIVE catalogue', async () => {
  const emptyProvider = createProvider([page([], 0, 0, 0, true)]);
  useProvider(emptyProvider);
  const emptyAdapter = new VivaAdminService();
  await assert.rejects(
    () => emptyAdapter.listExerciseTypes(),
    (error) => error?.code === 'VIVA_CATALOG_EMPTY'
  );
  const emptyCatalogue = new TrainingTypeCatalogService(createRepository().repository, emptyAdapter);
  const emptyResult = await emptyCatalogue.refreshCatalog();
  assert.equal(emptyResult.view.source, 'UNAVAILABLE');
  assert.equal(emptyResult.view.errorCode, 'VIVA_CATALOG_EMPTY');
  assert.throws(
    () => assertLiveCatalog({ types: [], request: { method: 'GET' }, observedAt: new Date().toISOString() }),
    (error) => error?.code === 'CATALOG_EMPTY',
    'the standalone reader also refuses to call an empty answer LIVE'
  );

  const malformedProvider = createProvider([
    page([{ id: 'не-число', name: 'Битый тип', format: 'GROUP' }], 0, 1, 1, true)
  ]);
  useProvider(malformedProvider);
  const malformedAdapter = new VivaAdminService();
  await assert.rejects(
    () => malformedAdapter.listExerciseTypes(),
    (error) => error?.code === 'VIVA_CATALOG_INVALID'
  );
  const malformedCatalogue = new TrainingTypeCatalogService(createRepository().repository, malformedAdapter);
  const malformedResult = await malformedCatalogue.refreshCatalog();
  assert.equal(malformedResult.view.source, 'UNAVAILABLE');
  assert.equal(malformedResult.view.errorCode, 'VIVA_CATALOG_INVALID');
  assert.throws(
    () => normalizeCatalog({ unexpected: 'shape' }),
    (error) => error?.code === 'CATALOG_SHAPE_INVALID',
    'an unknown payload shape is not an empty catalogue'
  );
  restoreFetch();
});

test('a plain provider array is one complete GET page', async () => {
  const provider = {
    calls: [],
    fetchImpl: async (input, init = {}) => {
      provider.calls.push({ method: init.method ?? 'GET', path: new URL(String(input)).pathname });
      return new Response(JSON.stringify([type(605, 'Падел групповая тренировка', 'GROUP')]), { status: 200 });
    }
  };
  useProvider(provider);
  const adapter = new VivaAdminService();
  const catalog = await adapter.listExerciseTypes();
  assert.equal(catalog.request.path, '/api/v1/exercises/types');
  assert.deepEqual(provider.calls, [{ method: 'GET', path: '/api/v1/exercises/types' }]);
  assert.equal(normalizeCatalog(catalog).types.length, 1);
  restoreFetch();
});
