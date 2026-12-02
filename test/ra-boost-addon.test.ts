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
  type RaBoostLifecycleInput,
  type RaBoostPurchaseIntent,
  type RaBoostReturnRecord,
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

const PURCHASED_AT = '2026-12-02T09:00:00.000Z';
const ACTIVE_FROM = '2026-12-03T09:00:00.000Z';
const ACTIVE_TO = '2026-12-10T09:00:00.000Z';
const ANCHOR_EVIDENCE = 'viva:instance:ra-boost:1';

const makeIntent = (overrides: Partial<RaBoostPurchaseIntent> = {}): RaBoostPurchaseIntent => ({
  intentId: 'intent:1',
  purchaseKey: 'purchase:1',
  providerProductId: RA_BOOST_PRODUCT_ID,
  productAmountMinor: RA_BOOST_AMOUNT_MINOR,
  purchasedAt: PURCHASED_AT,
  activity: {
    tenantId: 'tenant:padelhub',
    providerClientId: 'viva-client-1',
    exerciseId: 'exercise:42',
    startsAt: '2026-12-04T15:00:00.000Z',
    bookingKind: 'GROUP_TRAINING'
  },
  ...overrides
});

const lifecycle = (
  now: string,
  overrides: Partial<RaBoostLifecycleInput> = {}
) => resolveRaBoostLifecycle({
  paymentConfirmed: true,
  purchasedAt: PURCHASED_AT,
  now,
  instanceState: 'ACTIVE',
  visitsTotal: 7,
  visitsConsumed: 0,
  activeFrom: ACTIVE_FROM,
  activeTo: ACTIVE_TO,
  anchorProvenance: 'PROVIDER_INSTANCE_READBACK',
  anchorEvidenceRef: ANCHOR_EVIDENCE,
  ...overrides
});

const request = {
  tenantId: 'tenant:padelhub',
  providerClientId: 'viva-client-1',
  exerciseId: 'exercise:42',
  startsAt: '2026-12-04T15:00:00.000Z',
  bookingKind: 'GROUP_TRAINING' as const,
  operationId: 'return-op:1'
};

const returnRecord = (overrides: Partial<RaBoostReturnRecord> = {}): RaBoostReturnRecord => ({
  purchaseKey: 'purchase:1',
  returnKey: 'return:1',
  tenantId: 'tenant:padelhub',
  providerClientId: 'viva-client-1',
  exerciseId: 'exercise:42',
  startsAt: '2026-12-04T15:00:00.000Z',
  bookingKind: 'GROUP_TRAINING',
  operationId: 'return-op:1',
  recordedAt: '2026-12-05T09:05:00.000Z',
  ...overrides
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

  // 4. RB-05 v1 is approved: no stacking, repeat only after confirmed expiry.
  assert.equal(RB05_DECISION.state, 'APPROVED');
  assert.equal(RB05_DECISION.ruleVersion, 'v1');
  assert.equal(RB05_DECISION.executableOption, 'RB05_V1_DEFINED');
  assert.equal(RB05_DECISION.effectiveBehaviour, 'UNRESTRICTED_NEW_PURCHASE');
  assert.equal(RB05_DECISION.cupRule, 'ABSENT');

  const RB05_NOW = '2026-12-02T12:00:00.000Z';
  const right = (state: RaBoostRightState, visitsRemaining = 7) => ({
    rightId: `right:${state}`, state, visitsRemaining, activeTo: '2026-12-10T09:00:00.000Z'
  });
  const expiredRight = (visitsRemaining = 0) => ({
    rightId: 'right:EXPIRED', state: 'EXPIRED' as const,
    visitsRemaining, activeTo: '2026-12-01T09:00:00.000Z'
  });

  assert.equal(evaluateRaBoostRepeatPurchase({ rights: [], now: RB05_NOW }).code, 'RB05_ALLOWED_NEW_PURCHASE');
  assert.equal(evaluateRaBoostRepeatPurchase({ rights: [right('ACTIVE')], now: RB05_NOW }).code, 'RB05_BLOCKED_ACTIVE');
  assert.equal(evaluateRaBoostRepeatPurchase({ rights: [right('PENDING_ACTIVATION')], now: RB05_NOW }).code, 'RB05_BLOCKED_PENDING_ACTIVATION');
  assert.equal(evaluateRaBoostRepeatPurchase({ rights: [right('FROZEN')], now: RB05_NOW }).code, 'RB05_BLOCKED_FROZEN');
  assert.equal(evaluateRaBoostRepeatPurchase({ rights: [right('REFUND_PENDING')], now: RB05_NOW }).code, 'RB05_BLOCKED_REFUND_PENDING');
  assert.equal(evaluateRaBoostRepeatPurchase({ rights: [expiredRight(2)], now: RB05_NOW }).code, 'RB05_ALLOWED_REPEAT_AFTER_EXPIRY');
  assert.equal(evaluateRaBoostRepeatPurchase({ rights: [expiredRight(0)], now: RB05_NOW }).code, 'RB05_ALLOWED_REPEAT_AFTER_EXPIRY');
  assert.equal(evaluateRaBoostRepeatPurchase({ rights: [right('REFUNDED')], now: RB05_NOW }).code, 'RB05_BLOCKED_RELEASED_RIGHT');
  assert.equal(evaluateRaBoostRepeatPurchase({ rights: [right('CANCELLED')], now: RB05_NOW }).code, 'RB05_BLOCKED_RELEASED_RIGHT');
  const unapproved = evaluateRaBoostRepeatPurchase({ rights: [], now: RB05_NOW, option: 'R2_ALLOW_STACKING' });
  assert.equal(unapproved.allowed, false);
  assert.equal(unapproved.code, 'RB05_DECISION_NOT_APPROVED');
  assert.deepEqual(evaluateRaBoostRepeatPurchase({ rights: [right('ACTIVE')], now: RB05_NOW }).blockingRights[0].state, 'ACTIVE');

  assertRaBoostPurchaseFacts({
    providerProductId: RA_BOOST_PRODUCT_ID, productAmountMinor: 880000, validityDays: 7, visits: 7
  });
  assert.throws(() => assertRaBoostPurchaseFacts({
    providerProductId: RA_BOOST_PRODUCT_ID, productAmountMinor: 880000, validityDays: 7, visits: 8
  }), /VISITS_MISMATCH/);

  // 5. Lifecycle uses confirmed anchors only.
  const pending = lifecycle('2026-12-02T12:00:00.000Z', {
    instanceState: 'PENDING_ACTIVATION',
    activeFrom: null, activeTo: null,
    anchorProvenance: null, anchorEvidenceRef: null
  });
  assert.equal(pending.state, 'PENDING_ACTIVATION');
  assert.equal(pending.activatesAt, null);
  assert.equal(pending.expiresAt, null);
  assert.equal(pending.activationDeadline, null, 'no synthetic activation deadline');
  assert.equal(pending.visitsTotal, 7);
  assert.equal(pending.visitsRemaining, 7);

  // Two days later the pending state is still pending: no invented 24h expiry.
  const overdue = lifecycle('2026-12-04T12:00:00.000Z', {
    instanceState: 'PENDING_ACTIVATION',
    activeFrom: null, activeTo: null,
    anchorProvenance: null, anchorEvidenceRef: null
  });
  assert.equal(overdue.state, 'PENDING_ACTIVATION');
  assert.equal(overdue.expiresAt, null);

  const unpaid = lifecycle('2026-12-02T12:00:00.000Z', {
    paymentConfirmed: false, instanceState: 'PENDING_ACTIVATION',
    activeFrom: null, activeTo: null, anchorProvenance: null, anchorEvidenceRef: null
  });
  assert.equal(unpaid.state, 'PAYMENT_PENDING');

  const active = lifecycle('2026-12-05T09:00:00.000Z');
  assert.equal(active.state, 'ACTIVE');
  assert.equal(active.activatesAt, ACTIVE_FROM);
  assert.equal(active.expiresAt, ACTIVE_TO);
  assert.equal(active.activationDeadline, null);

  // Boundary: the right is gone exactly at activeTo, still present 1 ms before.
  assert.equal(lifecycle('2026-12-10T08:59:59.999Z').state, 'ACTIVE');
  assert.equal(lifecycle(ACTIVE_TO).state, 'EXPIRED');
  assert.equal(lifecycle('2026-12-11T09:00:00.000Z').state, 'EXPIRED');

  // A provider ACTIVE state with a future anchor is refused as pending, not allowed.
  const early = lifecycle('2026-12-02T12:00:00.000Z');
  assert.equal(early.state, 'PENDING_ACTIVATION');
  assert.equal(early.blockers[0], 'RA_BOOST_ACTIVATION_PENDING');

  // Missing, untrusted, incomplete and inconsistent anchors fail closed.
  assert.throws(() => lifecycle('2026-12-05T09:00:00.000Z', {
    activeFrom: null, activeTo: null, anchorProvenance: null, anchorEvidenceRef: null
  }), /RA_BOOST_ACTIVE_ANCHORS_REQUIRED/);
  assert.throws(() => lifecycle('2026-12-05T09:00:00.000Z', { anchorProvenance: null }), /RA_BOOST_ANCHORS_UNTRUSTED/);
  assert.throws(() => lifecycle('2026-12-05T09:00:00.000Z', { activeTo: null }), /RA_BOOST_ANCHORS_INCOMPLETE/);
  assert.throws(() => lifecycle('2026-12-05T09:00:00.000Z', {
    activeFrom: ACTIVE_FROM, activeTo: ACTIVE_FROM
  }), /RA_BOOST_ANCHORS_INVALID/);
  assert.throws(() => lifecycle('2026-12-05T09:00:00.000Z', {
    activeFrom: ACTIVE_FROM, activeTo: '2026-12-11T09:00:00.000Z'
  }), /RA_BOOST_ANCHORS_VALIDITY_MISMATCH/);
  assert.throws(() => lifecycle('2026-12-05T09:00:00.000Z', {
    activeFrom: '2026-12-02T08:59:59.999Z', activeTo: '2026-12-09T08:59:59.999Z'
  }), /RA_BOOST_ANCHORS_BEFORE_PURCHASE/);

  // An inclusive provider end (start + 7d - 1 ms) is the only other accepted shape.
  const inclusive = lifecycle('2026-12-05T09:00:00.000Z', {
    activeTo: '2026-12-10T08:59:59.999Z'
  });
  assert.equal(inclusive.state, 'ACTIVE');
  assert.equal(inclusive.expiresAt, '2026-12-10T08:59:59.999Z');

  // Pending must not carry anchors, and pending anchors are refused.
  assert.throws(() => lifecycle('2026-12-02T12:00:00.000Z', {
    instanceState: 'PENDING_ACTIVATION'
  }), /RA_BOOST_ANCHORS_UNEXPECTED_FOR_PENDING/);

  const refunded = lifecycle('2026-12-05T09:00:00.000Z', {
    instanceState: 'REFUNDED', visitsConsumed: 1
  });
  assert.equal(refunded.state, 'REFUNDED');
  assert.equal(refunded.blockers[0], 'RA_BOOST_REFUNDED');

  // 6. Return to the original activity.
  const intent = makeIntent();
  assertRaBoostPurchaseIntent(intent);
  const waiting = resolveRaBoostActivityReturn({ intent, lifecycle: pending, request });
  assert.equal(waiting.allowed, false);
  assert.equal(waiting.code, 'RA_BOOST_ACTIVATION_PENDING');
  assert.equal(waiting.usageUnits, 0);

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
    intent, lifecycle: lifecycle('2026-12-05T09:00:00.000Z', { visitsConsumed: 7 }), request
  });
  assert.equal(exhausted.code, 'RA_BOOST_VISITS_EXHAUSTED');

  const replay = resolveRaBoostActivityReturn({
    intent, lifecycle: active, request, returns: [returnRecord()]
  });
  assert.equal(replay.allowed, true);
  assert.equal(replay.code, 'RA_BOOST_RETURN_REPLAYED');
  assert.equal(replay.usageUnits, 0);
  assert.equal(replay.replayed, true);

  // Exact readback of the successful operation stays usage 0 after expiry.
  const replayAfterExpiry = resolveRaBoostActivityReturn({
    intent, lifecycle: lifecycle('2026-12-20T09:00:00.000Z'), request, returns: [returnRecord()]
  });
  assert.equal(replayAfterExpiry.allowed, true);
  assert.equal(replayAfterExpiry.code, 'RA_BOOST_RETURN_REPLAYED');
  assert.equal(replayAfterExpiry.usageUnits, 0);

  const newOperationAfterExpiry = resolveRaBoostActivityReturn({
    intent, lifecycle: lifecycle('2026-12-20T09:00:00.000Z'),
    request: { ...request, operationId: 'return-op:2' }, returns: [returnRecord()]
  });
  assert.equal(newOperationAfterExpiry.allowed, false);
  assert.equal(newOperationAfterExpiry.code, 'RA_BOOST_NOT_ACTIVE');

  // A conflicting stored row is refused before the replay shortcut (F3).
  const conflicting = resolveRaBoostActivityReturn({
    intent, lifecycle: active, request,
    returns: [returnRecord({ exerciseId: 'exercise:99' })]
  });
  assert.equal(conflicting.allowed, false);
  assert.equal(conflicting.code, 'RA_BOOST_RETURN_RECORD_CONFLICT');
  assert.equal(conflicting.usageUnits, 0);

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
      purchasedAt: PURCHASED_AT, activeFrom: null, activeTo: null,
      anchorProvenance: null, anchorEvidenceRef: null,
      visitsTotal: 7, visitsConsumed: 0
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
      purchasedAt: PURCHASED_AT, activeFrom: ACTIVE_FROM, activeTo: ACTIVE_TO,
      anchorProvenance: 'PROVIDER_INSTANCE_READBACK', anchorEvidenceRef: ANCHOR_EVIDENCE,
      visitsTotal: 7, visitsConsumed: 1
    },
    existingRights: [right('ACTIVE', 6)], intent, request
  });
  assert.equal(ctxActive.lifecycle.state, 'ACTIVE');
  assert.equal(ctxActive.lifecycle.visitsRemaining, 6);
  assert.equal(ctxActive.activityReturn?.code, 'RA_BOOST_RETURN_ALLOWED');
  assert.equal(ctxActive.repeatPurchase.allowed, false);
  assert.equal(ctxActive.repeatPurchase.code, 'RB05_BLOCKED_ACTIVE');

  console.log('RA Boost add-on — canonical binding, lifecycle, return and context checks passed');
})().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
