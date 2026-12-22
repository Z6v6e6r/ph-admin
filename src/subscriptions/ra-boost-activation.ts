import { createHash } from 'node:crypto';
import type { VivaAdminService } from '../integrations/viva/viva-admin.service';
import { evaluate, hasReversal, identify, products, uuid } from './checkout-policy';
import {
  exactProviderId, providerInstant, providerObject, providerPaymentInstant, type ProviderObject,
  residencyClientAliases, withinResidencyDeadline,
} from './residency-provider-observation';

// Internal event from the owner of the actual activation. Neither an invoice,
// a checkout-status read nor the future start of a renewal is an activation.
export type RaBoostActivation = Readonly<{
  tenantId: string;
  clientId: string;
  transactionId: string;
  clientSubscriptionId: string;
  productId: string;
  amountMinor: number;
  activeFrom: string;
  activeTo: string;
}>;

type Ports = {
  tenantId: string;
  viva: Pick<VivaAdminService, 'checkoutEvidence'>;
  // Must atomically verify the still-active entitlement and exclusively claim
  // this instance in durable storage. A failed/ambiguous dispatch never releases it.
  claimOnce: (event: RaBoostActivation, key: string, deadline: number) => Promise<boolean>;
  // Conditional on the exact paid, unreversed transaction and NEW instance.
  // No charge, visit debit, extension or automatic retry.
  // Remains unbound until the provider's write contract is confirmed.
  activateOnce: (event: RaBoostActivation, key: string, deadline: number) => Promise<void>;
};

export type ActivationResult = 'CONFIRMED' | 'NOT_ELIGIBLE' | 'RECONCILE';
const sku = products['ra-boost'];

function validFunding(t: ProviderObject, event: RaBoostActivation) {
  const { paymentLegs: legs, cardPaymentInfo: card, toPay, products: [line] } = t;
  if ([card, ...legs, t.clientSubscription, line.clientSubscription].some(row => row != null
    && (hasReversal(providerObject(row)) || /CANCEL|VOID|REVOK|REFUND/i.test(String(row.subscriptionStatus ?? ''))))) return false;
  if (toPay !== event.amountMinor || t.sum !== 880000 || t.paid === false || t.receiptPending === true
    || [t.paidAmountMinor, t.paidAmountKopecks, t.amountMinor, t.toPayMinor, line.toPayMinor]
      .some(value => value != null && value !== toPay)
    || [t.currency, line.currency, t.organization?.currency].some(v => v != null && v !== 'RUB')) return false;
  const payment = providerPaymentInstant(t.paymentDate);
  if (payment.ceilMs > Date.parse(event.activeFrom)
    || BigInt(providerPaymentInstant(t.createDate).exactNs) > BigInt(payment.exactNs)) return false;
  if (toPay === 0) return t.paymentMethod === 'NO_PAYMENT' && t.discount === t.sum
    && legs.length === 0 && card == null && t.acquiringRrnCode == null && t.acquiringAuthCode == null;
  const [leg] = legs;
  return ['WIDGET', 'SMS'].includes(t.paymentMethod) && legs.length === 1 && leg.source === 'CARD_ONLINE'
    && leg.amountKopecks === toPay && (leg.amount == null || leg.amount === toPay)
    && (leg.status == null || leg.status === 'PAID') && (leg.type == null || leg.type === 'CARD')
    && card?.status === 'CONFIRMED' && (card.amountKopecks == null || card.amountKopecks === toPay)
    && [leg.currency, card.currency].every(v => v == null || v === 'RUB')
    && card.declineReason == null && card.declineOutcome == null && card.declineMessage == null;
}

async function observe(ports: Ports, event: RaBoostActivation, deadline: number) {
  const { transaction, rights } = await withinResidencyDeadline(
    () => ports.viva.checkoutEvidence(event.transactionId, deadline, event.clientId), deadline
  );
  const actor = identify(transaction);
  if (!actor || actor.id !== event.clientId || rights.length !== 1) return 'INVALID';
  const paid = evaluate({
    input: { version: 1, offer: 'ra-boost', transactionId: event.transactionId, resume: false },
    actor, transaction, rights,
  });
  const right = providerObject(rights[0]);
  if (paid?.state !== 'paid' || paid.productId !== sku || !validFunding(transaction, event)
    || right.isFrozen || right.frozenUntil != null || right.frozenAt != null || right.holdUntil != null
    || right.archived || right.deleted || (right.currency != null && right.currency !== 'RUB')) return 'INVALID';
  exactProviderId([right.status, right.state, right.subscriptionStatus]);
  const t = providerObject(transaction);
  const line = providerObject(t.products[0]);
  for (const row of [t, line]) {
    const nested = row.clientSubscription;
    exactProviderId([event.clientSubscriptionId, row.clientSubscriptionId, nested?.id, nested?.uuid,
      nested?.clientSubscriptionId, nested?.subscriptionId], event.clientSubscriptionId);
    exactProviderId([event.clientId, ...residencyClientAliases(row),
      ...residencyClientAliases(nested ?? {})], event.clientId);
    exactProviderId([sku, row.product?.uuid, row.product?.id, nested?.productId, nested?.product?.id], sku);
  }
  exactProviderId([right.id, right.uuid, right.subscriptionId, right.clientSubscriptionId], event.clientSubscriptionId);
  exactProviderId([right.productId, right.product?.id, right.product?.uuid, right.subscriptionProductId], sku);
  exactProviderId(residencyClientAliases(right), event.clientId);
  if (right.purchaseDate != null && providerPaymentInstant(right.purchaseDate).ceilMs > Date.parse(event.activeFrom))
    return 'INVALID';
  if (right.status === 'NEW' && right.activationDate == null) {
    if (right.expirationDate != null && providerInstant(right.expirationDate) !== event.activeTo) return 'INVALID';
    return 'NEW';
  }
  if (right.status === 'ACTIVE' && providerInstant(right.activationDate) === event.activeFrom
    && providerInstant(right.expirationDate) === event.activeTo) return 'ACTIVE';
  return 'INVALID';
}

export async function syncRaBoostActivation(input: RaBoostActivation, ports: Ports): Promise<ActivationResult> {
  const event = Object.freeze({ ...input });
  const now = Date.now();
  if (!event.tenantId?.trim() || event.tenantId !== ports.tenantId || event.productId !== sku
    || ![event.clientId, event.transactionId, event.clientSubscriptionId].every(uuid)
    || !Number.isSafeInteger(event.amountMinor) || event.amountMinor < 0
    || !(Date.parse(event.activeFrom) <= now && now < Date.parse(event.activeTo))
    || Date.parse(event.activeTo) - Date.parse(event.activeFrom) !== 7 * 86400000 - 1) return 'NOT_ELIGIBLE';
  // CUP stores the inclusive last millisecond of the seven-day term.
  const deadline = Math.min(now + 14000, Date.parse(event.activeTo));
  try {
    if (providerInstant(event.activeFrom) !== event.activeFrom || providerInstant(event.activeTo) !== event.activeTo)
      return 'NOT_ELIGIBLE';
    const state = await observe(ports, event, deadline);
    if (state === 'ACTIVE') return 'CONFIRMED';
    if (state !== 'NEW') return 'NOT_ELIGIBLE';

    const key = createHash('sha256').update(JSON.stringify(['ra-boost', event.tenantId, event.clientSubscriptionId])).digest('hex');
    const writeBy = Math.min(deadline - 4000, Date.parse(event.activeTo));
    const claimed = await withinResidencyDeadline(() => ports.claimOnce(event, key, writeBy), writeBy);
    if (claimed === true && Date.now() < writeBy) {
      try {
        await withinResidencyDeadline(() => ports.activateOnce(event, key, writeBy), writeBy);
      } catch {
        // A lost response can follow a successful write. Only read back.
      }
    }
    const result = await observe(ports, event, deadline);
    return result === 'ACTIVE' ? 'CONFIRMED' : 'RECONCILE';
  } catch {
    return 'RECONCILE';
  }
}
