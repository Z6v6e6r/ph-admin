import * as assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { test, type TestContext } from 'node:test';
import { setTimeout as wait } from 'node:timers/promises';
import { MongoClient, type Collection, type Db } from 'mongodb';
import { assertResidency7291BookingIndex, expireResidency7291BookingDispatch, RESIDENCY_7291_BOOKING_INDEX,
  settleResidency7291BookingAck } from '../src/tournaments/residency-7291-booking-custody';
import { captureBookingDispatchSnapshot } from '../src/tournaments/residency-7291-booking-review';
import { settleResidency7291, type Residency7291Attempt } from '../src/tournaments/residency-7291-checkout';
import { ResidencyIncludedEntry, RESIDENCY_ENTRY_INDEXES, type ResidencyEntryDocument } from '../src/tournaments/residency-included-entry';

type Attempts = Collection<Residency7291Attempt>;
type Checkout = Parameters<typeof settleResidency7291>[0];

async function fixture(t: TestContext) {
  const uri = process.env.BOOKING_RECOVERY_TEST_MONGO_URI;
  assert.ok(uri && /^mongodb:\/\/127\.0\.0\.1:\d+\/(?:\?[A-Za-z0-9_=&.-]+)?$/.test(uri), 'A loopback Mongo fixture is required');
  const client = await MongoClient.connect(uri);
  const db = client.db('booking_custody_' + randomUUID().replaceAll('-', ''));
  t.after(async () => { try { await db.dropDatabase(); } finally { await client.close(); } });
  const attempts = await db.createCollection<Residency7291Attempt>('residency_7291_checkout_operations');
  const second = await MongoClient.connect(uri);
  t.after(() => second.close());
  return { db, attempts, second: second.db(db.databaseName).collection<Residency7291Attempt>(attempts.collectionName),
    installIndex: () => attempts.createIndexes([RESIDENCY_7291_BOOKING_INDEX]) };
}

async function serverNow(db: Db): Promise<number> {
  return (await db.admin().command({ hello: 1 })).localTime.getTime();
}

function original(at: number, ref: string, startsAt = at + 60_000, tenantId = 'tenant-fixture'): Residency7291Attempt {
  const command: Residency7291Attempt['command'] = {
    tenantId, clientId: 'client-fixture', clientSubscriptionId: randomUUID(),
    requestOperationId: ref, ownerOperationId: 'owner-' + ref, activeFrom: at - 90_000, activeTo: at - 90_000 + 30 * 86_400_000,
    target: { exerciseId: 'exercise-fixture', studioId: 'studio-fixture', category: 'TOURNAMENT', directionId: '7291',
      startsAt, endsAt: startsAt + 3_600_000, basePriceMinor: 158_000 }
  };
  const _id = createHash('sha256').update(JSON.stringify([tenantId, command.clientId, ref])).digest('hex');
  return { _id, command, organizationId: 'org-fixture', stage: 'BOOKING_DISPATCHED', amountMinor: 0, visitsBefore: 30,
    bookingDispatch: { ...captureBookingDispatchSnapshot(command, [], at - 1_000)!, custodyVersion: 2 } };
}

function readOnlyCheckout(attempts: Attempts, row: Residency7291Attempt, recordedBookingId?: string) {
  return settleResidency7291({ command: row.command, attempts, phone: '', visitsNow: undefined,
    newDispatchEnabled: false, bookingDispatchReviewEnabled: true, bookingDispatchReviewOnly: true,
    provider: new Proxy({}, { get: () => assert.fail('Unexpected provider request') }) as Checkout['provider'],
    quota: { readRecordedBookingAck: async () => recordedBookingId } as unknown as Checkout['quota'],
    formAdmission: async () => assert.fail('Unexpected admission'),
    claimAdmissionDispatch: async () => assert.fail('Unexpected dispatch claim'),
    canContinueDispatch: async () => assert.fail('Unexpected payment continuation')
  });
}

test('only one original can bind the same Viva booking within a tenant', async (t) => {
  const f = await fixture(t);
  await f.installIndex();
  await assertResidency7291BookingIndex(f.attempts);
  const at = await serverNow(f.db);
  const first = original(at, 'first');
  const second = original(at, 'second');
  const third = original(at, 'third', undefined, 'other-tenant');
  const distinct = original(at, 'distinct');
  await f.attempts.insertMany([first, second, third, distinct]);
  const pair = await Promise.all([
    settleResidency7291BookingAck(f.attempts, first, 'shared-booking', 'VIVA_ACK'),
    settleResidency7291BookingAck(f.second, second, 'shared-booking', 'VIVA_ACK')
  ]);
  assert.equal(pair.filter(Boolean).length, 1);
  const [winner, loser] = pair[0] ? [first, second] : [second, first];
  const linked = await f.second.findOne({ _id: winner._id });
  assert.equal(linked?.stage, 'BOOKING_LINKED');
  assert.equal(linked?.bookingId, 'shared-booking');
  assert.ok(linked?.bookingDispatch?.linkedAt instanceof Date);
  assert.equal(await settleResidency7291BookingAck(f.second, winner, 'shared-booking', 'VIVA_ACK'), false);
  assert.deepEqual(await f.second.findOne({ _id: winner._id }), linked);
  const held = await f.second.findOne({ _id: loser._id });
  assert.equal(held?.stage, 'BOOKING_DISPATCHED');
  assert.equal(held?.bookingId, undefined);
  assert.equal(held?.bookingDispatch?.unlinkedAcknowledgement?.bookingId, 'shared-booking');
  assert.equal(await settleResidency7291BookingAck(f.second, third, 'shared-booking', 'VIVA_ACK'), true);
  assert.equal(await settleResidency7291BookingAck(f.second, distinct, 'different-booking', 'VIVA_ACK'), true);
});

test('Mongo expires a pre-cutoff proposal that reaches the server after cutoff, keeping the original ACK on restart', async (t) => {
  const f = await fixture(t);
  await f.installIndex();
  const at = await serverNow(f.db);
  const row = original(at, 'in-flight', at + 1_500);
  await f.attempts.insertOne(row);
  assert.equal(await expireResidency7291BookingDispatch(f.attempts, row), false);
  const delayed = Object.create(f.attempts) as Attempts;
  delayed.updateOne = async (...args: Parameters<Attempts['updateOne']>) => {
    if (JSON.stringify(args[1]).includes('"BOOKING_LINKED"')) {
      assert.ok(await serverNow(f.db) < row.command.target.startsAt);
      while (await serverNow(f.db) < row.command.target.startsAt) await wait(10);
    }
    return f.attempts.updateOne(...args);
  };
  assert.equal(await settleResidency7291BookingAck(delayed, row, 'late-booking', 'VIVA_ACK'), false);
  const after = await f.second.findOne({ _id: row._id });
  assert.equal(after?.stage, 'BOOKING_EXPIRED_UNVERIFIED');
  assert.equal(after?.bookingId, undefined);
  assert.equal(after?.transactionId, undefined);
  assert.ok(after?.bookingDispatch?.expiredAt instanceof Date && after.bookingDispatch.expiredAt.getTime() >= row.command.target.startsAt);
  assert.equal(after?.bookingDispatch?.unlinkedAcknowledgement?.bookingId, 'late-booking');
  assert.deepEqual(await readOnlyCheckout(f.second, row, 'late-booking'), { state: 'PENDING_CONFIRMATION' });
  assert.equal(await settleResidency7291BookingAck(f.second, row, 'late-booking', 'VIVA_ACK'), false);
  assert.deepEqual(await f.second.findOne({ _id: row._id }), after);
});

test('the original quota ACK is linked read-only before cutoff and a malformed v2 receipt is held', async (t) => {
  const f = await fixture(t);
  await f.installIndex();
  const row = original(await serverNow(f.db), 'retained-ack');
  await f.attempts.insertOne(row);
  const tampered = { ...row, command: { ...row.command, target: { ...row.command.target, startsAt: row.command.target.startsAt + 1 } } };
  assert.equal(await settleResidency7291BookingAck(f.attempts, tampered, 'quota-booking', 'QUOTA_ACK'), false);
  assert.equal(await f.second.findOne({ _id: row._id }).then(found => found?.stage), 'BOOKING_DISPATCHED');
  assert.deepEqual(await readOnlyCheckout(f.attempts, row, 'quota-booking'), { state: 'PENDING_CONFIRMATION' });
  const linked = await f.second.findOne({ _id: row._id });
  assert.equal(linked?.stage, 'BOOKING_LINKED');
  assert.equal(linked?.bookingId, 'quota-booking');
  assert.equal(linked?.bookingDispatch?.acknowledgementSource, 'QUOTA_ACK');
  await f.second.updateOne({ _id: row._id }, { $unset: { 'bookingDispatch.linkedAt': '' } });
  assert.deepEqual(await readOnlyCheckout(f.attempts, row, 'quota-booking'), { state: 'PENDING_CONFIRMATION' });
  assert.equal(await f.second.findOne({ _id: row._id }).then(found => found?.stage), 'BOOKING_LINKED');
});

test('a same-name non-unique or missing index refuses the booking corridor before the dispatch claim', async (t) => {
  const f = await fixture(t);
  const row = original(await serverNow(f.db), 'index-required');
  row.stage = 'PREPARED';
  delete row.bookingDispatch;
  await f.attempts.insertOne(row);
  const kickoff = () => settleResidency7291({ command: row.command, attempts: f.attempts, phone: '', visitsNow: row.visitsBefore,
    newDispatchEnabled: true, bookingDispatchReviewEnabled: true,
    provider: { readResidency7291Studio: async () => ({ organizationId: row.organizationId, onlinePaymentEnabled: true }),
      readResidency7291BookingHistory: async () => assert.fail('Unexpected booking history read')
    } as unknown as Checkout['provider'],
    quota: { mayStart: async () => true } as unknown as Checkout['quota'],
    formAdmission: async () => assert.fail('Unexpected admission'),
    claimAdmissionDispatch: async () => assert.fail('Unexpected dispatch claim'),
    canContinueDispatch: async () => assert.fail('Unexpected payment continuation')
  });
  await assert.rejects(kickoff, /RESIDENCY_7291_BOOKING_BINDING_INDEX_REQUIRED/);
  await f.attempts.createIndexes([{ ...RESIDENCY_7291_BOOKING_INDEX, unique: false }]);
  await assert.rejects(kickoff, /RESIDENCY_7291_BOOKING_BINDING_INDEX_REQUIRED/);
  assert.deepEqual(await f.second.findOne({ _id: row._id }), row);
});

test('legacy duplicates abort the unique index build without rewriting either row', async (t) => {
  const f = await fixture(t);
  const at = await serverNow(f.db);
  const conflicting = ['legacy-first', 'legacy-second'].map(ref => ({
    ...original(at, ref), stage: 'BOOKING_LINKED' as const, bookingId: 'legacy-booking'
  }));
  await f.attempts.insertMany(conflicting);
  await assert.rejects(f.installIndex, { code: 11000 });
  assert.equal((await f.attempts.listIndexes().toArray()).some(index => index.name === RESIDENCY_7291_BOOKING_INDEX.name), false);
  assert.deepEqual(await f.attempts.find({}).sort({ 'command.requestOperationId': 1 }).toArray(), conflicting);
});

type Quotas = Collection<ResidencyEntryDocument>;
type QuotaWrite = Parameters<Quotas['updateOne']>;

async function includedFixture(t: TestContext, ref: string, leadMs: number,
  beforeQuotaAck: (update: () => ReturnType<Quotas['updateOne']>, f: Awaited<ReturnType<typeof fixture>>, row: Residency7291Attempt)
    => ReturnType<Quotas['updateOne']>, payment?: Pick<Checkout['provider'], 'createBookingPaymentCheckout'>) {
  const f = await fixture(t);
  await f.installIndex();
  const entries = f.db.collection<ResidencyEntryDocument>('residency_included_entries');
  await entries.createIndexes(RESIDENCY_ENTRY_INDEXES);
  const at = await serverNow(f.db);
  const row = original(at, ref, at + leadMs);
  row.stage = 'PREPARED';
  delete row.bookingDispatch;
  await f.attempts.insertOne(row);
  const instrumented = Object.create(entries) as Quotas;
  instrumented.updateOne = async (...args: QuotaWrite) => JSON.stringify(args[1]).includes('"entry.phase":"BOOKING_LINKED"')
    ? beforeQuotaAck(() => entries.updateOne(...args), f, row)
    : entries.updateOne(...args);
  const quota = await ResidencyIncludedEntry.connect(instrumented);
  await quota.registerHistory(row.command, { status: 'UNUSED', evidenceRef: 'fixture-history' });
  assert.equal((await quota.reserve(row.command)).kind, 'INCLUDED');
  const effects = { bookings: 0, bookingReads: 0 };
  const run = (attempts = f.attempts) => settleResidency7291({ command: row.command, attempts, visitsNow: row.visitsBefore,
    newDispatchEnabled: true, bookingDispatchReviewEnabled: true, phone: '', quota,
    formAdmission: async () => assert.fail('Unexpected admission'),
    claimAdmissionDispatch: async () => true,
    canContinueDispatch: async () => payment ? true : assert.fail('Unexpected payment continuation'),
    provider: {
      readResidency7291Studio: async () => ({ organizationId: row.organizationId, onlinePaymentEnabled: true }),
      readResidency7291BookingHistory: async () => new Map(),
      createExerciseBooking: async () => {
        effects.bookings += 1;
        return { outcome: 'CREATED', bookingId: 'included-booking' };
      },
      readResidency7291Booking: async () => {
        effects.bookingReads += 1;
        if (!payment) return undefined;
        const { target, clientId } = row.command;
        return { id: 'included-booking', exerciseId: target.exerciseId, studio: { id: target.studioId },
          client: { id: clientId }, exerciseDirection: { id: 7291 }, exerciseType: { id: 839 },
          isCancelled: false, settled: false, transactionId: null, clientSubscriptionId: null, freeVisitId: null };
      },
      createBookingPaymentCheckout: payment?.createBookingPaymentCheckout ?? (async () => assert.fail('Unexpected payment')),
      findResidency7291Transaction: async () => undefined,
      readTournamentCopayTransaction: async () => undefined
    } as unknown as Checkout['provider']
  });
  const readQuota = () => entries.findOne({ clientSubscriptionId: row.command.clientSubscriptionId });
  return { ...f, row, effects, run, readQuota, quota };
}

test('direct included ACK commits custody first and a quota write arriving after the Mongo cutoff stays held', async (t) => {
  const f = await includedFixture(t, 'included-late', 4_000, async (update, context, row) => {
    const linked = await context.second.findOne({ _id: row._id });
    assert.equal(linked?.stage, 'BOOKING_LINKED');
    assert.equal(linked?.bookingId, 'included-booking');
    assert.equal(linked?.bookingDispatch?.acknowledgementSource, 'VIVA_ACK');
    while (await serverNow(context.db) < row.command.target.startsAt) await wait(10);
    return update();
  });
  assert.deepEqual(await f.run(), { state: 'PENDING_CONFIRMATION' });
  const held = await f.readQuota();
  assert.equal(held?.entry?.phase, 'BOOKING_DISPATCHED');
  assert.equal(held?.entry?.bookingId, undefined);
  assert.equal(held?.history.status, 'UNUSED');
  assert.deepEqual(await f.run(f.second), { state: 'PENDING_CONFIRMATION' });
  assert.deepEqual(await f.readQuota(), held);
  assert.deepEqual(f.effects, { bookings: 1, bookingReads: 0 });
});

test('a later request repairs an exact linked booking after the quota write failed and can read back a lost quota ACK', async (t) => {
  let quotaWrites = 0;
  const f = await includedFixture(t, 'included-restart', 60_000, async update => {
    quotaWrites += 1;
    if (quotaWrites === 1) throw new Error('fixture stopped before the quota write');
    const result = await update();
    if (quotaWrites === 2) throw new Error('fixture lost the acknowledged quota write');
    return result;
  });
  await assert.rejects(() => f.run(), /fixture stopped before the quota write/);
  const linked = await f.second.findOne({ _id: f.row._id });
  assert.equal(linked?.stage, 'BOOKING_LINKED');
  assert.equal((await f.readQuota())?.entry?.phase, 'BOOKING_DISPATCHED');
  assert.deepEqual(await f.run(f.second), { state: 'PENDING_CONFIRMATION' });
  assert.equal((await f.readQuota())?.entry?.phase, 'BOOKING_LINKED');
  assert.equal((await f.readQuota())?.entry?.bookingId, linked?.bookingId);
  assert.deepEqual(await f.second.findOne({ _id: f.row._id }), linked);
  assert.deepEqual(f.effects, { bookings: 1, bookingReads: 1 });
  assert.equal(quotaWrites, 2);

  assert.equal(await f.quota.ensurePaymentDispatchClaim(f.row.command, 'included-booking'), true);
  assert.equal(await f.quota.ensureAcknowledgedBookingBeforeStart(f.row.command, 'included-booking'), true);
  assert.equal(await f.quota.ensureAcknowledgedBookingBeforeStart(f.row.command, 'different-booking'), false);
});

test('an included booking ACK that loses the unique attempt binding never advances quota', async (t) => {
  const f = await includedFixture(t, 'included-duplicate', 60_000, async () => assert.fail('Unexpected quota ACK write'));
  const first = original(await serverNow(f.db), 'already-owned');
  await f.attempts.insertOne(first);
  assert.equal(await settleResidency7291BookingAck(f.second, first, 'included-booking', 'VIVA_ACK'), true);
  assert.deepEqual(await f.run(), { state: 'PENDING_CONFIRMATION' });
  const held = await f.second.findOne({ _id: f.row._id });
  assert.equal(held?.stage, 'BOOKING_DISPATCHED');
  assert.equal(held?.bookingId, undefined);
  assert.equal((await f.readQuota())?.entry?.phase, 'BOOKING_DISPATCHED');
  assert.equal((await f.readQuota())?.entry?.bookingId, undefined);
  assert.deepEqual(f.effects, { bookings: 1, bookingReads: 0 });
});

test('v2 custody can recover a lost quota ACK and reopen a proven no-send on the same booking exactly once', async (t) => {
  let quotaWrites = 0;
  let quotaAcks = 0;
  let claims = 0;
  let sent = 0;
  const f = await includedFixture(t, 'included-no-send', 60_000, async update => {
    quotaWrites += 1;
    if (quotaWrites === 1) throw new Error('fixture stopped before the quota ACK');
    const result = await update();
    if (result.modifiedCount === 1) {
      quotaAcks += 1;
      throw new Error('fixture lost the quota ACK');
    }
    return result;
  }, {
    async createBookingPaymentCheckout(request) {
      assert.deepEqual(request.bookingIds, ['included-booking']);
      assert.equal(request.paymentMethod, 'NO_PAYMENT');
      assert.equal((await f.readQuota())?.entry?.bookingId, 'included-booking');
      const dispatch = request.residencyZeroDispatch;
      assert.ok(dispatch && dispatch.attemptId === f.row._id);
      const { bookingIds } = request;
      const checkout = { clientId: request.clientId!, productId: request.productId!, bookingIds };
      if (!await dispatch.claim()) return checkout;
      claims += 1;
      if (claims === 1) {
        await dispatch.recordNotStarted();
        throw new Error('fixture refused before sending');
      }
      sent += 1;
      return { ...checkout, transactionId: 'original-transaction' };
    }
  });
  await assert.rejects(f.run(), /fixture stopped before the quota ACK/);
  const linked = await f.second.findOne({ _id: f.row._id });
  assert.equal(linked?.bookingDispatch?.custodyVersion, 2);
  assert.equal(linked?.bookingId, 'included-booking');
  assert.equal((await f.readQuota())?.entry?.phase, 'BOOKING_DISPATCHED');
  assert.equal(await f.quota.ensurePaymentDispatchClaim(f.row.command, 'included-booking'), false);

  await f.run(f.second);
  const held = await f.second.findOne({ _id: f.row._id });
  assert.equal(held?.stage, 'PAYMENT_DISPATCHED');
  assert.equal(held?.zeroClaim?.outcome, 'NOT_STARTED');
  assert.equal(held?.bookingId, linked?.bookingId);
  assert.equal(sent, 0);

  await Promise.all([f.run(), f.run(f.second)]);
  await f.run(f.second);
  const paid = await f.second.findOne({ _id: f.row._id });
  assert.equal(paid?.stage, 'PAYMENT_LINKED');
  assert.equal(paid?.bookingId, linked?.bookingId);
  assert.equal(paid?.transactionId, 'original-transaction');
  assert.notEqual(paid?.zeroClaim?.id, held?.zeroClaim?.id);
  assert.equal(f.effects.bookings, 1);
  assert.equal(quotaAcks, 1);
  assert.equal(sent, 1);
});
