// LEVEL-02 rework: negative controls for the five independent-reader findings
// (RC-AUTH, RC-REDIRECT, RC-NESTED-PAGING, RC-REPEATED-PAGE, RC-DIRECTION-COUNT).
//
// The provider is a synthetic loopback server or a stub fetch. Nothing is written to
// Viva, CUP or Mongo; the repository is an in-memory double.
//
// Run after a build: npx tsc -p tsconfig.build.json && node --test test/training-catalog-strict-read.test.mjs

import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import http from 'node:http';
import { normalizeCatalog } from '../scripts/training-catalog-readonly-core.mjs';

const require = createRequire(import.meta.url);
const { VivaAdminService } = require('../dist/integrations/viva/viva-admin.service.js');
const { TrainingTypeCatalogService } = require('../dist/training-restrictions/training-type-catalog.service.js');

const originalFetch = globalThis.fetch;
const originalEnv = {
  MONGODB_URI: process.env.MONGODB_URI,
  VIVA_ADMIN_API_BASE_URL: process.env.VIVA_ADMIN_API_BASE_URL,
  VIVA_ADMIN_API_TOKEN: process.env.VIVA_ADMIN_API_TOKEN,
  VIVA_ADMIN_TOKEN_URL: process.env.VIVA_ADMIN_TOKEN_URL,
  VIVA_ADMIN_USERNAME: process.env.VIVA_ADMIN_USERNAME,
  VIVA_ADMIN_PASSWORD: process.env.VIVA_ADMIN_PASSWORD
};

function configure({ base = 'http://127.0.0.1:1', dynamic = false } = {}) {
  process.env.MONGODB_URI = '';
  process.env.VIVA_ADMIN_API_BASE_URL = base;
  process.env.VIVA_ADMIN_API_TOKEN = dynamic ? '' : 'synthetic-static-token';
  process.env.VIVA_ADMIN_TOKEN_URL = `${base}/synthetic-token`;
  process.env.VIVA_ADMIN_USERNAME = dynamic ? 'synthetic-user' : '';
  process.env.VIVA_ADMIN_PASSWORD = dynamic ? 'synthetic-password' : '';
}

function row(id = 605, extra = {}) {
  return { id, name: `Synthetic GROUP ${id}`, format: 'GROUP', directions: [], ...extra };
}

function stubProvider(pages) {
  const calls = [];
  globalThis.fetch = async (input, init = {}) => {
    const url = new URL(String(input));
    const index = Number(url.searchParams.get('page'));
    calls.push({ path: url.pathname, method: init.method ?? 'GET', page: index });
    return Response.json(pages[index] ?? { content: [], last: true, totalElements: 0 });
  };
  return calls;
}

function memoryRepository(seed = null) {
  const state = { snapshot: seed, saves: 0 };
  return {
    state,
    repository: {
      connect: async () => undefined,
      saveCatalog: async (snapshot) => {
        state.saves += 1;
        state.snapshot = structuredClone(snapshot);
      },
      markCatalogRefreshFailed: async (tenantId, refreshFailure) => {
        state.snapshot = { tenantId, ...state.snapshot, refreshFailure };
      },
      latestCatalog: async () => (state.snapshot ? structuredClone(state.snapshot) : null)
    }
  };
}

async function listen(handler) {
  const server = http.createServer(handler);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    base: `http://127.0.0.1:${server.address().port}`,
    close: () => new Promise((resolve) => server.close(resolve))
  };
}

test.after(() => {
  globalThis.fetch = originalFetch;
  for (const [key, value] of Object.entries(originalEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

test('RC-AUTH: a cold dynamic credential refuses before any token POST is attempted', async () => {
  configure({ dynamic: true });
  const calls = [];
  globalThis.fetch = async (input, init = {}) => {
    calls.push({ path: new URL(String(input)).pathname, method: init.method ?? 'GET' });
    throw new Error('SYNTHETIC_ATTEMPT_FENCE');
  };

  const adapter = new VivaAdminService();
  await assert.rejects(
    () => adapter.listExerciseTypes(),
    (error) => error?.code === 'VIVA_CATALOG_AUTH_UNAVAILABLE',
    'a strict read must refuse when it holds no usable authorization'
  );
  assert.deepEqual(calls, [], 'the strict read must not issue a credential or send any request');
});

test('RC-AUTH: existing static authorization still reads the catalogue', async () => {
  configure();
  const calls = stubProvider([{ content: [row()], number: 0, last: true, totalElements: 1 }]);
  const catalog = await new VivaAdminService().listExerciseTypes();
  assert.deepEqual(calls, [{ path: '/api/v1/exercises/types', method: 'GET', page: 0 }]);
  assert.equal(catalog.types.length, 1);
  assert.equal(catalog.request.method, 'GET');
});

test('D03: a cold operator refresh obtains the standard token, then reads every page', async () => {
  configure({ base: 'https://viva.test', dynamic: true });
  const calls = [];
  globalThis.fetch = async (input, init = {}) => {
    const url = new URL(String(input));
    const method = String(init.method ?? 'GET').toUpperCase();
    calls.push({ path: url.pathname, method });
    if (url.pathname === '/synthetic-token') {
      return Response.json({ access_token: 'synthetic-cold-access', expires_in: 3600 });
    }
    const page = Number(url.searchParams.get('page'));
    const pages = [
      { content: [row(605)], number: 0, last: false, totalPages: 2, totalElements: 2 },
      { content: [row(847)], number: 1, last: true, totalPages: 2, totalElements: 2 }
    ];
    return Response.json(pages[page]);
  };

  const stored = memoryRepository();
  const catalogue = new TrainingTypeCatalogService(stored.repository, new VivaAdminService());

  const passive = await catalogue.getCatalog();
  assert.equal(passive.view.source, 'UNAVAILABLE');
  assert.deepEqual(calls, [], 'opening the page obtains no token and calls no provider');

  const cold = await catalogue.refreshCatalog();
  assert.equal(cold.view.source, 'LIVE');
  assert.deepEqual(
    cold.types.map((type) => type.typeId),
    [605, 847],
    'the full catalogue is saved after the token is obtained'
  );
  assert.deepEqual(
    calls,
    [
      { path: '/synthetic-token', method: 'POST' },
      { path: '/api/v1/exercises/types', method: 'GET' },
      { path: '/api/v1/exercises/types', method: 'GET' }
    ],
    'the only POST is the configured token endpoint; every catalogue request stays GET'
  );

  const warm = await catalogue.refreshCatalog();
  assert.equal(warm.view.source, 'LIVE');
  assert.deepEqual(
    calls.slice(3),
    [
      { path: '/api/v1/exercises/types', method: 'GET' },
      { path: '/api/v1/exercises/types', method: 'GET' }
    ],
    'a live-process token is reused without another token POST'
  );
});

test('D03: a failed token request keeps the previous snapshot and never reads the catalogue', async () => {
  configure({ base: 'https://viva.test', dynamic: true });
  const calls = [];
  globalThis.fetch = async (input, init = {}) => {
    const url = new URL(String(input));
    calls.push({ path: url.pathname, method: String(init.method ?? 'GET').toUpperCase() });
    if (url.pathname === '/synthetic-token') {
      return new Response('denied', { status: 401 });
    }
    throw new Error('SYNTHETIC_CATALOG_READ_AFTER_FAILED_TOKEN');
  };

  const stored = memoryRepository({
    tenantId: 'iSkq6G',
    observedAt: '2026-11-10T00:00:00Z',
    fetchedAt: '2026-11-10T00:00:01Z',
    source: 'VIVA',
    providerRequest: { method: 'GET', path: '/api/v1/exercises/types', query: '?page=0&size=500' },
    types: [{ typeId: 605, name: 'retained', format: 'GROUP', deleted: false, showToUser: true, directionCount: 2 }]
  });
  const result = await new TrainingTypeCatalogService(stored.repository, new VivaAdminService()).refreshCatalog();

  assert.deepEqual(calls, [{ path: '/synthetic-token', method: 'POST' }], 'no GET without a token');
  assert.equal(result.view.source, 'CACHED');
  assert.equal(result.view.errorCode, 'VIVA_CATALOG_AUTH_UNAVAILABLE');
  assert.deepEqual(result.types.map((type) => type.typeId), [605], 'the previous successful snapshot is retained');
  assert.equal(stored.state.saves, 0);
});

test('RC-REDIRECT: a same-origin redirect to another path is refused without a second request', async () => {
  const calls = [];
  const provider = await listen((request, response) => {
    calls.push({ path: request.url, method: request.method });
    if (request.url.startsWith('/api/v1/exercises/types')) {
      response.writeHead(302, { Location: '/outside-catalogue' });
      response.end();
    } else {
      response.writeHead(200, { 'Content-Type': 'application/json' });
      response.end(JSON.stringify({ content: [row()], last: true, totalElements: 1 }));
    }
  });
  try {
    configure({ base: provider.base });
    globalThis.fetch = originalFetch;
    await assert.rejects(
      () => new VivaAdminService().listExerciseTypes(),
      (error) => error?.code === 'VIVA_CATALOG_REDIRECT'
    );
    assert.equal(calls.length, 1, 'the redirect target is never requested');
  } finally {
    await provider.close();
  }
});

test('RC-REDIRECT: a cross-origin redirect is refused without leaving the configured origin', async () => {
  const targetCalls = [];
  const target = await listen((request, response) => {
    targetCalls.push(request.url);
    response.writeHead(200, { 'Content-Type': 'application/json' });
    response.end(JSON.stringify({ content: [row()], last: true, totalElements: 1 }));
  });
  const originCalls = [];
  const origin = await listen((request, response) => {
    originCalls.push(request.url);
    response.writeHead(307, { Location: `${target.base}/not-catalogue` });
    response.end();
  });
  try {
    configure({ base: origin.base });
    globalThis.fetch = originalFetch;
    await assert.rejects(
      () => new VivaAdminService().listExerciseTypes(),
      (error) => error?.code === 'VIVA_CATALOG_REDIRECT'
    );
    assert.equal(originCalls.length, 1);
    assert.deepEqual(targetCalls, [], 'a foreign origin is never contacted');
  } finally {
    await origin.close();
    await target.close();
  }
});

test('RC-NESTED-PAGING: metadata of a wrapped page belongs to that page', async () => {
  configure();
  const calls = stubProvider([
    { result: { content: [row(605)], number: 0, totalPages: 2, totalElements: 2, last: false } },
    { result: { content: [row(847)], number: 1, totalPages: 2, totalElements: 2, last: true } }
  ]);
  const catalog = await new VivaAdminService().listExerciseTypes();
  assert.deepEqual(calls.map((call) => call.page), [0, 1]);
  assert.deepEqual(catalog.types.map((type) => type.typeId), [605, 847]);
  assert.equal(catalog.request.pages, 2);
});

test('RC-REPEATED-PAGE: two answers to page zero never become a complete catalogue', async () => {
  configure();
  const calls = stubProvider([
    { content: [row(605), row(847)], number: 0, totalPages: 2, totalElements: 4, last: false },
    { content: [row(605), row(847)], number: 0, totalPages: 2, totalElements: 4, last: true }
  ]);
  const stored = memoryRepository({
    tenantId: 'iSkq6G',
    observedAt: '2026-11-10T00:00:00Z',
    fetchedAt: '2026-11-10T00:00:01Z',
    source: 'VIVA',
    providerRequest: { method: 'GET', path: '/api/v1/exercises/types', query: '?page=0&size=500' },
    types: [{ typeId: 605, name: 'retained', format: 'GROUP', deleted: false, showToUser: true, directionCount: 2 }]
  });
  const catalogue = new TrainingTypeCatalogService(stored.repository, new VivaAdminService());
  const result = await catalogue.refreshCatalog();

  assert.equal(calls.length, 2);
  assert.notEqual(result.view.source, 'LIVE', 'two observations of page zero are not two pages');
  assert.equal(result.view.errorCode, 'VIVA_CATALOG_INCOMPLETE');
  assert.equal(stored.state.saves, 0, 'a repeated page never replaces the stored snapshot');
  assert.equal(result.types[0].typeId, 605);
});

test('a provider cannot end early or shrink its declared page or record totals', async () => {
  configure();
  for (const pages of [
    [{ content: [row()], number: 0, last: true, totalPages: 2 }],
    [
      { content: [row()], number: 0, last: false, totalPages: 3 },
      { content: [row(847)], number: 1, last: true, totalPages: 2 }
    ],
    [
      { content: [row()], number: 0, last: false, totalElements: 3 },
      { content: [row(847)], number: 1, last: true, totalElements: 2 }
    ]
  ]) {
    stubProvider(pages);
    const stored = memoryRepository();
    const result = await new TrainingTypeCatalogService(stored.repository, new VivaAdminService()).refreshCatalog();
    assert.equal(result.view.errorCode, 'VIVA_CATALOG_INCOMPLETE');
    assert.equal(stored.state.saves, 0);
  }
});

test('RC-DIRECTION-COUNT: the normalised direction count survives both shapes', () => {
  const raw = normalizeCatalog({ content: [{ ...row(), directions: [{ id: 1 }, { id: 2 }] }] });
  const cup = normalizeCatalog({ types: [{ typeId: 605, name: 'Synthetic GROUP 605', format: 'GROUP', directionCount: 2 }] });
  assert.deepEqual(cup.types, raw.types, 'a normalised directionCount must not silently become zero');
  assert.equal(cup.types[0].directionCount, 2);
});

test('the catalogue still keeps legitimate cross-page duplicates and resolves the newest record', async () => {
  configure();
  stubProvider([
    { content: [row(605, { name: 'first' }), row(847)], number: 0, totalPages: 2, totalElements: 3, last: false },
    { content: [row(605, { name: 'renamed' }), row(999)], number: 1, totalPages: 2, totalElements: 3, last: true }
  ]);
  const stored = memoryRepository();
  const catalogue = new TrainingTypeCatalogService(stored.repository, new VivaAdminService());
  const result = await catalogue.refreshCatalog();

  assert.equal(result.view.source, 'LIVE');
  assert.deepEqual(result.types.map((type) => type.typeId), [605, 847, 999]);
  assert.equal(result.types.find((type) => type.typeId === 605).name, 'renamed');
  assert.equal(stored.state.saves, 1);
});
