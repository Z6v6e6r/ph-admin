import 'reflect-metadata';
import * as assert from 'node:assert/strict';
import { test } from 'node:test';
import { VivaAdminService } from '../src/integrations/viva/viva-admin.service';
import { FriendshipReadbackController } from '../src/subscriptions/friendship-readback.controller';
import { FRIENDSHIP_PRODUCTS, readFriendshipAnchors } from '../src/subscriptions/friendship-readback';
import type { SubscriptionRuntimeContextService } from '../src/subscriptions/subscription-runtime-context.service';

const client = 'buyer-fixture';
const transactionId = 'purchase-fixture';
function fixture(productId: typeof FRIENDSHIP_PRODUCTS[number]) {
  const purchase = { productId, transactionId, providerClientId: client };
  const transaction = { id: transactionId, client: { id: client }, status: 'PAID', paymentMethod: 'WIDGET', currency: 'RUB',
    sum: 300000, toPay: 290000, discount: 10000,
    products: [{ id: productId, type: 'SUBSCRIPTION', count: 1, cost: 300000, discount: 10000 }],
    createDate: '2026-11-11T09:00:00+03:00', paymentDate: '2026-11-11T09:01:00+03:00' };
  const subscription = { id: 'issued-fixture', productId, transactionId, status: 'ACTIVE',
    purchaseDate: '2026-11-11', autoActivationDate: '2026-11-12', activationDate: '2026-11-11', expirationDate: '2026-12-11' };
  return { purchase, transaction, subscription, observedAt: '2026-11-11T06:25:00.000Z' };
}

test('C07-G1 accepts actual same-day activation for both exact SKUs and preserves provider date types', () => {
  for (const product of FRIENDSHIP_PRODUCTS) {
    const f = fixture(product);
    const result = readFriendshipAnchors(f, f.purchase);
    assert.equal(result.state, 'OBSERVED');
    if (result.state !== 'OBSERVED') return;
    assert.equal(result.instanceId, f.subscription.id);
    assert.equal(result.transactionId, transactionId);
    assert.equal(result.purchaseDate, '2026-11-11');
    assert.equal(result.autoActivationDate, '2026-11-12');
    assert.equal(result.activationDate, '2026-11-11');
    assert.equal(result.expirationDate, '2026-12-11');
    assert.match(result.evidenceRef, /^sha256:[a-f0-9]{64}$/);

    const waiting = readFriendshipAnchors({ ...f, subscription: { ...f.subscription,
      status: 'NEW', activationDate: null, expirationDate: null } }, f.purchase);
    assert.equal(waiting.state, 'OBSERVED');
    if (waiting.state !== 'OBSERVED') return;
    assert.equal(waiting.activationDate, null);
    assert.equal(waiting.expirationDate, null);
  }
});

test('C07-G1 requires a confirmed exact purchase, its causal instance, and valid anchors', () => {
  const f = fixture(FRIENDSHIP_PRODUCTS[0]);
  const variants = [
    { ...f, transaction: { ...f.transaction, client: { id: 'other-buyer' } } },
    { ...f, transaction: { ...f.transaction, status: 'WAITING' } },
    { ...f, transaction: { ...f.transaction, refundSum: 1 } },
    { ...f, transaction: { ...f.transaction, currency: 'USD' } },
    { ...f, subscription: { ...f.subscription, productId: FRIENDSHIP_PRODUCTS[1] } },
    { ...f, subscription: { ...f.subscription, transactionId: null } },
    { ...f, subscription: { ...f.subscription, transaction: { id: 'contradictory-purchase' } } },
    { ...f, subscription: { ...f.subscription, activationDate: null } },
    { ...f, subscription: { ...f.subscription, expirationDate: '2026-02-31' } }
  ];
  for (const variant of variants) assert.deepEqual(readFriendshipAnchors(variant, f.purchase), { state: 'UNVERIFIED' });
});

test('trusted route uses only GET, paginates all owned rights, and refuses duplicate issuance', async (t) => {
  const flag = 'SUBSCRIPTIONS_C07_G1_VIVA_READBACK_ENABLED';
  const env = process.env[flag];
  t.after(() => { if (env === undefined) delete process.env[flag]; else process.env[flag] = env; });
  const reader = new VivaAdminService();
  const runtime = {
    authorizeFriendshipReadback: async (authorization: string, integration: string) => {
      assert.equal(authorization, 'Bearer synthetic');
      assert.equal(integration, 'synthetic-server-token');
      return { providerClientId: client };
    }
  } as unknown as SubscriptionRuntimeContextService;
  const controller = new FriendshipReadbackController(runtime, reader);
  const f = fixture(FRIENDSHIP_PRODUCTS[1]);
  const body = { productId: f.purchase.productId, transactionId };
  const call = () => controller.read('Bearer synthetic', 'synthetic-server-token', body);
  const paths: string[] = [];
  let duplicate = false;
  let partial = false;
  Object.assign(reader, {
    requireAccessToken: async () => 'synthetic-provider-token',
    getResolvedSettings: async () => ({ config: { baseUrl: 'https://api.vivacrm.ru' } })
  });
  t.mock.method(globalThis, 'fetch', async (target: string, init?: RequestInit) => {
    const url = new URL(target);
    paths.push(url.pathname);
    assert.equal(url.origin, 'https://api.vivacrm.ru');
    assert.equal(init?.method, 'GET');
    assert.equal(init?.redirect, 'error');
    let payload: unknown;
    if (url.pathname === '/api/v1/transactions/' + transactionId) payload = f.transaction;
    else {
      assert.equal(url.pathname, '/api/v1/clients/' + client + '/subscriptions');
      assert.equal(url.searchParams.get('includeFinished'), 'true');
      const number = Number(url.searchParams.get('page'));
      const content = [number === 0 ? f.subscription : { ...f.subscription,
        id: 'second-issued-fixture', transactionId: duplicate ? transactionId : 'earlier-purchase' }];
      payload = { number, content, totalElements: partial && number === 1 ? 3 : 2,
        numberOfElements: 1, totalPages: 2, last: number === 1 };
    }
    const response = new Response(JSON.stringify(payload), { status: 200 });
    return Object.defineProperty(response, 'url', { value: url.toString() });
  });
  delete process.env[flag];
  assert.deepEqual(await call(), { state: 'UNVERIFIED' });
  assert.equal(paths.length, 0);
  process.env[flag] = 'true';
  assert.equal((await call()).state, 'OBSERVED');
  assert.equal(paths.length, 3);
  duplicate = true;
  assert.deepEqual(await call(), { state: 'UNVERIFIED' });
  duplicate = false;
  partial = true;
  assert.deepEqual(await call(), { state: 'UNVERIFIED' });
});
