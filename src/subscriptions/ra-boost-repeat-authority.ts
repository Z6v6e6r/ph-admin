import { evaluateRaBoostRepeatPurchase, RA_BOOST_PRODUCT_ID, type RaBoostRightFacts } from './ra-boost';
import {
  exactProviderId, providerInstant, providerObject, residencyCancelled, residencyClientAliases,
  residencyRefunded, residencyTransactionAliases
} from './residency-provider-observation';
import type { VivaAdminService } from '../integrations/viva/viva-admin.service';

type ProviderView = Awaited<ReturnType<VivaAdminService['readRaBoostRepeatView']>>;
const unavailable = { allowed: false, code: 'RB05_AUTHORITY_UNAVAILABLE' } as const;
const open = { allowed: false, code: 'RB05_OPEN_OR_UNKNOWN_PAYMENT' } as const;
const pendingStatuses = ['NEW', 'WAITING', 'UNPAID', 'PENDING', 'PROCESSING'];
const terminalFailures = ['CANCELLED', 'CANCELED', 'FAILED', 'REJECTED', 'EXPIRED'];
const rightStates = new Map<string, RaBoostRightFacts['state']>([
  ['NEW', 'PENDING_ACTIVATION'], ['ACTIVE', 'ACTIVE'], ['NO_VISITS', 'ACTIVE'],
  ['HOLD', 'FROZEN'], ['EXPIRED', 'EXPIRED'], ['REFUND_PENDING', 'REFUND_PENDING'],
  ['REFUNDED', 'REFUNDED'], ['CANCELLED', 'CANCELLED'], ['CANCELLED_PRE_ACTIVATION', 'CANCELLED_PRE_ACTIVATION'],
  ['REVOKED', 'REVOKED']
]);

export function assessRaBoostRepeat(view: ProviderView, buyer: string, now: number) {
  try {
    const readAt = Date.parse(providerInstant(view.observedAt));
    if (readAt > now || now - readAt > 30_000) return unavailable;
    const rights: RaBoostRightFacts[] = [];
    const linked = new Map<string, RaBoostRightFacts['state']>();
    for (const [rightId, subscription] of view.subscriptions) {
      const row = providerObject(subscription);
      const product = exactProviderId([row.productId, row.subscriptionProductId, row.product?.id, row.product?.uuid]);
      if (product !== RA_BOOST_PRODUCT_ID) continue;
      const aliases = residencyClientAliases(row);
      if (aliases.some(value => value != null)) exactProviderId(aliases, buyer);
      exactProviderId([row.id, row.clientSubscriptionId, row.subscriptionId, row.uuid], rightId);
      const transactionId = exactProviderId(residencyTransactionAliases(row));
      if (linked.has(transactionId) || !view.transactions.has(transactionId)) return unavailable;
      const providerState = exactProviderId([row.status, row.state, row.subscriptionStatus]);
      const state = rightStates.get(providerState) ?? 'UNKNOWN';
      // Precise provider end required for an expiry-based allow. LocalDate is preserved by
      // readback contracts, but it does not identify an instant for checkout admission.
      const activeTo = state === 'EXPIRED' && row.expirationDate != null ? providerInstant(row.expirationDate) : null;
      if ((state === 'REFUNDED' && !residencyRefunded(row))
        || (['CANCELLED', 'CANCELLED_PRE_ACTIVATION', 'REVOKED'].includes(state) && !residencyCancelled(row))) return unavailable;
      linked.set(transactionId, state);
      rights.push({ rightId, state, activeTo, visitsRemaining: row.visitsLeft });
    }

    for (const [transactionId, value] of view.transactions) {
      const row = providerObject(value);
      exactProviderId([row.id, row.uuid, row.transactionId], transactionId);
      exactProviderId(residencyClientAliases(row), buyer);
      if (!Array.isArray(row.products) || row.products.length !== 1) return unavailable;
      const line = providerObject(row.products[0]);
      exactProviderId([line.id, line.uuid, line.productId, line.product?.id, row.productId], RA_BOOST_PRODUCT_ID);
      if (line.type !== 'SUBSCRIPTION' || line.count !== 1
        || [row.currency, line.currency].some(value => value != null && value !== 'RUB')) return unavailable;
      const status = exactProviderId([row.status, row.state, row.paymentStatus]);
      const card = row.cardPaymentInfo?.status;
      const refund = residencyRefunded(row) || residencyRefunded(line);
      if (pendingStatuses.includes(status) || (card != null && ['NEW', 'PENDING', 'PROCESSING'].includes(card))) return open;
      if (status === 'PAID' && linked.has(transactionId) && !residencyCancelled(row)
        && (card == null || card === 'CONFIRMED') && (!refund || linked.get(transactionId) === 'REFUNDED')) continue;
      if (terminalFailures.includes(status) && !linked.has(transactionId) && !row.paymentDate
        && (card == null || ['REJECTED', 'EXPIRED', 'CANCELLED', 'FAILED'].includes(card))) continue;
      return open;
    }
    // The owner approved repeat only after expiry. Keep this boundary closed
    // while the imported domain still treats released rights as eligible.
    if (rights.some(right => ['REFUNDED', 'CANCELLED', 'CANCELLED_PRE_ACTIVATION', 'REVOKED'].includes(right.state))) {
      return { allowed: false, code: 'RB05_STATE_NOT_APPROVED' } as const;
    }
    const verdict = evaluateRaBoostRepeatPurchase({ rights, now: new Date(now).toISOString() });
    return { allowed: verdict.allowed, code: verdict.code } as const;
  } catch {
    return unavailable;
  }
}
