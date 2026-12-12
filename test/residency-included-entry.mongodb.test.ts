import * as assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { MongoClient } from 'mongodb';
import { ConflictException, ForbiddenException } from '@nestjs/common';
import { RESIDENCY_ENTRY_INDEXES, ResidencyIncludedEntry, type ResidencyBookingRefusal, type ResidencyEntryCommand,
  type ResidencyEntryDocument, type ResidencyZeroEvidence } from '../src/tournaments/residency-included-entry';
import { settleResidency7291, type Residency7291Attempt } from '../src/tournaments/residency-7291-checkout';
import { captureBookingDispatchSnapshot } from '../src/tournaments/residency-7291-booking-review';
import type { VivaAdminService } from '../src/integrations/viva/viva-admin.service';

const uri = process.env.TEST_MONGODB_URI;
const now = Date.parse('2026-11-30T02:00:00Z');
const start = now - 86_400_000;
const command: ResidencyEntryCommand = {
  tenantId: 'fixture-widget', clientId: 'fixture-client', clientSubscriptionId: '00000000-0000-4000-8000-000000000029', activeFrom: start,
  activeTo: start + 30 * 86_400_000, requestOperationId: 'request-a', ownerOperationId: 'owner-a',
  target: { exerciseId: 'exercise-a', studioId: 'studio', category: 'TOURNAMENT', directionId: '7291',
    startsAt: now + 86_400_000, endsAt: now + 86_400_000 + 5_400_000, basePriceMinor: 200_001 }
};
const competing: ResidencyEntryCommand = { ...command, requestOperationId: 'request-b', ownerOperationId: 'owner-b',
  target: { ...command.target, exerciseId: 'exercise-b' } };
const history = { status: 'UNUSED' as const, evidenceRef: 'fixture-history-audit' };

function evidence(selected: ResidencyEntryCommand): ResidencyZeroEvidence {
  const { clientId, target: { exerciseId, studioId, basePriceMinor } } = selected;
  return { evidenceRef: 'fixture-zero-readback',
    transaction: { id: 'tx', clientId, exerciseId, studioId, bookingIds: ['booking'], status: 'PAID',
    currency: 'RUB', basePriceMinor, discountMinor: basePriceMinor, totalMinor: 0, toPayMinor: 0, chargedMinor: 0,
    depositMinor: 0, appliedSubscriptionIds: [], refunded: false },
  booking: { id: 'booking', clientId, exerciseId, studioId, paid: true, cancelled: false, subscriptionVisitCount: 0 } };
}

test('real Mongo holds one included entry across events, dispatch loss and owner restart', async () => {
  assert.ok(uri && /^mongodb:\/\/127\.0\.0\.1:\d+\//.test(uri), 'requires disposable loopback Mongo');
  const client = await MongoClient.connect(uri);
  const peer = await MongoClient.connect(uri);
  const dbName = 'residency_7291_test_' + randomUUID().replaceAll('-', '');
  const db = client.db(dbName);
  const collection = 'residency_included_entries';
  try {
    const entries = db.collection<ResidencyEntryDocument>(collection);
    await db.createCollection(collection);
    await assert.rejects(ResidencyIncludedEntry.connect(entries), /INDEXES_NOT_READY/);
    await entries.createIndexes(RESIDENCY_ENTRY_INDEXES);
    const store = await ResidencyIncludedEntry.connect(entries);
    const other = await ResidencyIncludedEntry.connect(peer.db(dbName).collection<ResidencyEntryDocument>(collection));
    assert.equal((await client.db('admin').command({hello: 1})).setName, process.env.TEST_MONGODB_REPLICA_SET ?? 'residency7291lab');
    assert.equal((await store.reserve(command, now)).kind, 'HISTORY_UNRESOLVED');
    assert.equal(await store.quote(command, now, now), null);
    assert.equal(await store.quote(command, command.activeFrom, now), 0);
    assert.equal(await entries.countDocuments(), 0, 'quote never initializes the ledger');
    await Promise.all([store.registerHistory(command, history), other.registerHistory(command, history)]);
    assert.equal(await store.quote(command, now, now), 0);
    assert.equal((await store.reserve(command, now, 100001)).kind, 'QUOTE_CHANGED');
    const race = await Promise.all([store.reserve(command, now), other.reserve(competing, now)]);
    assert.deepEqual(race.map(result => result.kind).sort(), ['ENTRY_PENDING', 'INCLUDED']);
    const [winner, next] = race[0].kind === 'INCLUDED' ? [command, competing] : [competing, command];
    assert.deepEqual(await other.reserve(winner, now), race.find(result => result.kind === 'INCLUDED'));
    assert.equal((await other.reserve({ ...winner, target: next.target }, now)).kind, 'OPERATION_MISMATCH');
    assert.equal(await store.claimBookingDispatch(winner, winner.target.startsAt), false);
    assert.equal(await store.claimBookingDispatch(winner, winner.activeTo), false);
    assert.equal(await store.claimBookingDispatch({ ...winner, ownerOperationId: {} as string }, now), false);
    const dispatch = await Promise.all([store.claimBookingDispatch(winner, now), other.claimBookingDispatch(winner, now)]);
    assert.deepEqual(dispatch.sort(), [false, true]);
    assert.equal(await store.ensureBookingDispatchClaim(winner, now), true);
    assert.equal(await store.ensureBookingDispatchClaim(next, now), false);
    await peer.close(); // discard the first owner's connection and any in-memory response
    const restarted = await MongoClient.connect(uri);
    try {
      const durable = await ResidencyIncludedEntry.connect(restarted.db(dbName).collection<ResidencyEntryDocument>(collection));
      assert.equal(await durable.claimBookingDispatch(winner, now), false);
      assert.equal(await durable.refuseBeforeDispatch(winner, 'never'), false);
      assert.equal((await durable.reserve(next, now + 60_001)).kind, 'ENTRY_PENDING');
      assert.equal((await durable.reserve(winner, winner.activeTo + 1)).kind, 'INCLUDED');
      const unknown = { status: 'UNKNOWN', evidenceRef: 'timeout' } as unknown as ResidencyBookingRefusal;
      assert.equal(await durable.refuseRejectedBooking(winner, unknown), false);
      const refused: ResidencyBookingRefusal = { status: 'REJECTED_NO_EFFECT', evidenceRef: 'fixture-provider-terminal-readback',
        clientId: winner.clientId, exerciseId: winner.target.exerciseId, studioId: winner.target.studioId,
        requestOperationId: winner.requestOperationId, ownerOperationId: winner.ownerOperationId,
        bookingsCreated: 0, transactionsCreated: 0, subscriptionVisitCount: 0 };
      assert.equal(await durable.refuseRejectedBooking(winner, { ...refused, exerciseId: 'foreign' }), false);
      assert.equal(await durable.refuseRejectedBooking(winner, refused), true);
      assert.equal(await durable.refuseRejectedBooking(winner, refused), false);
      assert.equal((await durable.reserve(winner, now)).kind, 'REFUSED');
      assert.equal((await durable.reserve(next, now)).kind, 'INCLUDED');
      assert.equal(await durable.claimBookingDispatch(next, now), true);
      assert.equal(await durable.recordBooking(next, 'booking'), true);
      assert.equal(await store.readRecordedBookingAck(next), 'booking');
      assert.equal(await store.readRecordedBookingAck(winner), undefined);
      assert.equal(await durable.claimPaymentDispatch(next, 'foreign'), false);
      const paymentDispatch = await Promise.all([store.claimPaymentDispatch(next, 'booking'),
        durable.claimPaymentDispatch(next, 'booking')]);
      assert.deepEqual(paymentDispatch.sort(), [false, true]);
      assert.equal(await durable.claimPaymentDispatch(next, 'booking'), false);
      assert.equal(await durable.refuseRejectedBooking(next, { ...refused, ...{
        exerciseId: next.target.exerciseId, requestOperationId: next.requestOperationId, ownerOperationId: next.ownerOperationId
      } }), false);
      assert.equal(await durable.recordPayment(next, 'booking', 'tx'), true);
      for (const invalid of [
        { ...evidence(next), transaction: {...evidence(next).transaction, totalMinor: undefined} },
        { ...evidence(next), transaction: {...evidence(next).transaction, chargedMinor: 200001} },
        { ...evidence(next), transaction: {...evidence(next).transaction, appliedSubscriptionIds: [next.clientSubscriptionId]} },
        { ...evidence(next), booking: {...evidence(next).booking, subscriptionVisitCount: 1} },
        { ...evidence(next), booking: {...evidence(next).booking, cancelled: true} },
        { ...evidence(next), booking: {...evidence(next).booking, id: 'foreign'} },
      ]) {
        assert.equal(await durable.consume(next, 'booking', 'tx', invalid as ResidencyZeroEvidence), false);
      }
      assert.equal(await durable.consume(next, 'booking', 'tx', evidence(next)), true);
      assert.equal(await durable.refuseBeforeDispatch(next, 'fixture-later-cancellation'), false);
      const replay = await durable.reserve(next, now);
      assert.equal(replay.kind, 'INCLUDED');
      if (replay.kind === 'INCLUDED') assert.equal(replay.attempt.zeroEvidenceRef, 'fixture-zero-readback');
      const after = { ...winner, requestOperationId: 'request-c', ownerOperationId: 'owner-c' };
      assert.equal(await durable.quote(after, now, now), 100001);
      assert.deepEqual(await durable.reserve(after, now, 0), { kind: 'QUOTE_CHANGED' });
      assert.deepEqual(await durable.reserve(after, now), { kind: 'HALF_PRICE', amountMinor: 100001 });
      for (const directionId of ['5278', '5280', '5507']) {
        assert.equal((await durable.reserve({ ...after, target: { ...after.target, directionId } }, now)).kind, 'NOT_APPLICABLE');
      }
      assert.equal((await durable.reserve({ ...after, target: { ...after.target, category: 'GAME' } }, now)).kind, 'NOT_APPLICABLE');
      const nextInstance = { ...after, clientSubscriptionId: '00000000-0000-4000-8000-000000000030' };
      await durable.registerHistory(nextInstance, history);
      assert.equal((await durable.reserve(nextInstance, nextInstance.activeTo)).kind, 'OUTSIDE_WINDOW');
      assert.equal((await durable.reserve({ ...nextInstance, ownerOperationId: next.ownerOperationId }, now)).kind,
        'OPERATION_MISMATCH');
      // The losing/refused key and the winning key remain bound even when a
      // new owner operation is created for another instance in the same tenant.
      assert.equal((await durable.reserve({ ...nextInstance, requestOperationId: winner.requestOperationId }, now)).kind,
        'OPERATION_MISMATCH');
      assert.equal((await durable.reserve({ ...nextInstance, requestOperationId: next.requestOperationId }, now)).kind,
        'OPERATION_MISMATCH');
      assert.equal((await durable.reserve({ ...nextInstance, target: { ...nextInstance.target, endsAt: nextInstance.activeTo + 1 } }, now)).kind,
        'OUTSIDE_WINDOW');
      assert.equal((await durable.reserve(nextInstance, now)).kind, 'INCLUDED');
      assert.equal(await durable.refuseBeforeDispatch(nextInstance, 'fixture-preflight-terminal'), true);
      assert.equal((await durable.reserve(nextInstance, now)).kind, 'REFUSED');
      const otherBooking = { ...nextInstance, requestOperationId: 'request-d', ownerOperationId: 'owner-d' };
      assert.equal((await durable.reserve(otherBooking, now)).kind, 'INCLUDED');
      assert.equal(await durable.claimBookingDispatch(otherBooking, now), true);
      assert.equal(await durable.recordBooking(otherBooking, 'booking'), false);
      assert.equal(await durable.recordBooking(otherBooking, 'booking-other'), true);
      assert.equal(await durable.claimPaymentDispatch(otherBooking, 'booking-other'), true);
      assert.equal(await durable.recordPayment(otherBooking, 'booking-other', 'tx'), false);
      const another = { ...nextInstance, clientSubscriptionId: '00000000-0000-4000-8000-000000000031',
        requestOperationId: 'same-command', ownerOperationId: 'owner-e' };
      const extra = { ...another, clientSubscriptionId: '00000000-0000-4000-8000-000000000032',
        ownerOperationId: 'owner-f' };
      await Promise.all([durable.registerHistory(another, history), store.registerHistory(extra, history)]);
      const repeatedKey = await Promise.all([durable.reserve(another, now), store.reserve(extra, now)]);
      assert.deepEqual(repeatedKey.map(result => result.kind).sort(), ['INCLUDED', 'OPERATION_MISMATCH']);
      const historyAlreadyUsed = { ...after, tenantId: 'other-widget' };
      await durable.registerHistory(historyAlreadyUsed, {status: 'USED', evidenceRef: 'fixture-history-used'});
      assert.deepEqual(await durable.reserve(historyAlreadyUsed, now), {kind: 'HALF_PRICE', amountMinor: 100001});
      assert.equal(await db.collection(collection).countDocuments(), 5);
      const newTerm = { ...after, clientSubscriptionId: '00000000-0000-4000-8000-000000000033' };
      await durable.initializeNewTerm(newTerm, now, now);
      assert.equal(await durable.quote(newTerm, now, now), null);
      await Promise.all([durable.initializeNewTerm(newTerm, start, now), store.initializeNewTerm(newTerm, start, now)]);
      assert.equal(await durable.quote(newTerm, start, now), 0);
      assert.equal(await db.collection(collection).countDocuments(), 6);
      const current = Date.now();
      const usedToday = { ...after, clientSubscriptionId: '00000000-0000-4000-8000-000000000034',
        activeFrom: current - 1_000, activeTo: current - 1_000 + 30 * 86_400_000,
        target: { ...after.target, startsAt: current + 86_400_000, endsAt: current + 86_400_000 + 5_400_000 } };
      await durable.registerHistory(usedToday, { status: 'USED', evidenceRef: 'fixture-used-after-quote' });
      const noDispatch = async (): Promise<never> => { throw new Error('stale price must not dispatch'); };
      const result = await settleResidency7291({
        command: usedToday, phone: '70000000000', visitsNow: 30, quota: durable,
        attempts: db.collection<Residency7291Attempt>('attempts'), newDispatchEnabled: true, expectedAmountMinor: 0,
        provider: { createExerciseBooking: noDispatch, readResidency7291Studio: async () =>
          ({ organizationId: 'fixture-org', onlinePaymentEnabled: true }) } as unknown as VivaAdminService,
        formAdmission: noDispatch, claimAdmissionDispatch: noDispatch, canContinueDispatch: noDispatch
      });
      assert.deepEqual(result, { state: 'QUOTE_CHANGED' });
      for (const [index, refusal] of [
        new ConflictException({ code: 'TOURNAMENT_RULE_OR_CAPACITY_CHANGED' }),
        new ForbiddenException({ code: 'LEVEL_NOT_ALLOWED' }),
        new ForbiddenException({ code: 'GENDER_NOT_ALLOWED' }),
        new ConflictException({ code: 'RESIDENCY_7291_ADMISSION_REFUSED' })
      ].entries()) {
        const rejected = {
          ...usedToday, clientSubscriptionId: `00000000-0000-4000-8000-00000000004${index}`,
          requestOperationId: `rejected-request-${index}`, ownerOperationId: `rejected-owner-${index}`
        };
        await durable.registerHistory(rejected, history);
        const options = {
          command: rejected, phone: '70000000000', visitsNow: 30, quota: durable,
          attempts: db.collection<Residency7291Attempt>('attempts'), newDispatchEnabled: true, expectedAmountMinor: 0,
          provider: { createExerciseBooking: noDispatch, readResidency7291Studio: async () =>
            ({ organizationId: 'fixture-org', onlinePaymentEnabled: true }) } as unknown as VivaAdminService,
          claimAdmissionDispatch: noDispatch, canContinueDispatch: noDispatch, releaseAdmissionBeforeDispatch: async () => true
        };
        let admissions = 0;
        const requests = await Promise.allSettled([1, 2].map(() => settleResidency7291({
          ...options, formAdmission: async () => { admissions += 1; throw refusal; }
        })));
        assert.equal(admissions, 1, 'one same-operation request owns admission');
        assert.equal(requests.filter(request => request.status === 'rejected').length, 1);
        assert.equal((await durable.reserve(rejected)).kind, 'REFUSED');
        const nextEvent = { ...rejected, ownerOperationId: `reopened-owner-${index}`, requestOperationId: `reopened-request-${index}`,
          target: { ...rejected.target, exerciseId: 'another-admissible-event' } };
        assert.equal(await durable.quote(nextEvent, start), 0);
      }
      const releaseRetry = { ...usedToday, clientSubscriptionId: '00000000-0000-4000-8000-000000000044',
        requestOperationId: 'release-retry-request', ownerOperationId: 'release-retry-owner' };
      await store.registerHistory(releaseRetry, history);
      const releaseOptions = {
        command: releaseRetry, phone: '70000000000', visitsNow: 30, quota: durable,
        attempts: db.collection<Residency7291Attempt>('attempts'), newDispatchEnabled: true, expectedAmountMinor: 0,
        provider: { createExerciseBooking: noDispatch, readResidency7291Studio: async () =>
          ({ organizationId: 'fixture-org', onlinePaymentEnabled: true }) } as unknown as VivaAdminService,
        claimAdmissionDispatch: noDispatch, canContinueDispatch: noDispatch
      };
      await assert.rejects(() => settleResidency7291({ ...releaseOptions,
        formAdmission: async () => { throw new ConflictException({ code: 'TOURNAMENT_RULE_OR_CAPACITY_CHANGED' }); },
        releaseAdmissionBeforeDispatch: async () => { throw new Error('simulated lost release read'); }
      }), /simulated lost release read/);
      assert.deepEqual(await settleResidency7291({ ...releaseOptions,
        formAdmission: noDispatch, releaseAdmissionBeforeDispatch: async () => true
      }), { state: 'ADMISSION_REFUSED' });
      assert.equal((await durable.reserve(releaseRetry)).kind, 'REFUSED');
    } finally {
      await restarted.close();
    }
  } finally {
    await db.dropDatabase();
    await Promise.all([client.close(), peer.close()]);
  }
});

test('real Mongo allows one evidence reader across recovery owners for the same lost ACK', async () => {
  assert.ok(uri && /^mongodb:\/\/127\.0\.0\.1:\d+\//.test(uri), 'requires disposable loopback Mongo');
  const [first, second] = await Promise.all([MongoClient.connect(uri), MongoClient.connect(uri)]);
  const db = first.db('residency_7291_review_test_' + randomUUID().replaceAll('-', ''));
  const local = db.collection<Residency7291Attempt>('attempts');
  const peer = second.db(db.databaseName).collection<Residency7291Attempt>('attempts');
  try {
    const observed = Date.now();
    const selected = { ...command, activeFrom: observed - 300_000, activeTo: observed + 86_400_000,
      target: { ...command.target, startsAt: observed + 600_000, endsAt: observed + 1_200_000 } };
    const _id = createHash('sha256').update(JSON.stringify([selected.tenantId, selected.clientId, selected.requestOperationId])).digest('hex');
    const saved = captureBookingDispatchSnapshot(selected, [], observed - 121_000)!;
    await local.insertOne({ _id, command: selected, amountMinor: 79_000, visitsBefore: 30,
      stage: 'BOOKING_DISPATCHED', organizationId: 'fixture-org', bookingDispatch: saved },
    { writeConcern: { w: 'majority', j: true } });
    const booking = {
      id: 'booking-fixture', client: { id: selected.clientId }, exerciseId: selected.target.exerciseId,
      studio: { id: selected.target.studioId }, exerciseDirection: { id: 7291 }, exerciseType: { id: 839 },
      createdAt: new Date(observed - 1_000).toISOString(),
      paymentType: 'ON_PLACE', cost: 0, clientSubscriptionId: null, freeVisitId: null, isCancelled: false
    };
    let reads = 0;
    const forbidden = async (): Promise<never> => assert.fail('Readback attempted a commercial effect');
    const provider = {
      readResidency7291BookingHistory: async () => {
        reads += 1;
        return new Map([[booking.id, booking]]);
      },
      readResidency7291Studio: forbidden,
      createExerciseBooking: forbidden, createBookingPaymentCheckout: forbidden
    } as unknown as VivaAdminService;
    const replay = (attempts: typeof local) => settleResidency7291({
      command: selected, attempts, provider, phone: ['+7', '0000000000'].join(''),
      quota: {} as ResidencyIncludedEntry, visitsNow: undefined, newDispatchEnabled: false,
      bookingDispatchReviewEnabled: true, formAdmission: forbidden, claimAdmissionDispatch: forbidden, canContinueDispatch: forbidden
    });
    const results = await Promise.all([local, peer, local, peer].map(replay));
    assert(results.every(result => result.state === 'PENDING_CONFIRMATION'));
    assert.equal(reads, 1);
    const retained = await peer.findOne({ _id }, { readConcern: { level: 'majority' } });
    assert.equal(retained?.bookingDispatch?.preDigest, saved.preDigest);
    assert.deepEqual(retained?.bookingDispatch?.review?.candidateIds, [booking.id]);
    assert.equal(retained?.stage, 'BOOKING_DISPATCHED');
    assert.equal(retained?.bookingId, undefined);
    assert.equal(retained?.transactionId, undefined);
  } finally {
    await db.dropDatabase();
    await Promise.all([first.close(), second.close()]);
  }
});

test('two independent residents get their own zero entry and then 790 ₽ without cross-right reuse', async () => {
  assert.ok(uri && /^mongodb:\/\/127\.0\.0\.1:\d+\//.test(uri), 'requires disposable loopback Mongo');
  const [first, second] = await Promise.all([MongoClient.connect(uri), MongoClient.connect(uri)]);
  const db = first.db('residency_public_entry_test_' + randomUUID().replaceAll('-', ''));
  const name = 'residency_included_entries';
  try {
    const entries = db.collection<ResidencyEntryDocument>(name);
    await entries.createIndexes(RESIDENCY_ENTRY_INDEXES);
    const stores = await Promise.all([first, second].map(client =>
      ResidencyIncludedEntry.connect(client.db(db.databaseName).collection<ResidencyEntryDocument>(name))));
    const both = [1, 2].map(n => ({
      ...command, clientId: 'fixture-public-owner-' + n, clientSubscriptionId: '00000000-0000-4000-8000-00000000010' + n,
      requestOperationId: 'public-first-request-' + n, ownerOperationId: 'public-first-owner-' + n,
      target: { ...command.target, basePriceMinor: 158000 }
    }));
    await Promise.all(both.map((selected, n) => stores[n].registerHistory(selected, history)));
    assert.equal(await stores[0].quote({ ...both[0], clientSubscriptionId: both[1].clientSubscriptionId }, now, now), null);
    await Promise.all(both.map(async (selected, n) => {
      const store = stores[n];
      const other = stores[1 - n];
      const bookingId = 'public-test-booking-' + n;
      const transactionId = 'public-test-transaction-' + n;
      assert.equal(await store.quote(selected, now, now), 0);
      assert.equal((await store.reserve(selected, now, 0)).kind, 'INCLUDED');
      assert.deepEqual((await Promise.all([store.claimBookingDispatch(selected, now), other.claimBookingDispatch(selected, now)])).sort(), [false, true]);
      assert.equal(await store.recordBooking(selected, bookingId), true);
      assert.deepEqual((await Promise.all([store.claimPaymentDispatch(selected, bookingId), other.claimPaymentDispatch(selected, bookingId)])).sort(), [false, true]);
      assert.equal(await store.recordPayment(selected, bookingId, transactionId), true);
      const readback = evidence(selected);
      readback.booking.id = bookingId;
      readback.transaction.id = transactionId;
      readback.transaction.bookingIds = [bookingId];
      assert.equal(await store.consume(selected, bookingId, transactionId, readback), true);
      assert.equal((await other.reserve(selected, now)).kind, 'INCLUDED');
      assert.equal(await other.claimPaymentDispatch(selected, bookingId), false);
      const next = { ...selected, requestOperationId: 'public-next-request-' + n, ownerOperationId: 'public-next-owner-' + n,
        target: { ...selected.target, exerciseId: 'exercise-next' } };
      assert.equal(await store.quote(next, now, now), 79000);
    }));
  } finally {
    await db.dropDatabase();
    await Promise.all([first.close(), second.close()]);
  }
});
