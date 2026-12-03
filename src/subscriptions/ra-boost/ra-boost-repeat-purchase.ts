import {
  RA_BOOST_AMOUNT_MINOR, RA_BOOST_PRODUCT_ID, RA_BOOST_VALIDITY_DAYS, RA_BOOST_VISITS
} from './ra-boost-addon-binding';

/**
 * RB-05 v1 — repeat purchase of the RA Boost add-on.
 *
 * Owner decision (ECP #74, comment 7344571573, 02.12.2026 14:54 MSK):
 * - two concurrently active RA Boost subscriptions are not allowed;
 * - once the previous right has expired, a new purchase is allowed even when
 *   unused visits remain — expiry, not visit exhaustion, is the boundary;
 * - stacking is not allowed, so an exhausted but still running right never
 *   opens a repeat purchase;
 * - a pending/UNKNOWN right does not open a repeat purchase until the result
 *   is established, and any terminal state that is not confirmed stays closed;
 * - released terminal states (REFUNDED, CANCELLED, CANCELLED_PRE_ACTIVATION,
 *   REVOKED) do not open a new purchase: that policy has no separate approval,
 *   so it stays fail-closed (owner direction ECP #74 comment 7347901431).
 *
 * The live CUP and the shipped storefront still hold no repeat-purchase rule;
 * this module is the domain answer and is not wired into a route or checkout.
 */

export const RB05_RULE_ID = 'RB-05' as const;
export const RB05_RULE_VERSION = 'v1' as const;

export type Rb05Option =
  | 'RB05_V1_DEFINED'
  | 'R1_ALLOW_AFTER_EXHAUSTION'
  | 'R2_ALLOW_STACKING';

export const RB05_OPTIONS = Object.freeze([
  {
    option: 'RB05_V1_DEFINED' as Rb05Option,
    approved: true,
    description: 'No second Boost while a right runs; a new purchase is allowed after the previous right expires, even with unused visits. No stacking, no purchase while pending/UNKNOWN.'
  },
  {
    option: 'R1_ALLOW_AFTER_EXHAUSTION' as Rb05Option,
    approved: false,
    description: 'Renewal allowed once every visit is used, even before the seven days end. Not approved: an exhausted but running right is still running.'
  },
  {
    option: 'R2_ALLOW_STACKING' as Rb05Option,
    approved: false,
    description: 'A second Boost may run in parallel and its visits add up. Not approved.'
  }
]);

export const RB05_DECISION = Object.freeze({
  ruleId: RB05_RULE_ID,
  ruleVersion: RB05_RULE_VERSION,
  state: 'APPROVED' as const,
  approvedAt: '2026-12-02T11:54:00.000Z',
  approvedBy: 'product owner',
  decisionRef: 'https://github.com/Z6v6e6r/engineering-control-plane/issues/74#issuecomment-7344571573',
  executableOption: 'RB05_V1_DEFINED' as const,
  /** Live CUP still holds no repeat-purchase rule keyed by the RA Boost product id. */
  cupRule: 'ABSENT' as const,
  /** Shipped storefront still checks provider terms only, not an existing right. */
  storefrontRule: 'ABSENT' as const,
  /** No Viva-side duplicate-purchase evidence exists. */
  providerEnforcement: 'UNPROVEN' as const,
  /** Live behaviour remains evidence, not a consequence of this domain rule. */
  effectiveBehaviour: 'UNRESTRICTED_NEW_PURCHASE' as const,
  /** Released terminal states are not covered by the 7344571573 approval. */
  releasedStates: 'FAIL_CLOSED_SEPARATE_APPROVAL_REQUIRED' as const,
  evidence: Object.freeze([
    'src/subscriptions: no rule keyed by the RA Boost product id',
    'Z6v6e6r/lk src/components/subscription-storefront/zeroCheckoutPayment.ts: only product terms gate the checkout',
    'no Viva-side duplicate-purchase evidence',
    'ECP #74 owner decision 7344571573 approves RB-05 without stacking'
  ])
});

export type RaBoostRightState =
  | 'PENDING_ACTIVATION'
  | 'ACTIVE'
  | 'FROZEN'
  | 'EXPIRED'
  | 'REFUND_PENDING'
  | 'REFUNDED'
  | 'CANCELLED_PRE_ACTIVATION'
  | 'CANCELLED'
  | 'REVOKED'
  | 'UNKNOWN';

export interface RaBoostRightFacts {
  rightId: string;
  state: RaBoostRightState;
  visitsRemaining: number;
  /** Confirmed end of the provider-term instance; required to prove EXPIRED. */
  activeTo: string | null;
}

export type Rb05Code =
  | 'RB05_ALLOWED_NEW_PURCHASE'
  | 'RB05_ALLOWED_REPEAT_AFTER_EXPIRY'
  | 'RB05_BLOCKED_PENDING_ACTIVATION'
  | 'RB05_BLOCKED_ACTIVE'
  | 'RB05_BLOCKED_FROZEN'
  | 'RB05_BLOCKED_REFUND_PENDING'
  | 'RB05_BLOCKED_UNKNOWN_STATE'
  | 'RB05_BLOCKED_EXPIRY_UNCONFIRMED'
  | 'RB05_BLOCKED_RELEASED_RIGHT'
  | 'RB05_BLOCKED_RIGHT_CONFLICT'
  | 'RB05_BLOCKED_INVALID_RIGHT_FACTS'
  | 'RB05_DECISION_NOT_APPROVED';

export interface Rb05BlockingRight {
  rightId: string;
  state: RaBoostRightState;
  visitsRemaining: number;
}

export interface Rb05Verdict {
  ruleId: typeof RB05_RULE_ID;
  ruleVersion: typeof RB05_RULE_VERSION;
  allowed: boolean;
  code: Rb05Code;
  option: Rb05Option;
  decisionState: typeof RB05_DECISION.state;
  blockingRights: readonly Rb05BlockingRight[];
  details: readonly string[];
}

const LIVE_STATES: readonly RaBoostRightState[] = Object.freeze([
  'PENDING_ACTIVATION', 'ACTIVE', 'FROZEN', 'REFUND_PENDING'
]);

/**
 * Terminal states that are recorded by CUP. They do not by themselves allow a
 * new purchase: no separate approval covers that policy, so they fail closed.
 */
const RELEASED_STATES: readonly RaBoostRightState[] = Object.freeze([
  'REFUNDED', 'CANCELLED', 'CANCELLED_PRE_ACTIVATION', 'REVOKED'
]);

const KNOWN_STATES: readonly RaBoostRightState[] = Object.freeze([
  ...LIVE_STATES, 'EXPIRED', ...RELEASED_STATES, 'UNKNOWN'
]);

const LIVE_BLOCK_CODE: Readonly<Record<string, Rb05Code>> = Object.freeze({
  PENDING_ACTIVATION: 'RB05_BLOCKED_PENDING_ACTIVATION',
  ACTIVE: 'RB05_BLOCKED_ACTIVE',
  FROZEN: 'RB05_BLOCKED_FROZEN',
  REFUND_PENDING: 'RB05_BLOCKED_REFUND_PENDING'
} as const);

const blocked = (
  base: Pick<Rb05Verdict, 'ruleId' | 'ruleVersion' | 'option' | 'decisionState'>,
  code: Rb05Code,
  blockingRights: readonly Rb05BlockingRight[] = [],
  details: readonly string[] = []
): Rb05Verdict => ({
  ...base, allowed: false, code, blockingRights, details
});

const asBlocking = (right: RaBoostRightFacts): Rb05BlockingRight => ({
  rightId: right.rightId,
  state: right.state,
  visitsRemaining: right.visitsRemaining
});

/**
 * Fail-closed RB-05 v1 evaluation.
 *
 * `now` defaults to the current instant; the caller may pin it for a
 * reproducible decision. An unparsable `now` is a programming contract
 * violation, not a verdict.
 */
export function evaluateRaBoostRepeatPurchase(input: {
  rights: readonly RaBoostRightFacts[];
  now?: string;
  option?: Rb05Option;
}): Rb05Verdict {
  const option = input.option ?? RB05_DECISION.executableOption;
  const base = {
    ruleId: RB05_RULE_ID,
    ruleVersion: RB05_RULE_VERSION,
    option,
    decisionState: RB05_DECISION.state
  } as const;

  if (option !== RB05_DECISION.executableOption) {
    return blocked(base, 'RB05_DECISION_NOT_APPROVED', [], [`OPTION_NOT_APPROVED:${option}`]);
  }

  const nowMs = input.now === undefined ? Date.now() : Date.parse(input.now);
  if (!Number.isFinite(nowMs)) throw new Error('RB05_NOW_INVALID');

  const rights = input.rights;
  if (!Array.isArray(rights)) throw new Error('RB05_RIGHTS_INVALID');

  const problems: string[] = [];
  const seen = new Set<string>();
  const valid: RaBoostRightFacts[] = [];
  const invalidBlocking: Rb05BlockingRight[] = [];

  rights.forEach((right, index) => {
    const raw = right as Partial<RaBoostRightFacts> | null | undefined;
    const id = typeof raw?.rightId === 'string' && raw.rightId.trim() ? raw.rightId : `right[${index}]`;
    const state = (typeof raw?.state === 'string' ? raw.state : 'UNKNOWN') as RaBoostRightState;
    const visits = typeof raw?.visitsRemaining === 'number' ? raw.visitsRemaining : Number.NaN;
    const activeTo = raw?.activeTo;
    let rowOk = true;
    if (!raw || typeof raw !== 'object') {
      problems.push(`${id}:NOT_OBJECT`);
      rowOk = false;
    }
    if (!(typeof raw?.rightId === 'string' && raw.rightId.trim())) {
      problems.push(`${id}:RIGHT_ID_INVALID`);
      rowOk = false;
    }
    if (seen.has(id)) {
      problems.push(`${id}:RIGHT_ID_DUPLICATE`);
      rowOk = false;
    }
    seen.add(id);
    if (state === 'UNKNOWN' && raw?.state !== 'UNKNOWN') {
      problems.push(`${id}:STATE_INVALID`);
      rowOk = false;
    }
    if (!Number.isSafeInteger(visits) || visits < 0 || visits > RA_BOOST_VISITS) {
      problems.push(`${id}:VISITS_REMAINING_INVALID`);
      rowOk = false;
    }
    if (activeTo !== null && activeTo !== undefined &&
        (typeof activeTo !== 'string' || !Number.isFinite(Date.parse(activeTo)))) {
      problems.push(`${id}:ACTIVE_TO_INVALID`);
      rowOk = false;
    }
    if (!rowOk) {
      invalidBlocking.push({ rightId: id, state, visitsRemaining: visits });
      return;
    }
    valid.push({
      rightId: id,
      state,
      visitsRemaining: visits,
      activeTo: typeof activeTo === 'string' ? activeTo : null
    });
  });

  if (problems.length > 0) {
    return blocked(base, 'RB05_BLOCKED_INVALID_RIGHT_FACTS', invalidBlocking, problems);
  }

  const unknown = valid.filter(right => right.state === 'UNKNOWN' || !KNOWN_STATES.includes(right.state));
  if (unknown.length > 0) {
    return blocked(base, 'RB05_BLOCKED_UNKNOWN_STATE', unknown.map(asBlocking), ['RIGHT_STATE_UNRESOLVED']);
  }

  const released = valid.filter(right => RELEASED_STATES.includes(right.state));
  if (released.length > 0) {
    return blocked(
      base,
      'RB05_BLOCKED_RELEASED_RIGHT',
      released.map(asBlocking),
      ['RELEASED_STATE_SEPARATE_APPROVAL_REQUIRED']
    );
  }

  const live = valid.filter(right => LIVE_STATES.includes(right.state));
  if (live.length >= 2) {
    return blocked(base, 'RB05_BLOCKED_RIGHT_CONFLICT', live.map(asBlocking), ['MULTIPLE_LIVE_RIGHTS']);
  }

  for (const state of LIVE_STATES) {
    const running = valid.filter(right => right.state === state);
    if (running.length > 0) {
      const code = LIVE_BLOCK_CODE[state];
      return blocked(base, code, running.map(asBlocking), [`LIVE_RIGHT:${state}`]);
    }
  }

  const expired = valid.filter(right => right.state === 'EXPIRED');
  const unconfirmed = expired.filter(right => {
    if (right.activeTo === null) return true;
    const endMs = Date.parse(right.activeTo);
    return !Number.isFinite(endMs) || endMs > nowMs;
  });
  if (unconfirmed.length > 0) {
    return blocked(base, 'RB05_BLOCKED_EXPIRY_UNCONFIRMED', unconfirmed.map(asBlocking), ['EXPIRED_WITHOUT_CONFIRMED_END']);
  }

  if (expired.length > 0) {
    return {
      ...base, allowed: true, code: 'RB05_ALLOWED_REPEAT_AFTER_EXPIRY', blockingRights: [], details: []
    };
  }

  return {
    ...base, allowed: true, code: 'RB05_ALLOWED_NEW_PURCHASE', blockingRights: [], details: []
  };
}

/** Canonical purchase facts that every RA Boost intent must carry. */
export function assertRaBoostPurchaseFacts(input: {
  providerProductId: string;
  productAmountMinor: number;
  validityDays: number;
  visits: number;
}): void {
  const blockers: string[] = [];
  if (input.providerProductId !== RA_BOOST_PRODUCT_ID) blockers.push('PRODUCT_ID_MISMATCH');
  if (input.productAmountMinor !== RA_BOOST_AMOUNT_MINOR) blockers.push('AMOUNT_MISMATCH');
  if (input.validityDays !== RA_BOOST_VALIDITY_DAYS) blockers.push('VALIDITY_DAYS_MISMATCH');
  if (input.visits !== RA_BOOST_VISITS) blockers.push('VISITS_MISMATCH');
  if (blockers.length) throw new Error(`RA_BOOST_PURCHASE_FACTS_REJECTED:${blockers.join(',')}`);
}
