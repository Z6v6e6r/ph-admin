import 'reflect-metadata';
import * as assert from 'node:assert/strict';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { CreatePolicyVersionDto } from '../src/subscriptions/dto/create-policy-version.dto';
import { buildRaBoostAddOnContext } from '../src/subscriptions/ra-boost/ra-boost-addon-context';
import {
  RA_BOOST_ADDON_CAPABILITY_MANIFEST,
  RA_BOOST_ADDON_COMPATIBILITY,
  RA_BOOST_AMOUNT_MINOR,
  RA_BOOST_PRODUCT_ID,
  RA_BOOST_VALIDITY_DAYS,
  RA_BOOST_VISITS,
  RA_BOOST_ACTIVATION_DAYS,
  RaBoostBindingError,
  assertRaBoostCombinedOffer,
  assertRaBoostProviderProduct,
  buildRaBoostAddOnPolicyCandidate,
  raBoostAddOnPolicyBlockers
} from '../src/subscriptions/ra-boost/ra-boost-addon-binding';
import {
  RB05_DECISION,
  evaluateRaBoostRepeatPurchase,
  assertRaBoostPurchaseFacts
} from '../src/subscriptions/ra-boost/ra-boost-repeat-purchase';
import {
  RA_BOOST_RETURN_CONTRACT,
  assertRaBoostPurchaseIntent,
  resolveRaBoostActivityReturn,
  resolveRaBoostLifecycle,
  resolveRaBoostPurchaseReplay,
  type RaBoostPurchaseIntent,
  type RaBoostInstanceState
} from '../src/subscriptions/ra-boost/ra-boost-sequential-purchase';
import type { RaBoostRightState } from '../src/subscriptions/ra-boost/ra-boost-repeat-purchase';

const fail = (message: string): never => {
  throw new Error(message);
};

const product = (overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
  id: RA_BOOST_PRODUCT_ID,
  cost: 880000,
  discountPrice: 880000,
  validityDays: 7,
  validityMonths: null,
  visits: 7,
  activationDays: 1,
  freezingDays: 0,
  type: 'GROUP',
  variant: 'BY_VISITS',
  appliesTo: 'BOOKING',
  hasStudioLimitation: false,
  availableStudios: [],
  hasDirectionLimitation: true,
  availableDirections: [2617, 2680, 2744, 3070, 3284, 3685, 3686, 3687, 3935, 4588, 4790, 5278,
    5280, 5549, 5550, 5551, 6181, 6306, 6326, 6859, 6977, 7291].map(id => ({ id })),
  hasTypeLimitation: true,
  availableTypes: [605, 839, 847, 1013, 1613, 2349].map(id => ({ id })),
  hasDayLimitation: false,
  hasTimeRangeLimitation: false,
  hasDayTimeLimitation: false,
  onlyInternalSale: false,
  showToUser: true,
  ...overrides
});

const expectBlockers = (overrides: Record<string, unknown>, expected: string, label: string): void => {
  try {
    assertRaBoostProviderProduct(product(overrides));
    fail(`${label}: expected rejection`);
  } catch (error) {
    if (!(error instanceof RaBoostBindingError)) throw error;
    assert.equal(error.code, 'RA_BOOST_PROVIDER_TERMS_MISMATCH', label);
    assert.ok(error.blockers.includes(expected), `${label}: expected ${expected}, got ${error.blockers.join(',')}`);
  }
};

const makeIntent = (overrides: Partial<RaBoostPurchaseIntent> = {}): RaBoostPurchaseIntent => ({
  intentId: 'intent:1',
  purchaseKey: 'purchase:1',
  providerProductId: RA_BOOST_PRODUCT_ID,
  productAmountMinor: RA_BOOST_AMOUNT_MINOR,
  purchasedAt: '2026-12-02T09:00:00.000Z',
  activity: {
    tenantId: 'tenant:padelhub',
    providerClientId: 'viva-client-1',
    exerciseId: 'exercise:42',
    startsAt: '2026-12-04T15:00:00.000Z',
    bookingKind: 'GROUP_TRAINING'
  },
  ...overrides
});

const lifecycleAt = (now: string, state: 'PENDING_ACTIVATION' | 'ACTIVE' | 'EXPIRED' | 'REFUNDED' = 'ACTIVE', visitsConsumed = 0) =>
  resolveRaBoostLifecycle({
    paymentConfirmed: true,
    purchasedAt: '2026-12-02T09:00:00.000Z',
    now,
    instanceState: state,
    visitsTotal: 7,
    visitsConsumed
  });

// 1. Canonical provider binding.
const facts = assertRaBoostProviderProduct(product());
assert.equal(facts.amountMinor, 880000);
assert.equal(facts.validityDays, 7);
assert.equal(facts.visits, 7);
assert.equal(facts.activationDays, 1);
assert.match(facts.termsDigest, /^sha256:[a-f0-9]{64}$/);
assert.equal(RA_BOOST_ADDON_CAPABILITY_MANIFEST.productAmountMinor, RA_BOOST_AMOUNT_MINOR);
assert.equal(RA_BOOST_ADDON_CAPABILITY_MANIFEST.validityDays, RA_BOOST_VALIDITY_DAYS);
assert.equal(RA_BOOST_ADDON_CAPABILITY_MANIFEST.visits, RA_BOOST_VISITS);
assert.equal(RA_BOOST_ADDON_CAPABILITY_MANIFEST.activationDays, RA_BOOST_ACTIVATION_DAYS);
assert.match(RA_BOOST_ADDON_COMPATIBILITY.capabilityDigest, /^sha256:[a-f0-9]{64}$/);

expectBlockers({ cost: 879000 }, 'PROVIDER_AMOUNT_MISMATCH', 'amount');
expectBlockers({ validityDays: 30 }, 'PROVIDER_VALIDITY_MISMATCH', 'validity');
expectBlockers({ visits: 6 }, 'PROVIDER_VISITS_MISMATCH', 'visits');
expectBlockers({ activationDays: 0 }, 'PROVIDER_ACTIVATION_MISMATCH', 'activation');
expectBlockers({ hasStudioLimitation: true }, 'PROVIDER_STUDIO_LIMITATION_FORBIDDEN', 'studio');
expectBlockers({ id: 'aa5f492e-17d1-4f02-be28-16dad1660f85' }, 'PROVIDER_PRODUCT_ID_MISMATCH', 'product');
try {
  assertRaBoostProviderProduct(null);
  fail('missing product payload must be rejected');
} catch (error) {
  if (!(error instanceof RaBoostBindingError)) throw error;
  assert.equal(error.code, 'RA_BOOST_PROVIDER_PRODUCT_INVALID');
}

// 2. Draft policy candidate.
const candidate = buildRaBoostAddOnPolicyCandidate({ effectiveAt: '2026-12-09T00:00:00.000Z' });
assert.equal(candidate.validityDays, 7);
assert.equal(candidate.applyTo, 'NEW_ONLY');
assert.deepEqual(candidate.providerBinding, {
  provider: 'VIVA', externalId: RA_BOOST_PRODUCT_ID, referenceKind: 'PRODUCT_CANDIDATE'
});
assert.equal(candidate.benefitRules.length, 0, 'the add-on grants no money benefit');
assert.deepEqual(candidate.usageUnitsByDuration, { '60': 1, '90': 1, '120': 1 });
assert.deepEqual(raBoostAddOnPolicyBlockers(candidate), []);

void (async () => {
  const errors = await validate(plainToInstance(CreatePolicyVersionDto, candidate), { whitelist: true });
  assert.deepEqual(errors.map(error => error.property), [], 'draft policy must satisfy the CUP DTO');

  const widened: CreatePolicyVersionDto = {
    ...candidate,
    validityDays: 30,
    usageUnitsByDuration: { '60': 2, '90': 2, '120': 2 },
    benefitRules: [{
      ruleId: 'ra-boost:discount', enabled: true, category: 'GROUP_TRAINING',
      actions: ['BOOK_GROUP_TRAINING'], externalEventTypeIds: ['viva:direction:7291:type:839'],
      productTypeIds: [], durationMinutes: [60, 90, 120], stationIds: [], allStations: true,
      kind: 'PERCENT_DISCOUNT', percentage: 50, valueMinor: null, partialPrice: null, priority: 100
    }]
  };
  assert.deepEqual(raBoostAddOnPolicyBlockers(widened).sort(), [
    'MONEY_BENEFIT_FORBIDDEN', 'USAGE_UNITS_PER_BOOKING_MISMATCH', 'VALIDITY_DAYS_MISMATCH'
  ]);

  // 3. One card, base never recharged.
  assertRaBoostCombinedOffer({
    baseKind: 'RESIDENCY', baseRepurchaseCharged: false,
    productChargeMinor: 880000, participationQuoteMinor: 275000
  });
  assert.throws(() => assertRaBoostCombinedOffer({
    baseKind: null, baseRepurchaseCharged: false, productChargeMinor: 880000, participationQuoteMinor: null
  }), /RA_BOOST_BASE_REQUIRED/);
  assert.throws(() => assertRaBoostCombinedOffer({
    baseKind: 'SUBSCRIPTION', baseRepurchaseCharged: true, productChargeMinor: 880000, participationQuoteMinor: null
  }), /RA_BOOST_BASE_REPURCHASE_FORBIDDEN/);
  assert.throws(() => assertRaBoostCombinedOffer({
    baseKind: 'RESIDENCY', baseRepurchaseCharged: false, productChargeMinor: 900000, participationQuoteMinor: null
  }), /RA_BOOST_PRODUCT_CHARGE_MISMATCH/);

  // 4. RB-05 is unresolved and fail-closed.
  assert.equal(RB05_DECISION.state, 'UNRESOLVED');
  assert.equal(RB05_DECISION.recommendedDefault, 'R0_DENY_WHILE_RIGHT_EXISTS');
  assert.equal(RB05_DECISION.effectiveBehaviour, 'UNRESTRICTED_NEW_PURCHASE');
  assert.equal(RB05_DECISION.cupRule, 'ABSENT');

  const right = (state: RaBoostRightState, visitsRemaining = 7) => ({
    rightId: `right:${state}`, state, visitsRemaining, activeTo: '2026-12-10T09:00:00.000Z'
  });

  assert.equal(evaluateRaBoostRepeatPurchase({ rights: [] }).code, 'RB05_ALLOWED_NEW_PURCHASE');
  assert.equal(evaluateRaBoostRepeatPurchase({ rights: [right('ACTIVE')] }).code, 'RB05_BLOCKED_ACTIVE');
  assert.equal(evaluateRaBoostRepeatPurchase({ rights: [right('PENDING_ACTIVATION')] }).code, 'RB05_BLOCKED_PENDING_ACTIVATION');
  assert.equal(evaluateRaBoostRepeatPurchase({ rights: [right('FROZEN')] }).code, 'RB05_BLOCKED_FROZEN');
  assert.equal(evaluateRaBoostRepeatPurchase({ rights: [right('REFUND_PENDING')] }).code, 'RB05_BLOCKED_REFUND_PENDING');
  assert.equal(evaluateRaBoostRepeatPurchase({ rights: [right('EXPIRED', 2)] }).code, 'RB05_BLOCKED_UNUSED_VISITS');
  assert.equal(evaluateRaBoostRepeatPurchase({ rights: [right('EXPIRED', 0)] }).code, 'RB05_ALLOWED_NEW_PURCHASE');
  assert.equal(evaluateRaBoostRepeatPurchase({ rights: [right('REFUNDED')] }).code, 'RB05_ALLOWED_NEW_PURCHASE');
  assert.equal(evaluateRaBoostRepeatPurchase({ rights: [right('CANCELLED')] }).code, 'RB05_ALLOWED_NEW_PURCHASE');
  const unapproved = evaluateRaBoostRepeatPurchase({ rights: [], option: 'R2_ALLOW_STACKING' });
  assert.equal(unapproved.allowed, false);
  assert.equal(unapproved.code, 'RB05_DECISION_NOT_APPROVED');
  assert.deepEqual(evaluateRaBoostRepeatPurchase({ rights: [right('ACTIVE')] }).blockingRights[0].state, 'ACTIVE');

  assertRaBoostPurchaseFacts({
    providerProductId: RA_BOOST_PRODUCT_ID, productAmountMinor: 880000, validityDays: 7, visits: 7
  });
  assert.throws(() => assertRaBoostPurchaseFacts({
    providerProductId: RA_BOOST_PRODUCT_ID, productAmountMinor: 880000, validityDays: 7, visits: 8
  }), /VISITS_MISMATCH/);

  // 5. Lifecycle: purchase -> activation -> active -> expiry.
  const pendingActivation = resolveRaBoostLifecycle({
    paymentConfirmed: true, purchasedAt: '2026-12-02T09:00:00.000Z',
    now: '2026-12-02T12:00:00.000Z', instanceState: 'PENDING_ACTIVATION',
    visitsTotal: 7, visitsConsumed: 0
  });
  assert.equal(pendingActivation.state, 'PENDING_ACTIVATION');
  assert.equal(pendingActivation.activatesAt, '2026-12-03T09:00:00.000Z');
  assert.equal(pendingActivation.expiresAt, '2026-12-10T09:00:00.000Z');
  assert.equal(pendingActivation.visitsRemaining, 7);

  const overdue = resolveRaBoostLifecycle({
    paymentConfirmed: true, purchasedAt: '2026-12-02T09:00:00.000Z',
    now: '2026-12-04T12:00:00.000Z', instanceState: 'PENDING_ACTIVATION',
    visitsTotal: 7, visitsConsumed: 0
  });
  assert.equal(overdue.state, 'PENDING_ACTIVATION_EXPIRED');

  const unpaid = resolveRaBoostLifecycle({
    paymentConfirmed: false, purchasedAt: '2026-12-02T09:00:00.000Z',
    now: '2026-12-02T12:00:00.000Z', instanceState: 'PENDING_ACTIVATION',
    visitsTotal: 7, visitsConsumed: 0
  });
  assert.equal(unpaid.state, 'PAYMENT_PENDING');

  assert.equal(lifecycleAt('2026-12-05T09:00:00.000Z').state, 'ACTIVE');
  assert.equal(lifecycleAt('2026-12-11T09:00:00.000Z').state, 'EXPIRED');
  const refunded = resolveRaBoostLifecycle({
    paymentConfirmed: true, purchasedAt: '2026-12-02T09:00:00.000Z',
    now: '2026-12-05T09:00:00.000Z', instanceState: 'REFUNDED', visitsTotal: 7, visitsConsumed: 1
  });
  assert.equal(refunded.state, 'REFUNDED');
  assert.equal(refunded.blockers[0], 'RA_BOOST_REFUNDED');

  // 6. Return to the original activity.
  const intent = makeIntent();
  assertRaBoostPurchaseIntent(intent);
  const request = {
    tenantId: 'tenant:padelhub', providerClientId: 'viva-client-1',
    exerciseId: 'exercise:42', startsAt: '2026-12-04T15:00:00.000Z', bookingKind: 'GROUP_TRAINING' as const
  };
  const waiting = resolveRaBoostActivityReturn({ intent, lifecycle: pendingActivation, request });
  assert.equal(waiting.allowed, false);
  assert.equal(waiting.code, 'RA_BOOST_ACTIVATION_PENDING');
  assert.equal(waiting.usageUnits, 0);

  const active = lifecycleAt('2026-12-05T09:00:00.000Z');
  const returned = resolveRaBoostActivityReturn({ intent, lifecycle: active, request });
  assert.equal(returned.allowed, true);
  assert.equal(returned.code, 'RA_BOOST_RETURN_ALLOWED');
  assert.equal(returned.productChargeMinor, 0);
  assert.equal(returned.participationPricing, 'SEPARATE_BEST_PRICE');
  assert.equal(returned.usageUnits, 1);
  assert.equal(returned.requiresSecondPayment, false);
  assert.equal(returned.createsSecondVisit, false);
  assert.equal(RA_BOOST_RETURN_CONTRACT.productChargeOnReturnMinor, 0);

  const foreign = resolveRaBoostActivityReturn({
    intent, lifecycle: active, request: { ...request, providerClientId: 'viva-client-2' }
  });
  assert.equal(foreign.code, 'RA_BOOST_FOREIGN_OWNER');
  const otherTenant = resolveRaBoostActivityReturn({
    intent, lifecycle: active, request: { ...request, tenantId: 'tenant:other' }
  });
  assert.equal(otherTenant.code, 'RA_BOOST_FOREIGN_OWNER');
  const wrongActivity = resolveRaBoostActivityReturn({
    intent, lifecycle: active, request: { ...request, startsAt: '2026-12-04T17:00:00.000Z' }
  });
  assert.equal(wrongActivity.code, 'RA_BOOST_ACTIVITY_MISMATCH');
  const exhausted = resolveRaBoostActivityReturn({
    intent, lifecycle: lifecycleAt('2026-12-05T09:00:00.000Z', 'ACTIVE', 7), request
  });
  assert.equal(exhausted.code, 'RA_BOOST_VISITS_EXHAUSTED');
  const replay = resolveRaBoostActivityReturn({
    intent, lifecycle: active, request,
    returns: [{
      purchaseKey: 'purchase:1', returnKey: 'return:1', exerciseId: 'exercise:42',
      startsAt: '2026-12-04T15:00:00.000Z', bookingKind: 'GROUP_TRAINING', recordedAt: '2026-12-05T09:05:00.000Z'
    }]
  });
  assert.equal(replay.allowed, true);
  assert.equal(replay.code, 'RA_BOOST_RETURN_REPLAYED');
  assert.equal(replay.usageUnits, 0);
  assert.equal(replay.replayed, true);
  const refundedReturn = resolveRaBoostActivityReturn({ intent, lifecycle: refunded, request });
  assert.equal(refundedReturn.code, 'RA_BOOST_NOT_ACTIVE');

  // 7. A lost acknowledgement never becomes a second charge.
  assert.deepEqual(resolveRaBoostPurchaseReplay({ purchaseKey: 'purchase:1', existing: [] }), {
    replayed: false, intentId: 'purchase:1', purchaseKey: 'purchase:1'
  });
  assert.deepEqual(resolveRaBoostPurchaseReplay({
    purchaseKey: 'purchase:1', existing: [{ purchaseKey: 'purchase:1', intentId: 'intent:1' }]
  }), { replayed: true, intentId: 'intent:1', purchaseKey: 'purchase:1' });

  // 8. One read-only context projection for LK1 / Node-RED.
  const ctxPending = buildRaBoostAddOnContext({
    now: '2026-12-02T12:00:00.000Z',
    paymentConfirmed: true,
    instance: {
      providerProductId: RA_BOOST_PRODUCT_ID, state: 'PENDING_ACTIVATION',
      purchasedAt: '2026-12-02T09:00:00.000Z', activeFrom: '2026-12-02T09:00:00.000Z',
      activeTo: null, visitsTotal: 7, visitsConsumed: 0
    },
    existingRights: [], intent, request
  });
  assert.equal(ctxPending.contextKind, 'RA_BOOST_ADD_ON_CONTEXT');
  assert.equal(ctxPending.lifecycle.state, 'PENDING_ACTIVATION');
  assert.equal(ctxPending.activityReturn?.code, 'RA_BOOST_ACTIVATION_PENDING');
  assert.equal(ctxPending.terms.amountMinor, 880000);
  assert.equal(ctxPending.terms.visits, 7);
  assert.equal(ctxPending.terms.validityDays, 7);

  const ctxActive = buildRaBoostAddOnContext({
    now: '2026-12-05T09:00:00.000Z',
    paymentConfirmed: true,
    instance: {
      providerProductId: RA_BOOST_PRODUCT_ID, state: 'ACTIVE',
      purchasedAt: '2026-12-02T09:00:00.000Z', activeFrom: '2026-12-02T09:00:00.000Z',
      activeTo: '2026-12-10T09:00:00.000Z', visitsTotal: 7, visitsConsumed: 1
    },
    existingRights: [right('ACTIVE', 6)], intent, request
  });
  assert.equal(ctxActive.lifecycle.state, 'ACTIVE');
  assert.equal(ctxActive.lifecycle.visitsRemaining, 6);
  assert.equal(ctxActive.activityReturn?.code, 'RA_BOOST_RETURN_ALLOWED');
  assert.equal(ctxActive.repeatPurchase.allowed, false);
  assert.equal(ctxActive.repeatPurchase.code, 'RB05_BLOCKED_ACTIVE');

  console.log('RA Boost add-on — 54 checks passed');
})().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
