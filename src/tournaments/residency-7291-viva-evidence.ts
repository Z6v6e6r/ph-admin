import { type ResidencyEntryCancellation, type ResidencyEntryCommand, type ResidencyHistoricalZeroEvidence } from './residency-included-entry';
import { providerPaymentInstant } from '../subscriptions/residency-provider-observation';

export const VIVA_RESIDENT_DAY_SERVICE = 'a6aa8f5c-04da-41ef-b150-a32259fcb2e1';

function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown> : undefined;
}

function single(value: unknown): Record<string, unknown> | undefined {
  return Array.isArray(value) && value.length === 1 ? record(value[0]) : undefined;
}

function zonedInstant(value: unknown): ReturnType<typeof providerPaymentInstant> | undefined {
  try {
    return providerPaymentInstant(value);
  } catch {
    return undefined;
  }
}

/** A refunded zero transaction and the original cancelled booking are independent receipts. */
export function readResidency7291Cancellation(command: ResidencyEntryCommand, bookingId: string,
  transactionId: string, rawBooking: unknown, rawTransaction: unknown): ResidencyEntryCancellation | undefined {
  const { clientId, activeFrom, target: { exerciseId, studioId, startsAt, basePriceMinor } } = command;
  const booking = record(rawBooking);
  const transaction = record(rawTransaction);
  const settlement = record(booking?.bookingSettlement);
  const line = single(transaction?.products);
  const service = single(transaction?.purchasedServices);
  const paidAt = zonedInstant(transaction?.paymentDate);
  const cancelledAt = zonedInstant(booking?.cancelledAt);
  const refundedAt = zonedInstant(transaction?.refundedAt);
  if (!booking || !transaction || !paidAt || !cancelledAt || !refundedAt
    || paidAt.floorMs < activeFrom || paidAt.floorMs >= startsAt
    || BigInt(paidAt.exactNs) > BigInt(cancelledAt.exactNs) || BigInt(refundedAt.exactNs) < BigInt(cancelledAt.exactNs)
    || booking.id !== bookingId || booking.transactionId !== transactionId || booking.exerciseId !== exerciseId
    || record(booking.client)?.id !== clientId || record(booking.studio)?.id !== studioId
    || record(booking.exerciseDirection)?.id !== 7291 || record(booking.exerciseType)?.id !== 839
    || booking.isCancelled !== true || booking.cancelled === false || booking.visitConfirmed !== false
    || booking.paymentType !== 'ONE_TIME' || booking.cost !== 0 || booking.clientSubscriptionId != null
    || booking.freeVisitId != null || settlement?.status !== 'REFUNDED' || settlement.outstanding !== 0
    || transaction.id !== transactionId || transaction.status !== 'REFUND'
    || record(transaction.client)?.id !== clientId || record(transaction.paymentStudio)?.id !== studioId
    || (transaction.currency !== undefined && transaction.currency !== 'RUB')
    || transaction.paymentMethod !== 'NO_PAYMENT' || transaction.sum !== basePriceMinor
    || transaction.discount !== basePriceMinor || transaction.toPay !== 0 || transaction.deposit !== 0
    || transaction.refundSum !== 0 || !Array.isArray(transaction.transactionRefunds) || !transaction.transactionRefunds.length
    || !Array.isArray(transaction.paymentLegs) || transaction.paymentLegs.length !== 0
    || transaction.acquiringRrnCode != null || transaction.acquiringAuthCode != null
    || (transaction.products !== undefined && (!line || line.id !== VIVA_RESIDENT_DAY_SERVICE || line.type !== 'SERVICE'
      || !Array.isArray(line.paymentBookingIds) || line.paymentBookingIds.length !== 1 || line.paymentBookingIds[0] !== bookingId
      || (line.clientBookingId != null && line.clientBookingId !== bookingId)
      || (line.linkedExerciseId != null && line.linkedExerciseId !== exerciseId)))
    || (transaction.appliedSubscriptionIds != null && (!Array.isArray(transaction.appliedSubscriptionIds)
      || transaction.appliedSubscriptionIds.length !== 0))
    || (service && (record(service.product)?.id !== VIVA_RESIDENT_DAY_SERVICE || service.bookingId !== bookingId
      || service.cost !== 0 || (booking.clientOneTimeId != null && booking.clientOneTimeId !== service.oneTimeId)))
    || (transaction.purchasedServices != null && (!Array.isArray(transaction.purchasedServices)
      || (transaction.purchasedServices.length > 0 && !service)))) return;
  return { bookingId, transactionId, cancelledAt: cancelledAt.floorMs, refundedAt: refundedAt.floorMs };
}

// A PAID transaction alone cannot rule out a cancellation still being reconciled.
export function verifiedResidency7291ZeroPaidAt(input: {
  command: ResidencyEntryCommand; bookingId: string; transactionId: string; booking: unknown; transaction: unknown;
}): number | undefined {
  const { command, bookingId, transactionId } = input;
  const { clientId, activeFrom, activeTo, target: { exerciseId, studioId, basePriceMinor } } = command;
  const transaction = record(input.transaction);
  const booking = record(input.booking);
  const line = single(transaction?.products);
  const discount = single(line?.discountParts);
  const service = single(transaction?.purchasedServices);
  const settlement = record(booking?.bookingSettlement);
  const paidAt = zonedInstant(transaction?.paymentDate);
  const bookedAt = zonedInstant(booking?.createdAt);

  if (!transaction || !booking || !line || !service || !discount
    || transaction.id !== transactionId || transaction.status !== 'PAID'
    || (transaction.currency !== undefined && transaction.currency !== 'RUB')
    || record(transaction.client)?.id !== clientId || record(transaction.paymentStudio)?.id !== studioId
    || transaction.paymentMethod !== 'NO_PAYMENT' || transaction.sum !== basePriceMinor
    || transaction.discount !== basePriceMinor || transaction.toPay !== 0 || transaction.deposit !== 0
    || !Array.isArray(transaction.paymentLegs) || transaction.paymentLegs.length !== 0
    || transaction.acquiringRrnCode != null || transaction.acquiringAuthCode != null
    || !paidAt || !bookedAt || bookedAt.floorMs < activeFrom
    || BigInt(paidAt.exactNs) < BigInt(bookedAt.exactNs) || paidAt.floorMs >= command.target.startsAt
    || paidAt.floorMs >= activeTo
    || transaction.refunded === true || transaction.refundSum !== null || transaction.refundedAt !== null
    || !Array.isArray(transaction.transactionRefunds) || transaction.transactionRefunds.length !== 0
    || line.refundStatus !== 'NONE' || line.refunded !== false
    || line.id !== VIVA_RESIDENT_DAY_SERVICE || line.type !== 'SERVICE'
    || line.cost !== basePriceMinor || line.discount !== basePriceMinor
    || discount.source !== 'MANUAL' || discount.amount !== basePriceMinor
    || !Array.isArray(line.paymentBookingIds) || line.paymentBookingIds.length !== 1
    || line.paymentBookingIds[0] !== bookingId || (line.clientBookingId !== undefined && line.clientBookingId !== bookingId)
    || (line.linkedExerciseId != null && line.linkedExerciseId !== exerciseId)
    || record(service.product)?.id !== VIVA_RESIDENT_DAY_SERVICE || service.bookingId !== bookingId
    || (service.transactionFormat !== undefined && service.transactionFormat !== 'BOOKING_PAYMENT_SERVICE') || service.cost !== 0
    || booking.id !== bookingId || booking.transactionId !== transactionId
    || booking.exerciseId !== exerciseId || record(booking.studio)?.id !== studioId
    || record(booking.client)?.id !== clientId || record(booking.exerciseDirection)?.id !== 7291
    || record(booking.exerciseType)?.id !== 839
    || booking.paymentType !== 'ONE_TIME' || booking.cost !== 0
    || booking.clientSubscriptionId !== null || booking.freeVisitId !== null
    || (transaction.appliedSubscriptionIds !== undefined
      && (!Array.isArray(transaction.appliedSubscriptionIds) || transaction.appliedSubscriptionIds.length !== 0))
    || booking.clientOneTimeId !== service.oneTimeId || typeof service.oneTimeId !== 'string'
    || booking.isCancelled !== false || booking.cancelled === true || booking.canceled === true
    || ['CANCELLED', 'CANCELED'].includes(String(booking.status ?? '').toUpperCase()) || booking.settled !== true
    || settlement?.status !== 'PAID' || settlement.outstanding !== 0) return undefined;
  return paidAt.floorMs;
}

/** Builds evidence from independent, tenant-scoped Viva GETs and the same purchased instance. */
export function readResidency7291ZeroEvidence(input: {
  command: ResidencyEntryCommand;
  bookingId: string;
  transactionId: string;
  evidenceRef: string;
  currency: 'RUB';
  transaction: unknown;
  booking: unknown;
  visitsBefore: { subscriptionId: string; visitsLeft: number };
  visitsAfter: { subscriptionId: string; visitsLeft: number };
}): ResidencyHistoricalZeroEvidence | undefined {
  const { command, bookingId, transactionId, evidenceRef, visitsBefore, visitsAfter } = input;
  const { tenantId, clientId, clientSubscriptionId, activeFrom, activeTo,
    target: { exerciseId, studioId, basePriceMinor } } = command;
  const paidAt = verifiedResidency7291ZeroPaidAt(input);
  if (input.currency !== 'RUB' || paidAt === undefined
    || visitsBefore.subscriptionId !== clientSubscriptionId || visitsAfter.subscriptionId !== clientSubscriptionId
    || !Number.isSafeInteger(visitsBefore.visitsLeft) || visitsBefore.visitsLeft < 0 || visitsBefore.visitsLeft > 30
    || visitsBefore.visitsLeft !== visitsAfter.visitsLeft) return undefined;

  return {
    evidenceRef,
    instance: { tenantId, clientId, clientSubscriptionId, activeFrom, activeTo },
    paidAt,
    transaction: { id: transactionId, clientId, exerciseId, studioId, bookingIds: [bookingId], status: 'PAID',
      currency: 'RUB', basePriceMinor, discountMinor: basePriceMinor, totalMinor: 0, toPayMinor: 0,
      chargedMinor: 0, depositMinor: 0, appliedSubscriptionIds: [], refunded: false },
    booking: { id: bookingId, clientId, exerciseId, studioId, paid: true, cancelled: false, subscriptionVisitCount: 0 }
  };
}
