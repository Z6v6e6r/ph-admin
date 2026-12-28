import { residencyClientAliases, residencyTransactionAliases } from './residency-provider-observation';

export const products = Object.freeze({
  residency: '4037a3a3-e551-4f9a-a9db-1410e46b8635',
  friendship: 'b2e6a9d4-53b5-4f79-87ec-3fb076381e9b',
  'friendship-two-hours': '6b98e7e3-5bd3-4e94-9dc3-7723ea52513e',
  'ra-boost': 'aa5f492e-17d1-4f02-be28-16dad1660f84',
  ra: 'b91e14d1-fe6e-4d0b-be39-3e45ad86b759',
  energy5: 'dfa72adf-233b-4285-8d69-e5eab4234fbe',
});
export const uuid = (s: unknown): s is string =>
  typeof s === 'string' && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(s);
export function phone(s: unknown) {
  if (typeof s !== 'string') return null;
  let digits = s.replace(/\D/g, '');
  if (digits.length === 10) digits = '7' + digits;
  if (digits.length === 11 && digits.startsWith('8')) digits = '7' + digits.slice(1);
  return /^7\d{10}$/.test(digits) ? digits : null;
}
const matches = (value: unknown, ...aliases: unknown[]) => aliases.every((x) => x == null || x === value);
export type Lookup = {
  version: 1;
  offer: keyof typeof products;
  transactionId?: string;
  paymentRef?: string;
  amountMinor?: number;
  resume: boolean;
};
type RecordData = Record<string, any>;
export function hasReversal(row: RecordData) {
  return (row.refundStatus != null && row.refundStatus !== 'NONE') ||
    (row.refunded != null && row.refunded !== false) || row.refundedAt || row.refundDate ||
    row.refundSum || row.refundedAmount || row.cancelledAt || row.canceledAt || row.cancellationDate ||
    row.cancelled || row.canceled ||
    [row.refunds, row.transactionRefunds].some(value => value != null && (!Array.isArray(value) || value.length)) ||
    [row.status, row.state, row.processingStatus].some(value => /CANCEL|VOID|REVOK|REFUND/i.test(String(value ?? '')));
}
export function counter(offer: Lookup['offer']) {
  return offer === 'friendship-two-hours' ? 'friendship_two_hours' : offer === 'ra-boost' ? 'ra_boost' : offer;
}
export function validBody(b: any): b is Lookup {
  if (
    !b ||
    typeof b !== 'object' ||
    Array.isArray(b) ||
    b.version !== 1 ||
    typeof b.offer !== 'string' ||
    !Object.prototype.hasOwnProperty.call(products, b.offer) ||
    Object.keys(b).some(
      (k) => !['version', 'offer', 'paymentRef', 'transactionId', 'amountMinor', 'resume'].includes(k)
    ) ||
    typeof b.resume !== 'boolean'
  )
    return false;
  const { transactionId: id, paymentRef: ref, amountMinor: amount } = b;
  if (amount !== undefined && (!Number.isSafeInteger(amount) || amount < 0)) return false;
  if (id !== undefined && !uuid(id)) return false;
  if (ref === undefined) return !!id;
  if (typeof ref !== 'string') return false;
  if (ref.startsWith('zero-')) return uuid(ref.slice(5)) && (b.offer === 'friendship' || !!id);
  return (
    /^(ra|friendship|friendship_two_hours|energy5|ra_boost|residency)-summer-[0-9]{13}-[a-z0-9]{1,6}$/.test(ref) &&
    ref.startsWith(counter(b.offer) + '-')
  );
}
export function identify(t: RecordData) {
  const id = t?.clientId ?? t?.client?.id,
    number = phone(t?.clientPhone ?? t?.client?.phone);
  return uuid(id) &&
    number &&
    matches(id, t.clientId, t.client?.id, t.client?.uuid, t.client?.clientId) &&
    [t.clientPhone, t.client?.phone, t.client?.mobile, t.client?.phoneNumber].every(
      (x) => x == null || phone(x) === number
    )
    ? { id, phone: number }
    : null;
}
export function evaluate({
  input: b,
  actor,
  sale,
  transaction: t,
  rights,
  now = Date.now(),
}: {
  input: Lookup;
  actor: { id: string; phone: string } | null;
  sale?: RecordData;
  transaction: RecordData;
  rights: RecordData[];
  now?: number;
}): {
  transactionId: string;
  amountMinor: number;
  productId: string;
  state: 'paid' | 'paid-review' | 'review' | 'active' | 'closed' | 'pending';
  paymentUrl?: string;
  expiresAt?: string;
} | null {
  if (!validBody(b)) return null;
  const owner = identify(t),
    product = products[b.offer],
    line = t?.products?.[0],
    card = t?.cardPaymentInfo;
  if (
    !owner ||
    owner.id !== actor?.id ||
    owner.phone !== actor.phone ||
    !validBody(b) ||
    !uuid(t.id) ||
    !matches(t.id, t.uuid, t.transactionId, t.transactionUuid, b.transactionId, sale?.transactionId) ||
    (!b.transactionId && !sale) ||
    !Array.isArray(t.products) ||
    t.products.length !== 1 ||
    line?.id !== product ||
    line.type !== 'SUBSCRIPTION' ||
    line.count !== 1 ||
    !matches(product, line.uuid, line.productId, line.product?.id, t.productId) ||
    !Number.isSafeInteger(line.cost) ||
    line.cost <= 0 ||
    line.cost !== t.sum ||
    !Number.isSafeInteger(t.discount) ||
    t.discount < 0 ||
    t.discount > t.sum ||
    t.discount !== line.discount ||
    t.deposit !== 0 ||
    t.toPay !== t.sum - t.discount ||
    !matches(t.toPay, b.amountMinor) ||
    !matches('RUB', t.currency) ||
    !matches('SUBSCRIPTION', t.transactionFormat) ||
    !matches(t.status, t.state, t.transactionStatus, t.paymentStatus)
  )
    return null;
  const due = Date.parse(t.paymentDueDate),
    created = Date.parse(t.createDate);
  if (
    sale &&
    (sale.paymentRef !== b.paymentRef ||
      sale.counterKey !== counter(b.offer) ||
      sale.productId !== product ||
      sale.transactionId !== t.id ||
      !matches(owner.id, sale.clientId) ||
      phone(sale.clientPhone) !== owner.phone ||
      sale.toPayMinor !== t.toPay ||
      !matches(t.toPay, sale.amountMinor) ||
      !matches(t.discount, sale.discountMinor) ||
      !matches(t.sum, sale.providerProductCostMinor) ||
      Date.parse(sale.expiresAt) !== due ||
      sale.monthlyCustody ||
      sale.hubLk1Sale ||
      sale.inventoryLedgerSchemaVersion)
  )
    return null;
  const base = { transactionId: t.id, amountMinor: t.toPay, productId: product };
  if (
    !Array.isArray(rights) ||
    hasReversal(t) || hasReversal(line) || (sale && hasReversal(sale)) ||
    !Array.isArray(t.transactionRefunds) ||
    t.possibleDoublePayment !== false ||
    t.processingStatus != null
  )
    return null;
  if (t.status === 'PAID') {
    if (
      !Number.isFinite(Date.parse(t.paymentDate)) ||
      Date.parse(t.paymentDate) > now ||
      (card && card.status !== 'CONFIRMED') ||
      !Array.isArray(t.paymentLegs) ||
      t.paymentLegs.some((leg: RecordData) => !Number.isSafeInteger(leg.amountKopecks) || leg.amountKopecks < 0) ||
      t.paymentLegs.reduce((sum: number, leg: RecordData) => sum + leg.amountKopecks, 0) !== t.toPay
    )
      return null;
    const right = rights[0];
    const issued =
      rights.length === 1 &&
      [right.productId, right.product?.id, right.subscriptionProductId].includes(product) &&
      matches(product, right.productId, right.product?.id, right.subscriptionProductId) &&
      !hasReversal(right) &&
      matches(owner.id, ...residencyClientAliases(right)) &&
      [...residencyTransactionAliases(right), right.purchaseTransactionId].includes(t.id) &&
      matches(t.id, ...residencyTransactionAliases(right), right.purchaseTransactionId) &&
      right.cost === t.toPay &&
      ['ACTIVE', 'NEW', 'EXPIRED', 'FINISHED', 'USED'].includes(right.status ?? right.state);
    return { ...base, state: issued ? 'paid' : 'paid-review' };
  }
  if (
    !['UNPAID', 'WAITING'].includes(t.status) ||
    !(t.toPay > 0) ||
    rights.length ||
    t.paid ||
    t.paymentDate ||
    t.paidAt ||
    t.paidAmount ||
    t.paidAmountMinor ||
    t.paidAmountKopecks ||
    t.clientSubscriptionId ||
    t.clientSubscription?.id ||
    line.clientSubscriptionId ||
    line.clientSubscription?.id ||
    line.used ||
    t.receiptPending !== false ||
    t.acquiringAuthCode ||
    t.acquiringRrnCode ||
    ['purchasedServices', 'receipts', 'executedSurcharges', 'paidByOtherSaleBookingIds'].some(
      (k) => !Array.isArray(t[k]) || t[k].length
    ) ||
    ['cardPaymentStatus', 'payments', 'cardPayments', 'paymentAttempts', 'payment', 'paymentInfo'].some(
      (k) => t[k] != null
    ) ||
    !['SMS', 'CARD', 'WIDGET'].includes(t.paymentMethod) ||
    !Array.isArray(t.paymentLegs) ||
    t.paymentLegs.length !== 1 ||
    t.paymentLegs[0]?.source !== 'CARD_ONLINE' ||
    t.paymentLegs[0]?.amountKopecks !== t.toPay ||
    Object.keys(t.paymentLegs[0]).some((k) => !['source', 'amountKopecks'].includes(k)) ||
    !card ||
    Object.keys(card).some(
      (k) =>
        !['paymentId', 'paymentUrl', 'status', 'declineOutcome', 'declineReason', 'declineMessage'].includes(k)
    ) ||
    typeof card.paymentId !== 'string' ||
    !/^[a-zA-Z0-9-]{1,100}$/.test(card.paymentId) ||
    typeof card.paymentUrl !== 'string' ||
    !/^https:\/\/pay\.vivacrm\.ru\/[A-Za-z0-9_/?=&.%~-]{1,4032}$/.test(card.paymentUrl) ||
    !(created <= now && due >= created) ||
    ![t.createDate, t.paymentDueDate].every((s) => /(?:Z|[+-]\d\d:\d\d)$/.test(s))
  )
    return null;
  if (
    sale &&
    ((sale.providerTransactionStatus && !['WAITING', 'UNPAID'].includes(sale.providerTransactionStatus)) ||
      sale.paidAt ||
      sale.paid ||
      sale.refundedAt ||
      sale.refundSum ||
      sale.clientSubscriptionId ||
      !['PAYMENT_PENDING', 'UNPAID', 'FAILED'].includes(sale.status) ||
      (sale.paymentUrl !== card.paymentUrl &&
        !(
          sale.status === 'FAILED' &&
          sale.paymentUrl === null &&
          sale.checkoutReset?.transactionId === t.id &&
          sale.checkoutReset?.state === 'PROVIDER_EXPIRED_UNPAID'
        )))
  )
    return null;
  if (
    now < due &&
    ['NEW', 'UNPAID'].includes(card.status) &&
    card.declineOutcome == null &&
    card.declineReason == null &&
    card.declineMessage == null &&
    (!sale || (sale.paymentPolling?.status !== 'FAILED' && sale.status !== 'FAILED'))
  ) {
    return {
      ...base,
      state: 'active',
      expiresAt: t.paymentDueDate,
      ...(b.resume ? { paymentUrl: card.paymentUrl } : {}),
    };
  }
  if (
    now >= (sale ? Math.max(due, created + 25 * 60000) + 60000 : due) &&
    t.status === 'UNPAID' &&
    card.status === 'REJECTED' &&
    card.declineOutcome === 'EXPIRED' &&
    card.declineReason === 'OTHER' &&
    card.declineMessage === null
  )
    return { ...base, state: 'closed' };
  return { ...base, state: now >= due ? 'review' : 'pending' };
}
