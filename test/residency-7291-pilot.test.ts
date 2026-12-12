import * as assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { chmod, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { residentDayEventAdmissionOpen } from '../src/subscriptions/residency-admission-control';
import { RESIDENCY_ENTRY_INDEXES } from '../src/tournaments/residency-included-entry';
import { VIVA_RESIDENT_DAY_SERVICE } from '../src/tournaments/residency-7291-viva-evidence';
import { type Residency7291Attempt } from '../src/tournaments/residency-7291-checkout';
import { RESIDENCY_7291_BOOKING_INDEX } from '../src/tournaments/residency-7291-booking-custody';
import { TournamentCheckoutService } from '../src/tournaments/tournament-checkout.service';
import { TournamentsService } from '../src/tournaments/tournaments.service';

const pilotKey = 'SUBSCRIPTIONS_RESIDENCY_7291_PILOT';
const pilot = {
  tenantKey: 'fixture-tenant',
  clientId: 'fixture-client',
  clientSubscriptionId: '00000000-0000-4000-8000-000000000101',
  tournamentId: 'fixture-tournament',
  exerciseId: 'fixture-exercise',
  studioId: 'fixture-studio'
};
const auth = 'Bearer fixture';
const token = 'fixture-integration-token';
const request = { operationId: 'fixture-request', clientSubscriptionId: pilot.clientSubscriptionId, expectedAmountMinor: 79000 };
const bookingId = 'fixture-booking';
const transactionId = 'fixture-transaction';
const organizationId = 'fixture-organization';
const paymentUrl = 'https://pay.vivacrm.ru/fixture';

function fixture(t: TestContext, options: { used?: boolean; remapOnRefresh?: number; linkedBooking?: boolean; cancelled?: boolean; expiresAfterBooking?: boolean; hasHistory?: boolean; otherType?: boolean; otherDirection?: boolean; dispatchDeadlineMs?: number; stopBeforePost?: () => Promise<void> } = {}) {
  const now = Date.now();
  let timeShift = 0;
  t.mock.method(Date, 'now', () => now + timeShift);
  const activeFrom = now - 86_400_000;
  const right = { activeFrom, activeTo: activeFrom + 30 * 86_400_000, visits: 30 };
  const settings = {
    [pilotKey]: JSON.stringify({ ...pilot,
      opensAt: new Date(now - 1000).toISOString(), expiresAt: new Date(now + 600_000).toISOString(), basePriceMinor: 158000 }),
    SUBSCRIPTIONS_RESIDENCY_7291_BOOKING_REVIEW_ENABLED: 'true',
    SUBSCRIPTIONS_RESIDENCY_7291_CHECKOUT_ENABLED: 'true',
    SUBSCRIPTIONS_RESIDENCY_7291_ZERO_CONFIRM_ENABLED: 'true',
    SUBSCRIPTIONS_RESIDENCY_7291_EFFECTIVE_AT: new Date(activeFrom - 1).toISOString(),
    TOURNAMENT_OWNER_RECOVERY_ONLY: 'false'
  };
  for (const [key, value] of Object.entries(settings)) {
    const original = process.env[key];
    t.after(() => {
      if (original === undefined) delete process.env[key];
      else process.env[key] = original;
    });
    process.env[key] = value;
  }
  const context = {
    tenantKey: pilot.tenantKey, exerciseId: pilot.exerciseId, studioId: pilot.studioId,
    actor: { clientId: pilot.clientId, phoneNorm: 'fixture-phone' },
    tournament: { id: pilot.tournamentId }, mappingChecks: []
  };
  const exercise = {
    id: pilot.exerciseId, studio: { id: pilot.studioId }, direction: { id: options.otherDirection ? 7292 : 7291 }, type: { id: options.otherType ? 840 : 839 },
    timeFrom: new Date(now + 3_600_000).toISOString(), timeTo: new Date(now + 9_000_000).toISOString()
  };
  const effects = { providerReads: 0, rightReads: 0, ledgerReads: 0, attemptWrites: 0, admissions: 0, claims: 0, bookings: 0, payments: 0, historyReads: 0 };
  let attempt: Residency7291Attempt | undefined;
  let operation: Record<string, unknown> | null = null;
  let refreshes = 0;
  const service = new TournamentCheckoutService({
    resolveCheckoutIdentity: async (ref: string, header: string) => {
      assert.equal(ref, pilot.exerciseId);
      assert.equal(header, auth);
      return context;
    },
    verifyCheckoutOwner: async (header: string, integrationToken: string) => {
      assert.equal(header, auth);
      assert.equal(integrationToken, token);
      return context.actor;
    },
    refreshCheckoutIdentity: async () => ++refreshes === options.remapOnRefresh
      ? { ...context, exerciseId: 'other-exercise' } : context,
    assertTournamentOwnerNewOperationsOpen: () => undefined,
    checkCheckoutAdmission: async () => ({})
  } as never, {
    readVivaTennisCheckout: async () => null,
    readTournamentCheckoutOperation: async () => operation,
    reservePublicJoinPayment: async (_id: string, reserved: Record<string, unknown>) => {
      effects.admissions++;
      operation = reserved;
      return true;
    },
    claimResidency7291Dispatch: async () => {
      effects.claims++;
      operation!.providerCreateAttemptedAt = new Date(now).toISOString();
      return true;
    },
    abortResidency7291Preclaim: async () => {
      Object.assign(operation!, { state: 'FAILED', ownerNoDispatch: true });
      delete operation!.providerCreateAttemptedAt;
    },
    bindTournamentSubscriptionCopay: async () => 'PAYMENT_PENDING',
    residency7291Collections: async () => ({
      quota: {
        listIndexes: () => ({ toArray: async () => RESIDENCY_ENTRY_INDEXES }),
        findOne: async () => {
          effects.ledgerReads++;
          return {
            ...right, tenantId: pilot.tenantKey, clientId: pilot.clientId, clientSubscriptionId: pilot.clientSubscriptionId,
            history: { status: options.used === false ? 'UNUSED' : 'USED', evidenceRef: 'fixture-history' }, refusals: []
          };
        }
      },
      attempts: {
        listIndexes: () => ({ toArray: async () => [RESIDENCY_7291_BOOKING_INDEX] }),
        findOne: async () => attempt,
        insertOne: async (candidate: Residency7291Attempt) => {
          effects.attemptWrites++;
          attempt = structuredClone(candidate);
        },
        updateOne: async (query: { _id: string; stage: unknown },
          update: { $set: Partial<Residency7291Attempt> } | { $set: Record<string, unknown> }[]) => {
          assert.equal(attempt?._id, query._id);
          if (Array.isArray(update)) {
            const fields = update[0].$set;
            if (fields.stage === 'BOOKING_LINKED') {
              assert.equal(attempt?.stage, query.stage);
              assert.ok(Date.now() < attempt!.command.target.startsAt);
              Object.assign(attempt!.bookingDispatch!, { linkedAt: new Date(Date.now()), acknowledgementSource: 'VIVA_ACK' });
              Object.assign(attempt!, { stage: fields.stage, bookingId: (fields.bookingId as { $literal: string }).$literal });
            }
            return { modifiedCount: fields.stage === 'BOOKING_EXPIRED_UNVERIFIED' ? 0 : 1 };
          }
          assert.equal(attempt?.stage, query.stage);
          effects.attemptWrites++;
          for (const [field, value] of Object.entries(update.$set)) {
            if (field.startsWith('bookingDispatch.')) {
              Object.assign(attempt!.bookingDispatch!, { [field.slice('bookingDispatch.'.length)]: value });
            } else {
              Object.assign(attempt!, { [field]: value });
            }
          }
          return { modifiedCount: 1 };
        }
      }
    })
  } as never, {
    readResidency7291Studio: async () => {
      effects.providerReads++;
      return { organizationId, onlinePaymentEnabled: true };
    },
    readResidency7291BookingHistory: async () => {
      effects.historyReads++;
      return options.hasHistory ? new Map([[bookingId, {
        id: bookingId, exerciseId: pilot.exerciseId, studio: { id: pilot.studioId }, client: { id: pilot.clientId },
        exerciseDirection: { id: 7291 }, exerciseType: { id: 839 }, isCancelled: false
      }]]) : new Map();
    },
    createExerciseBooking: async (input: { exerciseId: string; clientId: string; beforeResidencyDispatch: () => Promise<boolean> }) => {
      assert.equal(input.exerciseId, pilot.exerciseId);
      assert.equal(input.clientId, pilot.clientId);
      await options.stopBeforePost?.();
      if (!await input.beforeResidencyDispatch()) {
        return { outcome: 'REJECTED', reasonCode: 'RESIDENCY_7291_STOP_BEFORE_BOOKING_POST' };
      }
      effects.bookings++;
      if (options.expiresAfterBooking) timeShift = 600_000;
      return options.linkedBooking ? { outcome: 'CREATED', bookingId } : { outcome: 'UNKNOWN' };
    },
    createBookingPaymentCheckout: async (input: { dispatchBeforeMs: number }) => {
      assert.equal(input.dispatchBeforeMs, now + (options.dispatchDeadlineMs ?? 600_000));
      assert.equal(options.linkedBooking, true, 'unknown booking must not start a payment');
      effects.payments++;
      return { transactionId };
    },
    readResidency7291Booking: async () => ({
      id: bookingId, exerciseId: pilot.exerciseId, studio: { id: pilot.studioId }, client: { id: pilot.clientId },
      exerciseDirection: { id: 7291 }, exerciseType: { id: 839 }, isCancelled: options.cancelled ?? false, settled: false,
      transactionId: effects.payments ? transactionId : null, clientSubscriptionId: null, freeVisitId: null
    }),
    readTournamentCopayTransaction: async () => ({
      id: transactionId, client: { id: pilot.clientId }, paymentStudio: { id: pilot.studioId }, organization: { id: organizationId },
      status: 'WAITING', paymentMethod: 'SMS', discountReason: `Residency 7291 ${attempt?._id}`, sum: 158000, discount: 79000,
      toPay: 79000, deposit: 0, refundSum: null, refundedAt: null, transactionRefunds: [],
      cardPaymentInfo: { paymentUrl, status: 'NEW' }, paymentDueDate: new Date(now + 600_000).toISOString(),
      products: [{ id: VIVA_RESIDENT_DAY_SERVICE, type: 'SERVICE', count: 1, cost: 158000, discount: 79000,
        discountParts: [{ source: 'MANUAL', amount: 79000 }], refunded: false, refundStatus: 'NONE', paymentBookingIds: [bookingId] }]
    }),
    confirmResidencyZeroTransaction: async () => assert.fail('No transaction to confirm')
  } as never, {
    readTournamentRight: async (_auth: string, selector: object) => {
      assert.deepEqual(selector, { tenantId: pilot.tenantKey, clientId: pilot.clientId, clientSubscriptionId: pilot.clientSubscriptionId });
      effects.rightReads++;
      return right;
    }
  } as never);
  t.mock.method(globalThis, 'fetch', async (url: string, options: RequestInit) => {
    assert.equal(options.method, 'GET');
    effects.providerReads++;
    if (url.endsWith(`/exercises/${pilot.exerciseId}`)) return Response.json(exercise);
    if (url.endsWith(`/products/one-times?exerciseId=${pilot.exerciseId}`)) {
      return Response.json([{ id: VIVA_RESIDENT_DAY_SERVICE, productType: 'SERVICE', cost: 158000 }]);
    }
    assert.fail('Unexpected provider request');
  });
  return {
    effects,
    moveClock: (offsetMs: number) => { timeShift = offsetMs; },
    currentAttempt: () => attempt,
    quote: () => service.quoteResidency7291(pilot.exerciseId, pilot.clientSubscriptionId, auth),
    start: (body: object = request) => service.residency7291(pilot.exerciseId, auth, token, body),
    reconcile: () => service.reconcileResidency7291(pilot.exerciseId, auth, bookingId)
  };
}

test('7291 denies missing, malformed, wildcard and mismatched pilot scope before provider or quota work', async t => {
  const f = fixture(t);
  const current = JSON.parse(process.env[pilotKey]!);
  const mismatches = Object.keys(pilot).map(key => JSON.stringify({ ...current, [key]: 'other-id' }));
  for (const value of [undefined, '{', JSON.stringify([pilot]), JSON.stringify({ ...pilot, clientId: '*' }),
    JSON.stringify({ ...current, studioId: undefined }), JSON.stringify({ ...current, expiresAt: current.opensAt }),
    JSON.stringify({ ...current, opensAt: current.expiresAt }), JSON.stringify({ ...current, opensAt: '2020-01-01T00:00:00.000Z' }),
    ...mismatches]) {
    if (value === undefined) delete process.env[pilotKey];
    else process.env[pilotKey] = value;
    assert.deepEqual(await f.quote(), { state: 'PENDING_CONFIRMATION' }, value);
    assert.equal((await f.start({ ...request, ...pilot })).state, 'PENDING_CONFIRMATION', value);
  }
  assert.ok(Object.values(f.effects).every(count => count === 0));
});

test('7291 uses authenticated pilot scope and still reads the actual included price', async t => {
  const f = fixture(t, { used: false });
  assert.deepEqual(await f.quote(), { state: 'READY', amountMinor: 0, included: true });
  assert.equal(f.effects.ledgerReads, 1);
  assert.equal(f.effects.attemptWrites, 0);
  assert.equal(f.effects.bookings, 0);
  await assert.rejects(() => f.start(), error => (error as { getResponse(): { code: string } }).getResponse().code
    === 'RESIDENCY_7291_QUOTE_CHANGED');
  assert.equal(f.effects.attemptWrites, 0);
});

test('7291 admits only the exact discounted operation and never repeats an unresolved Viva booking', async t => {
  const f = fixture(t);
  assert.deepEqual(await f.quote(), { state: 'READY', amountMinor: 79000, included: false });
  assert.equal((await f.start()).state, 'PENDING_CONFIRMATION');
  assert.equal((await f.start()).state, 'PENDING_CONFIRMATION');
  assert.equal(f.effects.admissions, 1);
  assert.equal(f.effects.claims, 1);
  assert.equal(f.effects.bookings, 1);
});

test('7291 blocks provider dispatch if the CUP mapping changes after the admission reservation', async t => {
  const f = fixture(t, { remapOnRefresh: 2 });
  assert.equal((await f.start()).state, 'PENDING_CONFIRMATION');
  assert.equal(f.effects.admissions, 1);
  assert.equal(f.effects.claims, 0);
  assert.equal(f.effects.bookings, 0);
});

test('7291 keeps a linked booking but does not start payment after the CUP mapping changes', async t => {
  const f = fixture(t, { remapOnRefresh: 3, linkedBooking: true });
  assert.equal((await f.start()).state, 'PENDING_CONFIRMATION');
  assert.equal(f.effects.claims, 1);
  assert.equal(f.effects.bookings, 1);
  assert.equal(f.effects.payments, 0);
});

test('7291 preserves the original readback and withholds its payment link when the pilot is removed', async t => {
  const f = fixture(t, { linkedBooking: true });
  assert.equal((await f.start()).paymentUrl, paymentUrl);
  delete process.env[pilotKey];
  assert.deepEqual(await f.start(), {
    state: 'PENDING_CONFIRMATION', operationId: request.operationId, clientSubscriptionId: pilot.clientSubscriptionId
  });
  assert.deepEqual(await f.reconcile(), { state: 'PAYMENT_PENDING', residency7291: true, bookingId });
  assert.equal(f.effects.bookings, 1);
  assert.equal(f.effects.payments, 1);
});

test('7291 rechecks a lost booking after pilot STOP with no repeat booking or checkout', async t => {
  const f = fixture(t);
  assert.equal((await f.start()).state, 'PENDING_CONFIRMATION');
  delete process.env[pilotKey];
  f.moveClock(121_000);
  assert.equal((await f.start()).state, 'PENDING_CONFIRMATION');
  assert.equal(f.currentAttempt()?.bookingDispatch?.review?.state, 'ABSENT_SUSPECTED');
  assert.equal(f.currentAttempt()?.bookingId, undefined);
  assert.equal(f.effects.historyReads, 2);
  assert.equal(f.effects.admissions, 1);
  assert.equal(f.effects.bookings, 1);
  assert.equal(f.effects.payments, 0);
});

test('7291 returns the expired original without reading Viva or reserving it again', async t => {
  const f = fixture(t);
  assert.equal((await f.start()).state, 'PENDING_CONFIRMATION');
  f.currentAttempt()!.stage = 'BOOKING_EXPIRED_UNVERIFIED';
  const before = { ...f.effects };
  assert.equal((await f.start()).state, 'PENDING_CONFIRMATION');
  assert.deepEqual(f.effects, before);
});

test('7291 does not create a transaction if the acknowledged original booking is cancelled', async t => {
  const f = fixture(t, { linkedBooking: true, cancelled: true });
  assert.equal((await f.start()).state, 'PENDING_CONFIRMATION');
  assert.equal((await f.start()).state, 'PENDING_CONFIRMATION');
  assert.equal(f.currentAttempt()?.stage, 'BOOKING_LINKED');
  assert.equal(f.effects.bookings, 1);
  assert.equal(f.effects.payments, 0);
});

test('7291 closes quote and dispatch at the pilot deadline while a late booking result stays held', async t => {
  const f = fixture(t, { linkedBooking: true, expiresAfterBooking: true });
  assert.equal((await f.start()).state, 'PENDING_CONFIRMATION');
  assert.deepEqual(await f.quote(), { state: 'PENDING_CONFIRMATION' });
  assert.equal((await f.start()).state, 'PENDING_CONFIRMATION');
  assert.equal(f.currentAttempt()?.stage, 'BOOKING_DISPATCHED');
  assert.equal(f.effects.bookings, 1);
  assert.equal(f.effects.payments, 0);
});

test('7291 freezes the approved tariff and rejects pre-existing Viva bookings before new provider actions', async t => {
  const f = fixture(t, { hasHistory: true });
  const approved = process.env[pilotKey]!;
  process.env[pilotKey] = JSON.stringify({ ...JSON.parse(approved), basePriceMinor: 160000 });
  assert.deepEqual(await f.quote(), { state: 'PENDING_CONFIRMATION' });
  assert.equal((await f.start()).state, 'PENDING_CONFIRMATION');
  assert.equal(f.effects.admissions, 0);
  process.env[pilotKey] = approved;
  assert.equal((await f.start()).state, 'PENDING_CONFIRMATION');
  assert.equal(f.effects.historyReads, 1);
  assert.equal(f.effects.admissions, 0);
  assert.equal(f.effects.claims, 0);
  assert.equal(f.effects.bookings, 0);
  assert.equal(f.effects.payments, 0);
});

test('registration readback identifies a resident-day copay independently of Viva', async () => {
  const operation = { transactionId, phone: '70000000000', clientId: pilot.clientId,
    state: 'PROVIDER_CREATE_PENDING', ownerReceipt: { kind: 'COPAY', bookingId },
    ownerCommand: { kind: 'SUBSCRIPTION', residency7291: true } };
  const tournament = { participants: [], waitlist: [], details: { booking: { pendingJoinPayments: [operation] } } };
  const service: TournamentsService = Object.assign(Object.create(TournamentsService.prototype), {
    ensurePersistenceEnabled: () => undefined,
    requireCustomByPublicRefReadModel: async () => tournament
  });
  const result = await service.getPublicRegistrationByTournamentRef(pilot.exerciseId, operation.phone);
  assert.equal(result.status, 'PAYMENT_PENDING');
  assert.equal(result.bookingId, bookingId);
  assert.equal(result.residentDayCheckout, true);
  operation.ownerCommand.residency7291 = false;
  assert.equal((await service.getPublicRegistrationByTournamentRef(pilot.exerciseId, operation.phone)).residentDayCheckout, undefined);
});

function publicOpen(scope: Record<string, unknown> = {}) {
  const { tenantKey, tournamentId, exerciseId, studioId } = pilot;
  return JSON.stringify({ version: 1, mode: 'open', tenantKey, tournamentId, exerciseId, studioId, ...scope });
}

async function publicControl(t: TestContext) {
  const name = 'SUBSCRIPTIONS_RESIDENCY_7291_PUBLIC_CONTROL_FILE';
  const original = process.env[name];
  const directory = await mkdtemp(join(tmpdir(), 'cup-7291-public-'));
  const path = join(directory, 'mode');
  process.env[name] = path;
  t.after(async () => {
    if (original === undefined) delete process.env[name];
    else process.env[name] = original;
    await rm(directory, { recursive: true, force: true });
  });
  return { path, directory, write: (mode: string) => writeFile(path, mode, { mode: 0o600 }) };
}

test('public 7291 requires a trusted OPEN file and supports an eligible owner outside the pilot', async t => {
  const f = fixture(t, { linkedBooking: true, dispatchDeadlineMs: 3_600_000 });
  const control = await publicControl(t);
  const oldPilot = JSON.parse(process.env[pilotKey]!);
  // A stale pilot tuple cannot accidentally override a separately configured public STOP.
  assert.equal((await f.quote()).state, 'PENDING_CONFIRMATION');
  const alternate = join(control.directory, 'other');
  await writeFile(alternate, publicOpen(), { mode: 0o600 });
  await symlink(alternate, control.path);
  assert.equal((await f.quote()).state, 'PENDING_CONFIRMATION');
  await rm(control.path);
  await control.write('open');
  assert.equal((await f.quote()).state, 'PENDING_CONFIRMATION');
  await control.write(publicOpen());
  await chmod(control.path, 0o666);
  assert.equal((await f.quote()).state, 'PENDING_CONFIRMATION');
  await chmod(control.path, 0o600);
  await control.write(publicOpen({ exerciseId: 'other-exercise' }));
  assert.equal((await f.quote()).state, 'PENDING_CONFIRMATION');
  await control.write(publicOpen());
  process.env[pilotKey] = JSON.stringify({ ...oldPilot, clientId: 'other-owner' });
  assert.deepEqual(await f.quote(), { state: 'READY', amountMinor: 79000, included: false });
  assert.equal((await f.start()).paymentUrl, paymentUrl);
  await control.write('stop');
  assert.equal((await f.quote()).state, 'PENDING_CONFIRMATION');
  assert.equal((await f.start()).paymentUrl, undefined);
  assert.equal((await f.reconcile()).state, 'PAYMENT_PENDING');
  assert.equal(f.effects.bookings, 1);
  assert.equal(f.effects.payments, 1);
});

test('public 7291 checks the exact Viva type before resolving a right or creating a booking', async t => {
  const f = fixture(t, { otherType: true });
  const control = await publicControl(t);
  await control.write(publicOpen());
  await assert.rejects(() => f.quote(), error => (error as { getResponse(): { code: string } }).getResponse().code
    === 'RESIDENCY_7291_TARGET_UNVERIFIED');
  await assert.rejects(() => f.start(), error => (error as { getResponse(): { code: string } }).getResponse().code
    === 'RESIDENCY_7291_TARGET_UNVERIFIED');
  assert.equal(f.effects.admissions, 0);
  assert.equal(f.effects.bookings, 0);
});

function tenantOpen(tenantKey = pilot.tenantKey) {
  return JSON.stringify({ version: 1, mode: 'open-all-resident-day', tenantKey });
}

test('tenant-wide 7291 opens distinct events in the approved tenant and fails closed', async t => {
  const control = await publicControl(t);
  const { tenantKey, tournamentId, exerciseId, studioId } = pilot;
  const first = { tenantKey, tournamentId, exerciseId, studioId };
  const second = { tenantKey, tournamentId: 'other-tournament', exerciseId: 'other-exercise', studioId: 'other-studio' };
  const foreign = { ...second, tenantKey: 'foreign-tenant' };

  await control.write(publicOpen());
  assert.equal(await residentDayEventAdmissionOpen(control.path, first), true);
  assert.equal(await residentDayEventAdmissionOpen(control.path, second), false);
  await control.write(tenantOpen());
  assert.equal(await residentDayEventAdmissionOpen(control.path, first), true);
  assert.equal(await residentDayEventAdmissionOpen(control.path, second), true);
  assert.equal(await residentDayEventAdmissionOpen(control.path, foreign), false);
  assert.equal(await residentDayEventAdmissionOpen(control.path, { ...second, exerciseId: '' }), false);

  await chmod(control.path, 0o644);
  assert.equal(await residentDayEventAdmissionOpen(control.path, second), false);
  await chmod(control.path, 0o600);
  for (const closed of ['stop', 'open', '{', tenantOpen('*'), tenantOpen(''),
    JSON.stringify({ ...JSON.parse(tenantOpen()), extra: true }),
    JSON.stringify({ ...JSON.parse(tenantOpen()), version: 2 })]) {
    await control.write(closed);
    assert.equal(await residentDayEventAdmissionOpen(control.path, first), false);
    assert.equal(await residentDayEventAdmissionOpen(control.path, second), false);
  }

  const alternate = join(control.directory, 'valid-control');
  await writeFile(alternate, tenantOpen(), { mode: 0o600 });
  await rm(control.path);
  await symlink(alternate, control.path);
  assert.equal(await residentDayEventAdmissionOpen(control.path, second), false);
});

test('tenant-wide 7291 rejects other Viva directions and types without writes', async t => {
  for (const options of [{ otherType: true }, { otherDirection: true }]) {
    await t.test(JSON.stringify(options), async child => {
      const f = fixture(child, options);
      const control = await publicControl(child);
      await control.write(tenantOpen());
      const rejected = (error: unknown) => (error as { getResponse(): { code: string } }).getResponse().code
        === 'RESIDENCY_7291_TARGET_UNVERIFIED';
      await assert.rejects(() => f.quote(), rejected);
      assert.equal(f.effects.rightReads, 0);
      await assert.rejects(() => f.start(), rejected);
      assert.equal(f.effects.admissions, 0);
      assert.equal(f.effects.attemptWrites, 0);
      assert.equal(f.effects.bookings, 0);
      assert.equal(f.effects.payments, 0);
    });
  }
});

test('tenant-wide 7291 preserves the amount, existing receipt and STOP before a new link', async t => {
  const control = await publicControl(t);
  const f = fixture(t, { linkedBooking: true, dispatchDeadlineMs: 3_600_000 });
  await control.write(tenantOpen());
  assert.deepEqual(await f.quote(), { state: 'READY', amountMinor: 79000, included: false });
  assert.equal((await f.start()).paymentUrl, paymentUrl);
  await control.write('stop');
  assert.equal((await f.quote()).state, 'PENDING_CONFIRMATION');
  assert.equal((await f.start()).paymentUrl, undefined);
  assert.equal((await f.reconcile()).state, 'PAYMENT_PENDING');
  assert.equal(f.effects.bookings, 1);
  assert.equal(f.effects.payments, 1);
});

test('public 7291 gives the included price for unused quota and rejects a stale discounted request', async t => {
  const f = fixture(t, { used: false });
  const control = await publicControl(t);
  await control.write(publicOpen());
  delete process.env[pilotKey];
  assert.deepEqual(await f.quote(), { state: 'READY', amountMinor: 0, included: true });
  await assert.rejects(() => f.start(), error => (error as { getResponse(): { code: string } }).getResponse().code
    === 'RESIDENCY_7291_QUOTE_CHANGED');
  assert.equal(f.effects.attemptWrites, 0);
  assert.equal(f.effects.bookings, 0);
});

test('a provider adapter STOP before any booking POST records a proven refusal and cannot be replayed', async t => {
  const control = await publicControl(t);
  const f = fixture(t, { stopBeforePost: () => control.write('stop') });
  await control.write(publicOpen());
  const refused = (error: unknown) => (error as { getResponse(): { code: string } }).getResponse().code
    === 'RESIDENCY_7291_ADMISSION_REFUSED';
  await assert.rejects(() => f.start(), refused);
  assert.equal(f.currentAttempt()?.stage, 'REFUSED');
  assert.equal(f.effects.admissions, 1);
  assert.equal(f.effects.bookings, 0);
  assert.equal(f.effects.payments, 0);
  await assert.rejects(() => f.start(), refused);
  assert.equal(f.effects.admissions, 1);
});
