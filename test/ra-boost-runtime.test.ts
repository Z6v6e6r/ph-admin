import * as assert from 'node:assert/strict';
import { test } from 'node:test';
import { RA_BOOST_AMOUNT_MINOR, RA_BOOST_PRODUCT_ID } from '../src/subscriptions/ra-boost';
import {
  raBoostBindingKey, RaBoostRuntimeBinding, RaBoostRuntimeService,
} from '../src/subscriptions/ra-boost-runtime.service';
import { SubscriptionRuntimeContextService } from '../src/subscriptions/subscription-runtime-context.service';
import { SubscriptionsRepository } from '../src/subscriptions/subscriptions.repository';

const actor = { tenantId: 'tenant-test', providerClientId: 'buyer-test', clientRefHash: 'buyer-hash-test' };
const purchaseKey = 'purchase-test';
const paidAt = '2026-12-02T09:00:00.000Z';
const observedAt = '2026-12-02T09:04:55.000Z';
const now = '2026-12-02T09:05:00.000Z';
const pending = { state: 'RECONCILE', checkoutAdmission: 'STOP', usageAdmission: 'STOP' };

const activity = {
  tenantId: actor.tenantId, providerClientId: actor.providerClientId,
  exerciseId: 'exercise-test', startsAt: '2026-12-03T11:00:00.000Z', bookingKind: 'GAME' as const
};
const fixture = (): RaBoostRuntimeBinding => ({
  _id: raBoostBindingKey(actor.tenantId, actor.clientRefHash, purchaseKey),
  tenantId: actor.tenantId, clientRefHash: actor.clientRefHash, purchaseKey,
  intent: {
    intentId: 'intent-test', purchaseKey, purchasedAt: paidAt, activity,
    providerProductId: RA_BOOST_PRODUCT_ID, productAmountMinor: RA_BOOST_AMOUNT_MINOR
  },
  payment: {
    status: 'PAID', transactionId: 'transaction-test', providerClientId: actor.providerClientId,
    productId: RA_BOOST_PRODUCT_ID, amountMinor: RA_BOOST_AMOUNT_MINOR, currency: 'RUB', paidAt
  },
  instance: {
    instanceId: 'issued-test', transactionId: 'transaction-test', providerProductId: RA_BOOST_PRODUCT_ID,
    providerClientId: actor.providerClientId, observedAt, purchasedAt: paidAt, state: 'ACTIVE',
    activeFrom: paidAt, activeTo: '2026-12-09T09:00:00.000Z',
    anchorProvenance: 'PROVIDER_INSTANCE_READBACK', anchorEvidenceRef: 'sha256:' + 'a'.repeat(64),
    visitsTotal: 7, visitsConsumed: 0
  },
  receipt: null
});

function service(row: RaBoostRuntimeBinding | null, wallClock = now) {
  const identity = {
    authorizeRaBoostContext: async (authorization: string, token: string) => {
      assert.equal(authorization, 'Bearer fixture');
      assert.equal(token, 'internal fixture');
      return actor;
    }
  } as unknown as SubscriptionRuntimeContextService;
  const repo = {
    readRaBoostRuntimeBinding: async (...key: string[]) => {
      assert.deepEqual(key, [raBoostBindingKey(actor.tenantId, actor.clientRefHash, purchaseKey),
        actor.tenantId, actor.clientRefHash]);
      return row;
    }
  } as unknown as SubscriptionsRepository;
  class ClockedService extends RaBoostRuntimeService {
    protected now() { return Date.parse(wallClock); }
  }
  return new ClockedService(identity, repo).read('Bearer fixture', 'internal fixture', purchaseKey);
}

test('RA Boost defaults off before auth, repository or provider I/O', async () => {
  const previous = process.env.SUBSCRIPTIONS_RA_BOOST_ADDON_CONTEXT_ENABLED;
  delete process.env.SUBSCRIPTIONS_RA_BOOST_ADDON_CONTEXT_ENABLED;
  try {
    const runtime = new SubscriptionRuntimeContextService(undefined!, undefined!);
    const service = new RaBoostRuntimeService(runtime, undefined!);
    await assert.rejects(() => service.read(undefined, undefined, purchaseKey), (error: any) =>
      error.getResponse().code === 'RA_BOOST_ADDON_CONTEXT_DISABLED');
  } finally {
    if (previous !== undefined) process.env.SUBSCRIPTIONS_RA_BOOST_ADDON_CONTEXT_ENABLED = previous;
  }
});

test('missing, foreign, stale or mismatched evidence stays at reconcile', async () => {
  assert.deepEqual(await service(null), pending);
  const invalidate: Array<(row: RaBoostRuntimeBinding) => void> = [
    row => { row.clientRefHash = 'different-buyer'; },
    row => { row.payment = null; },
    row => { row.instance!.transactionId = 'different-transaction'; },
    row => { row.payment!.amountMinor -= 1; },
    row => { row.instance!.observedAt = paidAt; },
    row => { row.instance!.visitsConsumed = -1; },
    row => { row.instance!.state = 'UNKNOWN' as never; },
  ];
  for (const change of invalidate) {
    const row = fixture();
    change(row);
    assert.deepEqual(await service(row), pending);
  }
});

test('known evidence stays read-only and an exact saved receipt is returned after reload', async () => {
  const row = fixture();
  Object.assign(row.intent.activity, { rawProviderData: 'must-stay-in-database' });
  const first = await service(row);
  assert.equal(first.state, 'OBSERVED');
  if (first.state !== 'OBSERVED') return;
  assert.equal(first.checkoutAdmission, 'STOP');
  assert.equal(first.usageAdmission, 'STOP');
  assert.equal(first.context.lifecycle.state, 'ACTIVE');
  assert.equal('repeatPurchase' in first.context, false);
  assert.deepEqual(first.context.activityReturn?.activity, {
    tenantId: actor.tenantId, providerClientId: actor.providerClientId,
    exerciseId: activity.exerciseId, startsAt: activity.startsAt, bookingKind: activity.bookingKind
  });
  assert.equal(first.receipt, null);
  row.receipt = {
    ...activity, purchaseKey, operationId: first.operationId, returnKey: 'return-test',
    recordedAt: observedAt, bookingId: 'booking-test', paymentRef: 'payment-test',
    transactionId: 'participation-transaction-test'
  };
  const again = await service(structuredClone(row), '2026-12-10T09:05:00.000Z');
  assert.equal(again.state, 'REPLAYED');
  if (again.state !== 'REPLAYED') return;
  assert.equal(again.operationId, first.operationId);
  assert.equal(again.usageAdmission, 'STOP');
  assert.equal('context' in again, false);
  assert.deepEqual(again.receipt, {
    bookingId: 'booking-test', paymentRef: 'payment-test', transactionId: 'participation-transaction-test'
  });
  row.receipt!.exerciseId = 'different-exercise';
  assert.deepEqual(await service(row), pending);
});
