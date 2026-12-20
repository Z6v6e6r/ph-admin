import 'reflect-metadata';
import * as assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { VivaAdminService } from '../src/integrations/viva/viva-admin.service';
import { settleResidency7291, type Residency7291Attempt } from '../src/tournaments/residency-7291-checkout';
import { RESIDENCY_7291_BOOKING_INDEX } from '../src/tournaments/residency-7291-booking-custody';
import { captureBookingDispatchSnapshot, reviewBookingDispatch } from '../src/tournaments/residency-7291-booking-review';
import { RESIDENCY_ENTRY_INDEXES, type ResidencyEntryCommand } from '../src/tournaments/residency-included-entry';
import { TournamentCheckoutService } from '../src/tournaments/tournament-checkout.service';

const start = Date.parse('2035-02-01T10:00:00.000Z');
const command: ResidencyEntryCommand = {
  tenantId: 'tenant-fixture', clientId: 'client-fixture', clientSubscriptionId: 'right-fixture',
  activeFrom: start - 60_000, activeTo: start + 86_400_000,
  requestOperationId: 'request-fixture', ownerOperationId: 'owner-fixture',
  target: {
    exerciseId: 'exercise-fixture', studioId: 'studio-fixture', category: 'TOURNAMENT',
    directionId: '7291', startsAt: start + 600_000, endsAt: start + 1_200_000, basePriceMinor: 158_000
  }
};
const row = (id: string, extra: Record<string, unknown> = {}) => ({
  id, client: { id: command.clientId }, exerciseId: command.target.exerciseId, studio: { id: command.target.studioId },
  exerciseDirection: { id: 7291 }, exerciseType: { id: 839 }, createdAt: new Date(start + 500).toISOString(),
  paymentType: 'ON_PLACE', cost: 0, clientSubscriptionId: null, freeVisitId: null, isCancelled: false, ...extra
});
const previous = row('booking-before');
const candidate = row('booking-after');
const pending = { state: 'PENDING_CONFIRMATION' };

function fixture(stage: Residency7291Attempt['stage'] = 'PREPARED') {
  type Input = Parameters<typeof settleResidency7291>[0];
  const _id = createHash('sha256').update(JSON.stringify([command.tenantId, command.clientId, command.requestOperationId])).digest('hex');
  const attempt: Residency7291Attempt = { _id, command, organizationId: 'org-fixture', stage, visitsBefore: 30, amountMinor: 79000 };
  let history: Record<string, unknown>[] | null = [previous];
  let creates = 0;
  let reads = 0;
  let reviewWrites = 0;
  let admissionClaims = 0;
  const mockProvider = {
    readResidency7291Studio: async () => ({ organizationId: attempt.organizationId, onlinePaymentEnabled: true }),
    readResidency7291BookingHistory: async (owner: string) => {
      assert.equal(owner, command.clientId);
      reads += 1;
      if (!history) throw new Error('incomplete read');
      return new Map(history.map(item => [item.id as string, item]));
    },
    createExerciseBooking: async () => {
      assert.equal(attempt.stage, 'BOOKING_DISPATCHED');
      assert.deepEqual(attempt.bookingDispatch?.preBookingIds, ['booking-before']);
      creates += 1;
      return { outcome: 'UNKNOWN' };
    },
    createBookingPaymentCheckout: async () => assert.fail('Unexpected payment POST'),
    findResidency7291Transaction: async () => assert.fail('Unexpected payment recovery')
  };
  const attempts = {
    listIndexes: () => ({ toArray: async () => [RESIDENCY_7291_BOOKING_INDEX] }),
    findOne: async () => structuredClone(attempt),
    updateOne: async (query: Record<string, unknown>, update: { $set: Record<string, unknown> } | { $set: Record<string, unknown> }[], options: any) => {
      assert.equal(query._id, _id);
      assert.equal(options.writeConcern.w, 'majority');
      if (Array.isArray(update)) {
        if (query.stage === 'BOOKING_DISPATCHED') {
          assert.ok(Date.now() < command.target.startsAt);
          return { modifiedCount: 0 };
        }
        assert.deepEqual(query.stage, { $in: ['BOOKING_DISPATCHED', 'BOOKING_EXPIRED_UNVERIFIED'] });
        const ack = update[0].$set['bookingDispatch.unlinkedAcknowledgement'] as { bookingId: { $literal: string } };
        attempt.bookingDispatch!.unlinkedAcknowledgement = {
          bookingId: ack.bookingId.$literal, source: 'VIVA_ACK', recordedAt: new Date(Date.now())
        };
        return { modifiedCount: 1 };
      }
      if (query.stage !== attempt.stage) return { modifiedCount: 0 };
      if ('bookingDispatch.preDigest' in query) {
        assert.deepEqual(query.bookingId, { $exists: false });
        assert.equal(query['bookingDispatch.preDigest'], attempt.bookingDispatch?.preDigest);
        const dispatch = attempt.bookingDispatch!;
        const slot = 'bookingDispatch.followupReview' in query ? 'followupReview' : 'review';
        const key = `bookingDispatch.${slot}`;
        assert.deepEqual(query[key], { $exists: false });
        if (dispatch[slot]) return { modifiedCount: 0 };
        if (slot === 'followupReview') {
          assert.equal(query['bookingDispatch.review.checkedAt'], dispatch.review?.checkedAt);
          assert.equal(query['bookingDispatch.review.state'], dispatch.review?.state);
        }
        if (query.$or) {
          if (dispatch.reviewLeaseUntil && dispatch.reviewLeaseUntil > Date.now()) return { modifiedCount: 0 };
          dispatch.reviewLeaseUntil = update.$set['bookingDispatch.reviewLeaseUntil'] as number;
        } else {
          assert.equal(query['bookingDispatch.reviewLeaseUntil'], dispatch.reviewLeaseUntil);
          dispatch[slot] = update.$set[key] as NonNullable<Residency7291Attempt['bookingDispatch']>['review'];
          reviewWrites += 1;
        }
      } else {
        Object.assign(attempt, update.$set);
      }
      return { modifiedCount: 1 };
    }
  };
  const run = (bookingDispatchReviewEnabled: boolean, newDispatchEnabled = true, bookingDispatchReviewOnly = false) => settleResidency7291({
    command, phone: ['+7', '0000000000'].join(''), visitsNow: 30, newDispatchEnabled, bookingDispatchReviewEnabled,
    bookingDispatchReviewOnly, confirmCopay: async amount => amount === 79000,
    provider: mockProvider as unknown as Input['provider'],
    attempts: attempts as unknown as Input['attempts'],
    quota: { mayStart: async () => true, readRecordedBookingAck: async () => undefined } as unknown as Input['quota'],
    formAdmission: async () => assert.fail('Unexpected admission'),
    claimAdmissionDispatch: async () => { admissionClaims += 1; return true; },
    canContinueDispatch: async () => assert.fail('Unexpected payment continuation')
  });
  return { attempt, attempts, run, mockProvider, setHistory: (next: typeof history) => { history = next; },
    counts: () => ({ creates, reads, reviewWrites, admissionClaims }) };
}

test('one booking POST persists its snapshot first and later reloads only record an advisory candidate', async (t) => {
  let now = start;
  t.mock.method(Date, 'now', () => now);
  const f = fixture();
  assert.deepEqual(await Promise.all([f.run(true), f.run(true)]), [pending, pending]);
  assert.equal(f.attempt.stage, 'BOOKING_DISPATCHED');
  assert.equal(f.counts().creates, 1);
  const readsBeforeReload = f.counts().reads;
  f.setHistory([previous, candidate]);
  assert.deepEqual(await f.run(true, false), pending);
  assert.equal(f.counts().reads, readsBeforeReload);

  now += 121_000;
  assert.deepEqual(await Promise.all([f.run(true, false), f.run(true, false)]), [pending, pending]);
  assert.equal(f.attempt.bookingDispatch?.review?.state, 'CANDIDATE');
  assert.deepEqual(f.attempt.bookingDispatch?.review?.candidateIds, ['booking-after']);
  assert.equal(f.counts().reviewWrites, 1);
  assert.equal(f.counts().reads, readsBeforeReload + 1);
  assert.equal(f.attempt.stage, 'BOOKING_DISPATCHED');
  assert.equal(f.attempt.bookingId, undefined);
  assert.equal(f.attempt.transactionId, undefined);
  const readsAfterReview = f.counts().reads;
  assert.deepEqual(await f.run(true, false), pending);
  assert.equal(f.counts().reads, readsAfterReview);
  assert.equal(f.counts().creates, 1);
});

test('one spaced followup preserves the initial absent observation and detects a delayed candidate', async (t) => {
  let now = start;
  t.mock.method(Date, 'now', () => now);
  const f = fixture();
  await f.run(true);
  now += 121_000;
  assert.deepEqual(await f.run(true, false), pending);
  const first = structuredClone(f.attempt.bookingDispatch?.review);
  assert.equal(first?.state, 'ABSENT_SUSPECTED');
  f.setHistory([previous, candidate]);
  assert.deepEqual(await f.run(true, false), pending);
  assert.equal(f.counts().reads, 2);
  now += 30_000;
  assert.deepEqual(await Promise.all([f.run(true, false), f.run(true, false)]), [pending, pending]);
  assert.deepEqual(f.attempt.bookingDispatch?.review, first);
  assert.equal(f.attempt.bookingDispatch?.followupReview?.state, 'CANDIDATE');
  assert.equal(f.counts().reads, 3);
  assert.equal(f.counts().creates, 1);
  assert.equal(f.attempt.bookingId, undefined);
});

test('an unavailable preimage never claims admission or reaches a booking POST', async (t) => {
  t.mock.method(Date, 'now', () => start);
  const f = fixture();
  f.setHistory(null);
  assert.deepEqual(await f.run(true), pending);
  assert.equal(f.attempt.stage, 'PREPARED');
  assert.deepEqual(f.counts(), { creates: 0, reads: 1, reviewWrites: 0, admissionClaims: 0 });
});

test('old dispatched rows and the default-off path remain pending without new provider reads', async (t) => {
  t.mock.method(Date, 'now', () => start + 121_000);
  const old = fixture('BOOKING_DISPATCHED');
  assert.deepEqual(await old.run(true, false), pending);
  assert.equal(old.counts().reads, 0);
  old.attempt.bookingDispatch = captureBookingDispatchSnapshot(command, [previous], start);
  assert.deepEqual(await old.run(false, false), pending);
  assert.deepEqual(old.counts(), { creates: 0, reads: 0, reviewWrites: 0, admissionClaims: 0 });
});

test('a concurrent advance cannot turn an advisory-only request into payment or a new dispatch', async (t) => {
  t.mock.method(Date, 'now', () => start + 121_000);
  const f = fixture('PAYMENT_DISPATCHED');
  f.attempt.bookingDispatch = captureBookingDispatchSnapshot(command, [], start);
  f.attempt.bookingId = 'booking-fixture';
  f.mockProvider.readResidency7291Studio = async () => assert.fail('Unexpected attempt at new dispatch');
  assert.deepEqual(await f.run(true, true, true), pending);
  assert.deepEqual(f.counts(), { creates: 0, reads: 0, reviewWrites: 0, admissionClaims: 0 });
});

test('cancelled, conflicting and absent candidates never imply a linked booking', () => {
  const snapshot = captureBookingDispatchSnapshot(command, [previous], start)!;
  const now = start + 121_000;
  for (const [rows, expected] of [
    [[previous], 'ABSENT_SUSPECTED'],
    [[row('booking-cancelled', { isCancelled: true })], 'CANDIDATE_CANCELLED'],
    [[candidate, row('booking-duplicate')], 'CONFLICT'],
    [[row('booking-foreign', { client: { id: 'foreign-client' } })], 'CONFLICT'],
    [[row('booking-invalid', { createdAt: 'bad-date' })], 'CONFLICT'],
    [[row('booking-conflicting-exercise', { exercise: { id: 'foreign-exercise' } })], 'CONFLICT']
  ] as const) {
    assert.equal(reviewBookingDispatch(command, snapshot, rows, now)?.state, expected);
  }
  assert.equal(reviewBookingDispatch(command, { ...snapshot, preBookingIds: [] }, [candidate], now), undefined);
  assert.equal(reviewBookingDispatch(command, snapshot, [candidate], command.target.startsAt), undefined);
});

test('a late successful ACK stays unlinked and cannot start payment', async (t) => {
  let now = start;
  t.mock.method(Date, 'now', () => now);
  const f = fixture();
  f.mockProvider.createExerciseBooking = async () => {
    assert.equal(f.attempt.stage, 'BOOKING_DISPATCHED');
    now += 121_000;
    return { outcome: 'CREATED', bookingId: 'booking-after' };
  };
  assert.deepEqual(await f.run(true), pending);
  assert.equal(f.attempt.stage, 'BOOKING_DISPATCHED');
  assert.equal(f.attempt.bookingId, undefined);
  assert.equal(f.attempt.transactionId, undefined);
  assert.equal(f.attempt.bookingDispatch?.unlinkedAcknowledgement?.bookingId, 'booking-after');
});

test('Viva adapter denies a dispatch which expires while resolving its settings', async (t) => {
  let now = start;
  t.mock.method(Date, 'now', () => now);
  const service = new VivaAdminService();
  Object.assign(service, {
    resolveAccessToken: async () => 'synthetic-admin-token',
    getResolvedSettings: async () => {
      now += 200;
      return { config: { baseUrl: 'https://api.vivacrm.ru' } };
    },
    fetchAdminJsonWithBody: async () => assert.fail('Expired deadline must not reach Viva POST')
  });
  assert.deepEqual(await service.createExerciseBooking({
    exerciseId: command.target.exerciseId, clientId: command.clientId,
    phone: ['+7', '0000000000'].join(''), forbidRedirect: true, dispatchBeforeMs: start + 100
  }), { outcome: 'UNKNOWN', reasonCode: 'BOOKING_DISPATCH_WINDOW_CLOSED' });
});

test('the original included checkout collects advisory evidence without claiming or consuming quota', async (t) => {
  const settings = {
    SUBSCRIPTIONS_RESIDENCY_7291_CHECKOUT_ENABLED: 'true',
    SUBSCRIPTIONS_RESIDENCY_7291_BOOKING_REVIEW_ENABLED: 'true',
    SUBSCRIPTIONS_RESIDENCY_7291_EFFECTIVE_AT: new Date(start - 200).toISOString()
  };
  for (const [name, value] of Object.entries(settings)) {
    const previousValue = process.env[name];
    process.env[name] = value;
    t.after(() => {
      if (previousValue === undefined) delete process.env[name];
      else process.env[name] = previousValue;
    });
  }
  t.mock.method(Date, 'now', () => start + 121_000);
  const f = fixture('BOOKING_DISPATCHED');
  f.attempt.amountMinor = 0;
  f.attempt.bookingDispatch = captureBookingDispatchSnapshot(command, [previous], start);
  f.setHistory([previous, candidate]);
  const actor = { clientId: command.clientId, phoneNorm: ['+7', '0000000000'].join('') };
  let exerciseId = command.target.exerciseId;
  const service = new TournamentCheckoutService({
    verifyCheckoutOwner: async (auth: string, token: string) => {
      assert.equal(auth, 'Bearer fixture');
      assert.equal(token, 'integration fixture');
      return actor;
    },
    refreshCheckoutIdentity: async (_ref: string, verifiedActor: typeof actor) => {
      assert.equal(verifiedActor, actor);
      return { tenantKey: command.tenantId, exerciseId, studioId: command.target.studioId };
    }
  } as any, {
    residency7291Collections: async () => ({
      attempts: f.attempts,
      quota: { listIndexes: () => ({ toArray: async () => RESIDENCY_ENTRY_INDEXES }),
        findOne: async () => assert.fail('Advisory path must not enter quota recovery'),
        updateOne: async () => assert.fail('Advisory path must not mutate quota') }
    })
  } as any, {
    ...f.mockProvider,
    readResidency7291Studio: async () => assert.fail('Recovery must not enable new dispatch')
  } as any, {
    readTournamentRight: async () => assert.fail('Recovery should use the previously authenticated target')
  } as any);
  const request = { operationId: command.requestOperationId,
    clientSubscriptionId: command.clientSubscriptionId, expectedAmountMinor: 0 };
  exerciseId = 'foreign-exercise';
  await assert.rejects(() => service.residency7291('tournament-fixture', 'Bearer fixture', 'integration fixture', request),
    (error: any) => error.getResponse().code === 'RESIDENCY_7291_OPERATION_MISMATCH');
  assert.equal(f.counts().reads, 0);
  exerciseId = command.target.exerciseId;
  assert.deepEqual(await service.residency7291('tournament-fixture', 'Bearer fixture', 'integration fixture', request),
    { ...pending, operationId: request.operationId, clientSubscriptionId: request.clientSubscriptionId });
  assert.equal(f.attempt.bookingDispatch?.review?.state, 'CANDIDATE');
  assert.equal(f.counts().creates, 0);
});

test('adapter checks scoped STOP after async preparation for booking and zero confirm', async t => {
  t.mock.method(Date, 'now', () => start);
  const flag = 'SUBSCRIPTIONS_RESIDENCY_7291_ZERO_CONFIRM_ENABLED';
  const old = process.env[flag];
  process.env[flag] = 'true';
  t.after(() => { if (old === undefined) delete process.env[flag]; else process.env[flag] = old; });
  let isOpen = true;
  const phases: string[] = [];
  const service = new VivaAdminService();
  const close = async () => { isOpen = false; return 'fixture-token'; };
  Object.assign(service, {
    resolveAccessToken: async () => 'fixture-token',
    getResolvedSettings: async () => {
      phases.push('settings');
      isOpen = false;
      return { config: { baseUrl: 'https://api.vivacrm.ru' } };
    },
    requireAccessToken: close,
    fetchAdminJsonWithBody: async () => assert.fail('STOP must not reach Viva POST')
  });
  const readGate = async () => { phases.push('read-gate'); return isOpen; };
  assert.deepEqual(await service.createExerciseBooking({
    exerciseId: command.target.exerciseId, clientId: command.clientId, phone: ['+7', '0000000000'].join(''),
    dispatchBeforeMs: start + 5_000, beforeResidencyDispatch: readGate
  }), { outcome: 'REJECTED', reasonCode: 'RESIDENCY_7291_STOP_BEFORE_BOOKING_POST' });
  isOpen = true;
  await assert.rejects(() => service.confirmResidencyZeroTransaction('fixture-tx', start + 5_000, readGate),
    error => (error as { getResponse(): { code: string } }).getResponse().code === 'RESIDENCY_7291_CHECKOUT_DISABLED');
  assert.deepEqual(phases, ['settings', 'read-gate', 'settings', 'read-gate']);
});
