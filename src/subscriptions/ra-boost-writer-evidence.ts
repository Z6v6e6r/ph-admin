import { createHash } from 'node:crypto';
import { ConflictException } from '@nestjs/common';
import { RA_BOOST_AMOUNT_MINOR, RA_BOOST_PRODUCT_ID, RA_BOOST_VISITS, RaBoostInstanceState } from './ra-boost';
import {
  exactProviderId, providerCardPaymentConfirmed, providerInstant, providerObject, providerPaymentInstant,
  residencyClientAliases, residencyTransactionAliases
} from './residency-provider-observation';
import type { RaBoostRuntimeBinding } from './ra-boost-runtime.service';

export const raBoostEvidenceConflict = () => new ConflictException({ code: 'RA_BOOST_WRITER_EVIDENCE_CONFLICT' });

const states = new Map<string, RaBoostInstanceState>([
  ['NEW', 'PENDING_ACTIVATION'], ['ACTIVE', 'ACTIVE'], ['NO_VISITS', 'ACTIVE'], ['HOLD', 'FROZEN'],
  ['EXPIRED', 'EXPIRED'], ['REFUNDED', 'REFUNDED'], ['CANCELLED', 'CANCELLED'], ['REVOKED', 'REVOKED']
]);

function reversed(row: Record<string, any>): boolean {
  return Boolean(row.cancelledAt || row.canceledAt || row.cancellationDate || row.cancelled || row.canceled
    || row.refundedAt || (row.refunded != null && row.refunded !== false)
    || (row.refundSum != null && row.refundSum !== 0)
    || (row.refundStatus != null && row.refundStatus !== 'NONE')
    || (row.transactionRefunds != null && (!Array.isArray(row.transactionRefunds)
      || row.transactionRefunds.some(value => value?.status !== 'FAILED'))));
}

export function normalizeRaBoostEvidence(input: {
  transaction: unknown; subscription: unknown; observedAt: string;
}, expected: { providerClientId: string; transactionId: string; intentCreatedAt: string }) {
  const transaction = providerObject(input.transaction), subscription = providerObject(input.subscription);
  const { providerClientId, transactionId } = expected;
  exactProviderId([transaction.id, transaction.uuid, transaction.transactionId], transactionId);
  exactProviderId(residencyClientAliases(transaction), providerClientId);
  exactProviderId(residencyTransactionAliases(subscription), transactionId);
  const clientAliases = residencyClientAliases(subscription);
  if (clientAliases.some(value => value != null)) exactProviderId(clientAliases, providerClientId);
  const instanceId = exactProviderId([subscription.clientSubscriptionId, subscription.subscriptionId, subscription.id, subscription.uuid]);
  exactProviderId([subscription.productId, subscription.subscriptionProductId, subscription.product?.id, subscription.product?.uuid], RA_BOOST_PRODUCT_ID);
  if (!Array.isArray(transaction.products) || transaction.products.length !== 1) throw raBoostEvidenceConflict();
  const line = providerObject(transaction.products[0]);
  exactProviderId([line.id, line.uuid, line.productId, line.product?.id, transaction.productId], RA_BOOST_PRODUCT_ID);
  if (line.type !== 'SUBSCRIPTION' || line.count !== 1 || line.cost !== RA_BOOST_AMOUNT_MINOR || line.discount !== 0
    || transaction.sum !== RA_BOOST_AMOUNT_MINOR || transaction.toPay !== RA_BOOST_AMOUNT_MINOR || transaction.discount !== 0
    || [transaction.currency, line.currency].some(value => value != null && value !== 'RUB')
    || typeof transaction.paymentMethod !== 'string' || !transaction.paymentMethod.trim() || transaction.paymentMethod === 'NO_PAYMENT'
    || exactProviderId([transaction.status, transaction.state, transaction.paymentStatus]) !== 'PAID'
    || !providerCardPaymentConfirmed(transaction)
    || [transaction, line, subscription].some(reversed)) throw raBoostEvidenceConflict();
  const paid = providerPaymentInstant(transaction.paymentDate), created = providerPaymentInstant(transaction.createDate);
  const observed = providerInstant(input.observedAt);
  if (created.floorMs < Date.parse(expected.intentCreatedAt) || BigInt(paid.exactNs) < BigInt(created.exactNs)
    || paid.ceilMs > Date.parse(observed)) throw raBoostEvidenceConflict();
  const providerState = exactProviderId([subscription.status, subscription.subscriptionStatus, subscription.state]);
  const state = states.get(providerState);
  const visitsLeft = subscription.visitsLeft;
  if (!state || !Number.isSafeInteger(visitsLeft) || visitsLeft < 0 || visitsLeft > RA_BOOST_VISITS
    || (subscription.visits != null && subscription.visits !== RA_BOOST_VISITS)
    || (providerState === 'NO_VISITS' && visitsLeft !== 0)) throw raBoostEvidenceConflict();
  const activeFrom = subscription.activationDate == null ? null : providerInstant(subscription.activationDate);
  const activeTo = subscription.expirationDate == null ? null : providerInstant(subscription.expirationDate);
  const anchorEvidenceRef = activeFrom && activeTo ? 'sha256:' + createHash('sha256')
    .update(JSON.stringify([instanceId, transactionId, providerState, activeFrom, activeTo, visitsLeft, observed])).digest('hex') : null;
  const payment: NonNullable<RaBoostRuntimeBinding['payment']> = {
    status: 'PAID', transactionId, providerClientId, productId: RA_BOOST_PRODUCT_ID,
    amountMinor: RA_BOOST_AMOUNT_MINOR, currency: 'RUB', paidAt: paid.canonical
  };
  const instance: NonNullable<RaBoostRuntimeBinding['instance']> = {
    instanceId, transactionId, providerClientId, providerProductId: RA_BOOST_PRODUCT_ID,
    purchasedAt: paid.canonical, observedAt: observed, state, activeFrom, activeTo,
    anchorProvenance: anchorEvidenceRef ? 'PROVIDER_INSTANCE_READBACK' : null, anchorEvidenceRef,
    visitsTotal: RA_BOOST_VISITS, visitsConsumed: RA_BOOST_VISITS - visitsLeft
  };
  return { payment, instance };
}

export function raBoostTargetBooking(row: Record<string, unknown>, exerciseId: string): boolean {
  const booking = providerObject(row);
  return booking.exerciseId === exerciseId || booking.exercise?.id === exerciseId;
}

export function validateRaBoostBookingScope(row: Record<string, unknown>, expected: {
  bookingId: string; providerClientId: string; exerciseId: string; stationId: string; directionId: number; typeId: number;
}) {
  const booking = providerObject(row);
  exactProviderId([booking.id, booking.bookingId], expected.bookingId);
  exactProviderId(residencyClientAliases(booking), expected.providerClientId);
  exactProviderId([booking.exerciseId, booking.exercise?.id], expected.exerciseId);
  exactProviderId([booking.studioId, booking.studio?.id], expected.stationId);
  if (booking.exerciseDirection?.id !== expected.directionId || booking.exerciseType?.id !== expected.typeId
    || typeof booking.isCancelled !== 'boolean') throw raBoostEvidenceConflict();
  return booking;
}

export function verifyRaBoostBooking(booking: Record<string, any>, expected: {
  instanceId: string; startsAt: string; claimedAt: string; observedAt: string;
}) {
  exactProviderId([booking.clientSubscriptionId, booking.clientSubscription?.id], expected.instanceId);
  const bookedAt = Date.parse(providerInstant(booking.createdAt));
  const declaredStarts = [booking.timeFrom, booking.startsAt, booking.exercise?.timeFrom].filter(value => value != null);
  if (!declaredStarts.length || declaredStarts.some(value => providerInstant(value) !== expected.startsAt)
    || bookedAt < Date.parse(expected.claimedAt) || bookedAt > Date.parse(expected.observedAt)
    || bookedAt >= Date.parse(expected.startsAt) || booking.isCancelled !== false || reversed(booking)
    || exactProviderId([booking.status, booking.state]) !== 'CONFIRMED') throw raBoostEvidenceConflict();
  const transactionId = residencyTransactionAliases(booking).some(value => value != null)
    ? exactProviderId(residencyTransactionAliases(booking)) : null;
  // Payment reference comes from the independently priced participation, not the add-on purchase transaction.
  const paymentRef = exactProviderId([booking.paymentRef ?? transactionId]);
  return { transactionId, paymentRef };
}
