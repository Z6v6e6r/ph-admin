import 'reflect-metadata';
import * as assert from 'node:assert/strict';
import { test } from 'node:test';
import { VivaAdminService } from '../src/integrations/viva/viva-admin.service';
import { RA_BOOST_PRODUCT_ID } from '../src/subscriptions/ra-boost';
import { assessRaBoostRepeat } from '../src/subscriptions/ra-boost-repeat-authority';
import { RaBoostWriterService } from '../src/subscriptions/ra-boost-writer.service';
import type { SubscriptionRuntimeContextService } from '../src/subscriptions/subscription-runtime-context.service';
import type { SubscriptionsRepository } from '../src/subscriptions/subscriptions.repository';

const buyer = 'buyer-fixture';
const now = Date.parse('2026-12-02T13:00:00.000Z');
const purchaseId = 'purchase-fixture';
const instanceId = 'instance-fixture';
const transaction = { id: purchaseId, clientId: buyer, status: 'PAID', currency: 'RUB',
  products: [{ id: RA_BOOST_PRODUCT_ID, type: 'SUBSCRIPTION', count: 1 }] };
const expired = { id: instanceId, transactionId: purchaseId, productId: RA_BOOST_PRODUCT_ID, status: 'EXPIRED',
  expirationDate: new Date(now).toISOString(), visitsLeft: 5 };
function view(subscriptions: Record<string, unknown>[], transactions: Record<string, unknown>[]) {
  return { subscriptions: new Map(subscriptions.map(value => [value.id as string, value])),
    transactions: new Map(transactions.map(value => [value.id as string, value])), observedAt: new Date(now).toISOString() };
}

test('delta: corroborated released RB-05 states stay closed even beside a valid expired right', () => {
  const releasedPurchase = { ...transaction, id: 'release-fixture' };
  for (const status of ['REFUNDED', 'CANCELLED', 'CANCELLED_PRE_ACTIVATION', 'REVOKED']) {
    const facts = status === 'REFUNDED' ? { refunded: true } : { cancelled: true };
    const released = { ...expired, id: 'released-instance', transactionId: releasedPurchase.id, status, ...facts };
    const purchase = status === 'REFUNDED' ? { ...releasedPurchase, ...facts } : releasedPurchase;
    const blocked = { allowed: false, code: 'RB05_BLOCKED_RELEASED_RIGHT' };
    assert.deepEqual(assessRaBoostRepeat(view([released], [purchase]), buyer, now), blocked);
    assert.deepEqual(assessRaBoostRepeat(view([released, expired], [purchase, transaction]), buyer, now), blocked);
  }
  assert.deepEqual(assessRaBoostRepeat(view([expired], [transaction]), buyer, now),
    { allowed: true, code: 'RB05_ALLOWED_REPEAT_AFTER_EXPIRY' });
});

test('RB-05 admits an expired right at the boundary with unused visits and blocks exhausted live rights', () => {
  assert.deepEqual(assessRaBoostRepeat(view([expired], [transaction]), buyer, now),
    { allowed: true, code: 'RB05_ALLOWED_REPEAT_AFTER_EXPIRY' });
  assert.deepEqual(assessRaBoostRepeat(view([], []), buyer, now),
    { allowed: true, code: 'RB05_ALLOWED_NEW_PURCHASE' });
  assert.deepEqual(assessRaBoostRepeat(view([{ ...expired, status: 'NO_VISITS', visitsLeft: 0 }], [transaction]), buyer, now),
    { allowed: false, code: 'RB05_BLOCKED_ACTIVE' });
  assert.deepEqual(assessRaBoostRepeat(view([{ ...expired, expirationDate: '2026-12-02' }], [transaction]), buyer, now),
    { allowed: false, code: 'RB05_AUTHORITY_UNAVAILABLE' });
});

test('RB-05 fails closed for incomplete causal chains, foreign rows and unsettled purchases', () => {
  for (const data of [
    view([expired], []), view([], [transaction]), view([expired], [{ ...transaction, status: 'SURPRISE' }]),
    view([expired], [{ ...transaction, clientId: 'other-buyer' }]),
    view([expired], [{ ...transaction, cardPaymentInfo: { status: 'REJECTED' } }]),
    view([expired], [{ ...transaction, refundStatus: 'IN_PROGRESS' }]),
    view([expired], [transaction, { ...transaction, id: 'open-purchase', status: 'UNPAID' }]),
    { ...view([expired], [transaction]), observedAt: '2026-12-02T12:55:00.000Z' }
  ]) assert.equal(assessRaBoostRepeat(data, buyer, now).allowed, false);
});

test('RB-05 runtime authorizes the caller, preserves STOP and blocks unresolved local dispatch', async (t) => {
  const flag = 'SUBSCRIPTIONS_RA_BOOST_RB05_ENABLED';
  const previous = process.env[flag];
  t.after(() => { if (previous === undefined) delete process.env[flag]; else process.env[flag] = previous; });
  let calls = 0, pending = false;
  const runtime = { authorizeRaBoostWriter: async () => ({ tenantId: 'tenant-fixture', providerClientId: buyer, clientRefHash: 'buyer-hash' }) };
  const viva = { readRaBoostRepeatView: async (by: string, product: string) => {
    assert.equal(by, buyer);
    assert.equal(product, RA_BOOST_PRODUCT_ID);
    calls++;
    return view([expired], [transaction]);
  } };
  const repository = { readRaBoostDispatchHistory: async (tenant: string, ref: string) => {
    assert.equal(tenant, 'tenant-fixture');
    assert.equal(ref, 'buyer-hash');
    return pending ? [{ writer: { sourceTransactionId: null }, instance: null }] : [];
  } };
  class Writer extends RaBoostWriterService { protected now() { return new Date(now); } }
  const writer = new Writer(runtime as unknown as SubscriptionRuntimeContextService, undefined!,
    repository as unknown as SubscriptionsRepository, viva as unknown as VivaAdminService);
  const read = () => writer.repeatEligibility(['Bearer synthetic', 'synthetic-integration', 'synthetic-writer']);
  delete process.env[flag];
  await assert.rejects(read);
  assert.equal(calls, 0);
  process.env[flag] = 'true';
  assert.deepEqual(await read(), { eligibility: { allowed: true, code: 'RB05_ALLOWED_REPEAT_AFTER_EXPIRY' }, checkoutAdmission: 'STOP' });
  pending = true;
  assert.deepEqual(await read(), { eligibility: { allowed: false, code: 'RB05_OPEN_OR_UNKNOWN_PAYMENT' }, checkoutAdmission: 'STOP' });
});

test('RB-05 provider read selects exact client and SKU and fails closed on incomplete transaction pages', async (t) => {
  const keys = ['SUBSCRIPTIONS_RA_BOOST_WRITER_ENABLED', 'SUBSCRIPTIONS_RA_BOOST_RB05_ENABLED'];
  const previous = Object.fromEntries(keys.map(key => [key, process.env[key]]));
  t.after(() => keys.forEach(key => { if (previous[key] === undefined) delete process.env[key]; else process.env[key] = previous[key]; }));
  keys.forEach(key => { process.env[key] = 'true'; });
  const reader = new VivaAdminService();
  Object.assign(reader, {
    requireAccessToken: async () => 'synthetic-provider-token',
    getResolvedSettings: async () => ({ config: { baseUrl: 'https://api.vivacrm.ru' } })
  });
  let partial = false;
  t.mock.method(globalThis, 'fetch', async (target: string, init?: RequestInit) => {
    const url = new URL(target);
    assert.equal(url.origin, 'https://api.vivacrm.ru');
    assert.equal(init?.method, 'GET');
    assert.equal(init?.redirect, 'error');
    const isTransaction = url.pathname === '/api/v1/transactions';
    const number = Number(url.searchParams.get('page'));
    let content: { id: string }[];
    if (isTransaction) {
      assert.equal(url.searchParams.get('clientIds'), buyer);
      assert.equal(url.searchParams.get('productIds'), RA_BOOST_PRODUCT_ID);
      content = [number === 0 ? transaction : { ...transaction, id: 'terminal-payment' }];
    } else {
      assert.equal(url.pathname, '/api/v1/clients/' + buyer + '/subscriptions');
      assert.equal(url.searchParams.get('includeFinished'), 'true');
      content = [expired];
    }
    const totalPages = isTransaction ? 2 : 1;
    const payload = { number, content, totalElements: partial && isTransaction && number === 1 ? 3 : totalPages,
      numberOfElements: 1, totalPages, last: number === totalPages - 1 };
    const response = new Response(JSON.stringify(payload), { status: 200 });
    return Object.defineProperty(response, 'url', { value: url.toString() });
  });
  assert.equal((await reader.readRaBoostRepeatView(buyer, RA_BOOST_PRODUCT_ID)).transactions.size, 2);
  partial = true;
  await assert.rejects(() => reader.readRaBoostRepeatView(buyer, RA_BOOST_PRODUCT_ID));
});
