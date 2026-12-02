import 'reflect-metadata';
import * as assert from 'node:assert/strict';
import { test } from 'node:test';
import { createHash, randomUUID } from 'node:crypto';
import { setTimeout as wait } from 'node:timers/promises';
import { MongoClient, type Collection } from 'mongodb';
import type { RequestUser } from '../src/common/rbac/request-user.interface';
import {
  adoptBookingDispatch, bookingReviewer, BOOKING_BINDING_INDEX, BOOKING_EXPIRED, BOOKING_LINK_PERMISSION,
  expireBookingDispatch, linkBookingAcknowledgement, parseBookingLinkRequest, readBookingResolutionAttempt,
  requireBookingBindingIndex, retainLateBookingAck, retainLateBookingReview
} from '../src/tournaments/residency-7291-booking-resolution';
import { captureBookingDispatchSnapshot, classifyBookingDispatch } from '../src/tournaments/residency-7291-booking-review';
import { observeBookingDispatch, settleResidency7291, type Residency7291Attempt } from '../src/tournaments/residency-7291-checkout';
import { TournamentCheckoutService } from '../src/tournaments/tournament-checkout.service';
import { ResidencyIncludedEntry, RESIDENCY_ENTRY_INDEXES, type ResidencyEntryDocument } from '../src/tournaments/residency-included-entry';

const now = Date.now();
function attempt(_id: string, start: number, tenantId = 'tenant-fixture'): Residency7291Attempt {
  const command: Residency7291Attempt['command'] = {
    tenantId, clientId: 'buyer-fixture', clientSubscriptionId: '34a5faff-ad88-4e8d-a5a2-39941ad02c30',
    requestOperationId: _id, ownerOperationId: 'owner-' + _id, activeFrom: now - 86_400_000, activeTo: now + 29 * 86_400_000,
    target: { exerciseId: 'exercise-fixture', studioId: 'studio-fixture', category: 'TOURNAMENT', directionId: '7291',
      startsAt: start, endsAt: start + 3_600_000, basePriceMinor: 158_000 }
  };
  const bookingDispatch = captureBookingDispatchSnapshot(command, [], now - 200_000)!;
  return { _id, command, organizationId: 'org-fixture', amountMinor: 79_000, visitsBefore: 30,
    stage: 'BOOKING_DISPATCHED', bookingDispatch };
}

function candidate(row: Residency7291Attempt, extra = {}) {
  const { target, clientId } = row.command;
  return { id: 'booking-fixture', exerciseId: target.exerciseId, studioId: target.studioId, client: { id: clientId },
    exerciseDirection: { id: 7291 }, exerciseType: { id: 839 }, createdAt: new Date(now - 190_000).toISOString(),
    paymentType: 'ON_PLACE', cost: 0, clientSubscriptionId: null, freeVisitId: null, isCancelled: false, ...extra };
}

test('delta: Mongo rejects a replaced review digest and terminal v2 linkage without resolution', async (t) => {
  const uri = process.env.BOOKING_RECOVERY_TEST_MONGO_URI;
  assert.ok(uri && /^mongodb:\/\/127\.0\.0\.1:\d+\//.test(uri));
  const client = await MongoClient.connect(uri);
  const db = client.db('booking_v2_delta_' + randomUUID().replaceAll('-', ''));
  t.after(async () => { try { await db.dropDatabase(); } finally { await client.close(); } });
  const attempts = db.collection<Residency7291Attempt>('attempts');
  await attempts.createIndexes([BOOKING_BINDING_INDEX]);
  const row = attempt('delta', now + 60_000);
  row._id = createHash('sha256').update(JSON.stringify([row.command.tenantId, row.command.clientId,
    row.command.requestOperationId])).digest('hex');
  row.bookingDispatch!.recoveryVersion = 2;
  const review = classifyBookingDispatch(row.command, row.bookingDispatch!, [candidate(row)], now - 10_000);
  row.bookingDispatch!.review = review;
  await attempts.insertOne(row);
  const request = { candidateId: 'booking-fixture', reason: 'checked source', evidenceDigest: review.candidateSetDigest };
  const provider = () => ({ readResidency7291BookingHistory: async () => new Map([['booking-fixture', candidate(row)]]) });
  assert.equal(await adoptBookingDispatch(attempts, row, { readResidency7291BookingHistory: async () => {
    await attempts.updateOne({ _id: row._id }, { $set: { 'bookingDispatch.review.candidateSetDigest': 'f'.repeat(64) } });
    return provider().readResidency7291BookingHistory();
  } }, 'staff-reviewer', request), false);
  assert.equal((await readBookingResolutionAttempt(attempts, row._id))?.stage, 'BOOKING_DISPATCHED');
  const beforeFreeze = await readBookingResolutionAttempt(attempts, row._id);
  assert.deepEqual(await settleResidency7291({ command: row.command, phone: '', visitsNow: row.visitsBefore,
    provider: undefined!, quota: undefined!, attempts, formAdmission: async () => assert.fail('unexpected admission'),
    claimAdmissionDispatch: async () => assert.fail('unexpected dispatch'),
    newDispatchEnabled: true, bookingRecoveryV2: false }), { state: 'PENDING_CONFIRMATION' });
  assert.deepEqual(await readBookingResolutionAttempt(attempts, row._id), beforeFreeze);
  await attempts.updateOne({ _id: row._id }, { $set: { 'bookingDispatch.review': review } });
  assert.equal(await adoptBookingDispatch(attempts, row, provider(), 'staff-reviewer', request), true);
  assert.equal(await adoptBookingDispatch(attempts, row, provider(), 'staff-reviewer', request), false);
  const flag = 'SUBSCRIPTIONS_RESIDENCY_7291_BOOKING_RECOVERY_V2_ENABLED';
  const scopes = 'SUBSCRIPTIONS_RESIDENCY_7291_REVIEW_OPERATORS';
  const before = { [flag]: process.env[flag], [scopes]: process.env[scopes] };
  t.after(() => { for (const [key, value] of Object.entries(before)) {
    if (value === undefined) delete process.env[key]; else process.env[key] = value;
  } });
  process.env[flag] = 'true';
  process.env[scopes] = JSON.stringify([{ reviewerId: 'staff-reviewer', providerClientId: 'staff-viva',
    tenantId: row.command.tenantId, studioIds: [row.command.target.studioId] }]);
  const reviewer: RequestUser = { id: 'staff-reviewer', roles: [], authSource: 'token',
    permissions: [BOOKING_LINK_PERMISSION], permissionStationScopes: { [BOOKING_LINK_PERMISSION]: [row.command.target.studioId] },
    stationIds: [], connectorRoutes: [] };
  const service = Object.assign(Object.create(TournamentCheckoutService.prototype),
    { vivaAdmin: provider(), persistence: { residency7291Collections: async () => ({ attempts }) } }) as TournamentCheckoutService;
  assert.deepEqual(await service.reviewResidency7291Booking(row._id, reviewer, request),
    { state: 'BOOKING_LINKED', bookingId: 'booking-fixture' });
  const settle = () => settleResidency7291({ command: row.command, phone: '', visitsNow: row.visitsBefore,
    provider: undefined!, quota: undefined!, attempts, formAdmission: async () => assert.fail('unexpected admission'),
    claimAdmissionDispatch: async () => assert.fail('unexpected dispatch'),
    newDispatchEnabled: true, bookingRecoveryV2: true });
  await attempts.updateOne({ _id: row._id }, { $unset: { 'bookingDispatch.resolution': '' } });
  assert.deepEqual(await service.reviewResidency7291Booking(row._id, reviewer, request), { state: 'BOOKING_CONFLICT' });
  assert.deepEqual(await settle(), { state: 'PENDING_CONFIRMATION', bookingState: 'BOOKING_CONFLICT' });
  await attempts.updateOne({ _id: row._id }, { $unset: { bookingId: '' } });
  assert.deepEqual(await settle(), { state: 'PENDING_CONFIRMATION', bookingState: 'BOOKING_CONFLICT' });
  assert.equal((await readBookingResolutionAttempt(attempts, row._id))?.stage, 'BOOKING_LINKED');
});

test('delta: late Viva booking reads retain their exact verdict and expire across owner and operator paths', async (t) => {
  const uri = process.env.BOOKING_RECOVERY_TEST_MONGO_URI;
  assert.ok(uri && /^mongodb:\/\/127\.0\.0\.1:\d+\//.test(uri));
  const client = await MongoClient.connect(uri);
  const db = client.db('booking_v2_late_' + randomUUID().replaceAll('-', ''));
  t.after(async () => { try { await db.dropDatabase(); } finally { await client.close(); } });
  const attempts = db.collection<Residency7291Attempt>('attempts');
  await attempts.createIndexes([BOOKING_BINDING_INDEX]);
  const startsAt = Date.now() + 1500;
  const cases = [
    { key: 'cancelled', state: 'CANDIDATE_CANCELLED', rows: (row: Residency7291Attempt) => [candidate(row, { isCancelled: true })] },
    { key: 'conflict', state: 'CONFLICT', rows: (row: Residency7291Attempt) => [candidate(row), candidate(row, { id: 'second-booking' })] },
    { key: 'absent', state: 'ABSENT_SUSPECTED', rows: () => [] },
    { key: 'found', state: 'CANDIDATE', rows: (row: Residency7291Attempt) => [candidate(row)] },
    { key: 'operator-cancelled', state: 'CANDIDATE_CANCELLED', rows: (row: Residency7291Attempt) => [candidate(row, { isCancelled: true })] },
  ];
  await Promise.all(cases.map(async ({ key, state, rows }) => {
    const row = attempt(key, startsAt);
    row._id = createHash('sha256').update(JSON.stringify([row.command.tenantId, row.command.clientId,
      row.command.requestOperationId])).digest('hex');
    const snapshot = row.bookingDispatch!;
    snapshot.recoveryVersion = 2;
    snapshot.unknownHistory = [{ state: 'ABSENT_SUSPECTED', checkedAt: new Date(now - 30_000) }];
    const operator = key === 'operator-cancelled';
    const prior = classifyBookingDispatch(row.command, snapshot, [candidate(row)], now - 10_000);
    if (operator) snapshot.review = prior;
    await attempts.insertOne(row);
    const candidates = rows(row);
    const provider = { readResidency7291BookingHistory: async () => {
      assert.ok(Date.now() < startsAt);
      await wait(Math.max(0, startsAt - Date.now() + 30));
      return new Map(candidates.map(value => [value.id, value]));
    } };
    const outcome = await (operator ? adoptBookingDispatch(attempts, row, provider, 'staff-reviewer',
      { candidateId: 'booking-fixture', reason: 'checked source', evidenceDigest: prior.candidateSetDigest })
      : settleResidency7291({ command: row.command, phone: '', visitsNow: row.visitsBefore,
        provider: provider as unknown as Parameters<typeof settleResidency7291>[0]['provider'], quota: undefined!, attempts,
        formAdmission: async () => assert.fail('unexpected admission'),
        claimAdmissionDispatch: async () => assert.fail('unexpected dispatch'),
        newDispatchEnabled: false, bookingDispatchReviewEnabled: true, bookingRecoveryV2: true }));
    assert.deepEqual(outcome, operator ? false : { state: 'PENDING_CONFIRMATION', bookingState: BOOKING_EXPIRED });
    const current = await readBookingResolutionAttempt(attempts, row._id);
    assert.equal(current?.stage, BOOKING_EXPIRED);
    assert.equal(current?.bookingId, undefined);
    assert.equal(current?.transactionId, undefined);
    assert.equal(current?.bookingDispatch?.resolution, undefined);
    const history = current?.bookingDispatch?.unknownHistory;
    assert.deepEqual(history?.map(entry => entry.state), ['ABSENT_SUSPECTED', BOOKING_EXPIRED, 'LATE_RESULT_UNLINKED']);
    const entry = history![2];
    assert.ok(entry.checkedAt.getTime() >= startsAt);
    assert.equal(entry.classification, state);
    assert.deepEqual(entry.candidateIds, candidates.map(value => value.id).sort());
    assert.equal(entry.readDigest, classifyBookingDispatch(row.command, snapshot, candidates, entry.checkedAt.getTime()).candidateSetDigest);
    assert.equal(await expireBookingDispatch(attempts, row), false);
    assert.deepEqual(await readBookingResolutionAttempt(attempts, row._id), current);
    if (key === 'absent') {
      // Older expired rows may have a null history. A late read still belongs to the same attempt.
      await attempts.updateOne({ _id: row._id }, { $set: { 'bookingDispatch.unknownHistory': null } });
      const late = classifyBookingDispatch(row.command, snapshot, candidates, entry.checkedAt.getTime());
      await Promise.all([retainLateBookingReview(attempts, row, late), retainLateBookingReview(attempts, row, late)]);
      const retained = await readBookingResolutionAttempt(attempts, row._id);
      assert.deepEqual(retained?.bookingDispatch?.unknownHistory, [entry]);
    }
  }));
});

test('recovery requires explicit staff bearer, exact scoped grant and separate Viva reviewer identity', () => {
  const row = attempt('authorization', now + 60_000);
  const reviewer: RequestUser = { id: 'staff-reviewer', roles: [], authSource: 'token',
    permissions: [BOOKING_LINK_PERMISSION], permissionStationScopes: { [BOOKING_LINK_PERMISSION]: ['studio-fixture'] },
    stationIds: [], connectorRoutes: [] };
  const configured = { reviewerId: reviewer.id, providerClientId: 'reviewer-viva', tenantId: 'tenant-fixture', studioIds: ['studio-fixture'] };
  const check = (user: RequestUser | undefined, scope: Record<string, unknown> = configured) =>
    bookingReviewer(user, row, JSON.stringify([scope]));
  assert.equal(check(reviewer), reviewer.id);
  for (const user of [undefined, { ...reviewer, authSource: 'headers' as const }, { ...reviewer, permissions: ['*'] },
    { ...reviewer, storedRightsConfirmed: false }, { ...reviewer, permissionStationScopes: { [BOOKING_LINK_PERMISSION]: null } },
    { ...reviewer, permissionStationScopes: { [BOOKING_LINK_PERMISSION]: ['other-studio'] } }]) assert.equal(check(user), undefined);
  for (const scope of [{ providerClientId: row.command.clientId }, { tenantId: 'foreign-tenant' }, { studioIds: [] }]) {
    assert.equal(check(reviewer, { ...configured, ...scope }), undefined);
  }
  assert.equal(bookingReviewer(reviewer, row, undefined), undefined);
  assert.equal(bookingReviewer(reviewer, row, JSON.stringify([configured, configured])), undefined);
  const request = { candidateId: 'booking-fixture', evidenceDigest: 'a'.repeat(64), reason: 'checked source' };
  assert.deepEqual(parseBookingLinkRequest(request), request);
  assert.equal(parseBookingLinkRequest({ ...request, reason: ' ' }), undefined);
  assert.equal(parseBookingLinkRequest({ ...request, reviewerId: reviewer.id }), undefined);
});

test('Mongo booking recovery serializes expiry, operator link, and duplicate ownership, and persists restart evidence', async () => {
  const uri = process.env.BOOKING_RECOVERY_TEST_MONGO_URI;
  assert.ok(uri && /^mongodb:\/\/127\.0\.0\.1:\d+\//.test(uri));
  const first = await MongoClient.connect(uri);
  const second = await MongoClient.connect(uri);
  const db = first.db('booking_v2_' + randomUUID().replaceAll('-', ''));
  const attempts = db.collection<Residency7291Attempt>('attempts');
  const peer = second.db(db.databaseName).collection<Residency7291Attempt>('attempts');
  const quota = db.collection<ResidencyEntryDocument>('quota');
  const provider = (row: Residency7291Attempt, extra?: Record<string, unknown>) => ({
    readResidency7291BookingHistory: async () => new Map([['booking-fixture', candidate(row, extra)]])
  });
  const putReviewed = async (row: Residency7291Attempt) => {
    const review = classifyBookingDispatch(row.command, row.bookingDispatch!, [candidate(row)], now - 10_000);
    row.bookingDispatch!.review = review;
    await attempts.insertOne(row);
    return { candidateId: 'booking-fixture', reason: 'checked source', evidenceDigest: review.candidateSetDigest };
  };
  try {
    await db.createCollection('attempts');
    await assert.rejects(requireBookingBindingIndex(attempts));
    await attempts.createIndexes([BOOKING_BINDING_INDEX]);
    await requireBookingBindingIndex(attempts);
    const open = attempt('linked-request', now + 60_000);
    const request = await putReviewed(open);
    assert.equal(await adoptBookingDispatch(attempts, open, provider(open, { isCanceled: true }), 'staff-reviewer', request), false);
    assert.equal(await adoptBookingDispatch(attempts, open, provider(open, { client: { id: 'foreign-client' } }), 'staff-reviewer', request), false);
    assert.equal(await adoptBookingDispatch(attempts, open, { readResidency7291BookingHistory: async () => { throw new Error('incomplete read'); } },
      'staff-reviewer', request), false);
    assert.equal(await adoptBookingDispatch(attempts, open, provider(open), 'staff-reviewer', { ...request, evidenceDigest: 'f'.repeat(64) }), false);
    assert.deepEqual(await Promise.all([
      adoptBookingDispatch(attempts, open, provider(open), 'staff-reviewer', request),
      expireBookingDispatch(peer, open)
    ]), [true, false]);
    const linked = await readBookingResolutionAttempt(peer, open._id);
    assert.equal(linked?.stage, 'BOOKING_LINKED');
    assert.equal(linked.bookingId, request.candidateId);
    assert.equal(linked.bookingDispatch?.resolution?.reviewerId, 'staff-reviewer');
    assert.equal(linked.bookingDispatch?.resolution?.evidenceDigest, request.evidenceDigest);

    const other = attempt('duplicate-request', now + 60_000);
    const otherRequest = await putReviewed(other);
    assert.equal(await adoptBookingDispatch(peer, other, provider(other), 'staff-reviewer', otherRequest), false);
    assert.equal((await readBookingResolutionAttempt(attempts, other._id))?.stage, 'BOOKING_DISPATCHED');

    const cutoff = attempt('expired-request', now - 1000);
    cutoff.amountMinor = 0;
    cutoff.bookingDispatch!.unknownHistory = [{ state: 'ABSENT_SUSPECTED', checkedAt: new Date(now - 30_000) }];
    const expiredRequest = await putReviewed(cutoff);
    const [linkedAfterStart] = await Promise.all([
      adoptBookingDispatch(attempts, cutoff, provider(cutoff), 'staff-reviewer', expiredRequest),
      expireBookingDispatch(peer, cutoff)
    ]);
    assert.equal(linkedAfterStart, false);
    const expiresOnce = attempt('expiry-once', now - 1000);
    await attempts.insertOne(expiresOnce);
    assert.deepEqual((await Promise.all([
      expireBookingDispatch(attempts, expiresOnce), expireBookingDispatch(peer, expiresOnce)
    ])).sort(), [false, true]);
    await retainLateBookingAck(attempts, cutoff, 'booking-fixture', now - 2000);
    await Promise.all([
      retainLateBookingAck(attempts, cutoff, 'booking-fixture', now),
      retainLateBookingAck(peer, cutoff, 'booking-fixture', now)
    ]);
    await quota.createIndexes(RESIDENCY_ENTRY_INDEXES);
    await quota.insertOne({
      _id: createHash('sha256').update(JSON.stringify(['7291', cutoff.command.tenantId, cutoff.command.clientSubscriptionId])).digest('hex'),
      ...cutoff.command, history: { status: 'UNUSED', evidenceRef: 'initial' },
      refusals: [], operationKeys: [], entry: { requestOperationId: cutoff.command.requestOperationId,
        ownerOperationId: cutoff.command.ownerOperationId, target: cutoff.command.target, phase: 'BOOKING_DISPATCHED' }
    });
    const restarted = await MongoClient.connect(uri);
    try {
      const current = await readBookingResolutionAttempt(restarted.db(db.databaseName).collection('attempts'), cutoff._id);
      assert.equal(current?.stage, BOOKING_EXPIRED);
      assert.equal(current.bookingId, undefined);
      assert.deepEqual(current.bookingDispatch?.unknownHistory?.map(entry => entry.state),
        ['ABSENT_SUSPECTED', BOOKING_EXPIRED, 'LATE_RESULT_UNLINKED', 'LATE_RESULT_UNLINKED']);
      const observations = current.bookingDispatch!.unknownHistory!.slice(2);
      assert.equal(observations.filter(entry => entry.classification === 'CANDIDATE').length, 1);
      assert.equal(observations.filter(entry => entry.classification === undefined).length, 1);
      assert.equal(current.bookingDispatch?.review?.candidateSetDigest, expiredRequest.evidenceDigest);
      assert.equal(await expireBookingDispatch(attempts, cutoff), false);
      const ledger = await ResidencyIncludedEntry.connect(quota);
      assert.equal(await ledger.expireUnverifiedBooking(current.command), true);
      assert.equal(await ledger.expireUnverifiedBooking(current.command), false);
      const released = await quota.findOne({});
      assert.equal(released?.entry, undefined);
      assert.equal(released?.history.status, 'UNUSED');
      assert.equal(released?.refusals.length, 1);
    } finally { await restarted.close(); }

    const ack = attempt('ack-request', now + 250_000);
    ack.bookingDispatch = captureBookingDispatchSnapshot(ack.command, [], now)!;
    await attempts.insertOne(ack);
    assert.equal(await linkBookingAcknowledgement(attempts, ack, 'direct-ack'), true);
    assert.equal((await readBookingResolutionAttempt(peer, ack._id))?.bookingDispatch?.resolution?.source, 'ACK');
  } finally { await db.dropDatabase(); await Promise.all([first.close(), second.close()]); }
});


test('B21: the booking index admits only one concurrent owner and preserves tenant isolation', async (t) => {
  const uri = process.env.BOOKING_RECOVERY_TEST_MONGO_URI;
  assert.ok(uri && /^mongodb:\/\/127\.0\.0\.1:\d+\//.test(uri));
  const [first, second] = await Promise.all([MongoClient.connect(uri), MongoClient.connect(uri)]);
  const db = first.db('booking_b21_owner_' + randomUUID().replaceAll('-', ''));
  t.after(async () => { try { await db.dropDatabase(); } finally { await Promise.all([first.close(), second.close()]); } });
  const attempts = db.collection<Residency7291Attempt>('attempts');
  const peer = second.db(db.databaseName).collection<Residency7291Attempt>('attempts');
  const start = Date.now() + 60_000;
  const left = attempt('left', start);
  const right = attempt('right', start);
  const otherTenant = attempt('other-tenant', start, 'tenant-other');
  const otherBooking = attempt('other-booking', start);
  for (const row of [left, right, otherTenant, otherBooking]) {
    row.bookingDispatch = captureBookingDispatchSnapshot(row.command, [], Date.now())!;
  }
  await attempts.insertMany([left, right, otherTenant, otherBooking]);
  await attempts.createIndexes([BOOKING_BINDING_INDEX]);
  const results = await Promise.all([
    linkBookingAcknowledgement(attempts, left, 'shared-booking'),
    linkBookingAcknowledgement(peer, right, 'shared-booking')
  ]);
  assert.deepEqual([...results].sort(), [false, true]);
  const winner = results[0] ? left : right;
  const loser = results[0] ? right : left;
  assert.equal((await readBookingResolutionAttempt(peer, winner._id))?.bookingId, 'shared-booking');
  assert.deepEqual(await readBookingResolutionAttempt(peer, loser._id), loser);
  assert.equal(await linkBookingAcknowledgement(peer, otherTenant, 'shared-booking'), true);
  assert.equal(await linkBookingAcknowledgement(attempts, otherBooking, 'different-booking'), true);
});

test('B21: proposals observed before cutoff cannot link after Mongo cutoff and their evidence survives', async (t) => {
  const uri = process.env.BOOKING_RECOVERY_TEST_MONGO_URI;
  assert.ok(uri && /^mongodb:\/\/127\.0\.0\.1:\d+\//.test(uri));
  const client = await MongoClient.connect(uri);
  const db = client.db('booking_b21_cutoff_' + randomUUID().replaceAll('-', ''));
  t.after(async () => { try { await db.dropDatabase(); } finally { await client.close(); } });
  const attempts = db.collection<Residency7291Attempt>('attempts');
  await attempts.createIndexes([BOOKING_BINDING_INDEX]);
  const mongoTime = async () => (await db.command({ hello: 1 })).localTime.getTime() as number;
  const cutoff = await mongoTime() + 1600;
  const ack = attempt('cutoff-ack', cutoff);
  ack.bookingDispatch = captureBookingDispatchSnapshot(ack.command, [], Date.now())!;
  assert.ok(ack.bookingDispatch.leaseUntil > cutoff);
  const operator = attempt('cutoff-operator', cutoff);
  const owner = attempt('cutoff-owner-read', cutoff);
  const review = classifyBookingDispatch(operator.command, operator.bookingDispatch!, [candidate(operator)], now - 10_000);
  operator.bookingDispatch!.review = review;
  await attempts.insertMany([ack, operator, owner]);
  assert.equal(await expireBookingDispatch(attempts, ack), false);
  // Hold the final write at the client boundary, then send the original filter to Mongo.
  const updateOne: typeof attempts.updateOne = async (...args) => {
    const update = args[1];
    const linking = Array.isArray(update) && update[0]?.$set?.['bookingDispatch.linkedAt'] === '$$NOW';
    const savingReview = !Array.isArray(update) && update.$set?.['bookingDispatch.review'];
    if (linking || savingReview) {
      const remaining = cutoff - await mongoTime();
      assert.ok(remaining > 0);
      await wait(remaining + 25);
      assert.ok(await mongoTime() >= cutoff);
    }
    return attempts.updateOne(...args);
  };
  const delayed = new Proxy(attempts, {
    get(target, key) {
      if (key === 'updateOne') return updateOne;
      const value = Reflect.get(target, key, target);
      return typeof value === 'function' ? value.bind(target) : value;
    }
  }) as Collection<Residency7291Attempt>;
  const checkedAt = Date.now();
  assert.ok(checkedAt < cutoff);
  const [ackLinked, operatorLinked] = await Promise.all([
    linkBookingAcknowledgement(delayed, ack, 'late-ack'),
    adoptBookingDispatch(delayed, operator, { readResidency7291BookingHistory: async () =>
      new Map([['booking-fixture', candidate(operator)]]) }, 'staff-reviewer',
    { candidateId: 'booking-fixture', reason: 'checked source', evidenceDigest: review.candidateSetDigest }),
    observeBookingDispatch(owner.command, owner.bookingDispatch!, owner._id, { readResidency7291BookingHistory: async () =>
      new Map([['booking-fixture', candidate(owner)]]) }, delayed, true)
  ]);
  assert.deepEqual([ackLinked, operatorLinked], [false, false]);
  await Promise.all([
    retainLateBookingAck(attempts, ack, 'late-ack', checkedAt),
    retainLateBookingAck(attempts, ack, 'late-ack', checkedAt)
  ]);
  for (const [row, bookingId] of [[ack, 'late-ack'], [operator, 'booking-fixture'], [owner, 'booking-fixture']] as const) {
    const stored = await readBookingResolutionAttempt(attempts, row._id);
    assert.equal(stored?.stage, BOOKING_EXPIRED);
    assert.equal(stored?.bookingId, undefined);
    assert.equal(stored?.bookingDispatch?.resolution, undefined);
    assert.ok(stored!.bookingDispatch!.expiredAt!.getTime() >= cutoff);
    const observations = stored!.bookingDispatch!.unknownHistory!;
    assert.deepEqual(observations.map(entry => entry.state), [BOOKING_EXPIRED, 'LATE_RESULT_UNLINKED']);
    assert.equal(observations[1].bookingId, bookingId);
    assert.ok(observations[1].checkedAt.getTime() < cutoff);
  }
});
