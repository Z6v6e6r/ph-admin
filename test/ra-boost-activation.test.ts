import { strict as assert } from 'node:assert';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { products } from '../src/subscriptions/checkout-policy';
import { syncRaBoostActivation } from '../src/subscriptions/ra-boost-activation';

function fixture() {
  const start = Date.now() - 60000;
  const event = {
    tenantId: 'fixture', clientId: randomUUID(), clientSubscriptionId: randomUUID(),
    transactionId: randomUUID(), productId: products['ra-boost'],
    amountMinor: 870000, activeFrom: new Date(start).toISOString(), activeTo: new Date(start + 7 * 86400000 - 1).toISOString(),
  };
  const transaction: Record<string, unknown> = {
    id: event.transactionId, status: 'PAID', paymentMethod: 'WIDGET', clientId: event.clientId,
    clientPhone: ['7', '900', '000', '00', '00'].join(''), transactionFormat: 'SUBSCRIPTION',
    products: [{ id: event.productId, type: 'SUBSCRIPTION', count: 1, cost: 880000, discount: 10000 }],
    sum: 880000, toPay: 870000, discount: 10000, deposit: 0, createDate: event.activeFrom, paymentDate: event.activeFrom,
    cardPaymentInfo: { status: 'CONFIRMED' }, paymentLegs: [{ source: 'CARD_ONLINE', amountKopecks: 870000 }], possibleDoublePayment: false, transactionRefunds: [],
  };
  const right: Record<string, unknown> = {
    id: event.clientSubscriptionId, clientId: event.clientId, productId: event.productId, cost: 870000,
    transactionId: event.transactionId, status: 'NEW', activationDate: null,
  };
  const rights = [right];
  const claims = new Set<string>();
  const writes: string[] = [];
  const activate = () => Object.assign(right, {
    status: 'ACTIVE', activationDate: event.activeFrom, expirationDate: event.activeTo,
  });
  const ports: Parameters<typeof syncRaBoostActivation>[1] = {
    tenantId: event.tenantId,
    viva: { checkoutEvidence: async (id, _deadline, client) => {
      assert.equal(id, event.transactionId);
      assert.equal(client, event.clientId);
      return structuredClone({ transaction, rights });
    } },
    claimOnce: async (_, key) => {
      if (claims.has(key)) return false;
      claims.add(key);
      return true;
    },
    activateOnce: async (target, key) => {
      writes.push(key);
      assert.deepEqual(target, event);
      activate();
    },
  };
  return { event, ports, transaction, right, rights, writes, claims, activate };
}

test('syncs only the exact activated weekly instance and verifies the unchanged term', async () => {
  const f = fixture();
  assert.equal(await syncRaBoostActivation(f.event, f.ports), 'CONFIRMED');
  assert.equal(await syncRaBoostActivation(f.event, f.ports), 'CONFIRMED');
  assert.equal(f.writes.length, 1);
  assert.deepEqual([...f.claims], f.writes);
});

test('rejects non-RA Boost, future, expired, unpaid, refunded, mismatched and ambiguous purchases before claiming', async () => {
  for (const patch of [
    { tenantId: 'other' }, { productId: products.residency }, { productId: products.ra },
    { activeTo: new Date().toISOString() }, { activeFrom: new Date(Date.now() + 60000).toISOString() },
    { clientSubscriptionId: 'invalid' }, { amountMinor: 880000 },
  ]) {
    const f = fixture();
    assert.equal(await syncRaBoostActivation({ ...f.event, ...patch }, f.ports), 'NOT_ELIGIBLE');
    assert.equal(f.claims.size, 0);
  }
  for (const row of [
    { status: 'UNPAID' }, { status: 'CANCELLED' }, { clientId: randomUUID() },
    { transactionRefunds: [{}] }, { possibleDoublePayment: true }, { paid: false }, { receiptPending: true },
    { createDate: new Date().toISOString() }, { paymentMethod: 'NO_PAYMENT' }, { paidAmountMinor: 1 },
    { clientSubscriptionId: randomUUID() }, { clientSubscription: { id: randomUUID() } },
    { cardPaymentInfo: { status: 'CONFIRMED', amountKopecks: 1 } },
    { cardPaymentInfo: { status: 'CONFIRMED', refunded: true } },
    { clientSubscription: { status: 'REFUNDED' } },
    ...[{ refundSum: 1 }, { status: 'REFUNDED' }, { status: 'PENDING' }, { currency: 'USD' }].map(leg => ({
      paymentLegs: [{ amountKopecks: 870000, source: 'CARD_ONLINE', ...leg }],
    })),
  ]) {
    const f = fixture();
    Object.assign(f.transaction, row);
    assert.notEqual(await syncRaBoostActivation(f.event, f.ports), 'CONFIRMED');
    assert.equal(f.claims.size, 0);
  }
  for (const row of [
    { purchaseDate: new Date(Date.now() + 60000).toISOString() }, { expirationDate: new Date(0).toISOString() },
    { clientId: randomUUID() }, { productId: products.residency }, { transactionId: randomUUID() },
    { id: randomUUID() }, { status: 'EXPIRED' }, { subscriptionStatus: 'REFUNDED' }, { frozenAt: new Date().toISOString() }, { state: 'ACTIVE' }, { isFrozen: true },
    { status: 'ACTIVE', activationDate: new Date().toISOString() }, { activationDate: new Date().toISOString() },
  ]) {
    const f = fixture();
    Object.assign(f.right, row);
    assert.notEqual(await syncRaBoostActivation(f.event, f.ports), 'CONFIRMED');
    assert.equal(f.claims.size, 0);
  }
  for (const line of [{ clientSubscriptionId: randomUUID() }, { currency: 'USD' }, { clientId: randomUUID() }]) {
    const f = fixture();
    Object.assign((f.transaction.products as object[])[0], line);
    assert.notEqual(await syncRaBoostActivation(f.event, f.ports), 'CONFIRMED');
    assert.equal(f.claims.size, 0);
  }
  const f = fixture();
  f.rights.push({ ...f.right });
  assert.equal(await syncRaBoostActivation(f.event, f.ports), 'NOT_ELIGIBLE');
  assert.equal(f.claims.size, 0);
});

test('concurrent deliveries share the same claim, including after an indeterminate response', async () => {
  const f = fixture();
  f.ports.activateOnce = async (_, key) => { f.writes.push(key); throw Error('timeout'); };
  const results = await Promise.all([1, 2, 3].map(() => syncRaBoostActivation(f.event, f.ports)));
  assert.deepEqual(results, ['RECONCILE', 'RECONCILE', 'RECONCILE']);
  assert.equal(f.writes.length, 1);
  f.activate();
  assert.equal(await syncRaBoostActivation(f.event, f.ports), 'CONFIRMED');
  assert.equal(f.writes.length, 1);
});

test('only independent ACTIVE evidence confirms success, even on transport failure', async () => {
  const f = fixture();
  f.ports.activateOnce = async () => { f.activate(); throw Error('lost response'); };
  assert.equal(await syncRaBoostActivation(f.event, f.ports), 'CONFIRMED');
  const g = fixture();
  g.ports.activateOnce = async () => { g.activate(); g.right.expirationDate = g.event.activeFrom; };
  assert.equal(await syncRaBoostActivation(g.event, g.ports), 'RECONCILE');
  const h = fixture();
  h.ports.claimOnce = async () => { throw Error('claim failed'); };
  assert.equal(await syncRaBoostActivation(h.event, h.ports), 'RECONCILE');
  assert.deepEqual(h.writes, []);
});

test('zero-cost issue requires full discount and zero funding, while a later reversal prevents confirmation', async () => {
  const f = fixture();
  f.event.amountMinor = 0;
  Object.assign(f.transaction, {
    toPay: 0, discount: 880000, paymentMethod: 'NO_PAYMENT', paymentLegs: [], cardPaymentInfo: null,
    products: [{ id: f.event.productId, type: 'SUBSCRIPTION', count: 1, cost: 880000, discount: 880000 }],
  });
  f.right.cost = 0;
  assert.equal(await syncRaBoostActivation(f.event, f.ports), 'CONFIRMED');
  assert.equal(f.writes.length, 1);
  const g = fixture();
  g.ports.activateOnce = async () => { g.activate(); g.transaction.refunded = true; };
  assert.equal(await syncRaBoostActivation(g.event, g.ports), 'RECONCILE');
});

test('neither a scheduled renewal nor a completed seven-day term is dispatched', async () => {
  for (const days of [-8, 1]) {
    const f = fixture();
    const start = Date.now() + days * 86400000;
    f.event.activeFrom = new Date(start).toISOString();
    f.event.activeTo = new Date(start + 7 * 86400000 - 1).toISOString();
    f.transaction.createDate = f.transaction.paymentDate = f.event.activeFrom;
    assert.equal(await syncRaBoostActivation(f.event, f.ports), 'NOT_ELIGIBLE');
    assert.equal(f.claims.size, 0);
  }
});
