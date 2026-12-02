import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { connectPilot, createPilotProvider, guardPilotFetch, parsePilot, runPilot,
  verifyCupPublicBoundary } from '../scripts/residency-7291-private-pilot.mjs';

function fixture() {
  const now = Date.now();
  const account = amountMinor => ({ clientId: randomUUID(), clientSubscriptionId: randomUUID(), operationId: randomUUID(),
    activeFrom: now - 60_000, activeTo: now - 60_000 + 30 * 86_400_000, amountMinor });
  return { schemaVersion: 1, tenantId: 'fixture', tournamentId: 'private-test', exerciseId: randomUUID(),
    studioId: randomUUID(), organizationId: randomUUID(), mongoDatabase: 'fixture',
    mongoTargetSha256: 'a'.repeat(64), authorityTargetsSha256: 'b'.repeat(64),
    startsAt: now + 300_000, endsAt: now + 5_700_000, expiresAt: now + 240_000, accounts: [account(0), account(79_000)] };
}

test('pilot permits exactly two distinct time-bounded accounts and prices', () => {
  const pilot = fixture();
  assert.equal(parsePilot(pilot, Date.now()), pilot);
  const changed = patch => ({ ...pilot, accounts: [pilot.accounts[0], { ...pilot.accounts[1], ...patch }] });
  for (const key of ['clientId', 'clientSubscriptionId', 'operationId']) {
    assert.throws(() => parsePilot(changed({ [key]: pilot.accounts[0][key] }), Date.now()), /ACCOUNT_NOT_DISTINCT/);
  }
  assert.throws(() => parsePilot(changed({ amountMinor: 79_001 }), Date.now()), /ACCOUNT_INVALID/);
  assert.throws(() => parsePilot(changed({ extra: true }), Date.now()), /ACCOUNT_INVALID/);
  assert.throws(() => parsePilot(pilot, pilot.expiresAt), /PLAN_INVALID/);
  assert.throws(() => parsePilot({ ...pilot, accounts: [...pilot.accounts, pilot.accounts[0]] }, Date.now()), /PLAN_INVALID/);
});

test('check has no dispatch and apply checks both accounts before either mutation', async () => {
  const pilot = fixture();
  const calls = [];
  const reports = [];
  const link = 'https://pay.vivacrm.ru/private-synthetic-token';
  const deps = {
    preflight: async (account, occupied) => calls.push(['check', account.amountMinor, occupied]),
    execute: async account => {
      calls.push(['dispatch', account.amountMinor]);
      return { exerciseId: pilot.exerciseId, clientSubscriptionId: account.clientSubscriptionId,
        operationId: account.operationId, amountMinor: account.amountMinor, bookingId: randomUUID(), transactionId: randomUUID(),
        ...(account.amountMinor === 0 ? { state: 'CONFIRMED' } : { state: 'PAYMENT_REQUIRED', paymentUrl: link }) };
    },
    attest: async account => { calls.push(['attest', account.amountMinor]); },
    report: report => reports.push(report)
  };
  await runPilot(pilot, { mode: '--check', ...deps });
  assert.deepEqual(calls, [['check', 0, 0], ['check', 79_000, 0]]);
  calls.length = 0;
  await runPilot(pilot, { mode: '--apply', ...deps });
  assert.deepEqual(calls, [['check', 0, 0], ['check', 79_000, 0], ['check', 0, 0], ['dispatch', 0], ['attest', 0],
    ['check', 79_000, 1], ['dispatch', 79_000], ['attest', 79_000]]);
  assert.equal(reports.at(-1).provenOperations, 2);
  const reported = JSON.stringify(reports);
  assert.ok(!reported.includes(link));
  assert.ok(pilot.accounts.every(account => !reported.includes(account.operationId) && !reported.includes(account.clientId)));
});

test('an unresolved first operation stops before the second and does not retry', async () => {
  const pilot = fixture();
  const dispatched = [];
  await assert.rejects(runPilot(pilot, {
    mode: '--apply', preflight: async () => {}, attest: async () => assert.fail('Unexpected attestation'), report: () => {},
    execute: async account => {
      dispatched.push(account.amountMinor);
      return { state: 'PENDING_CONFIRMATION' };
    }
  }), /RESULT_UNRESOLVED/);
  assert.deepEqual(dispatched, [0]);
});

test('the Viva adapter holds the scope even when called with a different target or stale grant', async () => {
  const pilot = fixture();
  const calls = [];
  const bookingId = randomUUID();
  const transactionId = randomUUID();
  class Stub {
    async createExerciseBooking() { calls.push('booking'); return { outcome: 'CREATED', bookingId }; }
    async createBookingPaymentCheckout() { calls.push('payment'); return { transactionId }; }
    async confirmResidencyZeroTransaction() { calls.push('confirm'); }
  }
  let dispatch;
  const provider = new (createPilotProvider(Stub, pilot, () => dispatch, 'resident-service'))();
  const booking = { exerciseId: pilot.exerciseId, clientId: pilot.accounts[0].clientId, forbidRedirect: true };
  await assert.rejects(provider.createExerciseBooking(booking), /BOOKING_OUTSIDE_SCOPE/);
  dispatch = { account: pilot.accounts[0] };
  await assert.rejects(provider.createExerciseBooking({ ...booking, exerciseId: randomUUID() }), /BOOKING_OUTSIDE_SCOPE/);
  await provider.createExerciseBooking(booking);
  await assert.rejects(provider.createExerciseBooking(booking), /BOOKING_OUTSIDE_SCOPE/);
  const payment = { bookingIds: [bookingId], clientId: booking.clientId, studioId: pilot.studioId,
    baseAmountMinor: 158_000, amountMinor: 0, discountAmountMinor: 158_000, exactResidencyService: true,
    productId: 'resident-service', paymentMethod: 'NO_PAYMENT' };
  await assert.rejects(provider.createBookingPaymentCheckout({ ...payment, amountMinor: 79_000 }), /PAYMENT_OUTSIDE_SCOPE/);
  await provider.createBookingPaymentCheckout(payment);
  await assert.rejects(provider.confirmResidencyZeroTransaction(randomUUID()), /CONFIRM_OUTSIDE_SCOPE/);
  await provider.confirmResidencyZeroTransaction(transactionId);
  await assert.rejects(provider.confirmResidencyZeroTransaction(transactionId), /CONFIRM_OUTSIDE_SCOPE/);
  dispatch = { account: pilot.accounts[1], transactionId };
  await assert.rejects(provider.confirmResidencyZeroTransaction(transactionId), /CONFIRM_OUTSIDE_SCOPE/);
  pilot.expiresAt = Date.now() - 1;
  await assert.rejects(provider.createExerciseBooking({ ...booking, clientId: dispatch.account.clientId }), /EXPIRED/);
  assert.deepEqual(calls, ['booking', 'payment', 'confirm']);
});

test('egress denies bank navigation and unscoped provider writes', async () => {
  const pilot = fixture();
  const calls = [];
  let dispatch;
  const fetch = guardPilotFetch(async (...args) => { calls.push(args); }, pilot, () => dispatch);
  const viva = 'https://api.vivacrm.ru';
  await assert.rejects(fetch('https://pay.vivacrm.ru/test'), /REQUEST_ORIGIN_DENIED/);
  await assert.rejects(fetch(viva + '/api/v1/transactions', { method: 'POST' }), /REQUEST_WRITE_DENIED/);
  dispatch = { account: pilot.accounts[1], paymentRequested: true, confirmRequested: true, transactionId: randomUUID() };
  await assert.rejects(fetch(viva + '/api/v2/transactions/' + dispatch.transactionId + '/confirm-payment', { method: 'POST' }), /REQUEST_WRITE_DENIED/);
  await fetch(viva + '/api/v1/transactions', { method: 'POST', redirect: 'follow' });
  await assert.rejects(fetch(viva + '/api/v1/transactions', { method: 'POST' }), /REQUEST_WRITE_DENIED/);
  assert.equal(calls.length, 1);
  assert.equal(calls[0][1].redirect, 'error');
});

test('packaged owner classes can be constructed without bootstrapping a Nest app', async () => {
  const runtime = await connectPilot(fixture(), ['fixture-one', 'fixture-two'], () => {});
  assert.equal(runtime.getDispatch(), undefined);
  await runtime.close();
});

test('CUP checks the card owner and public join with positive controls', async () => {
  const requests = [];
  let exposed = false;
  const read = async url => {
    requests.push(url);
    if (url.endsWith('/list?limit=1')) return Response.json({ items: [{ slug: 'public' }] });
    const status = url.includes('/public/public') || exposed ? 200 : 404;
    return Response.json({}, { status });
  };
  await verifyCupPublicBoundary('test-event', read);
  assert.deepEqual(requests, [
    'https://padlhub.su/api/tournaments/public/list?limit=1',
    'http://127.0.0.1:3000/api/tournaments/public/public?format=json',
    'http://127.0.0.1:3000/api/tournaments/public/test-event?format=json',
    'https://padlhub.su/api/tournaments/public/public/join?format=json',
    'https://padlhub.su/api/tournaments/public/test-event/join?format=json'
  ]);
  exposed = true;
  await assert.rejects(verifyCupPublicBoundary('test-event', read), /CUP_PUBLIC_CARD_OR_UNVERIFIED/);
});
