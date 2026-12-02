import * as assert from 'node:assert/strict';
import {
  RA_BOOST_AMOUNT_MINOR,
  RA_BOOST_PRODUCT_ID
} from '../src/subscriptions/ra-boost/ra-boost-addon-binding';
import { buildRaBoostAddOnContext } from '../src/subscriptions/ra-boost/ra-boost-addon-context';
import { RB05_DECISION, evaluateRaBoostRepeatPurchase } from '../src/subscriptions/ra-boost/ra-boost-repeat-purchase';
import {
  resolveRaBoostActivityReturn,
  resolveRaBoostLifecycle,
  type RaBoostLifecycleInput,
  type RaBoostPurchaseIntent,
  type RaBoostReturnRecord
} from '../src/subscriptions/ra-boost/ra-boost-sequential-purchase';

/**
 * Targeted regressions for Hermes F1–F3 on PR #186.
 *
 * F1 — only confirmed provider/instance activeFrom/activeTo with provenance are
 *      trusted; missing/untrusted/inconsistent/future anchors fail closed and no
 *      purchase+1d+7d interval is synthesized.
 * F2 — canonical 7 visits, safe-integer consumed in [0,7], unknown/NaN/out of
 *      range rejected without an artificial remainder.
 * F3 — immutable original activity and operation identity are checked before the
 *      replay shortcut; a conflicting stored row is refused; an exact successful
 *      read-back stays usage 0 even after expiry.
 *
 * This is a named, fail-propagating suite. It is registered in
 * .github/workflows/ra-boost-addon.yml.
 */

let checks = 0;
const check = (label: string, run: () => void): void => {
  run();
  checks += 1;
  console.log(`PASS ${label}`);
};
const throws = (label: string, code: RegExp, run: () => unknown): void => check(label, () => {
  assert.throws(run, code);
});

const PURCHASED_AT = '2026-12-02T09:00:00.000Z';
const ACTIVE_FROM = '2026-12-03T09:00:00.000Z';
const ACTIVE_TO = '2026-12-10T09:00:00.000Z';
const EVIDENCE = 'viva:instance:ra-boost:1';

const lifecycle = (now: string, overrides: Partial<RaBoostLifecycleInput> = {}) =>
  resolveRaBoostLifecycle({
    paymentConfirmed: true,
    purchasedAt: PURCHASED_AT,
    now,
    instanceState: 'ACTIVE',
    visitsTotal: 7,
    visitsConsumed: 0,
    activeFrom: ACTIVE_FROM,
    activeTo: ACTIVE_TO,
    anchorProvenance: 'PROVIDER_INSTANCE_READBACK',
    anchorEvidenceRef: EVIDENCE,
    ...overrides
  });

const intent: RaBoostPurchaseIntent = {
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
  }
};

const request = {
  tenantId: 'tenant:padelhub',
  providerClientId: 'viva-client-1',
  exerciseId: 'exercise:42',
  startsAt: '2026-12-04T15:00:00.000Z',
  bookingKind: 'GROUP_TRAINING' as const,
  operationId: 'return-op:1'
};

const record = (overrides: Partial<RaBoostReturnRecord> = {}): RaBoostReturnRecord => ({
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

// ---------------------------------------------------------------- F1 anchors

throws('F1 active without anchors is refused',
  /RA_BOOST_ACTIVE_ANCHORS_REQUIRED/,
  () => lifecycle('2026-12-05T09:00:00.000Z', {
    activeFrom: null, activeTo: null, anchorProvenance: null, anchorEvidenceRef: null
  }));

throws('F1 half-present anchors are refused',
  /RA_BOOST_ANCHORS_INCOMPLETE/,
  () => lifecycle('2026-12-05T09:00:00.000Z', { activeTo: null }));

throws('F1 untrusted anchor provenance is refused',
  /RA_BOOST_ANCHORS_UNTRUSTED/,
  () => lifecycle('2026-12-05T09:00:00.000Z', { anchorProvenance: null }));

throws('F1 anchors without read-back evidence are refused',
  /RA_BOOST_ANCHORS_EVIDENCE_MISSING/,
  () => lifecycle('2026-12-05T09:00:00.000Z', { anchorEvidenceRef: '   ' }));

check('F1 future activeFrom on ACTIVE is pending and not allowed', () => {
  const state = lifecycle('2026-12-02T12:00:00.000Z');
  assert.equal(state.state, 'PENDING_ACTIVATION');
  const verdict = resolveRaBoostActivityReturn({ intent, lifecycle: state, request });
  assert.equal(verdict.allowed, false);
  assert.equal(verdict.code, 'RA_BOOST_ACTIVATION_PENDING');
  assert.equal(verdict.usageUnits, 0);
});

check('F1 boundary expiry: activeTo itself is already expired', () => {
  const state = lifecycle(ACTIVE_TO);
  assert.equal(state.state, 'EXPIRED');
  const verdict = resolveRaBoostActivityReturn({ intent, lifecycle: state, request });
  assert.equal(verdict.allowed, false);
  assert.equal(verdict.usageUnits, 0);
});

check('F1 boundary expiry: 1 ms before activeTo is still ACTIVE', () => {
  const state = lifecycle('2026-12-10T08:59:59.999Z');
  assert.equal(state.state, 'ACTIVE');
  assert.equal(resolveRaBoostActivityReturn({ intent, lifecycle: state, request }).allowed, true);
});

throws('F1 shifted validity (+1 ms) is refused, not widened',
  /RA_BOOST_ANCHORS_VALIDITY_MISMATCH/,
  () => lifecycle('2026-12-05T09:00:00.000Z', { activeTo: '2026-12-10T09:00:00.001Z' }));

throws('F1 shorter validity is refused',
  /RA_BOOST_ANCHORS_VALIDITY_MISMATCH/,
  () => lifecycle('2026-12-05T09:00:00.000Z', { activeTo: '2026-12-09T09:00:00.000Z' }));

throws('F1 inverted anchors are refused',
  /RA_BOOST_ANCHORS_INVALID/,
  () => lifecycle('2026-12-05T09:00:00.000Z', { activeTo: ACTIVE_FROM }));

throws('F1 an anchor before purchase is refused',
  /RA_BOOST_ANCHORS_BEFORE_PURCHASE/,
  () => lifecycle('2026-12-05T09:00:00.000Z', {
    activeFrom: '2026-12-02T08:59:59.999Z', activeTo: '2026-12-09T08:59:59.999Z'
  }));

throws('F1 pending with anchors is inconsistent',
  /RA_BOOST_ANCHORS_UNEXPECTED_FOR_PENDING/,
  () => lifecycle('2026-12-02T12:00:00.000Z', { instanceState: 'PENDING_ACTIVATION' }));

check('F1 pending has no invented activation deadline even after two days', () => {
  const pending = lifecycle('2026-12-04T12:00:00.000Z', {
    instanceState: 'PENDING_ACTIVATION',
    activeFrom: null, activeTo: null, anchorProvenance: null, anchorEvidenceRef: null
  });
  assert.equal(pending.state, 'PENDING_ACTIVATION');
  assert.equal(pending.activationDeadline, null);
  assert.equal(pending.activatesAt, null);
  assert.equal(pending.expiresAt, null);
});

check('F1 inclusive provider end (start + 7d - 1 ms) is accepted', () => {
  const state = lifecycle('2026-12-05T09:00:00.000Z', {
    activeTo: '2026-12-10T08:59:59.999Z'
  });
  assert.equal(state.state, 'ACTIVE');
  assert.equal(state.expiresAt, '2026-12-10T08:59:59.999Z');
});

throws('F1 a handcrafted ACTIVE lifecycle without anchors is refused at the return',
  /RA_BOOST_ACTIVE_ANCHORS_REQUIRED/,
  () => resolveRaBoostActivityReturn({
    intent,
    lifecycle: { ...lifecycle('2026-12-05T09:00:00.000Z'), activatesAt: null },
    request
  }));

throws('F1 context rejects a shifted activeTo instead of recomputing it',
  /RA_BOOST_ANCHORS_VALIDITY_MISMATCH/,
  () => buildRaBoostAddOnContext({
    now: '2026-12-05T09:00:00.000Z',
    paymentConfirmed: true,
    instance: {
      providerProductId: RA_BOOST_PRODUCT_ID, state: 'ACTIVE',
      purchasedAt: PURCHASED_AT, activeFrom: ACTIVE_FROM,
      activeTo: '2026-12-10T09:00:00.001Z',
      anchorProvenance: 'PROVIDER_INSTANCE_READBACK', anchorEvidenceRef: EVIDENCE,
      visitsTotal: 7, visitsConsumed: 0
    },
    existingRights: [], intent, request
  }));

// ---------------------------------------------------------------- F2 counters

throws('F2 non-canonical total 700 is refused',
  /RA_BOOST_VISITS_TOTAL_INVALID/,
  () => lifecycle('2026-12-05T09:00:00.000Z', { visitsTotal: 700 }));

throws('F2 total 6 is refused',
  /RA_BOOST_VISITS_TOTAL_INVALID/,
  () => lifecycle('2026-12-05T09:00:00.000Z', { visitsTotal: 6 }));

throws('F2 non-integer total is refused',
  /RA_BOOST_VISITS_TOTAL_INVALID/,
  () => lifecycle('2026-12-05T09:00:00.000Z', { visitsTotal: 7.5 }));

throws('F2 consumed NaN is refused',
  /RA_BOOST_VISITS_CONSUMED_INVALID/,
  () => lifecycle('2026-12-05T09:00:00.000Z', { visitsConsumed: Number.NaN }));

throws('F2 consumed -1 is refused',
  /RA_BOOST_VISITS_CONSUMED_INVALID/,
  () => lifecycle('2026-12-05T09:00:00.000Z', { visitsConsumed: -1 }));

throws('F2 consumed 8 is refused',
  /RA_BOOST_VISITS_CONSUMED_INVALID/,
  () => lifecycle('2026-12-05T09:00:00.000Z', { visitsConsumed: 8 }));

throws('F2 consumed 1.5 is refused',
  /RA_BOOST_VISITS_CONSUMED_INVALID/,
  () => lifecycle('2026-12-05T09:00:00.000Z', { visitsConsumed: 1.5 }));

check('F2 consumed 0 leaves exactly 7 and allows one usage', () => {
  const state = lifecycle('2026-12-05T09:00:00.000Z', { visitsConsumed: 0 });
  assert.equal(state.visitsTotal, 7);
  assert.equal(state.visitsRemaining, 7);
  const verdict = resolveRaBoostActivityReturn({ intent, lifecycle: state, request });
  assert.equal(verdict.allowed, true);
  assert.equal(verdict.usageUnits, 1);
});

check('F2 consumed 6 leaves exactly 1 and allows one usage', () => {
  const state = lifecycle('2026-12-05T09:00:00.000Z', { visitsConsumed: 6 });
  assert.equal(state.visitsRemaining, 1);
  assert.equal(resolveRaBoostActivityReturn({ intent, lifecycle: state, request }).allowed, true);
});

check('F2 consumed 7 leaves exactly 0 and refuses the debit', () => {
  const state = lifecycle('2026-12-05T09:00:00.000Z', { visitsConsumed: 7 });
  assert.equal(state.visitsRemaining, 0);
  const verdict = resolveRaBoostActivityReturn({ intent, lifecycle: state, request });
  assert.equal(verdict.allowed, false);
  assert.equal(verdict.code, 'RA_BOOST_VISITS_EXHAUSTED');
  assert.equal(verdict.usageUnits, 0);
});

throws('F2 a handcrafted lifecycle with total 700 is refused at the return',
  /RA_BOOST_VISITS_COUNTER_INVALID/,
  () => resolveRaBoostActivityReturn({
    intent,
    lifecycle: { ...lifecycle('2026-12-05T09:00:00.000Z'), visitsTotal: 700 },
    request
  }));

throws('F2 context refuses total 700 as well',
  /RA_BOOST_VISITS_TOTAL_INVALID/,
  () => buildRaBoostAddOnContext({
    now: '2026-12-05T09:00:00.000Z',
    paymentConfirmed: true,
    instance: {
      providerProductId: RA_BOOST_PRODUCT_ID, state: 'ACTIVE',
      purchasedAt: PURCHASED_AT, activeFrom: ACTIVE_FROM, activeTo: ACTIVE_TO,
      anchorProvenance: 'PROVIDER_INSTANCE_READBACK', anchorEvidenceRef: EVIDENCE,
      visitsTotal: 700, visitsConsumed: 0
    },
    existingRights: [], intent, request
  }));

// ---------------------------------------------------------------- F3 replay

check('F3 a conflicting stored row for another exercise is refused, not replayed', () => {
  const verdict = resolveRaBoostActivityReturn({
    intent,
    lifecycle: lifecycle('2026-12-05T09:00:00.000Z'),
    request,
    returns: [record({ exerciseId: 'exercise:99' })]
  });
  assert.equal(verdict.allowed, false);
  assert.equal(verdict.code, 'RA_BOOST_RETURN_RECORD_CONFLICT');
  assert.equal(verdict.replayed, false);
  assert.equal(verdict.usageUnits, 0);
});

check('F3 a stored row for another tenant is refused', () => {
  const verdict = resolveRaBoostActivityReturn({
    intent,
    lifecycle: lifecycle('2026-12-05T09:00:00.000Z'),
    request,
    returns: [record({ tenantId: 'tenant:other' })]
  });
  assert.equal(verdict.code, 'RA_BOOST_RETURN_RECORD_CONFLICT');
});

check('F3 a stored row for another provider client is refused', () => {
  const verdict = resolveRaBoostActivityReturn({
    intent,
    lifecycle: lifecycle('2026-12-05T09:00:00.000Z'),
    request,
    returns: [record({ providerClientId: 'viva-client-2' })]
  });
  assert.equal(verdict.code, 'RA_BOOST_RETURN_RECORD_CONFLICT');
});

check('F3 a request for another activity is refused before replay', () => {
  const verdict = resolveRaBoostActivityReturn({
    intent,
    lifecycle: lifecycle('2026-12-05T09:00:00.000Z'),
    request: { ...request, exerciseId: 'exercise:99' },
    returns: [record({ exerciseId: 'exercise:99', operationId: 'return-op:9' })]
  });
  assert.equal(verdict.allowed, false);
  assert.equal(verdict.code, 'RA_BOOST_ACTIVITY_MISMATCH');
  assert.equal(verdict.usageUnits, 0);
});

check('F3 exact operation replay is usage 0', () => {
  const verdict = resolveRaBoostActivityReturn({
    intent,
    lifecycle: lifecycle('2026-12-05T09:00:00.000Z'),
    request,
    returns: [record()]
  });
  assert.equal(verdict.allowed, true);
  assert.equal(verdict.code, 'RA_BOOST_RETURN_REPLAYED');
  assert.equal(verdict.replayed, true);
  assert.equal(verdict.usageUnits, 0);
  assert.equal(verdict.createsSecondVisit, false);
});

check('F3 exact replay stays usage 0 after expiry', () => {
  const verdict = resolveRaBoostActivityReturn({
    intent,
    lifecycle: lifecycle('2026-12-20T09:00:00.000Z'),
    request,
    returns: [record()]
  });
  assert.equal(verdict.allowed, true);
  assert.equal(verdict.code, 'RA_BOOST_RETURN_REPLAYED');
  assert.equal(verdict.usageUnits, 0);
});

check('F3 a new operation after expiry is not a replay and is refused', () => {
  const verdict = resolveRaBoostActivityReturn({
    intent,
    lifecycle: lifecycle('2026-12-20T09:00:00.000Z'),
    request: { ...request, operationId: 'return-op:2' },
    returns: [record()]
  });
  assert.equal(verdict.allowed, false);
  assert.equal(verdict.code, 'RA_BOOST_NOT_ACTIVE');
  assert.equal(verdict.usageUnits, 0);
});

check('F3 a different operation while active remains a normal one-visit return', () => {
  const verdict = resolveRaBoostActivityReturn({
    intent,
    lifecycle: lifecycle('2026-12-05T09:00:00.000Z'),
    request: { ...request, operationId: 'return-op:2' },
    returns: [record()]
  });
  assert.equal(verdict.allowed, true);
  assert.equal(verdict.code, 'RA_BOOST_RETURN_ALLOWED');
  assert.equal(verdict.usageUnits, 1);
});

throws('F3 a return without a semantic operation id is refused',
  /RA_BOOST_RETURN_OPERATION_REQUIRED/,
  () => resolveRaBoostActivityReturn({
    intent,
    lifecycle: lifecycle('2026-12-05T09:00:00.000Z'),
    request: { ...request, operationId: '  ' }
  }));

// ------------------------------------------------------------------- RB-05 v1

check('RB-05 v1 is approved and unapproved options stay closed', () => {
  assert.equal(RB05_DECISION.state, 'APPROVED');
  assert.equal(RB05_DECISION.ruleVersion, 'v1');
  assert.equal(evaluateRaBoostRepeatPurchase({ rights: [], option: 'R1_ALLOW_AFTER_EXHAUSTION' }).allowed, false);
  assert.equal(evaluateRaBoostRepeatPurchase({ rights: [], option: 'R1_ALLOW_AFTER_EXHAUSTION' }).code, 'RB05_DECISION_NOT_APPROVED');
  assert.equal(evaluateRaBoostRepeatPurchase({ rights: [], option: 'R2_ALLOW_STACKING' }).allowed, false);
});

console.log(`RA Boost targeted regressions — ${checks} checks passed`);
