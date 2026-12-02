import * as assert from 'node:assert/strict';
import { test } from 'node:test';
import { VivaAdminService } from '../src/integrations/viva/viva-admin.service';
import { RA_BOOST_AMOUNT_MINOR, RA_BOOST_PRODUCT_ID } from '../src/subscriptions/ra-boost';
import { RaBoostRuntimeService } from '../src/subscriptions/ra-boost-runtime.service';
import { RaBoostWriterService, type RaBoostWriterBinding } from '../src/subscriptions/ra-boost-writer.service';
import { SubscriptionCanonicalTargetResolverService } from '../src/subscriptions/subscription-canonical-target-resolver.service';
import { SubscriptionRuntimeContextService } from '../src/subscriptions/subscription-runtime-context.service';
import { SubscriptionsRepository } from '../src/subscriptions/subscriptions.repository';

const credentials = ['Bearer fixture', 'integration-fixture', 'writer-fixture'] as const;
const actor = { tenantId: 'tenant-fixture', providerClientId: 'buyer-fixture', clientRefHash: 'buyer-hash-fixture' };
const purchaseKey = 'purchase-fixture';
const exerciseId = 'exercise-fixture';
const paymentId = 'payment-fixture';
const instanceId = 'instance-fixture';
const startsAt = '2026-12-03T11:00:00.000Z';
const priceRef = 'fixture:price-evidence';
const stationId = 'station-fixture';

function fixture() {
  let db: RaBoostWriterBinding | null = null;
  let at = '2026-12-02T09:00:00.000Z';
  const booking = { id: 'booking-fixture', status: 'CONFIRMED', clientId: actor.providerClientId,
    exerciseId, studioId: stationId, startsAt, exerciseDirection: { id: 7291 }, exerciseType: { id: 839 },
    isCancelled: false, clientSubscriptionId: instanceId, createdAt: '2026-12-02T09:03:00.000Z', paymentRef: 'participation-fixture' };
  const bookings = new Map<string, Record<string, unknown>>();
  const transaction = { id: paymentId, clientId: actor.providerClientId, createDate: '2026-12-02T09:01:00Z',
    paymentDate: '2026-12-02T09:02:00Z', status: 'PAID', paymentMethod: 'WIDGET', currency: 'RUB',
    sum: RA_BOOST_AMOUNT_MINOR, toPay: RA_BOOST_AMOUNT_MINOR, discount: 0,
    products: [{ id: RA_BOOST_PRODUCT_ID, type: 'SUBSCRIPTION', count: 1, cost: RA_BOOST_AMOUNT_MINOR, discount: 0 }] };
  const subscription = { id: instanceId, productId: RA_BOOST_PRODUCT_ID, transactionId: paymentId,
    visitsLeft: 7, status: 'ACTIVE', activationDate: '2026-12-02T09:02:00Z', expirationDate: '2026-12-09T09:02:00Z' };
  const target = { targetId: exerciseId, stationId, category: 'GROUP_TRAINING', currency: 'RUB', startsAt,
    basePriceMinor: 275000, priceEvidenceRef: priceRef };
  const providerExercise = { id: exerciseId, studioId: stationId, timeFrom: startsAt, status: 'ACTIVE',
    exerciseDirection: { id: 7291 }, exerciseType: { id: 839 } };
  const repo = {
    verifyRaBoostWriterIndexes: async () => {},
    verifyRaBoostRepeatDispatchIndex: async () => {},
    clearExpiredRaBoostRepeatCheck: async () => {},
    readRaBoostDispatchHistory: async () => [],
    readRaBoostRuntimeBinding: async (id: string, tenantId: string, clientRefHash: string) =>
      db?._id === id && db?.tenantId === tenantId && db?.clientRefHash === clientRefHash ? structuredClone(db) : null,
    insertRaBoostIntent: async (row: RaBoostWriterBinding) => {
      if (db) return false;
      db = structuredClone(row);
      return true;
    },
    advanceRaBoostIntent: async (row: RaBoostWriterBinding, fields: Record<string, any>) => {
      if (!db || row.writer.revision !== db.writer.revision) return false;
      for (const [path, value] of Object.entries(fields)) {
        const [part, nested] = path.split('.');
        if (nested) (db as any)[part][nested] = structuredClone(value);
        else (db as any)[part] = structuredClone(value);
      }
      db.writer.revision += 1;
      return true;
    }
  } as unknown as SubscriptionsRepository;
  const runtime = {
    authorizeRaBoostWriter: async (...args: string[]) => { assert.deepEqual(args, credentials); return actor; },
    authorizeRaBoostContext: async () => actor
  } as unknown as SubscriptionRuntimeContextService;
  const viva = {
    readRaBoostExercise: async () => providerExercise,
    readRaBoostRepeatView: async () => ({ subscriptions: new Map(), transactions: new Map(), observedAt: at }),
    readRaBoostPaymentInstance: async (buyer: string, id: string) => {
      assert.equal(buyer, actor.providerClientId); assert.equal(id, paymentId);
      return { transaction, subscription, observedAt: at };
    },
    readRaBoostOwnedBookings: async () => bookings
  } as unknown as VivaAdminService;
  viva.readRaBoostReturnPurchase = viva.readRaBoostPaymentInstance;
  class Writer extends RaBoostWriterService { protected now() { return new Date(at); } }
  class Reader extends RaBoostRuntimeService { protected now() { return Date.parse(at); } }
  const writer = () => new Writer(runtime, { resolveLatest: async () => target } as unknown as SubscriptionCanonicalTargetResolverService, repo, viva);
  return { writer, repo, viva, transaction, subscription, providerExercise, target, bookings, booking,
    at: (next: string) => { at = next; }, read: () => new Reader(runtime, repo, viva).read(...credentials.slice(0, 2) as [string, string], purchaseKey) };
}

async function intentAndDispatch(f: ReturnType<typeof fixture>) {
  await f.writer().intent([...credentials], purchaseKey, exerciseId, 'BOOK_GROUP_TRAINING');
  const flag = 'SUBSCRIPTIONS_RA_BOOST_RB05_ENABLED';
  const before = process.env[flag];
  process.env[flag] = 'true';
  const begun = await f.writer().beginDispatch([...credentials], purchaseKey).finally(() => {
    if (before === undefined) delete process.env[flag];
    else process.env[flag] = before;
  });
  assert.equal(begun.state, 'DISPATCH_SLOT_RECORDED');
  if (begun.state !== 'DISPATCH_SLOT_RECORDED') throw new Error('fixture dispatch slot missing');
  assert.equal((await f.writer().beginDispatch([...credentials], purchaseKey)).state, 'RECONCILE');
  await assert.rejects(() => f.writer().dispatch([...credentials], purchaseKey, 'foreign-intent', paymentId));
  await f.writer().dispatch([...credentials], purchaseKey, begun.intentId, paymentId);
  f.at('2026-12-02T09:02:05.000Z');
  return begun.intentId;
}

test('delta: RB-05 off freezes new dispatch while previous dispatch stays in reconciliation', async (t) => {
  const flag = 'SUBSCRIPTIONS_RA_BOOST_RB05_ENABLED';
  const before = process.env[flag];
  t.after(() => { if (before === undefined) delete process.env[flag]; else process.env[flag] = before; });
  delete process.env[flag];
  const f = fixture();
  await f.writer().intent([...credentials], purchaseKey, exerciseId, 'BOOK_GROUP_TRAINING');
  const write = t.mock.method(f.repo, 'advanceRaBoostIntent');
  await assert.rejects(() => f.writer().beginDispatch([...credentials], purchaseKey),
    (error: any) => error.getResponse().code === 'RB05_DISPATCH_DISABLED');
  assert.equal(write.mock.callCount(), 0);
  await intentAndDispatch(f);
  const writes = write.mock.callCount();
  assert.equal((await f.writer().beginDispatch([...credentials], purchaseKey)).state, 'RECONCILE');
  assert.equal(write.mock.callCount(), writes);
});

test('delta: RA Boost bank return reads the exact dispatched transaction and original target without writing', async (t) => {
  const flag = 'SUBSCRIPTIONS_RA_BOOST_RETURN_REFRESH_ENABLED';
  const before = process.env[flag];
  t.after(() => { if (before === undefined) delete process.env[flag]; else process.env[flag] = before; });
  const f = fixture();
  delete process.env[flag];
  await f.writer().intent([...credentials], purchaseKey, exerciseId, 'BOOK_GROUP_TRAINING');
  const read = t.mock.method(f.viva, 'readRaBoostReturnPurchase');
  assert.equal((await f.read()).state, 'RECONCILE');
  assert.equal(read.mock.callCount(), 0);
  process.env[flag] = 'true';
  assert.equal((await f.read()).state, 'RECONCILE');
  assert.equal(read.mock.callCount(), 0);
  await intentAndDispatch(f);
  const write = t.mock.method(f.repo, 'advanceRaBoostIntent');
  f.at('2026-12-02T09:05:00.000Z');
  const result = await f.read();
  assert.equal(result.state, 'OBSERVED');
  if (result.state !== 'OBSERVED') return;
  assert.equal(result.checkoutAdmission, 'STOP');
  assert.equal(result.usageAdmission, 'STOP');
  assert.equal(result.receipt, null);
  assert.deepEqual(result.context.activityReturn?.activity, {
    tenantId: actor.tenantId, providerClientId: actor.providerClientId, exerciseId, startsAt, bookingKind: 'GROUP_TRAINING'
  });
  assert.deepEqual(read.mock.calls[0].arguments, [actor.providerClientId, paymentId]);
  Object.assign(f.transaction, { cardPaymentInfo: { status: 'FAILED' } });
  assert.equal((await f.read()).state, 'RECONCILE');
  Object.assign(f.transaction, { cardPaymentInfo: { status: 'CONFIRMED' } });
  // A similar or stale instance cannot replace the transaction's issued instance.
  await f.writer().observe([...credentials], purchaseKey);
  const writes = write.mock.callCount();
  f.subscription.id = 'different-instance';
  assert.equal((await f.read()).state, 'RECONCILE');
  f.subscription.id = instanceId;
  f.subscription.transactionId = 'different-payment';
  assert.equal((await f.read()).state, 'RECONCILE');
  assert.equal(write.mock.callCount(), writes);
});

async function usageEnabled(run: () => Promise<void>) {
  const previous = process.env.SUBSCRIPTIONS_RA_BOOST_USAGE_ENABLED;
  process.env.SUBSCRIPTIONS_RA_BOOST_USAGE_ENABLED = 'true';
  try { await run(); }
  finally {
    if (previous === undefined) delete process.env.SUBSCRIPTIONS_RA_BOOST_USAGE_ENABLED;
    else process.env.SUBSCRIPTIONS_RA_BOOST_USAGE_ENABLED = previous;
  }
}

test('writer and claim default OFF independently before any downstream I/O', async () => {
  const previousWriter = process.env.SUBSCRIPTIONS_RA_BOOST_WRITER_ENABLED;
  const previousUsage = process.env.SUBSCRIPTIONS_RA_BOOST_USAGE_ENABLED;
  delete process.env.SUBSCRIPTIONS_RA_BOOST_WRITER_ENABLED;
  delete process.env.SUBSCRIPTIONS_RA_BOOST_USAGE_ENABLED;
  try {
    const runtime = new SubscriptionRuntimeContextService(undefined!, undefined!);
    const writer = new RaBoostWriterService(runtime, undefined!, undefined!, undefined!);
    await assert.rejects(() => writer.intent([...credentials], purchaseKey, exerciseId, 'BOOK_GROUP_TRAINING'), /RA Boost|Service Unavailable/);
    await assert.rejects(() => writer.claim([...credentials], purchaseKey, 275000, priceRef), /RA Boost|Service Unavailable/);
  } finally {
    if (previousWriter !== undefined) process.env.SUBSCRIPTIONS_RA_BOOST_WRITER_ENABLED = previousWriter;
    if (previousUsage !== undefined) process.env.SUBSCRIPTIONS_RA_BOOST_USAGE_ENABLED = previousUsage;
  }
});

test('a restart reads the same immutable intent and rejects a different exercise or transaction', async () => {
  const f = fixture();
  const intentId = await intentAndDispatch(f);
  f.providerExercise.status = 'CANCELLED';
  const replay = await f.writer().intent([...credentials], purchaseKey, exerciseId, 'BOOK_GROUP_TRAINING');
  assert.deepEqual(replay.target, { exerciseId, startsAt, bookingKind: 'GROUP_TRAINING' });
  await assert.rejects(() => f.writer().intent([...credentials], purchaseKey, 'other-exercise', 'BOOK_GROUP_TRAINING'));
  await assert.rejects(() => f.writer().dispatch([...credentials], purchaseKey, intentId, 'other-payment'));
  assert.equal((await f.read()).state, 'RECONCILE');
});

test('wrong buyer, amount, chronological inference or missing causal instance cannot populate #188', async () => {
  const variants = [
    (f: ReturnType<typeof fixture>) => { f.transaction.clientId = 'different-buyer'; },
    (f: ReturnType<typeof fixture>) => { f.transaction.toPay = 79000; },
    (f: ReturnType<typeof fixture>) => { f.transaction.createDate = '2026-12-02T08:59:59Z'; },
    (f: ReturnType<typeof fixture>) => { f.subscription.transactionId = 'foreign-payment'; }
  ];
  for (const change of variants) {
    const f = fixture();
    await intentAndDispatch(f);
    change(f);
    await assert.rejects(() => f.writer().observe([...credentials], purchaseKey));
    assert.equal((await f.read()).state, 'RECONCILE');
  }
});

test('one majority-CAS winner, observed one visit stays in reconciliation until the native ACK', async () => usageEnabled(async () => {
  const f = fixture();
  await intentAndDispatch(f);
  assert.equal((await f.writer().observe([...credentials], purchaseKey)).state, 'OBSERVED');
  assert.equal((await f.read()).state, 'OBSERVED');
  const claim = () => f.writer().claim([...credentials], purchaseKey, 275000, priceRef);
  const raced = await Promise.allSettled([claim(), claim()]);
  assert.equal(raced.filter(value => value.status === 'fulfilled' && value.value.state === 'CLAIMED').length, 1);
  assert.equal((await claim()).state, 'RECONCILE');
  f.at('2026-12-02T09:03:05.000Z');
  f.bookings.set(f.booking.id, f.booking);
  await assert.rejects(() => f.writer().settle([...credentials], purchaseKey));
  f.subscription.visitsLeft = 6;
  f.bookings.set('booking-duplicate', { ...f.booking, id: 'booking-duplicate' });
  await assert.rejects(() => f.writer().settle([...credentials], purchaseKey));
  f.bookings.delete('booking-duplicate');
  const expected = { state: 'RECONCILE', reason: 'RA_BOOST_NATIVE_USAGE_ACK_REQUIRED' };
  assert.deepEqual(await f.writer().settle([...credentials], purchaseKey), expected);
  assert.deepEqual(await f.writer().settle([...credentials], purchaseKey, f.booking.id), expected);
  const observed = await f.read();
  assert.equal(observed.state, 'RECONCILE');
  assert.equal(observed.usageAdmission, 'STOP');
  assert.equal('receipt' in observed, false);
}));

test('pending, rescheduled, repriced, out-of-scope or pre-existing provider bookings fail closed', async () => usageEnabled(async () => {
  const f = fixture();
  await intentAndDispatch(f);
  const claim = () => f.writer().claim([...credentials], purchaseKey, 275000, priceRef);
  await assert.rejects(() => f.writer().claim([...credentials], purchaseKey, 275001, priceRef));
  f.providerExercise.exerciseType.id = 42;
  await assert.rejects(claim);
  f.providerExercise.exerciseType.id = 839;
  f.target.startsAt = '2026-12-04T11:00:00Z';
  await assert.rejects(claim);
  f.target.startsAt = startsAt;
  const active = f.subscription.activationDate;
  const until = f.subscription.expirationDate;
  Object.assign(f.subscription, { status: 'NEW', activationDate: null, expirationDate: null });
  await assert.rejects(claim);
  Object.assign(f.subscription, { status: 'ACTIVE', activationDate: active, expirationDate: until });
  f.bookings.set(f.booking.id, f.booking);
  await assert.rejects(claim);
  f.bookings.clear();
  await claim();
  f.at('2026-12-02T09:03:05.000Z');
  f.bookings.set(f.booking.id, f.booking);
  f.booking.createdAt = '2026-12-02T09:02:00.000Z';
  f.subscription.visitsLeft = 6;
  await assert.rejects(() => f.writer().settle([...credentials], purchaseKey));
  f.booking.createdAt = '2026-12-02T09:03:00.000Z';
  f.booking.startsAt = '2026-12-03T11:30:00.000Z';
  await assert.rejects(() => f.writer().settle([...credentials], purchaseKey));
  f.booking.startsAt = startsAt;
  f.booking.isCancelled = true;
  await assert.rejects(() => f.writer().settle([...credentials], purchaseKey));
}));
