import assert from 'node:assert/strict';
import { EventEmitter, once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { request } from 'node:http';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import test from 'node:test';
import { Readable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import {
  createNodeRedTokenReader, createSocketVivaTokenSource,
  createVivaClient, createVivaTokenRelay, matchesRelaySocket
} from '../scripts/lk-test-read-broker/viva-token.mjs';
import { loadCupRuntime } from '../scripts/lk-test-read-broker/runtime.mjs';

const contextUrl = '/context/global/vivacrm_access_token';
const contextToken = 'synthetic-context-access';
const NOW = 1796000000000;
const fakeToken = (expiresMs = NOW + 120_000, issuer = 'https://kc.vivacrm.ru/realms/prod') =>
  'fixture.' + Buffer.from(JSON.stringify({ iss: issuer, exp: expiresMs / 1000 })).toString('base64url') + '.synthetic';
const responseAt = (payload, status = 200, url = contextUrl) => {
  const response = Response.json(payload, { status });
  Object.defineProperty(response, 'url', { value: url });
  return response;
};
function testReq(payload, status = 200, inspect = () => {}) {
  return (options, onResponse) => {
    inspect(options);
    const req = new EventEmitter();
    req.end = () => {
      const response = Readable.from([JSON.stringify(payload)]);
      response.statusCode = status;
      onResponse(response);
    };
    return req;
  };
}
const startServer = async (server, ...args) => {
  const ready = once(server, 'listening');
  server.listen(...args);
  await ready;
};
const closeServer = server => new Promise(resolve => server.close(resolve));

test('reader uses only the Viva context key and accepts an unexpired token', async () => {
  const requests = [];
  const capture = ({ host, port, path, method, headers, agent }) =>
    requests.push({ host, port, path, method, authorization: headers.Authorization, agent });
  const read = createNodeRedTokenReader({ contextToken, now: () => NOW,
    requestImpl: testReq({ msg: fakeToken(), format: 'string' }, 200, capture) });
  assert.equal(await read(), fakeToken());
  assert.deepEqual(requests, [{ host: '127.0.0.1', port: 1880, path: contextUrl, method: 'GET',
    authorization: 'Bearer ' + contextToken, agent: false }]);
});

test('reader fails closed without echoing Node-RED errors, other keys or malformed tokens', async () => {
  for (const requestImpl of [
    testReq({ msg: fakeToken() }, 401),
    testReq({ msg: fakeToken() }, 403),
    testReq({ msg: fakeToken() }, 302),
    testReq({ value: fakeToken() }),
    testReq({ msg: fakeToken(NOW + 9_000) }),
    testReq({ msg: fakeToken(NOW + 30_000, 'https://other.invalid') }),
    testReq({ msg: 'synthetic-provider-error' }),
    testReq({ msg: 'x'.repeat(25_000) }),
    testReq({ format: 'string[1200]', msg: 'x'.repeat(1_000) + '...' })
  ]) {
    const read = createNodeRedTokenReader({ contextToken, now: () => NOW, requestImpl });
    await assert.rejects(read, { message: 'LK_TEST_VIVA_TOKEN_UNAVAILABLE' });
  }
});

test('activation requires the inherited listening descriptor to match the exact private socket', () => {
  const row = '000000: 00000002 00000000 00010000 0001 01 947 /run/lk-test-viva-token/token.sock';
  assert.ok(matchesRelaySocket('socket:[947]', row));
  assert.equal(matchesRelaySocket('socket:[948]', row), false);
  assert.equal(matchesRelaySocket('socket:[947]', row.replace('00010000', '00000000')), false);
  assert.equal(matchesRelaySocket('socket:[947]', row.replace('viva-token', 'other-socket')), false);
});

test('relay serves one Unix-only operation and reads the latest token each time', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'lk-viva-relay-'));
  const socketPath = join(dir, 'viva.sock');
  let current = fakeToken(), reads = 0;
  const relay = createVivaTokenRelay({ now: () => NOW, readToken: async () => { reads++; return current; } });
  const tcp = createVivaTokenRelay({ now: () => NOW, readToken: async () => { assert.fail('unexpected TCP access'); } });
  await startServer(relay, socketPath);
  await startServer(tcp, 0, '127.0.0.1');
  const open = (path, method = 'GET') => new Promise((resolve, reject) => {
    const req = request({ socketPath, path, method, agent: false }, res => {
      res.resume();
      res.on('end', () => resolve(res.statusCode));
    });
    req.on('error', reject);
    req.end();
  });
  try {
    for (const path of ['/viva-token?key=other', '/context/global', '/residency-booking-refresh']) {
      assert.equal(await open(path), 404);
    }
    assert.equal(await open('/viva-token', 'POST'), 404);
    const publicAttempt = await fetch('http://127.0.0.1:' + tcp.address().port + '/viva-token');
    assert.equal(publicAttempt.status, 404);
    await publicAttempt.text();
    assert.equal(reads, 0);
    const read = createSocketVivaTokenSource({ socketPath, now: () => NOW });
    assert.equal(await read(), current);
    current = fakeToken(NOW + 150_000);
    assert.equal(await read(), current);
    assert.equal(reads, 2);
    current = fakeToken(NOW - 1000);
    await assert.rejects(read, { message: 'LK_TEST_VIVA_TOKEN_UNAVAILABLE' });
  } finally {
    await Promise.all([closeServer(relay), closeServer(tcp)]);
    await rm(dir, { recursive: true, force: true });
  }
});

test('pinned CUP Viva reader uses one relay token for the three provider GETs', async () => {
  const runtime = process.env.LK_TEST_BROKER_RUNTIME_FIXTURE ?? fileURLToPath(new URL('../', import.meta.url));
  const { VivaAdminService } = loadCupRuntime(runtime);
  const previousFlag = process.env.SUBSCRIPTIONS_RESIDENCY_QUOTE_CONTEXT_ENABLED;
  const previousFetch = globalThis.fetch;
  const product = '4037a3a3-e551-4f9a-a9db-1410e46b8635';
  const subscription = { subscriptionId: 'synthetic-instance', transactionId: 'synthetic-transaction' };
  const routes = new Map([
    ['/api/v1/products/subscriptions/' + product, { id: product, productType: 'SUBSCRIPTION', validityDays: 30,
      hasStudioLimitation: false, availableStudios: [] }],
    ['/api/v1/clients/synthetic-client/subscriptions', { content: [subscription], number: 0, last: true,
      totalElements: 1, totalPages: 1, numberOfElements: 1 }],
    ['/api/v1/transactions/synthetic-transaction', { id: 'synthetic-transaction' }]
  ]);
  const requests = [];
  let relayCalls = 0;
  const service = createVivaClient(VivaAdminService, async () => { relayCalls++; return fakeToken(); });
  globalThis.fetch = async (url, init) => {
    const target = new URL(url);
    assert.equal(target.origin, 'https://api.vivacrm.ru');
    assert.equal(init.method, 'GET');
    assert.equal(init.headers.Authorization, 'Bearer ' + fakeToken());
    assert.ok(routes.has(target.pathname));
    requests.push(target.pathname);
    return responseAt(routes.get(target.pathname), 200, url);
  };
  process.env.SUBSCRIPTIONS_RESIDENCY_QUOTE_CONTEXT_ENABLED = 'true';
  try {
    const result = await service.readResidencyQuoteEvidence({
      clientId: 'synthetic-client', clientSubscriptionId: 'synthetic-instance', studioId: 'synthetic-studio'
    });
    assert.equal(relayCalls, 1);
    assert.equal(result.subscription.subscriptionId, subscription.subscriptionId);
    assert.equal(requests.length, 3);
    assert.deepEqual(new Set(requests), new Set(routes.keys()));
  } finally {
    globalThis.fetch = previousFetch;
    if (previousFlag === undefined) delete process.env.SUBSCRIPTIONS_RESIDENCY_QUOTE_CONTEXT_ENABLED;
    else process.env.SUBSCRIPTIONS_RESIDENCY_QUOTE_CONTEXT_ENABLED = previousFlag;
  }
});
