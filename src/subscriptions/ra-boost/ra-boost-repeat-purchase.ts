import { RA_BOOST_AMOUNT_MINOR, RA_BOOST_PRODUCT_ID, RA_BOOST_VALIDITY_DAYS, RA_BOOST_VISITS } from './ra-boost-addon-binding';

/**
 * RB-05 — repeat purchase of the RA Boost add-on.
 *
 * The owner has not approved a repeat-purchase rule. CUP holds no rule at all and
 * the shipped storefront opens a fresh checkout whenever the provider terms match,
 * so today's effective behaviour is an unrestricted new purchase while an earlier
 * right may still exist. That is recorded here as evidence, not as approval.
 */

export const RB05_RULE_ID = 'RB-05' as const;

export type Rb05Option =
  | 'R0_DENY_WHILE_RIGHT_EXISTS'
  | 'R1_ALLOW_AFTER_EXHAUSTION'
  | 'R2_ALLOW_STACKING';

export const RB05_OPTIONS = Object.freeze([
  {
    option: 'R0_DENY_WHILE_RIGHT_EXISTS' as Rb05Option,
    description: 'No second Boost while a paid right exists; a new purchase stays possible after the right is gone.',
    approved: false
  },
  {
    option: 'R1_ALLOW_AFTER_EXHAUSTION' as Rb05Option,
    description: 'Renewal allowed once every visit is used, even before the seven days end.',
    approved: false
  },
  {
    option: 'R2_ALLOW_STACKING' as Rb05Option,
    description: 'A second Boost may run in parallel and its visits add up.',
    approved: false
  }
]);

export const RB05_DECISION = Object.freeze({
  ruleId: RB05_RULE_ID,
  state: 'UNRESOLVED' as const,
  approvedAt: null,
  approvedBy: null,
  decisionRef: null,
  /** CUP holds no repeat-purchase rule; the storefront does not check an existing right. */
  cupRule: 'ABSENT' as const,
  storefrontRule: 'ABSENT' as const,
  providerEnforcement: 'UNPROVEN' as const,
  effectiveBehaviour: 'UNRESTRICTED_NEW_PURCHASE' as const,
  recommendedDefault: 'R0_DENY_WHILE_RIGHT_EXISTS' as Rb05Option,
  evidence: Object.freeze([
    'src/subscriptions: no rule keyed by the RA Boost product id',
    'Z6v6e6r/lk src/components/subscription-storefront/zeroCheckoutPayment.ts: only product terms gate the checkout',
    'no Viva-side duplicate-purchase evidence'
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
  | 'REVOKED';

export interface RaBoostRightFacts {
  rightId: string;
  state: RaBoostRightState;
  visitsRemaining: number;
  activeTo: string | null;
}

export type Rb05Code =
  | 'RB05_ALLOWED_NEW_PURCHASE'
  | 'RB05_BLOCKED_PENDING_ACTIVATION'
  | 'RB05_BLOCKED_ACTIVE'
  | 'RB05_BLOCKED_FROZEN'
  | 'RB05_BLOCKED_REFUND_PENDING'
  | 'RB05_BLOCKED_UNUSED_VISITS'
  | 'RB05_DECISION_NOT_APPROVED';

export interface Rb05Verdict {
  ruleId: typeof RB05_RULE_ID;
  allowed: boolean;
  code: Rb05Code;
  option: Rb05Option;
  decisionState: typeof RB05_DECISION.state;
  blockingRights: readonly { rightId: string; state: RaBoostRightState; visitsRemaining: number }[];
}

const blockCode = (right: RaBoostRightFacts): Rb05Code | null => {
  switch (right.state) {
    case 'PENDING_ACTIVATION': return 'RB05_BLOCKED_PENDING_ACTIVATION';
    case 'ACTIVE': return 'RB05_BLOCKED_ACTIVE';
    case 'FROZEN': return 'RB05_BLOCKED_FROZEN';
    case 'REFUND_PENDING': return 'RB05_BLOCKED_REFUND_PENDING';
    case 'EXPIRED': return right.visitsRemaining > 0 ? 'RB05_BLOCKED_UNUSED_VISITS' : null;
    default: return null;
  }
};

/**
 * Fail-closed evaluation. Only the recommended default is executable; an
 * unapproved option never opens a purchase path.
 */
export function evaluateRaBoostRepeatPurchase(input: {
  rights: readonly RaBoostRightFacts[];
  option?: Rb05Option;
}): Rb05Verdict {
  const option = input.option ?? RB05_DECISION.recommendedDefault;
  const base = { ruleId: RB05_RULE_ID, option, decisionState: RB05_DECISION.state } as const;
  if (option !== RB05_DECISION.recommendedDefault) {
    return { ...base, allowed: false, code: 'RB05_DECISION_NOT_APPROVED', blockingRights: [] };
  }
  const blocking = input.rights
    .map(right => ({ right, code: blockCode(right) }))
    .filter((row): row is { right: RaBoostRightFacts; code: Rb05Code } => row.code !== null);
  if (blocking.length === 0) {
    return { ...base, allowed: true, code: 'RB05_ALLOWED_NEW_PURCHASE', blockingRights: [] };
  }
  return {
    ...base,
    allowed: false,
    code: blocking[0].code,
    blockingRights: blocking.map(row => ({
      rightId: row.right.rightId,
      state: row.right.state,
      visitsRemaining: row.right.visitsRemaining
    }))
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
  if (input.validityDays !== RA_BOOST_VALIDITY_DAYS) blockers.push('VALIDITY_MISMATCH');
  if (input.visits !== RA_BOOST_VISITS) blockers.push('VISITS_MISMATCH');
  if (blockers.length) throw new Error(`RA_BOOST_PURCHASE_FACTS_REJECTED:${blockers.join(',')}`);
}
