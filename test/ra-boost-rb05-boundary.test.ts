import * as assert from 'node:assert/strict';
import { buildRaBoostAddOnContext } from '../src/subscriptions/ra-boost/ra-boost-addon-context';
import { RA_BOOST_PRODUCT_ID } from '../src/subscriptions/ra-boost/ra-boost-addon-binding';
import {
  RB05_DECISION,
  evaluateRaBoostRepeatPurchase,
  type RaBoostRightFacts,
  type RaBoostRightState
} from '../src/subscriptions/ra-boost/ra-boost-repeat-purchase';

/**
 * RB-05 v1 boundary suite (ECP #6 / #74).
 *
 * v1 — no two concurrently active rights; a new purchase is allowed after the
 * previous right expires even with unused visits; an exhausted but still
 * running right never opens a repeat purchase; pending/UNKNOWN and any
 * unconfirmed terminal state fail closed.
 *
 * These are only the v1 boundaries. F1–F3 regressions stay in
 * test/ra-boost-addon-regressions.test.ts and are not repeated here.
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

const NOW = '2026-12-02T12:00:00.000Z';
const PAST = '2026-12-01T09:00:00.000Z';
const FUTURE = '2026-12-10T09:00:00.000Z';

const right = (
  state: RaBoostRightState,
  visitsRemaining = 0,
  activeTo: string | null = PAST
): RaBoostRightFacts => ({ rightId: `right:${state}`, state, visitsRemaining, activeTo });

const evaluate = (rights: readonly RaBoostRightFacts[], now = NOW) =>
  evaluateRaBoostRepeatPurchase({ rights, now });

check('no rights -> a new purchase is allowed', () => {
  const verdict = evaluate([]);
  assert.equal(verdict.allowed, true);
  assert.equal(verdict.code, 'RB05_ALLOWED_NEW_PURCHASE');
  assert.equal(verdict.ruleVersion, 'v1');
  assert.deepEqual(verdict.blockingRights, []);
});

check('expired with unused visits -> repeat purchase allowed', () => {
  const verdict = evaluate([right('EXPIRED', 5)]);
  assert.equal(verdict.allowed, true);
  assert.equal(verdict.code, 'RB05_ALLOWED_REPEAT_AFTER_EXPIRY');
});

check('expired with all visits unused -> repeat purchase allowed', () => {
  const verdict = evaluate([right('EXPIRED', 7)]);
  assert.equal(verdict.allowed, true);
  assert.equal(verdict.code, 'RB05_ALLOWED_REPEAT_AFTER_EXPIRY');
});

check('exact activeTo boundary counts as expired', () => {
  const verdict = evaluate([right('EXPIRED', 3, NOW)]);
  assert.equal(verdict.allowed, true);
  assert.equal(verdict.code, 'RB05_ALLOWED_REPEAT_AFTER_EXPIRY');
});

check('one millisecond before activeTo is not expired yet', () => {
  const verdict = evaluate([right('EXPIRED', 3, '2026-12-02T12:00:00.001Z')]);
  assert.equal(verdict.allowed, false);
  assert.equal(verdict.code, 'RB05_BLOCKED_EXPIRY_UNCONFIRMED');
});

check('expired without a confirmed activeTo fails closed', () => {
  const verdict = evaluate([right('EXPIRED', 0, null)]);
  assert.equal(verdict.allowed, false);
  assert.equal(verdict.code, 'RB05_BLOCKED_EXPIRY_UNCONFIRMED');
  assert.equal(verdict.blockingRights[0].state, 'EXPIRED');
});

check('exhausted but still active never opens a repeat purchase', () => {
  const verdict = evaluate([right('ACTIVE', 0, FUTURE)]);
  assert.equal(verdict.allowed, false);
  assert.equal(verdict.code, 'RB05_BLOCKED_ACTIVE');
});

check('pending activation with zero visits used stays closed', () => {
  const verdict = evaluate([right('PENDING_ACTIVATION', 7, null)]);
  assert.equal(verdict.allowed, false);
  assert.equal(verdict.code, 'RB05_BLOCKED_PENDING_ACTIVATION');
});

check('frozen and refund-pending rights stay closed', () => {
  assert.equal(evaluate([right('FROZEN', 2, FUTURE)]).code, 'RB05_BLOCKED_FROZEN');
  assert.equal(evaluate([right('REFUND_PENDING', 0, FUTURE)]).code, 'RB05_BLOCKED_REFUND_PENDING');
});

check('UNKNOWN blocks until the result is established', () => {
  const verdict = evaluate([right('UNKNOWN', 7, null)]);
  assert.equal(verdict.allowed, false);
  assert.equal(verdict.code, 'RB05_BLOCKED_UNKNOWN_STATE');
});

check('an unrecognized state string fails closed', () => {
  const verdict = evaluate([right('SUSPENDED' as RaBoostRightState, 0, PAST)]);
  assert.equal(verdict.allowed, false);
  assert.equal(verdict.code, 'RB05_BLOCKED_UNKNOWN_STATE');
});

check('two active rights are a conflict, never stacking', () => {
  const verdict = evaluate([
    { ...right('ACTIVE', 3, FUTURE), rightId: 'right:a' },
    { ...right('ACTIVE', 3, FUTURE), rightId: 'right:b' }
  ]);
  assert.equal(verdict.allowed, false);
  assert.equal(verdict.code, 'RB05_BLOCKED_RIGHT_CONFLICT');
  assert.equal(verdict.blockingRights.length, 2);
});

check('active plus pending is a live conflict as well', () => {
  const verdict = evaluate([
    { ...right('ACTIVE', 3, FUTURE), rightId: 'right:a' },
    { ...right('PENDING_ACTIVATION', 7, null), rightId: 'right:b' }
  ]);
  assert.equal(verdict.allowed, false);
  assert.equal(verdict.code, 'RB05_BLOCKED_RIGHT_CONFLICT');
});

check('two expired rights are both confirmed ends, not a conflict', () => {
  const verdict = evaluate([
    { ...right('EXPIRED', 2, PAST), rightId: 'right:a' },
    { ...right('EXPIRED', 0, PAST), rightId: 'right:b' }
  ]);
  assert.equal(verdict.allowed, true);
  assert.equal(verdict.code, 'RB05_ALLOWED_REPEAT_AFTER_EXPIRY');
});

check('released terminal states stay fail-closed until separately approved', () => {
  for (const state of ['REFUNDED', 'CANCELLED', 'CANCELLED_PRE_ACTIVATION', 'REVOKED'] as const) {
    const verdict = evaluate([right(state, 0, PAST)]);
    assert.equal(verdict.allowed, false, state);
    assert.equal(verdict.code, 'RB05_BLOCKED_RELEASED_RIGHT', state);
    assert.equal(verdict.blockingRights[0].state, state);
    assert.deepEqual(verdict.details, ['RELEASED_STATE_SEPARATE_APPROVAL_REQUIRED']);
  }
});

check('a released right outranks a confirmed expiry instead of opening a purchase', () => {
  const verdict = evaluate([
    { ...right('EXPIRED', 4, PAST), rightId: 'right:expired' },
    { ...right('REFUNDED', 0, PAST), rightId: 'right:refunded' }
  ]);
  assert.equal(verdict.allowed, false);
  assert.equal(verdict.code, 'RB05_BLOCKED_RELEASED_RIGHT');
  assert.equal(verdict.blockingRights.length, 1);
});

check('invalid visit counters fail closed instead of allowing a purchase', () => {
  for (const visits of [Number.NaN, -1, 8, 7.5]) {
    const verdict = evaluate([{ ...right('EXPIRED', 0), visitsRemaining: visits }]);
    assert.equal(verdict.allowed, false, String(visits));
    assert.equal(verdict.code, 'RB05_BLOCKED_INVALID_RIGHT_FACTS');
  }
});

check('a malformed activeTo fails closed', () => {
  const verdict = evaluate([{ ...right('EXPIRED', 0), activeTo: 'not-a-date' }]);
  assert.equal(verdict.allowed, false);
  assert.equal(verdict.code, 'RB05_BLOCKED_INVALID_RIGHT_FACTS');
});

check('duplicate right ids fail closed', () => {
  const verdict = evaluate([
    { ...right('REFUNDED', 0), rightId: 'right:same' },
    { ...right('EXPIRED', 0), rightId: 'right:same' }
  ]);
  assert.equal(verdict.allowed, false);
  assert.equal(verdict.code, 'RB05_BLOCKED_INVALID_RIGHT_FACTS');
});

check('a non-object right fails closed', () => {
  const verdict = evaluate([null as unknown as RaBoostRightFacts]);
  assert.equal(verdict.allowed, false);
  assert.equal(verdict.code, 'RB05_BLOCKED_INVALID_RIGHT_FACTS');
});

check('unapproved options stay closed (R1/R2)', () => {
  for (const option of ['R1_ALLOW_AFTER_EXHAUSTION', 'R2_ALLOW_STACKING'] as const) {
    const verdict = evaluateRaBoostRepeatPurchase({ rights: [], now: NOW, option });
    assert.equal(verdict.allowed, false);
    assert.equal(verdict.code, 'RB05_DECISION_NOT_APPROVED');
  }
});

throws('an unparsable evaluation instant is a contract violation', /RB05_NOW_INVALID/, () =>
  evaluateRaBoostRepeatPurchase({ rights: [], now: 'yesterday' }));

throws('a non-array rights input is a contract violation', /RB05_RIGHTS_INVALID/, () =>
  evaluateRaBoostRepeatPurchase({ rights: null as unknown as RaBoostRightFacts[], now: NOW }));

check('the context projection threads its own instant into RB-05', () => {
  const contextNow = '2026-12-01T00:00:00.000Z';
  const data = {
    now: contextNow,
    paymentConfirmed: true,
    instance: {
      providerProductId: RA_BOOST_PRODUCT_ID,
      state: 'ACTIVE' as const,
      purchasedAt: '2026-11-30T09:00:00.000Z',
      activeFrom: contextNow,
      activeTo: '2026-12-08T00:00:00.000Z',
      anchorProvenance: 'PROVIDER_INSTANCE_READBACK' as const,
      anchorEvidenceRef: 'viva:instance:ra-boost:1',
      visitsTotal: 7,
      visitsConsumed: 1
    },
    existingRights: [right('EXPIRED', 2, '2026-12-01T12:00:00.000Z')],
    intent: null,
    request: null
  };
  const context = buildRaBoostAddOnContext(data);
  assert.equal(context.repeatPurchase.code, 'RB05_BLOCKED_EXPIRY_UNCONFIRMED',
    'the context instant is before the claimed expiry and must not be replaced by the wall clock');
});

check('RB-05 decision records the owner approval and still-live gap', () => {
  assert.equal(RB05_DECISION.state, 'APPROVED');
  assert.equal(RB05_DECISION.ruleVersion, 'v1');
  assert.equal(RB05_DECISION.executableOption, 'RB05_V1_DEFINED');
  assert.equal(RB05_DECISION.cupRule, 'ABSENT');
  assert.equal(RB05_DECISION.storefrontRule, 'ABSENT');
  assert.equal(RB05_DECISION.providerEnforcement, 'UNPROVEN');
  assert.equal(RB05_DECISION.effectiveBehaviour, 'UNRESTRICTED_NEW_PURCHASE');
  assert.equal(RB05_DECISION.releasedStates, 'FAIL_CLOSED_SEPARATE_APPROVAL_REQUIRED');
});

console.log(`RB-05 v1 boundary suite — ${checks} checks passed`);
