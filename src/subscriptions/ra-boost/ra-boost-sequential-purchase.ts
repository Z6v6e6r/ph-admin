import { RA_BOOST_ACTIVATION_DAYS, RA_BOOST_AMOUNT_MINOR, RA_BOOST_PRODUCT_ID, RA_BOOST_VALIDITY_DAYS, RA_BOOST_VISITS } from './ra-boost-addon-binding';

/**
 * Sequential purchase of the RA Boost add-on:
 * purchase -> waiting for activation -> ACTIVE -> return to the original activity.
 *
 * The product is paid once. The participation price stays a separate quote and the
 * return to the original booking never opens a second payment or a second visit.
 */

const DAY_MS = 86400000;

export const RA_BOOST_RETURN_CONTRACT = Object.freeze({
  contextKind: 'RA_BOOST_ACTIVITY_RETURN' as const,
  productChargeOnReturnMinor: 0,
  participationPricing: 'SEPARATE_BEST_PRICE' as const,
  usageUnitsPerReturn: 1,
  requiresSecondPayment: false,
  requiresSameActivity: true,
  productAmountMinor: RA_BOOST_AMOUNT_MINOR,
  visits: RA_BOOST_VISITS,
  validityDays: RA_BOOST_VALIDITY_DAYS,
  activationDays: RA_BOOST_ACTIVATION_DAYS
});

export type RaBoostInstanceState =
  | 'PENDING_ACTIVATION'
  | 'ACTIVE'
  | 'FROZEN'
  | 'EXPIRED'
  | 'REFUNDED'
  | 'CANCELLED_PRE_ACTIVATION'
  | 'CANCELLED'
  | 'REVOKED';

export type RaBoostLifecycleState =
  | 'PAYMENT_PENDING'
  | 'PENDING_ACTIVATION'
  | 'PENDING_ACTIVATION_EXPIRED'
  | 'ACTIVE'
  | 'FROZEN'
  | 'EXPIRED'
  | 'REFUNDED'
  | 'CANCELLED'
  | 'REVOKED';

export interface RaBoostLifecycle {
  state: RaBoostLifecycleState;
  purchasedAt: string;
  activatesAt: string;
  activationDeadline: string;
  expiresAt: string;
  visitsTotal: number;
  visitsRemaining: number;
  blockers: readonly string[];
}

export interface RaBoostLifecycleInput {
  paymentConfirmed: boolean;
  purchasedAt: string;
  now: string;
  instanceState: RaBoostInstanceState;
  visitsTotal: number;
  visitsConsumed: number;
  refundPending?: boolean;
  activationDays?: number;
  validityDays?: number;
}

const instant = (value: string, code: string): number => {
  const parsed = Date.parse(value);
  if (!Number.isFinite(parsed)) throw new Error(code);
  return parsed;
};

/**
 * Activation starts after the provider activation delay, validity runs from
 * activation. Both anchors are recorded so the caller can show the exact deadline.
 */
export function resolveRaBoostLifecycle(input: RaBoostLifecycleInput): RaBoostLifecycle {
  const purchasedAt = instant(input.purchasedAt, 'RA_BOOST_PURCHASED_AT_INVALID');
  const now = instant(input.now, 'RA_BOOST_NOW_INVALID');
  const activationDays = input.activationDays ?? RA_BOOST_ACTIVATION_DAYS;
  const validityDays = input.validityDays ?? RA_BOOST_VALIDITY_DAYS;
  const activatesAt = purchasedAt + activationDays * DAY_MS;
  const expiresAt = activatesAt + validityDays * DAY_MS;
  const visitsTotal = Number.isSafeInteger(input.visitsTotal) ? input.visitsTotal : RA_BOOST_VISITS;
  const visitsRemaining = Math.max(0, visitsTotal - Math.max(0, input.visitsConsumed));
  const base = {
    purchasedAt: new Date(purchasedAt).toISOString(),
    activatesAt: new Date(activatesAt).toISOString(),
    activationDeadline: new Date(activatesAt).toISOString(),
    expiresAt: new Date(expiresAt).toISOString(),
    visitsTotal,
    visitsRemaining
  };
  if (!input.paymentConfirmed) {
    return { ...base, state: 'PAYMENT_PENDING', blockers: ['RA_BOOST_PAYMENT_PENDING'] };
  }
  if (input.refundPending) {
    return { ...base, state: 'REFUNDED', blockers: ['RA_BOOST_REFUND_PENDING'] };
  }
  switch (input.instanceState) {
    case 'REFUNDED':
      return { ...base, state: 'REFUNDED', blockers: ['RA_BOOST_REFUNDED'] };
    case 'CANCELLED':
    case 'CANCELLED_PRE_ACTIVATION':
      return { ...base, state: 'CANCELLED', blockers: ['RA_BOOST_CANCELLED'] };
    case 'REVOKED':
      return { ...base, state: 'REVOKED', blockers: ['RA_BOOST_REVOKED'] };
    case 'FROZEN':
      return { ...base, state: 'FROZEN', blockers: ['RA_BOOST_FROZEN'] };
    case 'EXPIRED':
      return { ...base, state: 'EXPIRED', blockers: ['RA_BOOST_EXPIRED'] };
    case 'PENDING_ACTIVATION':
      return now < activatesAt
        ? { ...base, state: 'PENDING_ACTIVATION', blockers: ['RA_BOOST_ACTIVATION_PENDING'] }
        : { ...base, state: 'PENDING_ACTIVATION_EXPIRED', blockers: ['RA_BOOST_ACTIVATION_DEADLINE_PASSED'] };
    case 'ACTIVE':
      if (now < activatesAt) return { ...base, state: 'PENDING_ACTIVATION', blockers: ['RA_BOOST_ACTIVATION_PENDING'] };
      if (now >= expiresAt) return { ...base, state: 'EXPIRED', blockers: ['RA_BOOST_EXPIRED'] };
      return { ...base, state: 'ACTIVE', blockers: [] };
  }
}

export type RaBoostBookingKind = 'GAME' | 'GROUP_TRAINING' | 'TOURNAMENT';

export interface RaBoostActivityRef {
  tenantId: string;
  providerClientId: string;
  exerciseId: string;
  startsAt: string;
  bookingKind: RaBoostBookingKind;
}

export interface RaBoostPurchaseIntent {
  intentId: string;
  purchaseKey: string;
  providerProductId: string;
  productAmountMinor: number;
  purchasedAt: string;
  activity: RaBoostActivityRef;
}

export interface RaBoostReturnRecord {
  purchaseKey: string;
  returnKey: string;
  exerciseId: string;
  startsAt: string;
  bookingKind: RaBoostBookingKind;
  recordedAt: string;
}

export type RaBoostReturnCode =
  | 'RA_BOOST_RETURN_ALLOWED'
  | 'RA_BOOST_RETURN_REPLAYED'
  | 'RA_BOOST_PAYMENT_PENDING'
  | 'RA_BOOST_ACTIVATION_PENDING'
  | 'RA_BOOST_ACTIVATION_DEADLINE_PASSED'
  | 'RA_BOOST_NOT_ACTIVE'
  | 'RA_BOOST_FOREIGN_OWNER'
  | 'RA_BOOST_ACTIVITY_MISMATCH'
  | 'RA_BOOST_VISITS_EXHAUSTED';

export interface RaBoostReturnVerdict {
  contextKind: typeof RA_BOOST_RETURN_CONTRACT.contextKind;
  allowed: boolean;
  code: RaBoostReturnCode;
  purchaseKey: string;
  activity: RaBoostActivityRef | null;
  productChargeMinor: 0;
  participationPricing: typeof RA_BOOST_RETURN_CONTRACT.participationPricing;
  usageUnits: 0 | 1;
  requiresSecondPayment: false;
  createsSecondVisit: false;
  replayed: boolean;
}

const denied = (
  code: RaBoostReturnCode,
  purchaseKey: string,
  activity: RaBoostActivityRef | null = null
): RaBoostReturnVerdict => ({
  contextKind: RA_BOOST_RETURN_CONTRACT.contextKind,
  allowed: false,
  code,
  purchaseKey,
  activity,
  productChargeMinor: 0,
  participationPricing: RA_BOOST_RETURN_CONTRACT.participationPricing,
  usageUnits: 0,
  requiresSecondPayment: false,
  createsSecondVisit: false,
  replayed: false
});

/** The purchase intent must carry the exact canonical product and activity. */
export function assertRaBoostPurchaseIntent(intent: RaBoostPurchaseIntent): void {
  if (intent.providerProductId !== RA_BOOST_PRODUCT_ID) throw new Error('RA_BOOST_INTENT_PRODUCT_MISMATCH');
  if (intent.productAmountMinor !== RA_BOOST_AMOUNT_MINOR) throw new Error('RA_BOOST_INTENT_AMOUNT_MISMATCH');
  if (!intent.purchaseKey) throw new Error('RA_BOOST_INTENT_KEY_REQUIRED');
  if (!Number.isFinite(Date.parse(intent.purchasedAt))) throw new Error('RA_BOOST_INTENT_PURCHASED_AT_INVALID');
  if (!Number.isFinite(Date.parse(intent.activity.startsAt))) throw new Error('RA_BOOST_INTENT_ACTIVITY_INVALID');
}

/**
 * Replay of the purchase itself. The same purchase key always resolves to the same
 * intent, so a lost acknowledgement cannot create a second charge.
 */
export function resolveRaBoostPurchaseReplay(input: {
  purchaseKey: string;
  existing: readonly { purchaseKey: string; intentId: string }[];
}): { replayed: boolean; intentId: string; purchaseKey: string } {
  const match = input.existing.find(row => row.purchaseKey === input.purchaseKey);
  return match
    ? { replayed: true, intentId: match.intentId, purchaseKey: match.purchaseKey }
    : { replayed: false, intentId: input.purchaseKey, purchaseKey: input.purchaseKey };
}

export function resolveRaBoostActivityReturn(input: {
  intent: RaBoostPurchaseIntent;
  lifecycle: RaBoostLifecycle;
  request: {
    tenantId: string;
    providerClientId: string;
    exerciseId: string;
    startsAt: string;
    bookingKind: RaBoostBookingKind;
  };
  returns?: readonly RaBoostReturnRecord[];
}): RaBoostReturnVerdict {
  const { intent, lifecycle, request } = input;
  assertRaBoostPurchaseIntent(intent);

  if (request.tenantId !== intent.activity.tenantId
    || request.providerClientId !== intent.activity.providerClientId) {
    return denied('RA_BOOST_FOREIGN_OWNER', intent.purchaseKey);
  }

  const replay = (input.returns ?? []).find(row => row.purchaseKey === intent.purchaseKey
    && row.exerciseId === request.exerciseId && row.startsAt === request.startsAt
    && row.bookingKind === request.bookingKind);
  if (replay) {
    return { ...denied('RA_BOOST_RETURN_REPLAYED', intent.purchaseKey, intent.activity), allowed: true, replayed: true };
  }

  if (request.exerciseId !== intent.activity.exerciseId
    || request.startsAt !== intent.activity.startsAt
    || request.bookingKind !== intent.activity.bookingKind) {
    return denied('RA_BOOST_ACTIVITY_MISMATCH', intent.purchaseKey);
  }

  if (lifecycle.state === 'PAYMENT_PENDING') return denied('RA_BOOST_PAYMENT_PENDING', intent.purchaseKey);
  if (lifecycle.state === 'PENDING_ACTIVATION') return denied('RA_BOOST_ACTIVATION_PENDING', intent.purchaseKey);
  if (lifecycle.state === 'PENDING_ACTIVATION_EXPIRED') {
    return denied('RA_BOOST_ACTIVATION_DEADLINE_PASSED', intent.purchaseKey);
  }
  if (lifecycle.state !== 'ACTIVE') return denied('RA_BOOST_NOT_ACTIVE', intent.purchaseKey);
  if (lifecycle.visitsRemaining < RA_BOOST_RETURN_CONTRACT.usageUnitsPerReturn) {
    return denied('RA_BOOST_VISITS_EXHAUSTED', intent.purchaseKey);
  }

  return {
    contextKind: RA_BOOST_RETURN_CONTRACT.contextKind,
    allowed: true,
    code: 'RA_BOOST_RETURN_ALLOWED',
    purchaseKey: intent.purchaseKey,
    activity: intent.activity,
    productChargeMinor: 0,
    participationPricing: RA_BOOST_RETURN_CONTRACT.participationPricing,
    usageUnits: 1,
    requiresSecondPayment: false,
    createsSecondVisit: false,
    replayed: false
  };
}
