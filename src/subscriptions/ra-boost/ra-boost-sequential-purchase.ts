import { RA_BOOST_AMOUNT_MINOR, RA_BOOST_PRODUCT_ID, RA_BOOST_VALIDITY_DAYS, RA_BOOST_VISITS } from './ra-boost-addon-binding';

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
  validityDays: RA_BOOST_VALIDITY_DAYS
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

/**
 * No synthetic PENDING_ACTIVATION_EXPIRED is produced any more: without a
 * provider-confirmed activation deadline there is nothing trustworthy to expire.
 * A pending instance simply has no right and every return stays refused.
 */
export type RaBoostLifecycleState =
  | 'PAYMENT_PENDING'
  | 'PENDING_ACTIVATION'
  | 'ACTIVE'
  | 'FROZEN'
  | 'EXPIRED'
  | 'REFUNDED'
  | 'CANCELLED'
  | 'REVOKED';

/** Only a read-back of the provider instance is accepted as anchor provenance. */
export type RaBoostAnchorProvenance = 'PROVIDER_INSTANCE_READBACK';

export interface RaBoostLifecycle {
  state: RaBoostLifecycleState;
  purchasedAt: string;
  /** Provider/instance start of the right; null while no trusted anchor exists. */
  activatesAt: string | null;
  /** Provider/instance end of the right; null while no trusted anchor exists. */
  expiresAt: string | null;
  /**
   * Deadline by which activation must happen. The current resolver exposes no
   * confirmed deadline, so it stays null instead of being derived from
   * `activationDays`. A null deadline never produces a synthetic expiry.
   */
  activationDeadline: string | null;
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
  /** Confirmed provider/instance anchor. Both anchors or neither. */
  activeFrom?: string | null;
  activeTo?: string | null;
  anchorProvenance?: RaBoostAnchorProvenance | null;
  /** Reference of the provider instance read-back that produced the anchors. */
  anchorEvidenceRef?: string | null;
}

const instant = (value: string, code: string): number => {
  const parsed = Date.parse(value);
  if (!Number.isFinite(parsed)) throw new Error(code);
  return parsed;
};

interface ConfirmedAnchors {
  from: number;
  to: number;
}

/**
 * Accepts only a complete pair of provider/instance anchors with provenance and
 * evidence. Missing, half-present, untrusted or inconsistent anchors are refused
 * instead of being replaced by a computed interval.
 */
const readConfirmedAnchors = (input: RaBoostLifecycleInput): ConfirmedAnchors | null => {
  const activeFrom = input.activeFrom;
  const activeTo = input.activeTo;
  if ((activeFrom === undefined || activeFrom === null)
    && (activeTo === undefined || activeTo === null)) return null;
  if (activeFrom === undefined || activeFrom === null
    || activeTo === undefined || activeTo === null) {
    throw new Error('RA_BOOST_ANCHORS_INCOMPLETE');
  }
  if (input.anchorProvenance !== 'PROVIDER_INSTANCE_READBACK') {
    throw new Error('RA_BOOST_ANCHORS_UNTRUSTED');
  }
  if (typeof input.anchorEvidenceRef !== 'string' || input.anchorEvidenceRef.trim().length === 0) {
    throw new Error('RA_BOOST_ANCHORS_EVIDENCE_MISSING');
  }
  const from = instant(activeFrom, 'RA_BOOST_ACTIVE_FROM_INVALID');
  const to = instant(activeTo, 'RA_BOOST_ACTIVE_TO_INVALID');
  if (to <= from) throw new Error('RA_BOOST_ANCHORS_INVALID');
  const purchasedAt = instant(input.purchasedAt, 'RA_BOOST_PURCHASED_AT_INVALID');
  if (from < purchasedAt) throw new Error('RA_BOOST_ANCHORS_BEFORE_PURCHASE');
  const span = to - from;
  // Providers express a seven-day right either exclusively (start + 7d) or
  // inclusively of the last millisecond (start + 7d - 1). Anything else is a
  // validity shift, never a silent extension.
  if (span !== RA_BOOST_VALIDITY_DAYS * DAY_MS && span !== RA_BOOST_VALIDITY_DAYS * DAY_MS - 1) {
    throw new Error('RA_BOOST_ANCHORS_VALIDITY_MISMATCH');
  }
  return { from, to };
};

const readVisitCounters = (input: RaBoostLifecycleInput): { total: number; remaining: number } => {
  if (!Number.isSafeInteger(input.visitsTotal) || input.visitsTotal !== RA_BOOST_VISITS) {
    throw new Error('RA_BOOST_VISITS_TOTAL_INVALID');
  }
  if (!Number.isSafeInteger(input.visitsConsumed)
    || input.visitsConsumed < 0
    || input.visitsConsumed > input.visitsTotal) {
    throw new Error('RA_BOOST_VISITS_CONSUMED_INVALID');
  }
  return { total: input.visitsTotal, remaining: input.visitsTotal - input.visitsConsumed };
};

/**
 * Lifecycle of the add-on. The term is taken only from confirmed provider
 * anchors; `activationDays` from the product terms is not turned into a trusted
 * waiting period because its provider semantics is not evidenced.
 */
export function resolveRaBoostLifecycle(input: RaBoostLifecycleInput): RaBoostLifecycle {
  const purchasedAt = instant(input.purchasedAt, 'RA_BOOST_PURCHASED_AT_INVALID');
  const now = instant(input.now, 'RA_BOOST_NOW_INVALID');
  const anchors = readConfirmedAnchors(input);
  const visits = readVisitCounters(input);
  const pendingState = input.instanceState === 'PENDING_ACTIVATION'
    || input.instanceState === 'CANCELLED_PRE_ACTIVATION';
  if (pendingState && anchors) throw new Error('RA_BOOST_ANCHORS_UNEXPECTED_FOR_PENDING');

  const base = {
    purchasedAt: new Date(purchasedAt).toISOString(),
    activatesAt: anchors ? new Date(anchors.from).toISOString() : null,
    expiresAt: anchors ? new Date(anchors.to).toISOString() : null,
    activationDeadline: null,
    visitsTotal: visits.total,
    visitsRemaining: visits.remaining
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
      return { ...base, state: 'PENDING_ACTIVATION', blockers: ['RA_BOOST_ACTIVATION_PENDING'] };
    case 'ACTIVE': {
      if (!anchors) throw new Error('RA_BOOST_ACTIVE_ANCHORS_REQUIRED');
      // A provider ACTIVE state with a future start is inconsistent: refuse the
      // return as pending instead of treating the future instant as active.
      if (now < anchors.from) {
        return { ...base, state: 'PENDING_ACTIVATION', blockers: ['RA_BOOST_ACTIVATION_PENDING'] };
      }
      // Boundary is fail-closed: at exactly activeTo the right is already gone,
      // so a provider-inclusive last instant is never silently widened.
      if (now >= anchors.to) {
        return { ...base, state: 'EXPIRED', blockers: ['RA_BOOST_EXPIRED'] };
      }
      return { ...base, state: 'ACTIVE', blockers: [] };
    }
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

/**
 * Immutable record of one successful return. Tenant, client, purchase, original
 * target and the semantic operation id are stored together so a replay can be
 * checked against the original operation instead of the caller's new request.
 */
export interface RaBoostReturnRecord {
  purchaseKey: string;
  returnKey: string;
  tenantId: string;
  providerClientId: string;
  exerciseId: string;
  startsAt: string;
  bookingKind: RaBoostBookingKind;
  operationId: string;
  recordedAt: string;
}

export interface RaBoostReturnRequest {
  tenantId: string;
  providerClientId: string;
  exerciseId: string;
  startsAt: string;
  bookingKind: RaBoostBookingKind;
  /** Stable id of the semantic return operation; a retry keeps the same id. */
  operationId: string;
}

export type RaBoostReturnCode =
  | 'RA_BOOST_RETURN_ALLOWED'
  | 'RA_BOOST_RETURN_REPLAYED'
  | 'RA_BOOST_RETURN_RECORD_CONFLICT'
  | 'RA_BOOST_PAYMENT_PENDING'
  | 'RA_BOOST_ACTIVATION_PENDING'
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

const requiredIdentity = (value: string, code: string): void => {
  if (typeof value !== 'string' || value.trim().length === 0) throw new Error(code);
};

/** The purchase intent must carry the exact canonical product and activity. */
export function assertRaBoostPurchaseIntent(intent: RaBoostPurchaseIntent): void {
  if (intent.providerProductId !== RA_BOOST_PRODUCT_ID) throw new Error('RA_BOOST_INTENT_PRODUCT_MISMATCH');
  if (intent.productAmountMinor !== RA_BOOST_AMOUNT_MINOR) throw new Error('RA_BOOST_INTENT_AMOUNT_MISMATCH');
  requiredIdentity(intent.intentId, 'RA_BOOST_INTENT_ID_REQUIRED');
  requiredIdentity(intent.purchaseKey, 'RA_BOOST_INTENT_KEY_REQUIRED');
  requiredIdentity(intent.activity.tenantId, 'RA_BOOST_INTENT_TENANT_REQUIRED');
  requiredIdentity(intent.activity.providerClientId, 'RA_BOOST_INTENT_CLIENT_REQUIRED');
  requiredIdentity(intent.activity.exerciseId, 'RA_BOOST_INTENT_ACTIVITY_REQUIRED');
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

const sameActivity = (
  left: Pick<RaBoostActivityRef, 'tenantId' | 'providerClientId' | 'exerciseId' | 'startsAt' | 'bookingKind'>,
  right: Pick<RaBoostActivityRef, 'tenantId' | 'providerClientId' | 'exerciseId' | 'startsAt' | 'bookingKind'>
): boolean => left.tenantId === right.tenantId
  && left.providerClientId === right.providerClientId
  && left.exerciseId === right.exerciseId
  && left.startsAt === right.startsAt
  && left.bookingKind === right.bookingKind;

/**
 * Return to the original activity.
 *
 * Order is deliberate: the immutable original target and every stored record of
 * this purchase are checked before the replay shortcut, and counters are
 * validated before any positive verdict. Only an exact replay of a previously
 * successful operation returns usage 0 after expiry.
 */
export function resolveRaBoostActivityReturn(input: {
  intent: RaBoostPurchaseIntent;
  lifecycle: RaBoostLifecycle;
  request: RaBoostReturnRequest;
  returns?: readonly RaBoostReturnRecord[];
}): RaBoostReturnVerdict {
  const { intent, lifecycle, request } = input;
  assertRaBoostPurchaseIntent(intent);
  requiredIdentity(request.operationId, 'RA_BOOST_RETURN_OPERATION_REQUIRED');

  if (request.tenantId !== intent.activity.tenantId
    || request.providerClientId !== intent.activity.providerClientId) {
    return denied('RA_BOOST_FOREIGN_OWNER', intent.purchaseKey);
  }
  if (request.exerciseId !== intent.activity.exerciseId
    || request.startsAt !== intent.activity.startsAt
    || request.bookingKind !== intent.activity.bookingKind) {
    return denied('RA_BOOST_ACTIVITY_MISMATCH', intent.purchaseKey);
  }
  if (!Number.isSafeInteger(lifecycle.visitsTotal)
    || lifecycle.visitsTotal !== RA_BOOST_VISITS
    || !Number.isSafeInteger(lifecycle.visitsRemaining)
    || lifecycle.visitsRemaining < 0
    || lifecycle.visitsRemaining > RA_BOOST_VISITS) {
    throw new Error('RA_BOOST_VISITS_COUNTER_INVALID');
  }
  if (lifecycle.state === 'ACTIVE'
    && (!Number.isFinite(Date.parse(String(lifecycle.activatesAt)))
      || !Number.isFinite(Date.parse(String(lifecycle.expiresAt))))) {
    throw new Error('RA_BOOST_ACTIVE_ANCHORS_REQUIRED');
  }

  const stored = (input.returns ?? []).filter(row => row.purchaseKey === intent.purchaseKey);
  for (const row of stored) {
    // A stored row that disagrees with the immutable original cannot be used as
    // a replay proof. Refuse it and require reconciliation instead.
    if (row.tenantId !== intent.activity.tenantId
      || row.providerClientId !== intent.activity.providerClientId
      || row.exerciseId !== intent.activity.exerciseId
      || row.startsAt !== intent.activity.startsAt
      || row.bookingKind !== intent.activity.bookingKind) {
      return denied('RA_BOOST_RETURN_RECORD_CONFLICT', intent.purchaseKey, intent.activity);
    }
  }

  // Exact readback of the same semantic operation: no admission, no new debit,
  // even when the right has already expired.
  const replay = stored.find(row => row.operationId === request.operationId);
  if (replay) {
    return { ...denied('RA_BOOST_RETURN_REPLAYED', intent.purchaseKey, intent.activity), allowed: true, replayed: true };
  }

  if (lifecycle.state === 'PAYMENT_PENDING') return denied('RA_BOOST_PAYMENT_PENDING', intent.purchaseKey);
  if (lifecycle.state === 'PENDING_ACTIVATION') return denied('RA_BOOST_ACTIVATION_PENDING', intent.purchaseKey);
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
