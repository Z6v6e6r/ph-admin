import * as assert from 'node:assert/strict';
import { test } from 'node:test';
import { VivaAdminService } from '../src/integrations/viva/viva-admin.service';
import { RA_BOOST_AMOUNT_MINOR, RA_BOOST_PRODUCT_ID } from '../src/subscriptions/ra-boost';
import { RaBoostRuntimeService } from '../src/subscriptions/ra-boost-runtime.service';
import { RaBoostWriterService, type RaBoostWriterBinding, type RaBoostNativeUsageAckReader } from '../src/subscriptions/ra-boost-writer.service';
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
  let ackReader: RaBoostNativeUsageAckReader['read'] = async () => null;
  let priorDispatch = false;
  const repeatTransactions = new Map<string, Record<string, unknown>>();
  const repeatSubscriptions = new Map<string, Record<string, unknown>>();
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
    readRaBoostDispatchHistory: async () => priorDispatch ? [{ writer: { sourceTransactionId: null } }] : [],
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
    readRaBoostPaymentInstance: async (buyer: string, id: string) => {
      assert.equal(buyer, actor.providerClientId); assert.equal(id, paymentId);
      return { transaction, subscription, observedAt: at };
    },
    readRaBoostOwnedBookings: async () => bookings,
    readRaBoostRepeatView: async () => ({ transactions: repeatTransactions, subscriptions: repeatSubscriptions, observedAt: at })
  } as unknown as VivaAdminService;
  class Writer extends RaBoostWriterService { protected now() { return new Date(at); } }
  class Reader extends RaBoostRuntimeService { protected now() { return Date.parse(at); } }
  const writer = () => new Writer(runtime, { resolveLatest: async () => target } as unknown as SubscriptionCanonicalTargetResolverService, repo, viva, {
    read: (scope, signal) => ackReader(scope, signal)
  });
  return { writer, repo, transaction, subscription, providerExercise, target, bookings, booking,
    repeatTransactions, repeatSubscriptions, priorDispatch: () => { priorDispatch = true; },
    snapshot: () => structuredClone(db),
    setAckReader: (read: typeof ackReader) => { ackReader = read; },
    setExactAck: () => { ackReader = async scope => ({ ...scope, state: 'APPLIED', ackId: 'original-ack-fixture', bookingId: booking.id }); },
    at: (next: string) => { at = next; }, read: () => new Reader(runtime, repo).read(...credentials.slice(0, 2) as [string, string], purchaseKey) };
}

async function intentAndDispatch(f: ReturnType<typeof fixture>) {
  await f.writer().intent([...credentials], purchaseKey, exerciseId, 'BOOK_GROUP_TRAINING');
  const begun = await rb05Enabled(() => f.writer().beginDispatch([...credentials], purchaseKey));
  assert.equal(begun.state, 'DISPATCH_SLOT_RECORDED');
  if (begun.state !== 'DISPATCH_SLOT_RECORDED') throw new Error('fixture dispatch slot missing');
  assert.equal((await f.writer().beginDispatch([...credentials], purchaseKey)).state, 'RECONCILE');
  await assert.rejects(() => f.writer().dispatch([...credentials], purchaseKey, 'foreign-intent', paymentId));
  await f.writer().dispatch([...credentials], purchaseKey, begun.intentId, paymentId);
  f.at('2026-12-02T09:02:05.000Z');
  return begun.intentId;
}

async function rb05Enabled<T>(run: () => Promise<T>) {
  const previous = process.env.SUBSCRIPTIONS_RA_BOOST_RB05_ENABLED;
  process.env.SUBSCRIPTIONS_RA_BOOST_RB05_ENABLED = 'true';
  try { return await run(); }
  finally {
    if (previous === undefined) delete process.env.SUBSCRIPTIONS_RA_BOOST_RB05_ENABLED;
    else process.env.SUBSCRIPTIONS_RA_BOOST_RB05_ENABLED = previous;
  }
}

test('RB-05 dispatch defaults to STOP with no journal transition', async () => {
  const f = fixture();
  await f.writer().intent([...credentials], purchaseKey, exerciseId, 'BOOK_GROUP_TRAINING');
  const held = f.snapshot();
  const previous = process.env.SUBSCRIPTIONS_RA_BOOST_RB05_ENABLED;
  delete process.env.SUBSCRIPTIONS_RA_BOOST_RB05_ENABLED;
  try {
    await assert.rejects(() => f.writer().beginDispatch([...credentials], purchaseKey));
    assert.deepEqual(f.snapshot(), held);
  } finally {
    if (previous !== undefined) process.env.SUBSCRIPTIONS_RA_BOOST_RB05_ENABLED = previous;
  }
});

test('RB-05 decision is enforced by beginDispatch over full provider and local history', async () => {
  const cases = [
    { name: 'clean', expected: 'DISPATCH_SLOT_RECORDED' },
    { name: 'pending', payment: 'PENDING', code: 'RB05_OPEN_OR_UNKNOWN_PAYMENT' },
    { name: 'local UNKNOWN', local: true, code: 'RB05_OPEN_OR_UNKNOWN_PAYMENT' },
    { name: 'active exhausted', status: 'NO_VISITS', visits: 0, code: 'RB05_BLOCKED_ACTIVE' },
    { name: 'confirmed expiry with unused visits', status: 'EXPIRED', visits: 4, end: '2026-12-02T08:00:00Z', expected: 'DISPATCH_SLOT_RECORDED' },
    { name: 'unconfirmed expiry', status: 'EXPIRED', visits: 4, code: 'RB05_BLOCKED_EXPIRY_UNCONFIRMED' },
    { name: 'released', status: 'CANCELLED', visits: 0, isCancelled: true, code: 'RB05_BLOCKED_RELEASED_RIGHT' },
    { name: 'unsupported terminal', status: 'RELEASED', visits: 0, code: 'RB05_BLOCKED_UNKNOWN_STATE' }
  ];
  for (const c of cases) {
    const f = fixture();
    await f.writer().intent([...credentials], purchaseKey, exerciseId, 'BOOK_GROUP_TRAINING');
    if (c.local) f.priorDispatch();
    if (c.status || c.payment) f.repeatTransactions.set(paymentId, { ...f.transaction, status: c.payment ?? 'PAID' });
    if (c.status) f.repeatSubscriptions.set(instanceId, {
      ...f.subscription, status: c.status, visitsLeft: c.visits, expirationDate: c.end, isCancelled: c.isCancelled
    });
    const output = await rb05Enabled(() => f.writer().beginDispatch([...credentials], purchaseKey));
    assert.equal(output.state, c.expected ?? 'RB05_BLOCKED', c.name);
    if (output.state === 'RB05_BLOCKED') {
      assert.equal(output.eligibility.code, c.code, c.name);
      assert.equal(f.snapshot()?.writer.paymentDispatchStartedAt, null, c.name);
      assert.equal(f.snapshot()?.writer.repeatDispatchKey, null, c.name);
    } else {
      assert.notEqual(f.snapshot()?.writer.paymentDispatchStartedAt, null, c.name);
    }
    assert.equal('checkoutAdmission' in output && output.checkoutAdmission, 'STOP', c.name);
  }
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

test('one majority-CAS winner, recovery reads one causal provider booking and returns an inert replay', async () => usageEnabled(async () => {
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
  f.setExactAck();
  await assert.rejects(() => f.writer().settle([...credentials], purchaseKey));
  f.subscription.visitsLeft = 6;
  f.bookings.set('booking-duplicate', { ...f.booking, id: 'booking-duplicate' });
  await assert.rejects(() => f.writer().settle([...credentials], purchaseKey));
  f.bookings.delete('booking-duplicate');
  const held = f.snapshot();
  const settle = () => f.writer().settle([...credentials], purchaseKey);
  const closed = { state: 'RECONCILE', reason: 'RA_BOOST_NATIVE_USAGE_ACK_REQUIRED' };
  f.setAckReader(async () => null);
  assert.deepEqual(await settle(), closed);
  assert.deepEqual(f.snapshot(), held);
  f.setAckReader(async () => { throw new Error('ETIMEDOUT'); });
  assert.deepEqual(await settle(), closed);
  assert.deepEqual(f.snapshot(), held);
  let aborted = false;
  f.setAckReader(async (_scope, signal) => new Promise(() => {
    signal.addEventListener('abort', () => { aborted = true; }, { once: true });
  }));
  assert.deepEqual(await settle(), closed);
  assert.equal(aborted, true);
  assert.deepEqual(f.snapshot(), held);
  const mismatches = {
    tenantId: 'foreign-tenant', providerClientId: 'foreign-buyer', purchaseKey: 'foreign-purchase',
    operationId: 'foreign-claim', instanceId: 'foreign-instance'
  };
  for (const [field, value] of Object.entries(mismatches)) {
    f.setAckReader(async scope => ({
      ...scope, [field]: value, state: 'APPLIED', ackId: 'original-ack-fixture', bookingId: f.booking.id
    }));
    assert.deepEqual(await settle(), closed, field);
    assert.deepEqual(f.snapshot(), held, field);
  }
  f.setAckReader(async scope => ({
    ...scope, state: 'APPLIED', ackId: 'original-ack-fixture', bookingId: 'foreign-booking'
  }));
  await assert.rejects(settle);
  assert.deepEqual(f.snapshot(), held);
  f.setExactAck();
  const settled = await Promise.allSettled([settle(), settle()]);
  assert.equal(settled.filter(x => x.status === 'fulfilled' && x.value.state === 'OBSERVED_ONE_VISIT').length, 1);
  const receipt = f.snapshot();
  assert.equal(receipt?.writer.revision, held!.writer.revision + 1);
  assert.match(receipt?.receipt?.nativeUsageAckDigest ?? '', /^[a-f0-9]{64}$/);
  f.setAckReader(async () => { throw new Error('no second ACK lookup'); });
  assert.equal((await settle()).state, 'REPLAY_AVAILABLE');
  await assert.rejects(() => f.writer().settle([...credentials], purchaseKey, 'foreign-booking'));
  assert.deepEqual(f.snapshot(), receipt);
  f.at('2026-12-10T09:00:00.000Z');
  const replay = await f.read();
  assert.equal(replay.state, 'REPLAYED');
  assert.equal(replay.usageAdmission, 'STOP');
  if (replay.state !== 'REPLAYED') return;
  assert.equal(replay.receipt.bookingId, f.booking.id);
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
  f.setExactAck();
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
