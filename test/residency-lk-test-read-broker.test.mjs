import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { readFile, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { CUP_ROUTE, LK_ROUTE, createBroker, createBrokerClient } from '../scripts/lk-test-read-broker/broker.mjs';
import { createRuntime, loadCupRuntime } from '../scripts/lk-test-read-broker/runtime.mjs';

const require = createRequire(import.meta.url);
require('ts-node/register');
const { quoteFixture } = require('./residency-quote-context.test.ts');
const { buildSubscriptionProjectionFence } = require('../src/subscriptions/subscription-projection-fence.ts');
const { residencyInstanceId } = require('../src/subscriptions/residency-provider-observation.ts');
const modules = loadCupRuntime(process.env.LK_TEST_BROKER_RUNTIME_FIXTURE ?? fileURLToPath(new URL('../', import.meta.url)));
const uuid = n => '00000000-0000-4000-8000-' + String(n).padStart(12, '0');
const tenantId = 'iSkq6G', ownerId = uuid(1), residentId = uuid(20), raId = uuid(21);
const residency = '4037a3a3-e551-4f9a-a9db-1410e46b8635', ra = 'b91e14d1-fe6e-4d0b-be39-3e45ad86b759';
const brokerToken = 't'.repeat(48), quoteToken = 'q'.repeat(48), bearer = 'Bearer fixture-user';
const oldRefresh = 'https://padlhub.su/api/internal/subscriptions/residency-booking-refresh';
const isObject = value => value !== null && typeof value === 'object';
const valueAt = (row, key) => key.split('.').reduce((value, part) => value?.[part], row);

function selected(row, projection) {
  const entries = Object.entries(projection).filter(([, value]) => value);
  if (!entries.length) {
    const { _id, ...copy } = structuredClone(row);
    return copy;
  }
  const copy = {};
  for (const [key] of entries) {
    const value = valueAt(row, key);
    if (value === undefined) continue;
    const parts = key.split('.');
    const last = parts.pop();
    const parent = parts.reduce((container, part) => container[part] ??= {}, copy);
    parent[last] = structuredClone(value);
  }
  if (row.lk1?.decision && copy.lk1 && !copy.lk1.decision) copy.lk1.decision = {};
  return copy;
}

function syntheticDatabase(rows, calls) {
  return { collection(name) {
    assert.ok(Object.hasOwn(rows, name), 'unexpected database collection');
    return { find(filter, options) {
      calls.push({ operation: 'find', name, filter: structuredClone(filter), options });
      assert.equal(options.readPreference, 'primary');
      assert.deepEqual(options.readConcern, { level: 'majority' });
      return { async toArray() {
        return rows[name].filter(row => Object.entries(filter).every(([key, expected]) =>
          isObject(expected) ? expected.$in.includes(valueAt(row, key)) : valueAt(row, key) === expected
        )).slice(0, options.limit).map(row => selected(row, options.projection));
      } };
    } };
  } };
}

async function consumerTests(broker, observedPaths, setUnavailable) {
  const pinnedDir = process.env.LK1_QUOTE_CONTRACT_DIR;
  assert.ok(pinnedDir, 'Supply an isolated checkout of LK1 at #535');
  const testsDir = resolve(pinnedDir, 'scripts/tests');
  const modulePath = resolve(testsDir, '.cup-read-broker-' + randomUUID() + '.mjs');
  const original = await readFile(resolve(testsDir, 'lk1PlanRulesPreview.test.mjs'), 'utf8');
  const start = original.indexOf('function preview(options = {}) {');
  const end = original.indexOf("throw new Error('Preview state machine did not terminate');", start);
  assert.ok(start >= 0 && end > start);
  const driver = original.slice(start, original.indexOf('\n}', end) + 2)
    .replace('function preview(', 'async function previewThroughBroker(')
    .replace(
      'const evidence=options.residencyContext(ctx.residencyPending);\n      message={...message,payload:evidence,statusCode:200,responseUrl:message.url};',
      'const response=await options.broker.cupContext(ctx.auth,ctx.residencyPending.id);\n      message={...message,payload:await response.json(),statusCode:response.status,responseUrl:message.url};')
    .replace('      message = { ...message, payload: provider[ctx.step], ...(database ? {} : { statusCode: 200 }) };',
      '      let payload = provider[ctx.step];\n'
      + '      if (database) {\n'
      + '        const result = await options.broker.lkFind(ctx.auth,ctx.step,ctx.requestedIds,{receipt:ctx.brokerReceipt});\n'
      + '        if (ctx.step === "metadata") ctx.brokerReceipt = result.receipt;\n'
      + '        payload = result.rows;\n'
      + '      }\n'
      + '      message = { ...message, payload, ...(database ? {} : { statusCode: 200 }) };');
  assert.match(driver, /await options.broker.cupContext/);
  assert.match(driver, /await options.broker.lkFind/);
  await writeFile(modulePath, original + '\n' + driver
    + '\nexport { previewThroughBroker, subscription, residencyEvent, residencyComposition, residencyGlobals };\n', { flag: 'wx' });
  try {
    const { previewThroughBroker, subscription, residencyEvent, residencyComposition, residencyGlobals } =
      await import(pathToFileURL(modulePath).href);
    const passes = subscription(residency, { subscriptionId: residentId, visitsLeft: 0 });
    const raPass = subscription(ra, { subscriptionId: raId });
    const startsAt = new Date(Date.now() + 86400000).toISOString().slice(0, 10) + 'T20:30:00+03:00';
    const tournament = residencyEvent({ startsAt, tournament: true });
    const settings = { broker, composition: residencyComposition, globals: residencyGlobals, ids: null,
      groupExercise: tournament, eventTarget: { targetKind: 'TOURNAMENT', exerciseId: tournament.id }, planProducts: [ra] };
    const quote = (result, id) => result.quotes.find(row => row.subscriptionId === id);
    const economic = ({ evaluatedAt, expiresAt, ...row }) => row;
    const raOnly = quote(await previewThroughBroker({ ...settings, subscriptions: [raPass] }), raId);
    assert.equal(raOnly.status, 'AVAILABLE');
    for (const [subscriptions, fails] of [
      [[passes], false],
      [[passes, raPass], false],
      [[raPass, passes], false],
      [[passes, raPass], true],
      [[raPass, passes], true]
    ]) {
      setUnavailable(fails);
      observedPaths.length = 0;
      const result = await previewThroughBroker({ ...settings, subscriptions });
      assert.equal(result.quotes.length, subscriptions.length);
      assert.equal(quote(result, residentId).reasonCode,
        fails ? 'RESIDENCY_BOOKING_CONTEXT_UNAVAILABLE' : 'RESIDENCY_BOOKING_CONTEXT_INVALID');
      assert.equal(observedPaths.filter(path => path === CUP_ROUTE).length, 1);
      assert.ok(observedPaths.every(path => [LK_ROUTE, CUP_ROUTE].includes(path)));
      if (subscriptions.length === 2) {
        assert.deepEqual(economic(quote(result, raId)), economic(raOnly));
        assert.deepEqual(result.steps.filter(step => ['activeBookings', 'historyBookings', 'operations'].includes(step)),
          ['activeBookings', 'historyBookings', 'operations']);
      } else {
        assert.ok(!result.steps.some(step => ['activeBookings', 'historyBookings', 'operations'].includes(step)));
      }
    }
    setUnavailable(false);
    observedPaths.length = 0;
    const training = { ...residencyEvent({ startsAt }), direction: { id: 3108 }, type: { id: 605 } };
    const result = await previewThroughBroker({
      ...settings, groupExercise: training, eventTarget: undefined, subscriptions: [passes, raPass]
    });
    assert.equal(quote(result, residentId).amountMinor, 275000);
    assert.equal(quote(result, raId).amountMinor, 0);
    assert.equal(observedPaths.filter(path => path === CUP_ROUTE).length, 1);
    assert.ok(observedPaths.every(path => [LK_ROUTE, CUP_ROUTE].includes(path)));
  } finally { await rm(modulePath); }
}

test('LK pilot broker reads six collections and preserves RA across CUP refusal', async () => {
  Object.assign(process.env, {
    SUBSCRIPTIONS_RUNTIME_TENANT_ID: tenantId, SUBSCRIPTIONS_RUNTIME_HASH_PEPPER: 'p'.repeat(40),
    SUBSCRIPTIONS_RESIDENCY_QUOTE_CONTEXT_ENABLED: 'true', SUBSCRIPTIONS_RESIDENCY_QUOTE_CONTEXT_TOKEN: quoteToken,
    SUBSCRIPTIONS_RESIDENCY_QUOTE_CONTEXT_VIVA_CLIENT_ID: ownerId, SUBSCRIPTIONS_RESIDENCY_QUOTE_CONTEXT_STUDIO_ID: 'studio:test',
    SUBSCRIPTIONS_RUNTIME_CONTEXT_INTEGRATION_TOKEN: 'z'.repeat(48)
  });
  const identity = new modules.SubscriptionRuntimeContextService({
    async verifyTrustedBearer(token) {
      if (token === bearer || token === 'Bearer same-owner-alternative') return { actor: { tenantKey: tenantId, clientId: ownerId } };
      if (token === 'Bearer foreign') return { actor: { tenantKey: tenantId, clientId: uuid(2) } };
      throw Object.assign(new Error('EXPIRED_OR_WRONG_AUDIENCE'), { status: 401 });
    }
  }, null);
  const actor = await identity.authorizeResidencyQuote(bearer, quoteToken);
  const { binding, source, observation } = quoteFixture(new Date(), residentId);
  const publication = binding.publications[0];
  binding.mapping.tenantId = tenantId;
  binding.mapping.providerScope.scopeId = tenantId;
  binding.fence = buildSubscriptionProjectionFence({ mapping: binding.mapping, publication, previous: null });
  Object.assign(observation, actor, { subscriptionInstanceId: residencyInstanceId(tenantId, residentId) });
  observation.facts.providerClientId = ownerId;
  source.transaction.client.id = ownerId;
  let providerReads = 0, unavailable = false;
  const viva = {
    async readResidencyQuoteEvidence(input) {
      providerReads++;
      assert.equal(input.clientId, ownerId);
      assert.equal(input.clientSubscriptionId, residentId);
      if (unavailable) throw new Error('VIVA_UNAVAILABLE');
      return source;
    }
  };
  const calls = [];
  const key = (kind, ...ids) => JSON.stringify([kind, tenantId, ...ids]);
  const products = [[residentId, residency], [raId, ra]];
  const lkRows = {
    lk_subscription_product_identity: products.flatMap(([instance, productId]) => [
      { _id: key('instance', ownerId, instance), kind: 'instance', tenantKey: tenantId, actorClientId: ownerId,
        subscriptionId: instance, productId, private: 'unused' },
      { _id: key('product', productId), kind: 'product', tenantKey: tenantId, productId, name: 'Fixture plan' }
    ]),
    lk_subscription_daily_booking_ops: [
      { actorClientId: ownerId, tenantKey: tenantId, serviceDate: '2026-11-01', clientSubscriptionId: raId, state: 'FAILED',
        lk1: { rule: { productId: ra }, decision: { subscriptionVisitCount: 0 }, visitJob: { private: 'unused' },
          target: { direction: { name: 'Topokraty fixture', private: 'unused' }, exerciseDirectionId: 5278 } } },
      { actorClientId: uuid(2), tenantKey: tenantId, lk1: { rule: { productId: ra } } }
    ]
  };
  const cupRows = {
    subscription_provider_mappings: [binding.mapping], subscription_policy_publications: [publication],
    subscription_projection_fences: [binding.fence], subscription_residency_provider_observations: [observation]
  };
  const runtime = createRuntime({ modules, lkDb: syntheticDatabase(lkRows, calls),
    cupDb: syntheticDatabase(cupRows, calls), tenantId, ownerId, quoteToken, identity, viva });
  const audit = [];
  let timeOffset = 0;
  const server = createBroker({
    token: brokerToken, ...runtime, observe: item => audit.push(item), now: () => Date.now() + timeOffset
  });
  const ready = once(server, 'listening');
  server.listen(0, '127.0.0.1');
  await ready;
  const port = server.address().port;
  const observedPaths = [];
  const broker = createBrokerClient({ token: brokerToken, port, send(url, init) {
    const destination = new URL(url);
    assert.equal(destination.hostname, '127.0.0.1');
    assert.equal(init.redirect, 'error');
    observedPaths.push(destination.pathname);
    return fetch(url, init);
  } });
  const send = (path, body, headers = {}) => fetch('http://127.0.0.1:' + port + path, { method: 'POST',
    headers: { Authorization: bearer, 'X-Lk-Test-Broker-Token': brokerToken, 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify(body) });
  try {
    const input = { operation: 'metadata', subscriptionIds: [residentId] };
    for (const [path, body, headers, status] of [
      [oldRefresh.replace('https://padlhub.su', ''), { clientSubscriptionId: residentId }, {}, 404],
      [LK_ROUTE, { ...input, collection: 'lk_games' }, {}, 400],
      [LK_ROUTE, { ...input, subscriptionIds: [{ $ne: null }] }, {}, 400],
      [LK_ROUTE, { ...input, operation: 'update' }, {}, 400],
      [LK_ROUTE, { ...input, subscriptionIds: Array(21).fill(residentId) }, {}, 400],
      [LK_ROUTE, input, { Authorization: 'Bearer foreign' }, 403],
      [LK_ROUTE, input, { Authorization: 'Bearer expired' }, 401],
      [LK_ROUTE, input, { 'X-Lk-Test-Broker-Token': 'x'.repeat(48) }, 403],
      [CUP_ROUTE, { clientSubscriptionId: residentId }, { 'X-Subscriptions-Integration-Token': 'x'.repeat(48) }, 403],
      [CUP_ROUTE, { clientSubscriptionId: residentId, providerClientId: uuid(2) }, {}, 400]
    ]) assert.equal((await send(path, body, headers)).status, status);
    assert.equal(calls.length, 0);
    assert.equal(providerReads, 0);
    const denied = await broker.cupContext(bearer, uuid(30));
    assert.equal(denied.status, 403);
    assert.equal(providerReads, 0);
    const { rows: own } = await broker.lkFind(bearer, 'metadata', [residentId, uuid(30)]);
    assert.deepEqual(own.map(x => x.subscriptionId), [residentId]);
    assert.ok(!Object.hasOwn(own[0], 'private'));
    const ids = [residentId, raId];
    const { receipt } = await broker.lkFind(bearer, 'metadata', ids);
    const { rows: ops } = await broker.lkFind(bearer, 'operations', ids, { receipt });
    assert.equal(ops.length, 1);
    assert.equal(ops[0].lk1.visitJob, true);
    assert.deepEqual(ops[0].lk1.target, { direction: { name: 'Topokraty fixture' }, exerciseDirectionId: 5278 });
    lkRows.lk_subscription_daily_booking_ops.push(...Array(1000).fill(lkRows.lk_subscription_daily_booking_ops[0]));
    assert.equal((await send(LK_ROUTE, { operation: 'operations', subscriptionIds: ids, receipt })).status, 503);
    lkRows.lk_subscription_daily_booking_ops.length = 2;
    const metadata = lkRows.lk_subscription_product_identity;
    const resident = metadata.find(row => row.subscriptionId === residentId);
    const other = metadata.find(row => row.subscriptionId === raId);
    const operationsBeforeDrift = () => calls.filter(item => item.name === 'lk_subscription_daily_booking_ops').length;
    const operationRequest = { operation: 'operations', subscriptionIds: ids, receipt };
    const beforeDrift = operationsBeforeDrift();
    [resident.productId, other.productId] = [other.productId, resident.productId];
    assert.equal((await send(LK_ROUTE, operationRequest)).status, 409, 'same product set with swapped instances');
    [resident.productId, other.productId] = [other.productId, resident.productId];
    metadata.splice(metadata.indexOf(other), 1);
    assert.equal((await send(LK_ROUTE, operationRequest)).status, 409, 'missing RA mapping');
    assert.equal((await send(LK_ROUTE, { ...operationRequest, operation: 'catalog' })).status, 409);
    metadata.push(other);
    other.actorClientId = uuid(31);
    assert.equal((await send(LK_ROUTE, { operation: 'metadata', subscriptionIds: ids })).status, 503);
    other.actorClientId = ownerId;
    assert.equal((await send(LK_ROUTE, operationRequest, { Authorization: 'Bearer same-owner-alternative' })).status, 409);
    assert.equal((await send(LK_ROUTE, { ...operationRequest, receipt: receipt.slice(0, -1) + (receipt.endsWith('A') ? 'B' : 'A') })).status, 409);
    timeOffset = 31_000;
    assert.equal((await send(LK_ROUTE, operationRequest)).status, 409);
    timeOffset = 0;
    assert.equal(operationsBeforeDrift(), beforeDrift);
    const before = providerReads;
    await consumerTests(broker, observedPaths, value => { unavailable = value; });
    assert.equal(providerReads - before, 6);
    const touched = new Set(calls.map(item => item.name));
    assert.deepEqual(touched, new Set([...Object.keys(lkRows), ...Object.keys(cupRows)]));
    assert.ok(calls.every(item => item.operation === 'find'));
    assert.ok(audit.every(item => Object.keys(item).join(',') === 'stage,status'));
    assert.equal(audit.filter(item => item.stage === 'cup_context' && item.status === 503).length, 2);
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
});
