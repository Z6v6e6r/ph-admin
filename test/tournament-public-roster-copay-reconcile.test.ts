import 'reflect-metadata';
import * as assert from 'node:assert/strict';
import { test } from 'node:test';
import { TournamentCheckoutService } from '../src/tournaments/tournament-checkout.service';

type Row = Record<string, any>;

const tournamentId = '6b24d010916400ac4557076a';
const slug = 'padel-tournament-24';
const exerciseId = '8eeaa23c-8baa-4818-953a-8008566bc3ce';
const studioId = '42c6d4df-833d-480a-bdc8-986716569884';
const clientId = '6646e3c7-93ff-4cd1-b7b3-b6060966a1ea';
const bookingId = 'd6d2e1f3-4df1-4ef4-8f43-6e52d5094024';
const transactionId = 'tournament-payment-24';

function fixture() {
  const operation: Row = {
    transactionId: 'tournament-owner:6646e3c7-93ff-4cd1-b7b3-b6060966a1ea',
    state: 'PROVIDER_CREATE_PENDING',
    ownerCommand: { kind: 'SUBSCRIPTION', version: 1, requestOperationId: 'request-1', clientSubscriptionId: 'subscription-1' },
    ownerReceipt: { kind: 'COPAY', bookingId, transactionId, amountMinor: 550000 },
    clientId, phone: '79091561343', exerciseId, studioId, widgetId: 'iSkq6G', providerTransactionId: transactionId
  };
  const calls = { providerTx: 0, active: 0, completed: 0, invalidated: 0, listed: 0, cancelled: 0 };
  let transaction: Row = {
    id: transactionId, transactionId, toPayMinor: 550000, status: 'PAID', currency: 'RUB',
    clientId, exerciseId, studioId, bookingId
  };
  const persistence: any = {
    isEnabled: () => true,
    findCustomTournamentBySlug: async (value: string) => value === slug ? { id: tournamentId } : null,
    listPendingSubscriptionCopaysForTournament: async (id: string) => {
      calls.listed += 1;
      return id === tournamentId ? [{ tournamentId, operation: structuredClone(operation) }] : [];
    },
    completeTournamentCheckout: async (id: string, _operation: Row, value: string, paid: boolean) => {
      assert.equal(id, tournamentId);
      assert.equal(value, bookingId);
      assert.equal(paid, true);
      calls.completed += 1;
      return true;
    },
    cancelTournamentCheckout: async () => { calls.cancelled += 1; return true; }
  };
  const tournaments: any = {
    readCheckoutTarget: async (exercise: string, tenant: string) => ({
      tournament: { id: tournamentId, status: 'REGISTRATION' },
      exerciseId: exercise, studioId, tenantKey: tenant, mappingChecks: []
    }),
    invalidatePublicDirectoryCache: () => { calls.invalidated += 1; }
  };
  const vivaAdmin: any = {
    readTournamentCopayTransaction: async () => { calls.providerTx += 1; return structuredClone(transaction); },
    readActiveExerciseBookings: async () => {
      calls.active += 1;
      return [{ id: bookingId, clientId, exerciseId, studioId, transactionId, isCancelled: false, status: 'CONFIRMED' }];
    },
    readClientBookingHistory: async () => new Map()
  };
  return {
    service: new TournamentCheckoutService(tournaments, persistence, vivaAdmin),
    calls, transaction: (value: Row) => { transaction = value; }
  };
}

test('public roster read reconciles a verified pending subscription copay immediately', async () => {
  const f = fixture();
  const result = await f.service.reconcilePublicRosterSubscriptionCopaysBySlug(slug);
  assert.deepEqual(result, { checked: 1, completed: 1, cancelled: 0 });
  assert.equal(f.calls.completed, 1);
  assert.equal(f.calls.providerTx, 1);
  assert.equal(f.calls.active, 1);
  assert.equal(f.calls.invalidated, 1);
  assert.equal(f.calls.cancelled, 0);
});

test('public roster copay reconciliation is single-flight and throttled per slug', async () => {
  const f = fixture();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const original = (f.service as any).reconcileBoundSubscriptionCopay.bind(f.service);
  let verified = 0;
  (f.service as any).reconcileBoundSubscriptionCopay = async (...args: any[]) => {
    verified += 1;
    await gate;
    return original(...args);
  };
  const first = f.service.reconcilePublicRosterSubscriptionCopaysBySlug(slug);
  const second = f.service.reconcilePublicRosterSubscriptionCopaysBySlug(slug);
  release();
  const [left, right] = await Promise.all([first, second]);
  assert.equal(verified, 1);
  assert.equal(left.completed, 1);
  assert.deepEqual(right, left);
  const throttled = await f.service.reconcilePublicRosterSubscriptionCopaysBySlug(slug);
  assert.deepEqual(throttled, { checked: 0, completed: 0, cancelled: 0 });
  assert.equal(verified, 1);
  assert.equal(f.calls.completed, 1);
});

test('public roster reconciliation does not complete a participant without paid provider evidence', async () => {
  const f = fixture();
  f.transaction({
    id: transactionId, transactionId, toPayMinor: 550000, status: 'UNPAID', currency: 'RUB',
    clientId, exerciseId, studioId, bookingId
  });
  const result = await f.service.reconcilePublicRosterSubscriptionCopaysBySlug(slug);
  assert.deepEqual(result, { checked: 1, completed: 0, cancelled: 0 });
  assert.equal(f.calls.completed, 0);
  assert.equal(f.calls.invalidated, 0);
});

test('public roster reconciliation ignores unknown tournaments without provider reads', async () => {
  const f = fixture();
  const result = await f.service.reconcilePublicRosterSubscriptionCopaysBySlug('missing-slug');
  assert.deepEqual(result, { checked: 0, completed: 0, cancelled: 0 });
  assert.equal(f.calls.listed, 0);
  assert.equal(f.calls.providerTx, 0);
});
