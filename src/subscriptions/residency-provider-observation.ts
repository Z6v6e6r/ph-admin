import { createHash } from 'node:crypto';
import { ServiceUnavailableException } from '@nestjs/common';
import { RESIDENCY_PRODUCT_ID } from './residency-booking-policy';

export const PAID_RESIDENCY_ORDER_AMOUNT_MINOR = 79_000;

export type ProviderObject = Record<string, any>;
export const residencyDigest = (value: unknown): string => {
  const stable = (v: any): any => Array.isArray(v) ? v.map(stable) : v && typeof v === 'object'
    ? Object.fromEntries(Object.keys(v).sort().map(k => [k, stable(v[k])])) : v;
  return 'sha256:' + createHash('sha256').update(JSON.stringify(stable(value))).digest('hex');
};
export function residencyFailure(code: string): never {
  throw new ServiceUnavailableException({ code: 'RESIDENCY_SYNC_' + code });
}
export function residencyRemainingMS(deadline: number): number {
  const remaining = Math.floor(deadline - Date.now());
  if (!Number.isFinite(remaining) || remaining <= 0) residencyFailure('DEADLINE');
  return remaining;
}
/** Bounds read/setup waits; callers must also give cancellable I/O its remaining driver budget. */
export async function withinResidencyDeadline<T>(work: () => Promise<T>, deadline: number): Promise<T> {
  const remaining = residencyRemainingMS(deadline);
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([work(), new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => reject(new ServiceUnavailableException({ code: 'RESIDENCY_SYNC_DEADLINE' })), remaining);
    })]);
  } finally { if (timer) clearTimeout(timer); }
}
export const providerObject = (v: unknown): ProviderObject => {
  if (!v || typeof v !== 'object' || Array.isArray(v)) residencyFailure('PROVIDER_SHAPE');
  return v as ProviderObject;
};
export function exactProviderId(values: unknown[], expected?: string): string {
  const ids = values.filter(v => v !== undefined && v !== null);
  if (!ids.length || ids.some(v => typeof v !== 'string'
    || !/^[A-Za-z0-9][A-Za-z0-9._:-]{2,199}$/.test(v) || v !== ids[0])
    || (expected !== undefined && ids[0] !== expected)) residencyFailure('PROVIDER_IDENTITY');
  return ids[0] as string;
}
export function providerInstant(value: unknown): string {
  // Viva may return fractional seconds and a numeric zone. Never assume Moscow for zoneless data.
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/.test(value)) {
    residencyFailure('PROVIDER_TIMESTAMP');
  }
  const [year, month, day] = value.slice(0, 10).split('-').map(Number);
  const [hour, minute, second] = value.slice(11, 19).split(':').map(Number);
  const fraction = /\.(\d+)/.exec(value)?.[1] ?? '';
  const calendar = new Date(Date.UTC(year, month - 1, day));
  if (calendar.toISOString().slice(0, 10) !== value.slice(0, 10) || !Number.isFinite(Date.parse(value))
    || hour > 23 || minute > 59 || second > 59 || /[1-9]/.test(fraction.slice(3))) {
    residencyFailure('PROVIDER_TIMESTAMP');
  }
  return new Date(value).toISOString();
}

/** Parse provider timestamp components without assigning a zone to a naive DTO field. */
function providerTimestampParts(value: unknown) {
  if (typeof value !== 'string') residencyFailure('PROVIDER_TIMESTAMP');
  const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,9}))?(Z|([+-])(\d{2}):(\d{2}))?$/.exec(value);
  if (!m) residencyFailure('PROVIDER_TIMESTAMP');
  const [year, month, day, hour, minute, second] = m.slice(1, 7).map(Number);
  const fraction = (m[7] || '').padEnd(9, '0');
  const clock = new Date(0);
  clock.setUTCFullYear(year, month - 1, day); clock.setUTCHours(hour, minute, second, Number(fraction.slice(0, 3)));
  if (clock.getUTCFullYear() !== year || clock.getUTCMonth() !== month - 1 || clock.getUTCDate() !== day
    || hour > 23 || minute > 59 || second > 59
    || (m[8] && m[8] !== 'Z' && (Number(m[10]) > 14 || Number(m[11]) > 59
      || (Number(m[10]) === 14 && Number(m[11]) !== 0)))) residencyFailure('PROVIDER_TIMESTAMP');
  return { raw: value, match: m, clock, fraction };
}

/** Zoned financial issuance instant: exact ns evidence, floor export and ceil admission bound. */
export function providerPaymentInstant(value: unknown) {
  const { raw, match: m, clock, fraction } = providerTimestampParts(value);
  // RFC3339 -00:00 denotes an unknown local offset, not authoritative UTC.
  if (!m[8] || m[8] === '-00:00') residencyFailure('PAYMENT_TIMESTAMP_ZONE_REQUIRED');
  const offset = m[8] === 'Z' ? 0 : (m[9] === '+' ? 1 : -1) * (Number(m[10]) * 60 + Number(m[11]));
  const floorMs = clock.getTime() - offset * 60000;
  const remainder = BigInt(fraction.slice(3));
  return { raw, exactNs: (BigInt(floorMs) * 1000000n + remainder).toString(), floorMs,
    ceilMs: floorMs + (remainder > 0n ? 1 : 0), canonical: new Date(floorMs).toISOString() };
}

function rawProviderDate(value: unknown): string | null {
  if (value === undefined || value === null) return null;
  // Viva counters can expose a LocalDate. Keep it verbatim, never as a UTC instant.
  if (typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value)) {
    providerTimestampParts(value + 'T00:00:00'); // Calendar validation only; no zone assigned.
    return value;
  }
  providerTimestampParts(value); // Calendar/shape only. Never invent an offset for the provider field.
  return value as string;
}

export function residencyClientAliases(row: ProviderObject) {
  return [row.clientId, row.client?.id, row.client?.uuid, row.client?.clientId];
}

export function residencyTransactionAliases(subscription: ProviderObject) {
  return [subscription.transactionId, subscription.transactionUuid, subscription.transaction?.id, subscription.transaction?.uuid];
}

function residencyCancelled(row: ProviderObject) {
  return Boolean(row.cancelledAt || row.canceledAt || row.cancellationDate || row.cancelled || row.canceled
    || [row.status, row.state, row.processingStatus].some(value => /CANCEL|VOID|REVOK/i.test(String(value ?? ''))));
}

function residencyRefunded(row: ProviderObject) {
  if ((row.transactionRefunds != null && !Array.isArray(row.transactionRefunds))
    || (row.refundSum != null && (!Number.isSafeInteger(row.refundSum) || row.refundSum < 0))
    || (row.refunded != null && typeof row.refunded !== 'boolean')) residencyFailure('REFUND_SHAPE');
  return Boolean(row.refundedAt || row.refunded === true || Number(row.refundSum) > 0
    || (row.refundStatus != null && row.refundStatus !== 'NONE')
    || row.transactionRefunds?.some((refund: ProviderObject | null) => refund?.status !== 'FAILED'));
}

function depositLeg(leg: ProviderObject, amount: number): boolean {
  return !!leg && typeof leg === 'object' && !Array.isArray(leg) && leg.source === 'DEPOSIT'
    && leg.amountKopecks === amount
    && (leg.type === undefined || leg.type === 'DEPOSIT')
    && (leg.status === undefined || leg.status === 'PAID')
    && (leg.amount === undefined || leg.amount === amount)
    && (leg.currency == null || leg.currency === 'RUB');
}

function hasDepositMarker(t: ProviderObject): boolean {
  return (t.deposit != null && t.deposit !== 0)
    || (Array.isArray(t.paymentLegs) && t.paymentLegs.some(leg => leg?.source === 'DEPOSIT'));
}

/** Both full and split settlements must pass the deposit admission and bound-right readback. */
export function hasResidencyDepositFunding(t: ProviderObject): boolean {
  const amount = PAID_RESIDENCY_ORDER_AMOUNT_MINOR;
  const { products, paymentLegs, cardPaymentInfo, organization, deposit, toPay } = t;
  if (t.sum !== amount || t.discount !== 0 || !Array.isArray(products) || products.length !== 1
    || !Array.isArray(paymentLegs) || (organization != null && (typeof organization !== 'object'
      || Array.isArray(organization)))) return false;
  const [line] = products;
  if (!line || typeof line !== 'object' || Array.isArray(line) || line.type !== 'SUBSCRIPTION'
    || line.count !== 1 || line.cost !== amount || line.discount !== 0
    || [t.currency, line.currency, organization?.currency].some(c => c != null && c !== 'RUB')) return false;
  if (t.paymentMethod === 'NO_PAYMENT') {
    return toPay === 0 && deposit === amount && cardPaymentInfo == null
      && t.acquiringRrnCode == null && t.acquiringAuthCode == null
      && paymentLegs.length === 1 && depositLeg(paymentLegs[0], amount);
  }
  // In Viva toPay is the card remainder, not the discounted price of the subscription.
  if (t.paymentMethod !== 'SMS' || t.transactionFormat !== 'SUBSCRIPTION'
    || !Number.isSafeInteger(deposit) || deposit <= 0 || !Number.isSafeInteger(toPay) || toPay <= 0
    || deposit + toPay !== amount || paymentLegs.length !== 2 || t.possibleDoublePayment !== false
    || t.promoUsageOverLimit !== false || t.processingStatus != null || !Array.isArray(t.transactionRefunds)
    || (t.productsCount != null && t.productsCount !== 1)
    || (t.appliedPromotions != null && (!Array.isArray(t.appliedPromotions) || t.appliedPromotions.length))) return false;
  const debit = paymentLegs.find(leg => leg?.source === 'DEPOSIT');
  const online = paymentLegs.find(leg => leg?.source === 'CARD_ONLINE');
  return depositLeg(debit, deposit) && confirmedCardLeg(online, cardPaymentInfo, toPay)
    && (cardPaymentInfo.amount == null || cardPaymentInfo.amount === toPay)
    && [debit, online, cardPaymentInfo].every(row => !residencyCancelled(row) && !residencyRefunded(row));
}

// An issued complimentary pass is not a payment. Never infer it from a zero balance alone.
export function confirmedFreeResidency(t: ProviderObject, now: number): boolean {
  const amount = PAID_RESIDENCY_ORDER_AMOUNT_MINOR;
  if (t.status !== 'PAID' || t.paymentMethod !== 'NO_PAYMENT' || t.sum !== amount || t.discount !== amount
    || t.toPay !== 0 || (t.deposit != null && t.deposit !== 0) || !Array.isArray(t.products) || t.products.length !== 1
    || !Array.isArray(t.paymentLegs) || t.paymentLegs.length || t.cardPaymentInfo != null
    || t.acquiringAuthCode != null || t.acquiringRrnCode != null || t.possibleDoublePayment || t.promoUsageOverLimit
    || (t.organization != null && (typeof t.organization !== 'object' || Array.isArray(t.organization)))) return false;
  const line = providerObject(t.products[0]);
  if (line.type !== 'SUBSCRIPTION' || line.count !== 1 || line.cost !== amount || line.discount !== amount
    || [t.currency, line.currency, t.organization?.currency].some(c => c != null && c !== 'RUB')
    || [t, line].some(row => residencyCancelled(row) || residencyRefunded(row))) return false;
  exactProviderId([line.id, line.uuid, line.productId, line.product?.id, t.productId], RESIDENCY_PRODUCT_ID);
  const issued = providerPaymentInstant(t.paymentDate);
  return issued.ceilMs <= now && now < issued.floorMs + 30 * 86400000
    && BigInt(issued.exactNs) >= BigInt(providerPaymentInstant(t.createDate).exactNs);
}

/** The payment channel is not Viva's evidence of the funding instrument. */
export function hasConfirmedResidencyCard(transaction: Record<string, unknown>, amount = PAID_RESIDENCY_ORDER_AMOUNT_MINOR): boolean {
  const { paymentMethod, paymentLegs, cardPaymentInfo, deposit, organization } = transaction;
  if ((paymentMethod !== 'SMS' && paymentMethod !== 'WIDGET')
    || (deposit != null && deposit !== 0) || !Array.isArray(paymentLegs) || paymentLegs.length !== 1
    || !cardPaymentInfo || typeof cardPaymentInfo !== 'object' || Array.isArray(cardPaymentInfo)
    || (organization != null && (typeof organization !== 'object' || Array.isArray(organization)))) return false;
  const currency = (organization as Record<string, unknown> | null | undefined)?.currency;
  return (currency == null || currency === 'RUB') && confirmedCardLeg(paymentLegs[0], cardPaymentInfo, amount);
}

function confirmedCardLeg(leg: ProviderObject, card: ProviderObject, amount: number): boolean {
  if (!leg || typeof leg !== 'object' || Array.isArray(leg)
    || !card || typeof card !== 'object' || Array.isArray(card)) return false;
  return leg.source === 'CARD_ONLINE' && leg.amountKopecks === amount && card.status === 'CONFIRMED'
    && (leg.type === undefined || leg.type === 'CARD')
    && (leg.status === undefined || leg.status === 'PAID')
    && (leg.amount === undefined || leg.amount === amount)
    && (leg.currency == null || leg.currency === 'RUB')
    && (card.amountKopecks == null || card.amountKopecks === amount)
    && (card.currency == null || card.currency === 'RUB')
    && card.declineReason == null && card.declineOutcome == null && card.declineMessage == null;
}

/** Admission for the exact paid public offer, including Viva deposit settlement. */
export function validateResidencyPublicPayment(transaction: ProviderObject, now: number, promoAmount?: number) {
  const status = exactProviderId([transaction.status, transaction.state, transaction.paymentStatus]);
  if (!Array.isArray(transaction.products)) residencyFailure('PAYMENT_LINES');
  const lines = transaction.products.map(providerObject);
  if (residencyCancelled(transaction) || residencyRefunded(transaction) || /REFUND/.test(status)
    || lines.some(line => residencyCancelled(line) || residencyRefunded(line))) return null;
  if (status === 'COMPLETED') residencyFailure('PAYMENT_STATUS_UNSUPPORTED');
  if (status !== 'PAID') return null;
  const depositFunded = hasResidencyDepositFunding(transaction);
  if (!depositFunded && hasDepositMarker(transaction)) residencyFailure('PAYMENT_AMOUNTS');
  if (!depositFunded && transaction.toPay === 0 && transaction.paymentMethod === 'NO_PAYMENT') return null;
  const [line] = lines;
  if (lines.length !== 1 || line.type !== 'SUBSCRIPTION' || line.count !== 1) residencyFailure('PAYMENT_LINES');
  exactProviderId([line.id, line.uuid, line.productId, line.product?.id, transaction.productId], RESIDENCY_PRODUCT_ID);
  if (promoAmount !== undefined && (!Number.isSafeInteger(promoAmount) || promoAmount <= 0
    || promoAmount >= PAID_RESIDENCY_ORDER_AMOUNT_MINOR || transaction.sum !== PAID_RESIDENCY_ORDER_AMOUNT_MINOR
    || transaction.paymentMethod !== 'WIDGET' || transaction.transactionFormat !== 'SUBSCRIPTION'
    || transaction.deposit !== 0 || transaction.possibleDoublePayment !== false || transaction.promoUsageOverLimit !== false
    || transaction.processingStatus != null || !Array.isArray(transaction.transactionRefunds) || transaction.transactionRefunds.length
    || !hasConfirmedResidencyCard(transaction, promoAmount))) residencyFailure('PAYMENT_AMOUNTS');
  if (!depositFunded && (transaction.toPay !== (promoAmount ?? PAID_RESIDENCY_ORDER_AMOUNT_MINOR)
    || !Number.isSafeInteger(line.cost) || !Number.isSafeInteger(line.discount)
    || line.discount < 0 || line.cost - line.discount !== transaction.toPay
    || transaction.sum !== line.cost || transaction.discount !== line.discount
    || typeof transaction.paymentMethod !== 'string' || !transaction.paymentMethod.trim()
    || transaction.paymentMethod === 'NO_PAYMENT'
    || [transaction.currency, line.currency].some(currency => currency != null && currency !== 'RUB'))) {
    residencyFailure('PAYMENT_AMOUNTS');
  }
  const paid = providerPaymentInstant(transaction.paymentDate);
  const created = providerPaymentInstant(transaction.createDate);
  if (paid.ceilMs > now || BigInt(paid.exactNs) < BigInt(created.exactNs)) residencyFailure('PAYMENT_DATE');
  const until = paid.floorMs + 30 * 86400000;
  return now < until ? { paidAt: paid.floorMs, until } : null;
}

export function hasReversal(row: ProviderObject) {
  return (row.refundStatus != null && row.refundStatus !== 'NONE') ||
    (row.refunded != null && row.refunded !== false) || row.refundedAt || row.refundDate ||
    row.refundSum || row.refundedAmount || row.cancelledAt || row.canceledAt || row.cancellationDate ||
    row.cancelled || row.canceled ||
    [row.refunds, row.transactionRefunds].some(value => value != null && (!Array.isArray(value) || value.length)) ||
    [row.status, row.state, row.processingStatus].some(value => /CANCEL|VOID|REVOK|REFUND/i.test(String(value ?? '')));
}

function settlementDisputed(row: ProviderObject) {
  return hasReversal(row) || row.disputed || row.chargeback || row.frozen || row.isFrozen
    || row.holdUntil != null || row.frozenAt != null || row.frozenUntil != null
    || row.processingStatus != null || (row.possibleDoublePayment != null && row.possibleDoublePayment !== false)
    || (row.promoUsageOverLimit != null && row.promoUsageOverLimit !== false);
}

// A list row can disqualify an existing right from the fast path. It can never create one.
export function listedResidencyPayment(row: ProviderObject, now: number) {
  try {
    if (row.status !== 'PAID' || row.possibleDoublePayment !== false || !Array.isArray(row.transactionRefunds)
      || (row.transactionStatus != null && row.transactionStatus !== 'PAID')
      || (row.transactionFormat != null && row.transactionFormat !== 'SUBSCRIPTION')
      || (row.productsCount != null && row.productsCount !== 1)
      || !Array.isArray(row.products) || row.products.length !== 1 || settlementDisputed(row)
      || settlementDisputed(providerObject(row.products[0]))
      || !Array.isArray(row.paymentLegs) || row.paymentLegs.some(leg => settlementDisputed(providerObject(leg)))
      || (row.cardPaymentInfo != null && (settlementDisputed(providerObject(row.cardPaymentInfo))
        || (row.cardPaymentInfo.amount != null && row.cardPaymentInfo.amount !== row.toPay)))) return;
    exactProviderId([row.id, row.uuid, row.transactionId, row.transactionUuid]);
    // Embedded subscription changes need the ordinary owner/instance check.
    if ([row, row.products[0]].some(r => r.subscription != null || r.clientSubscription != null
      || r.subscriptions != null || r.clientSubscriptions != null)) return;
    const deposit = hasResidencyDepositFunding(row);
    const amountMinor = deposit ? PAID_RESIDENCY_ORDER_AMOUNT_MINOR : row.toPay;
    if (!deposit && !hasConfirmedResidencyCard(row, amountMinor)) return;
    const promo = amountMinor < PAID_RESIDENCY_ORDER_AMOUNT_MINOR ? amountMinor : undefined;
    const window = validateResidencyPublicPayment(row, now, promo);
    if (!window) return;
    return { ...window, amountMinor: Number(amountMinor), exactNs: providerPaymentInstant(row.paymentDate).exactNs };
  } catch {
    // Sparse or ambiguous rows require ordinary detail discovery.
    return;
  }
}

export type ResidencyPaymentReference = {
  transactionId: string; clientId: string; listed?: ReturnType<typeof listedResidencyPayment>;
};

export interface ResidencyProviderFacts {
  providerClientId: string;
  clientSubscriptionId: string;
  providerProductId: typeof RESIDENCY_PRODUCT_ID;
  transactionId: string;
  providerStatus: string;
  paymentStatus: string;
  // CUP monetary window; authoritative financial issuance, not Viva counter activation.
  windowOrigin: 'VIVA_PAID_TRANSACTION_PAYMENT_DATE';
  acquisitionInstantNs: string;
  paymentDateRaw: string;
  providerPurchaseDateRaw: string | null;
  providerActivationDateRaw: string | null;
  providerExpirationDateRaw: string | null;
  purchasedAt: string;
  activeFrom: string | null;
  activeTo: string | null;
  paymentDate: string | null;
  purchaseAmountMinor: number;
  eligible: boolean;
  denialReason: string | null;
  sourceDigest: string;
}

/** Exact owned-client response + linked transaction. The published CUP PURCHASE profile owns the monetary window. */
export function normalizeResidencyProviderFacts(input: {
  providerClientId: string; clientSubscriptionId: string;
  subscription: unknown; transaction: unknown; observedAt: string;
}): ResidencyProviderFacts {
  const s = providerObject(input.subscription), t = providerObject(input.transaction);
  exactProviderId([s.subscriptionId, s.clientSubscriptionId, s.id, s.uuid], input.clientSubscriptionId);
  exactProviderId([s.productId, s.subscriptionProductId, s.product?.id, s.product?.uuid], RESIDENCY_PRODUCT_ID);
  const clientAliases = residencyClientAliases(s).filter(v => v != null);
  if (clientAliases.length) exactProviderId(clientAliases, input.providerClientId);
  const transactionId = exactProviderId(residencyTransactionAliases(s));
  exactProviderId([t.id, t.uuid, t.transactionId], transactionId);
  exactProviderId(residencyClientAliases(t), input.providerClientId);
  if (!Array.isArray(t.products) || t.products.length !== 1) residencyFailure('PAYMENT_LINES');
  const line = providerObject(t.products[0]);
  exactProviderId([line.id, line.uuid, line.productId, line.product?.id, t.productId], RESIDENCY_PRODUCT_ID);
  const depositFunded = hasResidencyDepositFunding(t);
  const money = (v: unknown): v is number => Number.isSafeInteger(v) && Number(v) >= 0;
  if (line.count !== 1 || !money(line.cost) || !money(line.discount) || line.discount > line.cost
    || t.sum !== line.cost || t.discount !== line.discount
    || (!depositFunded && (hasDepositMarker(t) || t.toPay !== line.cost - line.discount))) residencyFailure('PAYMENT_AMOUNTS');
  const paymentStatus = exactProviderId([t.status, t.state, t.paymentStatus]);
  const providerStatus = exactProviderId([s.status, s.subscriptionStatus, s.state]);
  if (!['PAID', 'UNPAID', 'REFUND', 'REFUNDED', 'WAITING', 'PARTIALLY_REFUNDED', 'PARTIALLY_PAID'].includes(paymentStatus)
    || !['NEW', 'ACTIVE', 'HOLD', 'EXPIRED', 'REFUNDED', 'NO_VISITS', 'FINISHED'].includes(providerStatus)) {
    residencyFailure('PROVIDER_STATE');
  }
  const issued = providerPaymentInstant(t.paymentDate);
  const purchasedAt = issued.canonical, paymentDate = issued.canonical;
  const activeFrom = purchasedAt, activeTo = new Date(issued.floorMs + 30 * 86400000).toISOString();
  const providerPurchaseDateRaw = rawProviderDate(s.purchaseDate);
  const providerActivationDateRaw = rawProviderDate(s.activationDate);
  const providerExpirationDateRaw = rawProviderDate(s.expirationDate);
  const observed = Date.parse(providerInstant(input.observedAt));
  if (issued.ceilMs > observed || paymentStatus === 'UNPAID') residencyFailure('PAYMENT_DATE');
  if (!depositFunded && t.paymentMethod === 'NO_PAYMENT' && (t.toPay !== 0 || line.discount !== line.cost)) {
    residencyFailure('NO_PAYMENT_AMOUNT_CONTRADICTION');
  }
  for (const value of [t.refundSum, s.refundSum]) if (value != null && !money(value)) residencyFailure('REFUND_SHAPE');
  for (const row of [s, t, line]) {
    if (row.refundStatus != null && !['NONE', 'PARTIAL', 'FULL'].includes(row.refundStatus)) residencyFailure('REFUND_SHAPE');
    if (row.refunded != null && typeof row.refunded !== 'boolean') residencyFailure('REFUND_SHAPE');
  }
  if (t.transactionRefunds != null && !Array.isArray(t.transactionRefunds)) residencyFailure('REFUND_SHAPE');
  const refunds = (t.transactionRefunds ?? []) as ProviderObject[];
  const refund = !!t.refundedAt || !!s.refundedAt || (t.refundSum ?? 0) > 0 || (s.refundSum ?? 0) > 0
    || [s, t, line].some(row => row.refunded === true || (row.refundStatus != null && row.refundStatus !== 'NONE'))
    || refunds.some(r => !r || r.status !== 'FAILED') || residencyRefunded(line) || residencyRefunded(s);
  // These timestamps belong to provider hold/counter bookkeeping. Presence is a conservative
  // denial; no timezone is guessed to turn ambiguous hold evidence into permission.
  const frozen = ['holdUntil', 'frozenUntil', 'frozenAt'].some(key => rawProviderDate(s[key]) !== null);
  const denialReason = [s, t, line].some(residencyCancelled) ? 'CANCELLED'
    : frozen ? 'FROZEN'
    : refund ? 'REFUND_OR_PENDING_REFUND'
      : paymentStatus !== 'PAID' ? 'NOT_PAID'
        : !['NEW', 'ACTIVE'].includes(providerStatus) ? 'NOT_ACTIVE'
          : observed >= Date.parse(activeTo) ? 'OUTSIDE_ACTIVE_INTERVAL' : null;
  return { providerClientId: input.providerClientId, clientSubscriptionId: input.clientSubscriptionId,
    providerProductId: RESIDENCY_PRODUCT_ID, transactionId, providerStatus, paymentStatus,
    windowOrigin: 'VIVA_PAID_TRANSACTION_PAYMENT_DATE', acquisitionInstantNs: issued.exactNs,
    paymentDateRaw: issued.raw, providerPurchaseDateRaw, providerActivationDateRaw, providerExpirationDateRaw,
    purchasedAt, activeFrom, activeTo, paymentDate, purchaseAmountMinor: line.cost - line.discount,
    eligible: denialReason === null, denialReason, sourceDigest: residencyDigest({ subscription: s, transaction: t }) };
}

export interface StoredResidencyObservation {
  schemaVersion: 1;
  sourceKind: 'VIVA_OWNED_SUBSCRIPTION_READ';
  subscriptionInstanceId: string;
  tenantId: string;
  providerClientId: string;
  clientSubscriptionId: string;
  clientRefHash: string;
  facts: ResidencyProviderFacts;
  binding: { subscriptionTypeId: string; policyVersion: number; policyDigest: string;
    publicationId: string; mappingId: string };
  evidence: { instanceObservedAt: string; productObservedAt: string; productEvidenceRef: string;
    sourceDigest: string; mappingRevision: number };
  revision: number;
  createdAt: string;
  updatedAt: string;
  refreshId: string;
}

export const RESIDENCY_OBSERVATION_COLLECTION = 'subscription_residency_provider_observations';
export const RESIDENCY_OBSERVATION_INDEXES = [
  { name: 'residency_observation_provider_identity_unique', key: { tenantId: 1, clientSubscriptionId: 1 }, unique: true },
  { name: 'residency_observation_instance_id_unique', key: { subscriptionInstanceId: 1 }, unique: true }
] as const;

export const residencyInstanceId = (tenantId: string, clientSubscriptionId: string): string =>
  'residency_instance:' + residencyDigest({ tenantId, clientSubscriptionId }).slice(7);
