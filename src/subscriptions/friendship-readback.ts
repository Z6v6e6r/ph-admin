import {
  exactProviderId, providerCardPaymentConfirmed, providerObject, providerPaymentInstant, rawProviderDate, residencyCancelled,
  residencyClientAliases, residencyDigest, residencyRefunded, residencyTransactionAliases
} from './residency-provider-observation';

export const FRIENDSHIP_PRODUCTS = [
  'b2e6a9d4-53b5-4f79-87ec-3fb076381e9b',
  '6b98e7e3-5bd3-4e94-9dc3-7723ea52513e'
] as const;
const providerStates = ['NEW', 'ACTIVE', 'HOLD', 'NO_VISITS', 'EXPIRED', 'FINISHED'];
const unverified = { state: 'UNVERIFIED' } as const;

export function readFriendshipAnchors(
  evidence: { transaction: unknown; subscription: unknown; observedAt: string },
  purchase: { transactionId: string; productId: typeof FRIENDSHIP_PRODUCTS[number]; providerClientId: string }
) {
  try {
    const { transactionId, productId, providerClientId } = purchase;
    if (!FRIENDSHIP_PRODUCTS.includes(productId)) return unverified;
    const transaction = providerObject(evidence.transaction);
    const subscription = providerObject(evidence.subscription);
    exactProviderId([transaction.id, transaction.transactionId, transaction.uuid], transactionId);
    exactProviderId(residencyClientAliases(transaction), providerClientId);
    exactProviderId(residencyTransactionAliases(subscription), transactionId);
    const clientAliases = residencyClientAliases(subscription);
    if (clientAliases.some(value => value != null)) exactProviderId(clientAliases, providerClientId);
    const instanceId = exactProviderId([subscription.clientSubscriptionId, subscription.subscriptionId, subscription.id, subscription.uuid]);
    exactProviderId([subscription.productId, subscription.subscriptionProductId, subscription.product?.id, subscription.product?.uuid], productId);
    if (!Array.isArray(transaction.products) || transaction.products.length !== 1) return unverified;
    const line = providerObject(transaction.products[0]);
    exactProviderId([line.id, line.uuid, line.productId, line.product?.id, transaction.productId], productId);
    if (exactProviderId([transaction.status, transaction.state, transaction.paymentStatus]) !== 'PAID'
      || !providerCardPaymentConfirmed(transaction)
      || line.type !== 'SUBSCRIPTION' || line.count !== 1 || typeof transaction.paymentMethod !== 'string'
      || !transaction.paymentMethod.trim() || transaction.paymentMethod === 'NO_PAYMENT'
      || !Number.isSafeInteger(transaction.toPay) || transaction.toPay <= 0
      || !Number.isSafeInteger(line.cost) || !Number.isSafeInteger(line.discount) || line.discount < 0
      || line.cost - line.discount !== transaction.toPay || line.cost !== transaction.sum || line.discount !== transaction.discount
      || [transaction.currency, line.currency].some(currency => currency != null && currency !== 'RUB')
      || [transaction, line, subscription].some(row => residencyCancelled(row) || residencyRefunded(row))) return unverified;

    const observed = providerPaymentInstant(evidence.observedAt);
    const created = providerPaymentInstant(transaction.createDate);
    const paid = providerPaymentInstant(transaction.paymentDate);
    if (BigInt(paid.exactNs) < BigInt(created.exactNs) || BigInt(paid.exactNs) > BigInt(observed.exactNs)) return unverified;

    const status = exactProviderId([subscription.status, subscription.state, subscription.subscriptionStatus]);
    const purchaseDate = rawProviderDate(subscription.purchaseDate);
    const autoActivationDate = rawProviderDate(subscription.autoActivationDate);
    const activationDate = rawProviderDate(subscription.activationDate);
    const expirationDate = rawProviderDate(subscription.expirationDate);
    if (!providerStates.includes(status) || (status === 'NEW'
      ? (!autoActivationDate || activationDate !== null)
      : (!activationDate || !expirationDate || activationDate.slice(0, 10) >= expirationDate.slice(0, 10)))) return unverified;
    const facts = { transactionId, instanceId, productId, status, purchaseDate, autoActivationDate, activationDate, expirationDate,
      observedAt: observed.canonical };
    return { state: 'OBSERVED', ...facts,
      evidenceRef: residencyDigest([providerClientId, paid.exactNs, facts]) } as const;
  } catch {
    return unverified;
  }
}
