import { createHash } from 'node:crypto';
import { RESIDENCY_PRODUCT_ID } from '../subscriptions/residency-booking-policy';
import { PAID_RESIDENCY_ORDER_AMOUNT_MINOR } from '../subscriptions/residency-provider-observation';
import type {
  TournamentServerBookingAdmission,
  TournamentServerBookingAttempt,
  TournamentServerBookingPrice,
  TournamentServerBookingState
} from './tournament-server-booking';
import type { SubscriptionShadowQuoteResult } from '../subscriptions/subscriptions.types';

/**
 * Sequential residency purchase for an ordinary tournament.
 *
 * This module is the missing link between (1) the paid residency purchase, (2) the
 * CUP-issued right, (3) the original tournament and (4) the existing server-owned
 * tournament booking attempt. It deliberately does not price anything: the caller
 * supplies the authoritative CUP shadow quote, and this adapter only proves that the
 * quote belongs to that purchase, that right and that exact tournament, then exposes
 * the quote's own base/discount/final values as the booking price.
 *
 * The existing `TournamentServerBookingCoordinator` still performs the booking and
 * the checkout. `applyResidencyTournamentDecision` only replaces the admission price
 * after the decision is READY/BOOKED/PAYMENT_PENDING; refusals and conflicts throw
 * before any provider call. No new route, collection, provider call or price formula
 * is introduced here.
 */

const ID = /^[A-Za-z0-9._:-]{1,200}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const SHA256 = /^[a-f0-9]{64}$/;
const QUOTE_MAX_AGE_MS = 30_000;
const QUOTE_FUTURE_TOLERANCE_MS = 5_000;

const stable = (value: unknown): unknown => Array.isArray(value)
  ? value.map(stable)
  : value && typeof value === 'object'
    ? Object.fromEntries(Object.keys(value as object).sort().map(key => [key, stable((value as Record<string, unknown>)[key])]))
    : value;
export const residencyTournamentDigest = (value: unknown): string =>
  createHash('sha256').update(JSON.stringify(stable(value))).digest('hex');

const instant = (value: unknown): value is string => typeof value === 'string'
  && Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value;
const safeInteger = (value: unknown, minimum = 0): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= minimum;

/** CUP-verified union of the durable LK order and the issued right; never client-supplied. */
export interface ResidencyTournamentPurchase {
  /** Durable LK residency order id. */
  orderId: string;
  /** Hash of the exact original order request. It binds a replay to the same purchase. */
  requestHash: string;
  returnTarget: 'lk1tournament';
  productId: string;
  providerTransactionId: string;
  paidAt: string;
  amountMinor: number;
  currency: 'RUB';
  clientId: string;
  clientSubscriptionId: string;
  subscriptionInstanceId: string;
  activeFrom: string;
  activeTo: string;
  /** Tournament that was selected before the purchase; this is the LK order snapshot. */
  originalTarget: ResidencyTournamentOriginalTarget;
}

export interface ResidencyTournamentOriginalTarget {
  tournamentId: string;
  exerciseId: string;
  /** Viva studio id; the LK order calls this field stationId. */
  stationId: string;
  startsAt: string;
  endsAt: string;
  /** LK order digest of the full original target snapshot (audit/replay, not the CUP target digest). */
  digest: string;
}

export interface ResidencyTournamentTarget {
  tournamentId: string;
  exerciseId: string;
  /** Viva studio id of the canonical CUP target. */
  studioId: string;
  startsAt: string;
  endsAt: string;
  basePriceMinor: number;
  /** Digest computed with `residencyTournamentDigest` over these exact fields. */
  targetDigest: string;
}

export interface ResidencyTournamentQuoteBenefit {
  kind: string;
  basePriceMinor: number | null;
  discountMinor: number;
  finalPriceMinor: number | null;
  currency: 'RUB';
}

/** Narrow view of the existing CUP shadow quote; this adapter never evaluates a policy itself. */
export interface ResidencyTournamentQuote {
  action: 'BOOK_TOURNAMENT';
  targetDigest: string;
  subscriptionInstanceId: string;
  eligible: boolean;
  blockers: ReadonlyArray<{ code: string }>;
  benefit: ResidencyTournamentQuoteBenefit | null;
  policyVersion: number;
  policyDigest: string;
  evaluatedAt: string;
}

/** Maps the existing authoritative CUP shadow quote without evaluating or rounding anything. */
export function residencyTournamentQuoteFromShadow(
  result: SubscriptionShadowQuoteResult,
  targetDigest: string
): ResidencyTournamentQuote {
  if (!safeInteger(result.policyVersion, 1) || !result.policyDigest) {
    throw new ResidencyTournamentBookingError(
      'RESIDENCY_TOURNAMENT_QUOTE_MISMATCH', 409, 'Версия правил расчёта не подтверждена.'
    );
  }
  return {
    action: 'BOOK_TOURNAMENT',
    targetDigest,
    subscriptionInstanceId: result.subscriptionInstanceId,
    eligible: result.eligible,
    blockers: result.blockers.map(({ code }) => ({ code })),
    benefit: result.benefit ? {
      kind: result.benefit.kind,
      basePriceMinor: result.benefit.basePriceMinor,
      discountMinor: result.benefit.discountMinor,
      finalPriceMinor: result.benefit.finalPriceMinor,
      currency: 'RUB'
    } : null,
    policyVersion: result.policyVersion,
    policyDigest: result.policyDigest,
    evaluatedAt: result.evaluatedAt
  };
}

export type ResidencyTournamentAttempt = Pick<TournamentServerBookingAttempt,
  '_id' | 'tournamentId' | 'clientId' | 'exerciseId' | 'studioId' | 'state' | 'generation' |
  'idempotencyKey' | 'price' | 'bookingId' | 'payment'>;

export interface ResidencyTournamentBinding {
  orderId: string;
  requestHash: string;
  providerTransactionId: string;
  clientId: string;
  clientSubscriptionId: string;
  subscriptionInstanceId: string;
  tournamentId: string;
  exerciseId: string;
  originalTargetDigest: string;
  targetDigest: string;
  quoteDigest: string;
  priceDigest: string;
  bindingDigest: string;
}

export interface ResidencyTournamentAttemptView {
  id: string;
  state: TournamentServerBookingState;
  generation: number;
  bookingId: string | null;
  paymentUrl: string | null;
  toPayMinor: number | null;
}

export type ResidencyTournamentRefusalCode =
  | 'RESIDENCY_TOURNAMENT_PURCHASE_INVALID'
  | 'RESIDENCY_TOURNAMENT_TARGET_INVALID'
  | 'RESIDENCY_TOURNAMENT_TARGET_CHANGED'
  | 'RESIDENCY_TOURNAMENT_LEVEL_REFUSED'
  | 'RESIDENCY_TOURNAMENT_LEVEL_NOT_ENFORCED'
  | 'RESIDENCY_TOURNAMENT_RIGHT_NOT_ACTIVE'
  | 'RESIDENCY_TOURNAMENT_RIGHT_WINDOW_SHORT'
  | 'RESIDENCY_TOURNAMENT_QUOTE_INELIGIBLE'
  | 'RESIDENCY_TOURNAMENT_QUOTE_STALE'
  | 'RESIDENCY_TOURNAMENT_QUOTE_MISMATCH'
  | 'RESIDENCY_TOURNAMENT_BENEFIT_NOT_APPLIED'
  | 'RESIDENCY_TOURNAMENT_PRICE_NOT_CONFIGURED'
  | 'RESIDENCY_TOURNAMENT_PRICE_MISMATCH';

export type ResidencyTournamentConflictCode =
  | 'RESIDENCY_TOURNAMENT_ATTEMPT_PRICE_MISMATCH'
  | 'RESIDENCY_TOURNAMENT_ATTEMPT_TARGET_MISMATCH'
  | 'RESIDENCY_TOURNAMENT_ATTEMPT_TERMINAL'
  | 'RESIDENCY_TOURNAMENT_ATTEMPT_BINDING_MISMATCH';

export type ResidencyTournamentBookingDecision =
  | { state: 'PASS_THROUGH'; reason: 'NO_RESIDENCY_PURCHASE' }
  | { state: 'READY'; continuation: 'START' | 'RESUME'; price: TournamentServerBookingPrice;
    binding: ResidencyTournamentBinding; attempt?: ResidencyTournamentAttemptView }
  | { state: 'BOOKED'; price: TournamentServerBookingPrice; binding: ResidencyTournamentBinding;
    bookingId: string; attempt: ResidencyTournamentAttemptView }
  | { state: 'PAYMENT_PENDING'; price: TournamentServerBookingPrice; binding: ResidencyTournamentBinding;
    toPayMinor: number; paymentUrl: string | null; attempt: ResidencyTournamentAttemptView }
  | { state: 'REFUSED'; code: ResidencyTournamentRefusalCode; message: string; binding?: ResidencyTournamentBinding }
  | { state: 'CONFLICT'; code: ResidencyTournamentConflictCode; message: string; binding?: ResidencyTournamentBinding };

export class ResidencyTournamentBookingError extends Error {
  constructor(readonly code: string, readonly httpStatus: number, message: string) {
    super(message);
    this.name = 'ResidencyTournamentBookingError';
  }
}

export interface ResidencyTournamentBookingInput {
  /** null/undefined is the ordinary tournament path and must stay untouched. */
  purchase: ResidencyTournamentPurchase | null | undefined;
  target: ResidencyTournamentTarget;
  admission: TournamentServerBookingAdmission;
  quote: ResidencyTournamentQuote;
  attempt?: ResidencyTournamentAttempt | null;
  now?: number;
}

function refused(code: ResidencyTournamentRefusalCode, message: string): ResidencyTournamentBookingDecision {
  return { state: 'REFUSED', code, message };
}

function conflict(code: ResidencyTournamentConflictCode, message: string): ResidencyTournamentBookingDecision {
  return { state: 'CONFLICT', code, message };
}

function purchaseValid(purchase: ResidencyTournamentPurchase): boolean {
  const original = purchase.originalTarget;
  return UUID.test(purchase.orderId) && SHA256.test(purchase.requestHash)
    && purchase.returnTarget === 'lk1tournament' && purchase.productId === RESIDENCY_PRODUCT_ID
    && ID.test(purchase.providerTransactionId) && instant(purchase.paidAt)
    && purchase.amountMinor === PAID_RESIDENCY_ORDER_AMOUNT_MINOR && purchase.currency === 'RUB'
    && ID.test(purchase.clientId) && UUID.test(purchase.clientSubscriptionId)
    && ID.test(purchase.subscriptionInstanceId) && instant(purchase.activeFrom) && instant(purchase.activeTo)
    && Date.parse(purchase.activeTo) > Date.parse(purchase.activeFrom)
    && !!original && ID.test(original.tournamentId) && ID.test(original.exerciseId) && ID.test(original.stationId)
    && instant(original.startsAt) && instant(original.endsAt) && SHA256.test(original.digest);
}

function targetValid(target: ResidencyTournamentTarget): boolean {
  return ID.test(target.tournamentId) && ID.test(target.exerciseId) && ID.test(target.studioId)
    && instant(target.startsAt) && instant(target.endsAt)
    && Date.parse(target.endsAt) > Date.parse(target.startsAt)
    && safeInteger(target.basePriceMinor)
    && SHA256.test(target.targetDigest);
}

function attemptView(attempt: ResidencyTournamentAttempt): ResidencyTournamentAttemptView {
  return {
    id: attempt._id,
    state: attempt.state,
    generation: attempt.generation,
    bookingId: attempt.bookingId,
    paymentUrl: attempt.payment?.paymentUrl ?? null,
    toPayMinor: attempt.payment?.toPayMinor ?? null
  };
}

/**
 * Resolves the exact sequential-tournament continuation. The order of checks is
 * deliberate: the immutable purchase/right/target binding is proved before the
 * quote is accepted, and an existing attempt is never repriced.
 */
export function resolveResidencyTournamentBooking(
  input: ResidencyTournamentBookingInput
): ResidencyTournamentBookingDecision {
  const { purchase, target, admission, quote } = input;
  if (!purchase) return { state: 'PASS_THROUGH', reason: 'NO_RESIDENCY_PURCHASE' };
  if (!purchaseValid(purchase)) return refused('RESIDENCY_TOURNAMENT_PURCHASE_INVALID', 'Данные покупки резидентства не подтверждены.');
  if (!targetValid(target)) return refused('RESIDENCY_TOURNAMENT_TARGET_INVALID', 'Параметры исходного турнира не подтверждены.');
  if (purchase.originalTarget.tournamentId !== target.tournamentId
    || purchase.originalTarget.exerciseId !== target.exerciseId
    || purchase.originalTarget.stationId !== target.studioId
    || purchase.originalTarget.startsAt !== target.startsAt
    || purchase.originalTarget.endsAt !== target.endsAt) {
    return refused('RESIDENCY_TOURNAMENT_TARGET_CHANGED', 'Исходный турнир изменился после покупки.');
  }
  if (admission.tournamentId !== target.tournamentId || admission.exerciseId !== target.exerciseId
    || admission.studioId !== target.studioId || admission.actor.clientId !== purchase.clientId) {
    return refused('RESIDENCY_TOURNAMENT_TARGET_CHANGED', 'Допуск относится к другому турниру или игроку.');
  }
  if (admission.levelMode !== 'ENFORCE') {
    return refused('RESIDENCY_TOURNAMENT_LEVEL_NOT_ENFORCED', 'Запись доступна только при включённой проверке уровня.');
  }
  if (!admission.decision.allowed) {
    return refused('RESIDENCY_TOURNAMENT_LEVEL_REFUSED', admission.decision.message);
  }
  if (admission.otherRefusal) {
    return refused('RESIDENCY_TOURNAMENT_LEVEL_REFUSED', admission.otherRefusal.message);
  }
  if (!admission.price) return refused('RESIDENCY_TOURNAMENT_PRICE_NOT_CONFIGURED', 'Цена турнира не настроена.');
  // The CUP tournament booking price is the single base for both the admission and the quote.
  if (admission.price.baseAmountMinor !== target.basePriceMinor) {
    return refused('RESIDENCY_TOURNAMENT_PRICE_MISMATCH', 'Базовая цена турнира изменилась.');
  }

  const now = input.now ?? Date.now();
  const startsAt = Date.parse(target.startsAt);
  const endsAt = Date.parse(target.endsAt);
  const activeFrom = Date.parse(purchase.activeFrom);
  const activeTo = Date.parse(purchase.activeTo);
  if (startsAt <= now) return refused('RESIDENCY_TOURNAMENT_TARGET_CHANGED', 'Исходный турнир уже начался.');
  if (now < activeFrom || now >= activeTo) return refused('RESIDENCY_TOURNAMENT_RIGHT_NOT_ACTIVE', 'Право резидента не действует.');
  if (activeTo < endsAt) return refused('RESIDENCY_TOURNAMENT_RIGHT_WINDOW_SHORT', 'Право резидента не покрывает весь турнир.');
  if (Date.parse(purchase.paidAt) > now + QUOTE_FUTURE_TOLERANCE_MS) {
    return refused('RESIDENCY_TOURNAMENT_PURCHASE_INVALID', 'Дата оплаты находится в будущем.');
  }

  if (quote.action !== 'BOOK_TOURNAMENT' || quote.targetDigest !== target.targetDigest
    || quote.subscriptionInstanceId !== purchase.subscriptionInstanceId) {
    return refused('RESIDENCY_TOURNAMENT_QUOTE_MISMATCH', 'Расчёт относится к другой покупке или турниру.');
  }
  if (!safeInteger(quote.policyVersion, 1) || typeof quote.policyDigest !== 'string' || !quote.policyDigest.trim()) {
    return refused('RESIDENCY_TOURNAMENT_QUOTE_MISMATCH', 'Версия правил расчёта не подтверждена.');
  }
  const evaluatedAt = Date.parse(quote.evaluatedAt);
  if (!Number.isFinite(evaluatedAt) || evaluatedAt > now + QUOTE_FUTURE_TOLERANCE_MS
    || now - evaluatedAt > QUOTE_MAX_AGE_MS) {
    return refused('RESIDENCY_TOURNAMENT_QUOTE_STALE', 'Расчёт скидки устарел.');
  }
  if (!quote.eligible || quote.blockers.length > 0) {
    return refused('RESIDENCY_TOURNAMENT_QUOTE_INELIGIBLE', quote.blockers[0]?.code ?? 'RESIDENCY_TOURNAMENT_QUOTE_INELIGIBLE');
  }
  const benefit = quote.benefit;
  if (!benefit || benefit.kind === 'NONE' || benefit.kind === 'DISABLED') {
    return refused('RESIDENCY_TOURNAMENT_BENEFIT_NOT_APPLIED', 'Тариф резидента не применяется к этому турниру.');
  }
  if (!safeInteger(benefit.basePriceMinor) || benefit.basePriceMinor !== target.basePriceMinor
    || benefit.basePriceMinor !== admission.price.baseAmountMinor) {
    return refused('RESIDENCY_TOURNAMENT_PRICE_MISMATCH', 'Базовая цена в расчёте не совпадает с турниром.');
  }
  if (!safeInteger(benefit.discountMinor) || !safeInteger(benefit.finalPriceMinor)
    || benefit.currency !== 'RUB' || benefit.discountMinor > benefit.basePriceMinor
    || benefit.finalPriceMinor !== benefit.basePriceMinor - benefit.discountMinor) {
    return refused('RESIDENCY_TOURNAMENT_QUOTE_MISMATCH', 'Итоговая цена в расчёте не согласована.');
  }
  if (benefit.basePriceMinor > 0 && benefit.discountMinor === 0) {
    return refused('RESIDENCY_TOURNAMENT_BENEFIT_NOT_APPLIED', 'Расчёт не применил скидку резидента.');
  }

  const price: TournamentServerBookingPrice = {
    baseAmountMinor: benefit.basePriceMinor,
    discountMinor: benefit.discountMinor,
    discountReason: `Residency ${purchase.orderId}`,
    productId: RESIDENCY_PRODUCT_ID
  };
  const quoteDigest = residencyTournamentDigest({
    action: quote.action, targetDigest: quote.targetDigest, subscriptionInstanceId: quote.subscriptionInstanceId,
    eligible: quote.eligible, blockers: quote.blockers, benefit, policyVersion: quote.policyVersion,
    policyDigest: quote.policyDigest, evaluatedAt: quote.evaluatedAt
  });
  const priceDigest = residencyTournamentDigest(price);
  const core = {
    orderId: purchase.orderId, requestHash: purchase.requestHash,
    providerTransactionId: purchase.providerTransactionId, clientId: purchase.clientId,
    clientSubscriptionId: purchase.clientSubscriptionId, subscriptionInstanceId: purchase.subscriptionInstanceId,
    tournamentId: target.tournamentId, exerciseId: target.exerciseId,
    originalTargetDigest: purchase.originalTarget.digest, targetDigest: target.targetDigest,
    quoteDigest, priceDigest
  };
  const binding: ResidencyTournamentBinding = { ...core, bindingDigest: residencyTournamentDigest(core) };

  const attempt = input.attempt;
  if (!attempt) return { state: 'READY', continuation: 'START', price, binding };
  if (attempt._id !== `${target.tournamentId}:${purchase.clientId}` || attempt.tournamentId !== target.tournamentId
    || attempt.clientId !== purchase.clientId || attempt.exerciseId !== target.exerciseId
    || attempt.studioId !== target.studioId) {
    return conflict('RESIDENCY_TOURNAMENT_ATTEMPT_TARGET_MISMATCH', 'Существующая попытка относится к другому турниру.');
  }
  if (attempt.price.baseAmountMinor !== price.baseAmountMinor
    || attempt.price.discountMinor !== price.discountMinor
    || attempt.price.discountReason !== price.discountReason
    || attempt.price.productId !== price.productId) {
    return conflict('RESIDENCY_TOURNAMENT_ATTEMPT_PRICE_MISMATCH', 'Существующая попытка уже имеет другую цену.');
  }
  switch (attempt.state) {
    case 'CONFIRMED':
      return attempt.bookingId && ID.test(attempt.bookingId)
        ? { state: 'BOOKED', price, binding, bookingId: attempt.bookingId, attempt: attemptView(attempt) }
        : conflict('RESIDENCY_TOURNAMENT_ATTEMPT_BINDING_MISMATCH', 'Подтверждённая попытка не содержит записи.');
    case 'PAYMENT_PENDING':
      return attempt.payment && safeInteger(attempt.payment.toPayMinor)
        ? { state: 'PAYMENT_PENDING', price, binding, toPayMinor: attempt.payment.toPayMinor,
          paymentUrl: attempt.payment.paymentUrl, attempt: attemptView(attempt) }
        : conflict('RESIDENCY_TOURNAMENT_ATTEMPT_BINDING_MISMATCH', 'Ожидающая оплата не содержит суммы.');
    case 'REJECTED':
    case 'FAILED':
      return conflict('RESIDENCY_TOURNAMENT_ATTEMPT_TERMINAL', 'Существующая попытка завершилась отказом.');
    case 'ADMITTED':
    case 'BOOKING':
    case 'BOOKING_UNKNOWN':
    case 'BOOKED':
    case 'PAYMENT_CREATING':
    case 'PAYMENT_UNKNOWN':
      return { state: 'READY', continuation: 'RESUME', price, binding, attempt: attemptView(attempt) };
    default:
      return conflict('RESIDENCY_TOURNAMENT_ATTEMPT_BINDING_MISMATCH', 'Состояние попытки не поддерживается.');
  }
}

/**
 * Maps an accepted decision onto the existing server-booking admission. The caller
 * must not call the coordinator for REFUSED/CONFLICT: this function throws first.
 * PASS_THROUGH keeps the organizer-configured price untouched.
 */
export function applyResidencyTournamentDecision(
  admission: TournamentServerBookingAdmission,
  decision: ResidencyTournamentBookingDecision
): TournamentServerBookingAdmission {
  if (decision.state === 'PASS_THROUGH') return admission;
  if (decision.state === 'REFUSED' || decision.state === 'CONFLICT') {
    throw new ResidencyTournamentBookingError(decision.code, decision.state === 'CONFLICT' ? 409 : 403, decision.message);
  }
  return { ...admission, price: decision.price };
}
