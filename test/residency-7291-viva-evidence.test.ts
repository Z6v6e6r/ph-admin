import * as assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer, request } from 'node:http';
import { test, type TestContext } from 'node:test';
import { Logger } from '@nestjs/common';
import { MongoClient } from 'mongodb';
import { VivaAdminService } from '../src/integrations/viva/viva-admin.service';
import {
  RESIDENCY_ENTRY_INDEXES, ResidencyIncludedEntry,
  type ResidencyEntryCommand, type ResidencyEntryDocument
} from '../src/tournaments/residency-included-entry';
import { readResidency7291Cancellation, verifiedResidency7291ZeroPaidAt, readResidency7291ZeroEvidence, VIVA_RESIDENT_DAY_SERVICE } from '../src/tournaments/residency-7291-viva-evidence';
import { settleResidency7291, type Residency7291Attempt } from '../src/tournaments/residency-7291-checkout';
import { TournamentCheckoutService } from '../src/tournaments/tournament-checkout.service';
import { TournamentsController } from '../src/tournaments/tournaments.controller';

const uri = process.env.TEST_MONGODB_URI;
const now = Date.parse('2026-11-30T02:00:00Z');
const day = 86_400_000;
const bookingId = 'synthetic-booking';
const transactionId = 'synthetic-transaction';
const oneTimeId = 'synthetic-one-time';
const phone = '70000000000';
const organizationId = 'synthetic-organization';
const studioAuthority = { organizationId, onlinePaymentEnabled: true };
const manual: ResidencyEntryCommand = {
  tenantId: 'isolated-tenant', clientId: 'synthetic-client',
  clientSubscriptionId: '00000000-0000-4000-8000-000000000101',
  activeFrom: now - day, activeTo: now + 29 * day,
  requestOperationId: 'manual-request', ownerOperationId: 'manual-owner',
  target: { studioId: 'synthetic-studio', exerciseId: 'control-exercise', directionId: '7291', category: 'TOURNAMENT',
    startsAt: now + 5 * day, endsAt: now + 5 * day + 5_400_000, basePriceMinor: 158000 }
};

function later(command: ResidencyEntryCommand): ResidencyEntryCommand {
  return { ...command, ownerOperationId: 'later-owner', requestOperationId: 'later-request',
    target: { ...command.target, exerciseId: 'another-7291-event' } };
}

function providerReadback(command: ResidencyEntryCommand) {
  const { studioId, exerciseId, basePriceMinor } = command.target;
  const client = { id: command.clientId };
  const studio = { id: studioId };
  const visits = { subscriptionId: command.clientSubscriptionId, visitsLeft: 30 };
  return { command, bookingId, transactionId, currency: 'RUB' as const, evidenceRef: 'synthetic-authoritative-proof',
    visitsBefore: visits, visitsAfter: visits,
    transaction: { id: transactionId, client, paymentStudio: studio, organization: { id: organizationId }, status: 'PAID', paymentMethod: 'NO_PAYMENT',
      paymentDate: new Date(now).toISOString(), refundedAt: null, transactionRefunds: [] as unknown[],
      acquiringRrnCode: null, acquiringAuthCode: null,
      sum: basePriceMinor, toPay: 0, discount: basePriceMinor, deposit: 0, paymentLegs: [] as unknown[], refundSum: null,
      products: [{ id: VIVA_RESIDENT_DAY_SERVICE, type: 'SERVICE', cost: basePriceMinor, discount: basePriceMinor,
        refundStatus: 'NONE', refunded: false, paymentBookingIds: [bookingId], clientBookingId: bookingId,
        discountParts: [{ source: 'MANUAL', amount: basePriceMinor }] }],
      purchasedServices: [{ oneTimeId, transactionFormat: 'BOOKING_PAYMENT_SERVICE', bookingId, cost: 0,
        product: { id: VIVA_RESIDENT_DAY_SERVICE } }] },
    booking: { id: bookingId, client, studio, exerciseId, exerciseDirection: { id: 7291 }, exerciseType: { id: 839 }, paymentType: 'ONE_TIME',
      createdAt: new Date(now - 1000).toISOString(),
      cost: 0, transactionId, clientSubscriptionId: null, freeVisitId: null, clientOneTimeId: oneTimeId,
      isCancelled: false, settled: true, bookingSettlement: { status: 'PAID', outstanding: 0 } }
  };
}

test('reject incomplete, mismatched or nonzero Viva evidence before consuming 7291', () => {
  const input = providerReadback(manual);
  assert.ok(readResidency7291ZeroEvidence(input));
  for (const changed of [
    { transaction: { ...input.transaction, toPay: undefined } },
    { transaction: { ...input.transaction, deposit: 1 } },
    { transaction: { ...input.transaction, paymentDate: new Date(manual.activeFrom - 1).toISOString() } },
    { transaction: { ...input.transaction, paymentDate: new Date(now).toISOString().replace('Z', '') } },
    { transaction: { ...input.transaction, appliedSubscriptionIds: [manual.clientSubscriptionId] } },
    { transaction: { ...input.transaction, transactionRefunds: [{ amount: 1 }] } },
    { transaction: { ...input.transaction, paymentLegs: [{ method: 'BONUS', amount: 1 }] } },
    { transaction: { ...input.transaction, acquiringRrnCode: 'synthetic-bank-reference' } },
    { transaction: { ...input.transaction, acquiringAuthCode: 'synthetic-bank-authorization' } },
    { transaction: { ...input.transaction, products: [{ ...input.transaction.products[0], id: 'substitute' }] } },
    { transaction: { ...input.transaction, products: [{ ...input.transaction.products[0], paymentBookingIds: ['other'] }] } },
    { booking: { ...input.booking, clientSubscriptionId: manual.clientSubscriptionId } },
    { booking: { ...input.booking, bookingSettlement: { status: 'PAID', outstanding: 1 } } },
    { booking: { ...input.booking, isCancelled: true } },
    { visitsAfter: { ...input.visitsAfter, visitsLeft: 29 } },
    { visitsAfter: { ...input.visitsAfter, subscriptionId: 'different-instance' } }
  ]) assert.equal(readResidency7291ZeroEvidence({ ...input, ...changed }), undefined);
});

function cancelledReadback() {
  const paid = providerReadback(manual);
  const cancelledAt = now + 60_000;
  const refundedAt = cancelledAt + 500;
  return {
    cancelledAt, refundedAt,
    booking: { ...paid.booking, isCancelled: true, cancelled: true, visitConfirmed: false,
      cancelledAt: new Date(cancelledAt).toISOString(), bookingSettlement: { status: 'REFUNDED', outstanding: 0 } },
    transaction: { ...paid.transaction, status: 'REFUND', refundSum: 0,
      refundedAt: new Date(refundedAt).toISOString(), transactionRefunds: [{}], purchasedServices: [] }
  };
}

function enableResidencyFixtureReads(t: TestContext) {
  const previous = process.env.SUBSCRIPTIONS_RESIDENCY_SYNC_ENABLED;
  process.env.SUBSCRIPTIONS_RESIDENCY_SYNC_ENABLED = 'true';
  t.after(() => {
    if (previous === undefined) delete process.env.SUBSCRIPTIONS_RESIDENCY_SYNC_ENABLED;
    else process.env.SUBSCRIPTIONS_RESIDENCY_SYNC_ENABLED = previous;
  });
}

function activeRosterResponse(url: URL, init: RequestInit, rows: Array<Record<string, unknown>>) {
  assert.equal(init.redirect, 'error');
  assert.equal(url.searchParams.get('showCancelled'), 'false');
  const response = Response.json({ content: rows, number: 0, totalPages: 1, totalElements: rows.length });
  Object.defineProperty(response, 'url', { value: url.toString() });
  return response;
}

test('a PAID status cannot substitute for the original active zero booking', () => {
  const original = providerReadback(manual);
  assert.equal(verifiedResidency7291ZeroPaidAt(original), now);
  for (const booking of [undefined, cancelledReadback().booking, { ...original.booking, id: 'foreign' },
    { ...original.booking, canceled: true }, { ...original.booking, status: 'CANCELLED' }]) {
    assert.equal(verifiedResidency7291ZeroPaidAt({ ...original, booking }), undefined);
  }
  assert.equal(verifiedResidency7291ZeroPaidAt({ ...original, transaction: { id: transactionId, status: 'PAID' } }), undefined);
});

test('only the exact cancelled zero booking and refunded transaction restore an included visit', () => {
  const { booking, transaction, cancelledAt, refundedAt } = cancelledReadback();
  const reconcile = (b: unknown, p: unknown) => readResidency7291Cancellation(manual, bookingId, transactionId, b, p);
  assert.deepEqual(reconcile(booking, transaction), { bookingId, transactionId, cancelledAt, refundedAt });
  for (const invalid of [
    { isCancelled: false }, { cancelled: false }, { visitConfirmed: true },
    { bookingSettlement: { status: 'PAID', outstanding: 0 } }, { exerciseId: 'other' },
    { client: { id: 'foreign' } }, { transactionId: 'other' }, { clientSubscriptionId: manual.clientSubscriptionId }
  ]) assert.equal(reconcile({ ...booking, ...invalid }, transaction), undefined);
  for (const invalid of [
    { id: 'other' }, { status: 'PAID' }, { refundSum: 1 }, { toPay: 1 }, { transactionRefunds: [] },
    { refundedAt: new Date(cancelledAt - 1).toISOString() }, { paymentStudio: { id: 'foreign' } },
    { products: [{ ...transaction.products[0], paymentBookingIds: ['other'] }] }
  ]) assert.equal(reconcile(booking, { ...transaction, ...invalid }), undefined);
});

test('zero checkout uses the verified booking and phone from the active Viva roster', async (t) => {
  enableResidencyFixtureReads(t);
  const { booking } = providerReadback(manual);
  const { studioId, basePriceMinor, exerciseId } = manual.target;
  const viva = new VivaAdminService();
  Object.assign(viva, {
    resolveAccessToken: async () => 'synthetic-only-token',
    getResolvedSettings: async () => ({ config: { baseUrl: 'https://api.vivacrm.ru' } })
  });
  let members: Array<Record<string, unknown>> = [];
  let claims = 0;
  let creates = 0;
  t.mock.method(globalThis, 'fetch', async (address: RequestInfo | URL, init: RequestInit = {}) => {
    const url = new URL(String(address));
    if (url.pathname === `/api/v1/exercises/${exerciseId}/bookings`) {
      return activeRosterResponse(url, init, members);
    }
    if (url.pathname === '/api/v1/products/available/by-booking') {
      return Response.json([{ id: VIVA_RESIDENT_DAY_SERVICE, productType: 'SERVICE', cost: basePriceMinor,
        pricingDetails: [{ clientBookingId: bookingId }] }]);
    }
    if (url.pathname === `/api/v1/contracts/clients/${manual.clientId}`) return Response.json([]);
    if (url.pathname === '/api/v1/transactions') {
      assert.equal(init.method, 'POST');
      assert.equal(init.redirect, 'error');
      const body = JSON.parse(String(init.body));
      assert.equal(body.clientId, manual.clientId);
      assert.equal(body.paymentMethod, 'NO_PAYMENT');
      assert.deepEqual(body.products[0].bookingIds, [bookingId]);
      creates++;
      return Response.json({ id: transactionId, status: 'WAITING' }, { status: 201 });
    }
    assert.fail('Checkout must not use the incomplete phone search');
  });
  const checkout = {
    clientPhone: phone, clientId: manual.clientId, studioId, bookingIds: [bookingId],
    exactResidencyService: true, paymentMethod: 'NO_PAYMENT' as const, amountMinor: 0, baseAmountMinor: basePriceMinor,
    discountAmountMinor: basePriceMinor, discountReason: 'Fixture only', productId: VIVA_RESIDENT_DAY_SERVICE,
    verifiedResidencyBooking: { ...booking, paymentType: 'ON_PLACE', settled: false, transactionId: null },
    residencyZeroDispatch: { attemptId: 'f'.repeat(64), claim: async () => ++claims === 1,
      recordNotStarted: async () => assert.fail('The write must either dispatch or fail before claim') }
  };
  const member = { id: bookingId, isCancelled: false, client: { id: manual.clientId, phone } };
  for (const invalid of [[], [member, member], [{ ...member, isCancelled: true }],
    [{ ...member, transactionId: 'another' }], [{ ...member, client: { id: 'foreign', phone } }],
    [{ ...member, client: { id: manual.clientId, phone: '79999999999' } }]]) {
    members = invalid;
    await assert.rejects(() => viva.createBookingPaymentCheckout(checkout));
  }
  assert.equal(claims, 0);
  assert.equal(creates, 0);
  members = [member];
  assert.equal((await viva.createBookingPaymentCheckout(checkout)).transactionId, transactionId);
  await assert.rejects(() => viva.createBookingPaymentCheckout(checkout));
  assert.equal(claims, 2);
  assert.equal(creates, 1);
});

test('read-only cancellation quote and concurrent Mongo restoration preserve the original operation', async () => {
  assert.ok(uri && /^mongodb:\/\/127\.0\.0\.1:\d+\//.test(uri), 'requires disposable loopback Mongo');
  const mongo = await MongoClient.connect(uri);
  const db = mongo.db('residency_7291_restore_test_' + randomUUID().replaceAll('-', ''));
  const entries = db.collection<ResidencyEntryDocument>('residency_included_entries');
  try {
    await entries.createIndexes(RESIDENCY_ENTRY_INDEXES);
    const store = await ResidencyIncludedEntry.connect(entries);
    const peer = await ResidencyIncludedEntry.connect(entries);
    const paid = readResidency7291ZeroEvidence(providerReadback(manual));
    assert.ok(paid);
    assert.equal(await store.recordHistoricalSettlement(manual, paid), true);
    const next = later(manual);
    const { booking, transaction, refundedAt } = cancelledReadback();
    const at = refundedAt + 1;
    const readCancellation = async (original: ResidencyEntryCommand, b: string, t: string) =>
      readResidency7291Cancellation(original, b, t, booking, transaction);
    assert.equal(await store.quote(next, now, at), 79000);
    assert.equal(await store.quote(next, now, at, async () => 'UNVERIFIED'), null);
    assert.equal(await store.restoreCancelledEntry(next, async () => 'UNVERIFIED', at), false);
    assert.equal(await store.quote(next, now, at, readCancellation), 0);
    const rejoin = { ...next, target: manual.target };
    assert.equal(await store.quote(rejoin, now, at, async () => undefined), null);
    assert.equal(await store.quote(rejoin, now, at, readCancellation), 0);
    const proof = await readCancellation(manual, bookingId, transactionId);
    assert.ok(proof);
    for (const invalid of [{ ...proof, refundedAt: at + 1 }, { ...proof, transactionId: 'foreign' }]) {
      assert.equal(await store.quote(next, now, at, async () => invalid), null);
      assert.equal(await store.restoreCancelledEntry(next, async () => invalid, at), false);
    }
    const expired = { ...next, target: { ...next.target, endsAt: next.activeTo + 1 } };
    assert.equal(await store.quote(expired, now, at, readCancellation), null);
    assert.equal(await store.restoreCancelledEntry(expired, readCancellation, at), false);
    assert.equal((await entries.findOne({}))?.entry?.phase, 'CONSUMED', 'quote must stay read-only');

    // Hold the first verified response until a concurrent request has won the conditional update.
    let resume!: () => void;
    let observed!: () => void;
    const delayed = new Promise<void>(resolve => { resume = resolve; });
    const reading = new Promise<void>(resolve => { observed = resolve; });
    const stale = store.restoreCancelledEntry(next, async () => {
      observed();
      await delayed;
      return proof;
    }, at);
    await reading;
    try {
      assert.equal(await peer.restoreCancelledEntry(rejoin, readCancellation, at), true);
    } finally {
      resume();
    }
    assert.equal(await stale, false, 'a stale response must not authorize checkout');
    assert.equal(await store.restoreCancelledEntry(next, async () => assert.fail('already restored'), at), true);
    const restored = await entries.findOne({});
    assert.equal(restored?.entry, undefined);
    assert.equal(restored?.history.status, 'UNUSED');
    assert.equal(restored?.refusals.length, 1);
    assert.equal(restored?.refusals[0].cancellation?.transactionId, transactionId);
    assert.equal(restored?.operationKeys.length, 2);
    assert.equal((await store.reserve(manual, at)).kind, 'REFUSED');
    assert.equal((await store.reserve(next, at, 79000)).kind, 'QUOTE_CHANGED');
    assert.equal(await store.recordHistoricalSettlement(manual, paid), false);
    const rival = { ...next, requestOperationId: 'rival-request', ownerOperationId: 'rival-owner' };
    const race = await Promise.all([store.reserve(next, at, 0), peer.reserve(rival, at, 0)]);
    assert.deepEqual(race.map(r => r.kind).sort(), ['ENTRY_PENDING', 'INCLUDED']);
  } finally {
    await db.dropDatabase();
    await mongo.close();
  }
});

test('a restored visit blocks a stale paid attempt before admission, booking or payment', async () => {
  type Input = Parameters<typeof settleResidency7291>[0];
  const command = later(manual);
  const { booking } = providerReadback(command);
  for (const stage of ['ADMISSION_PREPARED', 'PREPARED', 'BOOKING_LINKED'] as const) {
    let effects = 0, checks = 0;
    const forbidden = async () => { effects++; throw new Error('unexpected effect'); };
    const result = await settleResidency7291({
      command, phone, visitsNow: 30, newDispatchEnabled: true, expectedAmountMinor: 79000,
      confirmCopay: async amount => { checks++; assert.equal(amount, 79000); return false; },
      attempts: { findOne: async () => ({ command, stage, amountMinor: 79000, organizationId, visitsBefore: 30, bookingId }),
        updateOne: forbidden } as unknown as Input['attempts'],
      provider: { readResidency7291Studio: async () => studioAuthority,
        readResidency7291Booking: async () => ({ ...booking, paymentType: 'ON_PLACE', settled: false, transactionId: null }),
        createExerciseBooking: forbidden, createBookingPaymentCheckout: forbidden } as unknown as Input['provider'],
      quota: { mayStart: async () => true } as unknown as Input['quota'],
      formAdmission: forbidden, claimAdmissionDispatch: forbidden, canContinueDispatch: async () => true
    });
    assert.equal(result.state, 'PENDING_CONFIRMATION');
    assert.equal(effects, 0);
    assert.equal(checks, 1, stage);
  }
});

test('7291 validates the linked receipt before confirm or accepting a cash settlement', async (t) => {
  type Input = Parameters<typeof settleResidency7291>[0];
  const command = later(manual);
  const _id = createHash('sha256').update(JSON.stringify([command.tenantId, command.clientId, command.requestOperationId])).digest('hex');
  const cases = [
    { name: 'zero WAITING control', amountMinor: 0, confirms: 1 },
    { name: 'zero WAITING is not confirmed once the dispatch continuation is refused', amountMinor: 0, continuationRefused: true },
    { name: 'Viva zero without DTO currency uses the exact verified studio organization', amountMinor: 0, confirms: 1, liveShape: true },
    { name: 'zero for another organization is not confirmed', amountMinor: 0, liveShape: true, foreignOrg: true },
    { name: 'zero WAITING with RRN', amountMinor: 0, rrn: 'fixture-rrn' },
    { name: 'zero WAITING with Auth', amountMinor: 0, auth: 'fixture-auth' },
    { name: 'zero WAITING with RRN and Auth', amountMinor: 0, rrn: 'fixture-rrn', auth: 'fixture-auth' },
    { name: 'zero WAITING with another booking transaction', amountMinor: 0, wrongBookingTransaction: true },
    { name: 'zero WAITING with promotion instead of manual discount', amountMinor: 0, discountSource: 'PROMO' },
    { name: 'paid card control', amountMinor: 79000, state: 'CONFIRMED' },
    { name: 'paid 790 Viva CARD_ONLINE and amountKopecks shape', amountMinor: 79000, state: 'CONFIRMED', liveShape: true },
    { name: 'Viva CARD_ONLINE with rejected acquiring is not paid', amountMinor: 79000, liveShape: true, cardStatus: 'REJECTED' },
    { name: 'Viva CARD_ONLINE with pending acquiring is not paid', amountMinor: 79000, liveShape: true, cardStatus: 'PENDING' },
    { name: 'Viva CARD_ONLINE without acquiring readback is not paid', amountMinor: 79000, liveShape: true, missingCard: true },
    { name: 'explicit foreign currency in Viva receipt fails closed', amountMinor: 79000, wrongCurrency: true },
    { name: 'paid card readback after expiry', amountMinor: 79000, state: 'CONFIRMED', noDispatch: true },
    { name: 'restored free visit blocks an old payable link', amountMinor: 79000, payable: true, restored: true },
    { name: 'previously paid receipt remains readable after quota changes', amountMinor: 79000, restored: true, state: 'CONFIRMED' },
    { name: '790 ₽ opens the correctly bound payment link', amountMinor: 79000, state: 'PAYMENT_REQUIRED', payable: true },
    { name: '790 ₽ link accepts Viva WAITING/NEW with a future due date', amountMinor: 79000, state: 'PAYMENT_REQUIRED', payable: true, cardStatus: 'NEW', refundPlaceholders: true },
    { name: '790 ₽ link rejects Viva WAITING/NEW after its due date', amountMinor: 79000, payable: true, cardStatus: 'NEW', expired: true },
    { name: '790 ₽ link rejects an otherwise active Viva link for a cancelled booking', amountMinor: 79000, payable: true, cardStatus: 'NEW', cancelled: true },
    { name: '790 ₽ link rejects an inconsistent Viva UNPAID/NEW combination', amountMinor: 79000, payable: true, cardStatus: 'NEW', unpaid: true },
    { name: '790 ₽ link rejects a booking already marked settled', amountMinor: 79000, payable: true, cardStatus: 'NEW', alreadySettled: true },
    { name: '790 ₽ link rejects a booking with a contradictory paid settlement', amountMinor: 79000, payable: true, cardStatus: 'NEW', alreadyPaid: true },
    { name: '790 ₽ link rejects Viva WAITING/REJECTED', amountMinor: 79000, payable: true, cardStatus: 'REJECTED' },
    { name: '790 ₽ link accepts Viva UNPAID refund placeholders', amountMinor: 79000, state: 'PAYMENT_REQUIRED', payable: true, unpaid: true, refundPlaceholders: true },
    { name: '790 ₽ link rejects an unsettled refunded line', amountMinor: 79000, payable: true, refunded: true },
    { name: 'paid card requires explicit no-refund fields', amountMinor: 79000, refundPlaceholders: true },
    { name: '790 ₽ rejects an unrelated payment host', amountMinor: 79000, payable: true, wrongHost: true },
    { name: 'paid BONUS instead of CARD', amountMinor: 79000, paymentType: 'BONUS' },
    { name: 'paid wrong leg amount', amountMinor: 79000, legAmount: 1 },
    { name: 'paid purchase for another booking', amountMinor: 79000, wrongPurchaseBooking: true },
    { name: 'paid receipt for another operation', amountMinor: 79000, wrongReason: true },
    { name: 'paid purchase for another booking and operation', amountMinor: 79000, wrongPurchaseBooking: true, wrongReason: true },
    { name: 'paid purchase with another one-time ID', amountMinor: 79000, wrongOneTimeId: true },
    { name: 'paid receipt without purchase evidence', amountMinor: 79000, missingPurchase: true },
    { name: 'paid promotion instead of manual discount', amountMinor: 79000, discountSource: 'PROMO' }
  ];
  for (const scenario of cases) {
    await t.test(scenario.name, async () => {
      const { transaction, booking } = providerReadback(command);
      const amount = scenario.amountMinor;
      const discount = command.target.basePriceMinor - amount;
      const reason = scenario.wrongReason ? 'another-operation' : `Residency 7291 ${_id}`;
      const providerTransaction = {
        ...transaction, currency: scenario.wrongCurrency ? 'USD' : scenario.liveShape ? undefined : 'RUB',
        organization: { id: scenario.foreignOrg ? 'other-organization' : organizationId },
        status: amount && !scenario.payable ? 'PAID' : scenario.unpaid ? 'UNPAID' : 'WAITING',
        paymentMethod: amount ? 'SMS' : 'NO_PAYMENT', discountReason: reason,
        acquiringRrnCode: scenario.rrn ?? null, acquiringAuthCode: scenario.auth ?? null,
        discount, toPay: amount,
        products: [{ ...transaction.products[0], count: 1, discount,
          refunded: scenario.refunded ? true : scenario.refundPlaceholders ? null : false,
          refundStatus: scenario.refundPlaceholders ? null : 'NONE',
          clientBookingId: scenario.liveShape ? undefined : bookingId,
          discountParts: [{ source: scenario.discountSource ?? 'MANUAL', amount: discount }] }],
        paymentLegs: amount ? scenario.liveShape ? [{ source: 'CARD_ONLINE', amountKopecks: amount }]
          : [{ type: scenario.paymentType ?? 'CARD', status: 'PAID', amount: scenario.legAmount ?? amount }] : [],
        cardPaymentInfo: scenario.payable ? { status: scenario.cardStatus ?? 'PENDING', paymentUrl: scenario.wrongHost
          ? 'https://other.invalid/example' : 'https://pay.vivacrm.ru/fixture' }
          : amount && scenario.liveShape && !scenario.missingCard ? { status: scenario.cardStatus ?? 'CONFIRMED' } : undefined,
        paymentDueDate: scenario.payable ? new Date(Date.now() + (scenario.expired ? -60_000 : 60_000)).toISOString() : undefined,
        purchasedServices: amount && !scenario.missingPurchase && !scenario.payable ? [{ ...transaction.purchasedServices[0], cost: amount,
          bookingId: scenario.wrongPurchaseBooking ? 'another-booking' : bookingId,
          oneTimeId: scenario.wrongOneTimeId ? 'another-one-time-id' : oneTimeId,
          transactionFormat: scenario.liveShape ? undefined : 'BOOKING_PAYMENT_SERVICE' }] : []
      };
      const providerBooking = {
        ...booking, paymentType: amount ? 'ONE_TIME' : 'ON_PLACE',
        isCancelled: !!scenario.cancelled,
        settled: scenario.alreadySettled || !!amount && !scenario.payable, cost: amount,
        bookingSettlement: scenario.payable && !scenario.alreadyPaid ? { status: 'UNPAID', outstanding: amount } : booking.bookingSettlement,
        transactionId: scenario.wrongBookingTransaction ? 'another-transaction' : transactionId
      };
      const attempt: Residency7291Attempt = { _id, command, organizationId, stage: 'PAYMENT_LINKED', visitsBefore: 30,
        amountMinor: amount, bookingId, transactionId };
      const confirms: string[] = [];
      const result = await settleResidency7291({
        confirmCopay: async current => !scenario.restored && current === amount,
        command, phone, visitsNow: scenario.noDispatch ? undefined : 30, newDispatchEnabled: !scenario.noDispatch,
        attempts: {
          findOne: async () => ({ ...attempt }),
          updateOne: async (query: { stage: string }, update: { $set: Partial<Residency7291Attempt> }) => {
            assert.equal(attempt.stage, query.stage);
            Object.assign(attempt, update.$set);
            return { modifiedCount: 1 };
          }
        } as unknown as Input['attempts'],
        provider: {
          readTournamentCopayTransaction: async () => providerTransaction,
          readResidency7291Studio: async () => studioAuthority,
          readResidency7291Booking: async () => providerBooking,
          readResidencySubscriptionEvidence: async () => ({ subscription: { visitsLeft: 30 } }),
          confirmResidencyZeroTransaction: async (id: string, _deadline: unknown, _gate: unknown,
            dispatch: { claim: () => Promise<boolean> }) => {
            assert.equal(await dispatch.claim(), true);
            confirms.push(id);
            throw new Error('Synthetic provider stopped before confirm');
          }
        } as unknown as Input['provider'],
        quota: { consume: async () => assert.fail('No terminal zero proof in this fixture') } as unknown as Input['quota'],
        formAdmission: async () => assert.fail('Unexpected admission'),
        canContinueDispatch: async () => !scenario.continuationRefused,
        claimAdmissionDispatch: async () => assert.fail('Unexpected dispatch')
      });
      assert.deepEqual(confirms, scenario.confirms ? [transactionId] : []);
      assert.equal(attempt.stage, scenario.confirms ? 'ZERO_CONFIRM_DISPATCHED' : 'PAYMENT_LINKED');
      assert.equal(result.state, scenario.state ?? 'PENDING_CONFIRMATION');
      if (result.state === 'PAYMENT_REQUIRED') assert.equal(result.paymentUrl, 'https://pay.vivacrm.ru/fixture');
    });
  }
});

test('zero dispatch can resume only a durable post-claim no-send for the same booking', { timeout: 30_000 }, async (t) => {
  assert.ok(uri && /^mongodb:\/\/127\.0\.0\.1:\d+\//.test(uri), 'requires disposable loopback Mongo');
  const connection = await MongoClient.connect(uri);
  t.after(() => connection.close());
  for (const phase of ['CREATE', 'CONFIRM'] as const) {
    for (const refusal of ['CLOSED', 'DEADLINE', 'ROLLBACK'] as const) {
      await t.test(`${phase} records ${refusal} without repeating a provider effect`, async (branch) => {
        const db = connection.db('residency_7291_no_send_' + randomUUID().replaceAll('-', ''));
        const entries = db.collection<ResidencyEntryDocument>('entries');
        const attempts = db.collection<Residency7291Attempt>('attempts');
        branch.after(() => db.dropDatabase());
        await entries.createIndexes(RESIDENCY_ENTRY_INDEXES);
        const quota = await ResidencyIncludedEntry.connect(entries);
        await quota.registerHistory(manual, { status: 'UNUSED', evidenceRef: 'synthetic-unused-history' });
        assert.equal((await quota.reserve(manual, now)).kind, 'INCLUDED');
        assert.equal(await quota.ensureBookingDispatchClaim(manual, now), true);
        assert.equal(await quota.recordBooking(manual, bookingId), true);
        if (phase === 'CONFIRM') {
          assert.equal(await quota.ensurePaymentDispatchClaim(manual, bookingId), true);
          assert.equal(await quota.recordPayment(manual, bookingId, transactionId), true);
        }
        const _id = createHash('sha256').update(JSON.stringify([manual.tenantId, manual.clientId, manual.requestOperationId])).digest('hex');
        const upstreamStage = phase === 'CREATE' ? 'PAYMENT_DISPATCHED' : 'ZERO_CONFIRM_DISPATCHED';
        await attempts.insertOne({ _id, command: manual, amountMinor: 0, organizationId, visitsBefore: 30,
          stage: phase === 'CREATE' ? 'BOOKING_LINKED' : 'PAYMENT_LINKED', bookingId,
          ...(phase === 'CONFIRM' ? { transactionId } : {}) });
        let currentTime = now;
        branch.mock.method(Date, 'now', () => currentTime);
        const previousFlag = process.env.SUBSCRIPTIONS_RESIDENCY_7291_ZERO_CONFIRM_ENABLED;
        process.env.SUBSCRIPTIONS_RESIDENCY_7291_ZERO_CONFIRM_ENABLED = 'true';
        branch.after(() => {
          if (previousFlag === undefined) delete process.env.SUBSCRIPTIONS_RESIDENCY_7291_ZERO_CONFIRM_ENABLED;
          else process.env.SUBSCRIPTIONS_RESIDENCY_7291_ZERO_CONFIRM_ENABLED = previousFlag;
        });
        const facts = providerReadback(manual);
        const waiting = { ...facts.transaction, status: 'WAITING', purchasedServices: [], discountReason: `Residency 7291 ${_id}`,
          products: [{ ...facts.transaction.products[0], count: 1 }] };
        let posts = 0;
        const provider = Object.assign(new VivaAdminService(), {
          logger: { log() {}, warn() {} },
          resolveAccessToken: async () => 'synthetic-only-token', requireAccessToken: async () => 'synthetic-only-token',
          getResolvedSettings: async () => ({ config: { baseUrl: 'https://api.vivacrm.ru' } }),
          readResidency7291Studio: async () => studioAuthority,
          readResidency7291Booking: async () => ({ ...facts.booking, paymentType: 'ON_PLACE', settled: false,
            transactionId: null, clientOneTimeId: null }),
          readTournamentCopayTransaction: async () => waiting,
          findResidency7291Transaction: async () => undefined,
          readResidencySubscriptionEvidence: async () => ({ subscription: { visitsLeft: 30 } })
        }) as VivaAdminService;
        branch.mock.method(globalThis, 'fetch', async (url: RequestInfo | URL, options: RequestInit = {}) => {
          const route = `${options.method ?? 'GET'} ${new URL(String(url)).pathname}`;
          if (route === 'GET /api/v2/search/clients') return Response.json({ content: [{ id: manual.clientId, phone }] });
          if (route === 'POST /api/v1/products/available/by-booking') {
            return Response.json([{ id: VIVA_RESIDENT_DAY_SERVICE, productType: 'SERVICE', cost: manual.target.basePriceMinor,
              pricingDetails: [{ clientBookingId: bookingId }] }]);
          }
          if (route === `GET /api/v1/contracts/clients/${manual.clientId}`) return Response.json([]);
          if (phase === 'CREATE' && route === 'POST /api/v1/transactions') {
            posts++;
            return Response.json({ id: transactionId }, { status: 201 });
          }
          if (phase === 'CONFIRM' && route === `POST /api/v2/transactions/${transactionId}/confirm-payment`) {
            posts++;
            return new Response(null, { status: 204 });
          }
          assert.fail(`Unmapped synthetic request: ${route}`);
        });
        const run = (beforeProviderDispatch: () => Promise<boolean>, newDispatchEnabled = true) => settleResidency7291({
          command: manual, phone, visitsNow: 30, provider, quota, attempts, newDispatchEnabled, expectedAmountMinor: 0,
          dispatchDeadlineMs: now + 1000, beforeProviderDispatch, claimAdmissionDispatch: async () => false,
          formAdmission: async () => assert.fail('Cannot replace the original admission'),
          canContinueDispatch: async () => phase === 'CONFIRM' || (await attempts.findOne({ _id }))?.stage !== 'PAYMENT_LINKED'
        });
        const pending = { state: 'PENDING_CONFIRMATION' };
        const withheld = await run(async () => {
          if ((await attempts.findOne({ _id }))?.stage !== upstreamStage) return true;
          if (refusal !== 'DEADLINE') return false;
          currentTime = now + 1000;
          return true;
        });
        assert.deepEqual(withheld, pending);
        const held = await attempts.findOne({ _id });
        assert.equal(held?.stage, upstreamStage);
        assert.equal(held?.bookingId, bookingId);
        assert.equal(held?.zeroClaim?.outcome, 'NOT_STARTED');
        assert.equal(posts, 0);
        assert.deepEqual(await run(async () => refusal === 'DEADLINE'), pending);
        currentTime = now;
        assert.deepEqual(await run(async () => true, false), pending);
        assert.equal(posts, 0);
        assert.equal((await quota.reserve(later(manual), now)).kind, 'ENTRY_PENDING');
        if (refusal === 'ROLLBACK') {
          // The first read allows reopening. Close the gate before the next provider claim.
          const previous = phase === 'CREATE' ? 'BOOKING_LINKED' : 'PAYMENT_LINKED';
          assert.deepEqual(await run(async () => (await attempts.findOne({ _id }))?.stage === upstreamStage), pending);
          const reopened = await attempts.findOne({ _id });
          assert.equal(reopened?.stage, previous);
          assert.equal(reopened?.zeroClaim, undefined);
          assert.equal(posts, 0);
          // The legacy runtime can claim this stage without writing a generation or an ACK.
          assert.equal((await attempts.updateOne({ _id, stage: previous }, { $set: { stage: upstreamStage } })).modifiedCount, 1);
          assert.deepEqual(await run(async () => true), pending);
          assert.equal((await attempts.findOne({ _id }))?.stage, upstreamStage);
          assert.equal(posts, 0);
          return;
        }
        await Promise.all([run(async () => true), run(async () => true)]);
        assert.equal(posts, 1);
        assert.equal((await attempts.findOne({ _id }))?.bookingId, bookingId);
        await run(async () => true);
        assert.equal(posts, 1);
      });
    }
  }
});

test('zero preflight can resume the same booking, but a claimed create or confirm is never resent', { timeout: 15_000 }, async (t) => {
  enableResidencyFixtureReads(t);
  assert.ok(uri && /^mongodb:\/\/127\.0\.0\.1:\d+\//.test(uri), 'requires disposable loopback Mongo');
  const [first, second] = await Promise.all([MongoClient.connect(uri), MongoClient.connect(uri)]);
  const db = first.db('residency_7291_payment_fence_' + randomUUID().replaceAll('-', ''));
  const otherDb = second.db(db.databaseName);
  const entries = db.collection<ResidencyEntryDocument>('residency_included_entries');
  const attempts = db.collection<Residency7291Attempt>('attempts');
  const _id = createHash('sha256').update(JSON.stringify([manual.tenantId, manual.clientId, manual.requestOperationId])).digest('hex');
  const pending = { state: 'PENDING_CONFIRMATION' };
  const confirmed = { state: 'CONFIRMED', bookingId, transactionId, amountMinor: 0 };
  const { transaction, booking } = providerReadback(manual);
  const exactTransaction = {
    ...transaction, discountReason: `Residency 7291 ${_id}`,
    products: [{ ...transaction.products[0], count: 1 }]
  };
  const waitingTransaction = { ...exactTransaction, status: 'WAITING', purchasedServices: [] };
  const unpaidBooking = { ...booking, paymentType: 'ON_PLACE', settled: false, transactionId: null,
    clientOneTimeId: null, bookingSettlement: { status: 'UNPAID', outstanding: 0 } };
  let contractStatus = 503;
  let gateOpen = true;
  let confirmTokenAvailable = true;
  let settlement: 'MISSING' | 'WAITING' | 'PAID' = 'MISSING';
  let creates = 0;
  let confirms = 0;
  let releaseCreate: (() => void) | undefined;
  let signalCreate: (() => void) | undefined;
  const createStarted = new Promise<void>(resolve => { signalCreate = resolve; });
  const diagnostics: unknown[] = [];
  t.mock.method(Logger.prototype, 'log', (entry: unknown) => diagnostics.push(entry));
  t.mock.method(Logger.prototype, 'warn', (entry: unknown) => diagnostics.push(entry));
  t.mock.method(Date, 'now', () => now);
  const previousConfirmFlag = process.env.SUBSCRIPTIONS_RESIDENCY_7291_ZERO_CONFIRM_ENABLED;
  process.env.SUBSCRIPTIONS_RESIDENCY_7291_ZERO_CONFIRM_ENABLED = 'true';
  t.after(() => {
    if (previousConfirmFlag === undefined) delete process.env.SUBSCRIPTIONS_RESIDENCY_7291_ZERO_CONFIRM_ENABLED;
    else process.env.SUBSCRIPTIONS_RESIDENCY_7291_ZERO_CONFIRM_ENABLED = previousConfirmFlag;
  });
  const viva = Object.assign(new VivaAdminService(), {
    resolveAccessToken: async () => 'synthetic-only-token',
    requireAccessToken: async () => {
      if (!confirmTokenAvailable) throw new Error('synthetic token outage');
      return 'synthetic-only-token';
    },
    getResolvedSettings: async () => ({ config: { baseUrl: 'https://api.vivacrm.ru' } }),
    readResidency7291Studio: async () => studioAuthority,
    readResidency7291Booking: async () => settlement === 'PAID' ? booking : unpaidBooking,
    readTournamentCopayTransaction: async (id: string) => {
      assert.equal(id, transactionId);
      return settlement === 'PAID' ? exactTransaction : waitingTransaction;
    },
    readResidencySubscriptionEvidence: async () => ({ subscription: { visitsLeft: 30 } })
  }) as VivaAdminService;
  t.mock.method(globalThis, 'fetch', async (address: RequestInfo | URL, init: RequestInit = {}) => {
    const url = new URL(String(address));
    switch (`${init.method ?? 'GET'} ${url.pathname}`) {
      case `GET /api/v1/exercises/${manual.target.exerciseId}/bookings`:
        return activeRosterResponse(url, init, [{ id: bookingId, isCancelled: false, client: { id: manual.clientId, phone } }]);
      case 'POST /api/v1/products/available/by-booking':
        return Response.json([{ id: VIVA_RESIDENT_DAY_SERVICE, productType: 'SERVICE', cost: manual.target.basePriceMinor,
          pricingDetails: [{ clientBookingId: bookingId }] }]);
      case `GET /api/v1/contracts/clients/${manual.clientId}`:
        return Response.json(contractStatus === 200 ? [] : { internal: 'synthetic private provider response' }, { status: contractStatus });
      case 'POST /api/v1/transactions': {
        assert.equal((await attempts.findOne({ _id }))?.stage, 'PAYMENT_DISPATCHED');
        assert.equal(init.redirect, 'error');
        assert.ok(init.signal && !init.signal.aborted);
        const request = JSON.parse(String(init.body));
        assert.deepEqual(request.products[0].bookingIds, [bookingId]);
        assert.equal(request.discountReason, exactTransaction.discountReason);
        assert.equal(request.paymentMethod, 'NO_PAYMENT');
        creates++;
        await new Promise<void>(resolve => {
          releaseCreate = resolve;
          signalCreate?.();
        });
        assert.ok(!init.signal?.aborted, 'ingress close must not cancel the provider timeout signal');
        return new Response('synthetic private malformed body', { status: 201 });
      }
      case 'GET /api/v1/transactions': {
        const content = settlement === 'MISSING' ? [] : [waitingTransaction];
        return Response.json({ content, number: 0, totalPages: 1, totalElements: content.length });
      }
      case `POST /api/v2/transactions/${transactionId}/confirm-payment`:
        assert.equal((await attempts.findOne({ _id }))?.stage, 'ZERO_CONFIRM_DISPATCHED');
        assert.equal(init.redirect, 'error');
        confirms++;
        throw new DOMException('synthetic lost upstream ACK', 'TimeoutError');
      default: assert.fail('Unexpected provider request');
    }
  });
  try {
    await entries.createIndexes(RESIDENCY_ENTRY_INDEXES);
    const [quota, peerQuota] = await Promise.all([ResidencyIncludedEntry.connect(entries),
      ResidencyIncludedEntry.connect(otherDb.collection<ResidencyEntryDocument>(entries.collectionName))]);
    await quota.registerHistory(manual, { status: 'UNUSED', evidenceRef: 'synthetic-unused-history' });
    assert.equal((await quota.reserve(manual, now)).kind, 'INCLUDED');
    assert.equal(await quota.claimBookingDispatch(manual, now), true);
    assert.equal(await quota.recordBooking(manual, bookingId), true);
    await attempts.insertOne({ _id, command: manual, organizationId, stage: 'BOOKING_LINKED',
      amountMinor: 0, bookingId, visitsBefore: 30 });
    const readStage = async () => (await attempts.findOne({ _id }))?.stage;
    const quotaPhase = async () => (await entries.findOne({}))?.entry?.phase;
    const run = (store = quota, operations = attempts, enabled = true) => settleResidency7291({
      command: manual, phone, visitsNow: enabled ? 30 : undefined, newDispatchEnabled: enabled,
      dispatchDeadlineMs: manual.target.startsAt, beforeProviderDispatch: async () => gateOpen,
      provider: viva, quota: store, attempts: operations, expectedAmountMinor: 0,
      formAdmission: async () => assert.fail('Must never recreate the admission'),
      claimAdmissionDispatch: async () => assert.fail('Must never recreate the booking'),
      canContinueDispatch: async () => true
    });

    assert.deepEqual(await run(), pending, 'the contract failure occurs before the durable dispatch');
    contractStatus = 200;
    gateOpen = false;
    assert.deepEqual(await run(), pending, 'a refusal before claim neither dispatches nor blocks the original booking');
    assert.deepEqual([creates, await readStage(), await quotaPhase()], [0, 'BOOKING_LINKED', 'BOOKING_LINKED']);

    gateOpen = true;
    const peer = otherDb.collection<Residency7291Attempt>(attempts.collectionName);
    // Let the real controller receive headers from a loopback HTTP request, then drop
    // the client socket while the original provider call has no response.
    const controller = new TournamentsController(undefined!, undefined!, undefined!, undefined,
      { residency7291: () => run() } as unknown as TournamentCheckoutService);
    const server = createServer((incoming, outgoing) => {
      outgoing.once('close', () => server.emit('checkout-client-closed'));
      void controller.residency7291(manual.target.exerciseId, incoming as Parameters<TournamentsController['residency7291']>[1], {})
        .then(result => { server.emit('checkout-result', result); outgoing.end(); })
        .catch(error => server.emit('error', error));
    });
    const listening = once(server, 'listening');
    server.listen(0, '127.0.0.1');
    await listening;
    try {
      const location = server.address();
      assert.ok(location && typeof location !== 'string');
      const routeResult = once(server, 'checkout-result');
      const client = request({ host: '127.0.0.1', port: location.port, method: 'POST' });
      client.on('error', () => undefined);
      client.end();
      assert.equal(await Promise.race([createStarted.then(() => true), routeResult.then(() => false)]), true);
      const disconnected = once(server, 'checkout-client-closed');
      client.destroy();
      await disconnected;
      assert.deepEqual(await run(peerQuota, peer), pending);
      releaseCreate?.();
      assert.deepEqual(await routeResult, [pending]);
    } finally {
      releaseCreate?.();
      await new Promise<void>(resolve => { server.close(() => resolve()); });
    }
    assert.deepEqual([creates, await readStage(), await quotaPhase()], [1, 'PAYMENT_DISPATCHED', 'PAYMENT_DISPATCHED']);
    assert.deepEqual(await run(peerQuota, peer), pending, 'missing readback cannot authorize a second POST');
    assert.equal(creates, 1);
    assert.equal((await quota.reserve(later(manual), now)).kind, 'ENTRY_PENDING');

    settlement = 'WAITING';
    assert.deepEqual(await run(peerQuota, peer, false), pending, 'readback alone links the original transaction');
    assert.deepEqual([await readStage(), await quotaPhase()], ['PAYMENT_LINKED', 'PAYMENT_LINKED']);
    confirmTokenAvailable = false;
    assert.deepEqual(await run(peerQuota, peer), pending);
    assert.deepEqual([confirms, await readStage()], [0, 'PAYMENT_LINKED']);
    confirmTokenAvailable = true;
    assert.deepEqual(await Promise.all([run(), run(peerQuota, peer)]), [pending, pending]);
    assert.deepEqual([confirms, await readStage()], [1, 'ZERO_CONFIRM_DISPATCHED']);
    assert.deepEqual(await run(peerQuota, peer), pending, 'a lost confirm ACK cannot be retried');
    assert.equal(confirms, 1);

    settlement = 'PAID';
    assert.deepEqual(await run(peerQuota, peer, false), confirmed);
    assert.deepEqual(await run(peerQuota, peer, false), confirmed);
    assert.equal(await quotaPhase(), 'CONSUMED');
    assert.deepEqual(await quota.reserve(later(manual), now), { kind: 'HALF_PRICE', amountMinor: 79000 });
    assert.deepEqual([creates, confirms, await entries.countDocuments(), await attempts.countDocuments()], [1, 1, 1, 1]);
    const logs = diagnostics.filter(entry => typeof entry === 'object' && entry !== null
      && 'activity' in entry && entry.activity === 'residency_7291_zero_payment');
    const output = JSON.stringify(logs);
    assert.doesNotMatch(output, /synthetic private|synthetic-only-token|synthetic-transaction|synthetic-client|70000000000/);
    assert.match(output, /"step":"CONTRACT","event":"FAILED","httpStatus":503/);
    assert.match(output, /"step":"ADMISSION","event":"FAILED"/);
    assert.match(output, /"step":"READ_RESPONSE","event":"FAILED","httpStatus":201,"reason":"UNUSABLE_RESPONSE"/);
    assert.match(output, /"operation":"CONFIRM_TRANSACTION","step":"TOKEN","event":"FAILED"/);
    assert.match(output, /"operation":"CONFIRM_TRANSACTION","step":"FETCH","event":"FAILED","reason":"TIMEOUT_OR_ABORT"/);
    assert.ok(logs.every(entry => (entry as { attemptId: string }).attemptId === _id));
  } finally {
    await db.dropDatabase();
    await Promise.all([first.close(), second.close()]);
  }
});

test('ordinary 7291 return checks the original owned zero booking without a new provider dispatch', async () => {
  const command = manual;
  const proof = providerReadback(command);
  const actor = { clientId: command.clientId, phoneNorm: phone };
  const context = { tournament: { id: 'fixture-tournament' }, actor, exerciseId: command.target.exerciseId,
    studioId: command.target.studioId, tenantKey: command.tenantId };
  const operation = { state: 'PROVIDER_CREATE_PENDING', clientId: actor.clientId, phone,
    exerciseId: context.exerciseId, studioId: context.studioId, widgetId: context.tenantKey,
    ownerCommand: { kind: 'SUBSCRIPTION', version: 1, residency7291: true,
      requestOperationId: command.requestOperationId, clientSubscriptionId: command.clientSubscriptionId } };
  const _id = createHash('sha256').update(JSON.stringify([command.tenantId, command.clientId, command.requestOperationId])).digest('hex');
  const providerTransaction = { ...proof.transaction, discountReason: `Residency 7291 ${_id}`,
    products: [{ ...proof.transaction.products[0], count: 1 }] };
  const attempt = { _id, command, organizationId, stage: 'ZERO_CONFIRM_DISPATCHED', visitsBefore: 30, amountMinor: 0, bookingId, transactionId };
  let completions = 0;
  const service = new TournamentCheckoutService({
    resolveCheckoutIdentity: async (ref: string, auth: string) => {
      assert.equal(ref, context.exerciseId);
      assert.equal(auth, 'Bearer fixture');
      return context;
    }
  } as any, {
    readTournamentCheckoutOperation: async () => operation,
    residency7291Collections: async () => ({
      attempts: { findOne: async (query: { _id: string }) => query._id === _id ? attempt : null },
      quota: {
        listIndexes: () => ({ toArray: async () => RESIDENCY_ENTRY_INDEXES }),
        updateOne: async () => ({ modifiedCount: 1 })
      }
    }),
    completeTournamentCheckout: async (_id: string, saved: unknown, chosen: string) => {
      assert.equal(saved, operation);
      assert.equal(chosen, bookingId);
      completions += 1;
      return true;
    }
  } as any, {
    readTournamentCopayTransaction: async () => providerTransaction,
    readResidency7291Booking: async () => proof.booking,
    readResidencySubscriptionEvidence: async () => ({ subscription: { visitsLeft: 30 } }),
    confirmResidencyZeroTransaction: async () => assert.fail('Readback must not confirm again'),
    createExerciseBooking: async () => assert.fail('Readback must not book again'),
    createBookingPaymentCheckout: async () => assert.fail('Readback must not start another payment')
  } as unknown as VivaAdminService);
  const reconcile = (target: string) => service.reconcileResidency7291(context.exerciseId, 'Bearer fixture', target);
  assert.deepEqual(await reconcile('someone-elses-booking'), { state: 'NOT_TRACKED' });
  assert.equal(completions, 0);
  assert.deepEqual(await reconcile(bookingId), { state: 'COMPLETED', residency7291: true, bookingId, transactionId,
    requestOperationId: command.requestOperationId });
  assert.equal(completions, 1);
});

test('bind the manual zero receipt in real Mongo, then quote 790 ₽ without a provider write', async () => {
  assert.ok(uri && /^mongodb:\/\/127\.0\.0\.1:\d+\//.test(uri), 'requires disposable loopback Mongo');
  const mongo = await MongoClient.connect(uri);
  const db = mongo.db('residency_7291_zero_test_' + randomUUID().replaceAll('-', ''));
  const entries = db.collection<ResidencyEntryDocument>('residency_included_entries');
  const originalFetch = globalThis.fetch;
  const requests: string[] = [];
  globalThis.fetch = async () => { requests.push('unexpected provider request'); throw new Error('network disabled'); };
  try {
    assert.equal((await mongo.db('admin').command({ hello: 1 })).setName, process.env.TEST_MONGODB_REPLICA_SET ?? 'residency7291lab');
    await entries.createIndexes(RESIDENCY_ENTRY_INDEXES);
    const store = await ResidencyIncludedEntry.connect(entries);
    const verified = readResidency7291ZeroEvidence(providerReadback(manual));
    assert.ok(verified);
    assert.equal(await store.recordHistoricalSettlement({ ...manual, tenantId: 'other-tenant' }, verified), false);
    assert.equal(await store.recordHistoricalSettlement({ ...manual, activeTo: manual.activeTo - 1 }, verified), false);
    assert.equal(await store.recordHistoricalSettlement({ ...manual, clientSubscriptionId:
      '00000000-0000-4000-8000-000000000102' }, verified), false);
    assert.equal(await entries.countDocuments({}), 0);
    await store.registerHistory(manual, { status: 'UNUSED', evidenceRef: 'synthetic-unused-history' });
    assert.deepEqual(await Promise.all([
      store.recordHistoricalSettlement(manual, verified), store.recordHistoricalSettlement(manual, verified)
    ]), [true, true]);
    assert.equal(await entries.countDocuments({}), 1);
    assert.equal(await store.recordHistoricalSettlement(later(manual), verified), false);
    const before = await entries.findOne({});
    assert.equal(before?.history.status, 'USED');
    assert.equal(before?.entry?.bookingId, bookingId);
    assert.equal(before?.entry?.transactionId, transactionId);
    assert.equal(await store.claimBookingDispatch(manual, now), false);
    const secondMongo = await MongoClient.connect(uri);
    try {
      const restarted = await ResidencyIncludedEntry.connect(secondMongo.db(db.databaseName).collection(entries.collectionName));
      const sameEventWithNewKeys = { ...later(manual), target: manual.target };
      assert.equal(await restarted.mayStart(sameEventWithNewKeys, now), false);
      assert.deepEqual(await restarted.reserve(sameEventWithNewKeys, now), { kind: 'ALREADY_SETTLED' });
      assert.equal((await restarted.reserve(manual, now)).kind, 'INCLUDED');
      assert.deepEqual(await restarted.reserve(later(manual), now), { kind: 'HALF_PRICE', amountMinor: 79000 });
      for (const directionId of ['5278', '5280']) {
        const fpr = later(manual);
        assert.deepEqual(await restarted.reserve({ ...fpr, target: { ...fpr.target, directionId } }, now),
          { kind: 'NOT_APPLICABLE' });
      }
      assert.deepEqual(await entries.findOne({}), before);
      assert.deepEqual(requests, []);
      const empty = { ...manual, tenantId: 'new-isolated-tenant' };
      const emptyProof = readResidency7291ZeroEvidence(providerReadback(empty));
      assert.ok(emptyProof);
      assert.equal(await restarted.recordHistoricalSettlement(empty, emptyProof), true);
      assert.equal((await entries.findOne({ tenantId: empty.tenantId }))?.history.status, 'USED');
      const inFlight = { ...manual, tenantId: 'pending-isolated-tenant' };
      const inFlightProof = readResidency7291ZeroEvidence(providerReadback(inFlight));
      assert.ok(inFlightProof);
      await restarted.registerHistory(inFlight, { status: 'UNUSED', evidenceRef: 'synthetic-unused-history' });
      assert.equal((await restarted.reserve(inFlight, now)).kind, 'INCLUDED');
      assert.equal(await restarted.claimBookingDispatch(inFlight, now), true);
      assert.equal(await restarted.recordHistoricalSettlement(inFlight, inFlightProof), false);
      assert.equal((await restarted.reserve(later(inFlight), now)).kind, 'ENTRY_PENDING');
    } finally {
      await secondMongo.close();
    }
  } finally {
    globalThis.fetch = originalFetch;
    await db.dropDatabase();
    await mongo.close();
  }
});

test('the zero checkout requests exactly one matched SERVICE with NO_PAYMENT and awaits independent reads', async () => {
  assert.ok(uri && /^mongodb:\/\/127\.0\.0\.1:\d+\//.test(uri), 'requires disposable loopback Mongo');
  const mongo = await MongoClient.connect(uri);
  const db = mongo.db('residency_7291_dispatch_test_' + randomUUID().replaceAll('-', ''));
  const entries = db.collection<ResidencyEntryDocument>('residency_included_entries');
  const originalFetch = globalThis.fetch;
  process.env.VIVA_ADMIN_API_BASE_URL = 'https://api.vivacrm.ru';
  process.env.VIVA_ADMIN_API_TOKEN = 'fixture-only';
  const proof = providerReadback(manual);
  const viva = new VivaAdminService();
  const { studioId, basePriceMinor } = manual.target;
  let available = 'same-price-substitute';
  let availabilityBookingId = bookingId;
  let returnedPhone = phone;
  const creates: unknown[] = [];
  globalThis.fetch = async (address, init = {}) => {
    const url = new URL(String(address));
    assert.equal(url.origin, 'https://api.vivacrm.ru');
    if (url.pathname === '/api/v2/search/clients') return Response.json({ content: [{ id: manual.clientId, phone: returnedPhone }] });
    if (url.pathname === '/api/v1/products/available/by-booking') {
      return Response.json([{ id: available, productType: 'SERVICE', cost: basePriceMinor,
        pricingDetails: [{ clientBookingId: availabilityBookingId }], unrelatedMetadata: bookingId }]);
    }
    if (url.pathname === '/api/v1/contracts/clients/' + manual.clientId) return Response.json([]);
    if (url.pathname === '/api/v1/transactions' && init.method === 'POST') {
      assert.equal(init.redirect, 'error', 'a redirect must never replay the provider write');
      creates.push(JSON.parse(String(init.body)));
      return Response.json({ id: transactionId, status: 'PAID' }, { status: 201 });
    }
    if (url.pathname === '/api/v1/transactions/' + transactionId) return Response.json(proof.transaction);
    throw new Error('Unexpected fixture endpoint ' + url.pathname);
  };
  const checkout = {
    clientPhone: phone, clientId: manual.clientId, studioId, bookingIds: [bookingId],
    paymentMethod: 'NO_PAYMENT' as const, amountMinor: 0, baseAmountMinor: basePriceMinor,
    discountAmountMinor: basePriceMinor, discountReason: 'Fixture only', productId: VIVA_RESIDENT_DAY_SERVICE
  };
  try {
    assert.equal((await mongo.db('admin').command({ hello: 1 })).setName, process.env.TEST_MONGODB_REPLICA_SET ?? 'residency7291lab');
    await entries.createIndexes(RESIDENCY_ENTRY_INDEXES);
    const store = await ResidencyIncludedEntry.connect(entries);
    await assert.rejects(viva.createBookingPaymentCheckout(checkout), /payment product was not found/);
    assert.deepEqual(creates, []);
    available = VIVA_RESIDENT_DAY_SERVICE;
    availabilityBookingId = 'another-booking';
    await assert.rejects(viva.createBookingPaymentCheckout(checkout), /payment product was not found/);
    assert.deepEqual(creates, []);
    availabilityBookingId = bookingId;
    returnedPhone = '79999999999';
    await assert.rejects(viva.createBookingPaymentCheckout(checkout), /client was not found/);
    assert.deepEqual(creates, []);
    returnedPhone = phone;
    await store.registerHistory(manual, { status: 'UNUSED', evidenceRef: 'synthetic-unused-history' });
    assert.equal((await store.reserve(manual, now)).kind, 'INCLUDED');
    assert.equal(await store.claimBookingDispatch(manual, now), true);
    assert.equal(await store.recordBooking(manual, bookingId), true);
    assert.equal(await store.claimPaymentDispatch(manual, bookingId), true);
    assert.equal(await store.claimPaymentDispatch(manual, bookingId), false);
    await assert.rejects(viva.createBookingPaymentCheckout({ ...checkout, beforeResidencyDispatch: async () => false }),
      error => (error as { getResponse(): { code: string } }).getResponse().code === 'RESIDENCY_7291_CHECKOUT_DISABLED');
    assert.deepEqual(creates, []);
    const created = await viva.createBookingPaymentCheckout(checkout);
    assert.equal(created.transactionId, transactionId);
    assert.equal(created.paid, undefined);
    assert.equal(created.toPayMinor, undefined);
    assert.equal(created.paymentUrl, undefined);
    assert.equal(creates.length, 1);
    assert.deepEqual((creates[0] as { products: unknown }).products,
      [{ id: VIVA_RESIDENT_DAY_SERVICE, count: 1, customAmount: null, type: 'SERVICE',
        discount: 158000, bookingIds: [bookingId] }]);
    assert.equal((creates[0] as { paymentMethod: string }).paymentMethod, 'NO_PAYMENT');
    assert.equal((creates[0] as { clientId: string }).clientId, manual.clientId);
    assert.equal((creates[0] as { deposit: number }).deposit, 0);
    assert.equal(await store.recordPayment(manual, bookingId, transactionId), true);
    assert.equal((await store.reserve(later(manual), now)).kind, 'ENTRY_PENDING');
    assert.equal(await store.claimPaymentDispatch(manual, bookingId), false);
    const actual = await viva.readTournamentCopayTransaction(transactionId);
    const confirmed = readResidency7291ZeroEvidence({ ...proof, transaction: actual });
    assert.ok(confirmed);
    assert.equal(await store.consume(manual, bookingId, transactionId, confirmed), true);
    assert.deepEqual(await store.reserve(later(manual), now), { kind: 'HALF_PRICE', amountMinor: 79000 });
    assert.equal(creates.length, 1);
  } finally {
    globalThis.fetch = originalFetch;
    delete process.env.VIVA_ADMIN_API_BASE_URL;
    delete process.env.VIVA_ADMIN_API_TOKEN;
    await db.dropDatabase();
    await mongo.close();
  }
});
