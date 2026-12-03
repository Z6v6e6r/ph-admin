import { isDeepStrictEqual } from 'node:util';
import { MongoServerError, type Collection, type Filter } from 'mongodb';
import { validBookingDispatchSnapshot, type BookingAcknowledgementSource } from './residency-7291-booking-review';
import type { Residency7291Attempt } from './residency-7291-checkout';

export const RESIDENCY_7291_BOOKING_INDEX = {
  key: { 'command.tenantId': 1 as const, bookingId: 1 as const },
  name: 'residency_7291_unique_booking',
  unique: true,
  partialFilterExpression: { bookingId: { $type: 'string' } }
};

const writeConcern = { w: 'majority' as const, j: true, wtimeoutMS: 5000 };
const mongoNow = { $toLong: '$$NOW' };
type Attempts = Collection<Residency7291Attempt>;
const validBookingId = (id: string) => /^[A-Za-z0-9][A-Za-z0-9._:-]{2,199}$/.test(id);
const paymentStages = new Set(['BOOKING_LINKED', 'PAYMENT_DISPATCHED', 'PAYMENT_LINKED', 'ZERO_CONFIRM_DISPATCHED']);

export function bookingCustodyConflicts(attempt: Residency7291Attempt): boolean {
  const { bookingDispatch, bookingId, stage } = attempt;
  return bookingDispatch?.custodyVersion === 2 && paymentStages.has(stage) && (!bookingId || !validBookingId(bookingId)
    || !validBookingDispatchSnapshot(attempt.command, bookingDispatch) || bookingDispatch.preBookingIds.includes(bookingId)
    || !(bookingDispatch.linkedAt instanceof Date) || !Number.isFinite(bookingDispatch.linkedAt.getTime())
    || bookingDispatch.linkedAt.getTime() >= attempt.command.target.startsAt
    || !['VIVA_ACK', 'QUOTA_ACK'].includes(bookingDispatch.acknowledgementSource ?? ''));
}

export async function assertResidency7291BookingIndex(attempts: Attempts): Promise<void> {
  const indexes = await attempts.listIndexes({ maxTimeMS: 5000 }).toArray();
  const expected = RESIDENCY_7291_BOOKING_INDEX;
  if (!indexes.some(index => index.name === expected.name && index.unique === true && !index.sparse && !index.collation
    && isDeepStrictEqual(Object.entries(index.key), Object.entries(expected.key))
    && isDeepStrictEqual(index.partialFilterExpression, expected.partialFilterExpression))) {
    throw new Error('RESIDENCY_7291_BOOKING_BINDING_INDEX_REQUIRED');
  }
}

function originalBookingDispatch(attempt: Residency7291Attempt): Filter<Residency7291Attempt> | undefined {
  const { _id, command, bookingDispatch } = attempt;
  if (!bookingDispatch || !validBookingDispatchSnapshot(command, bookingDispatch)) return;
  return {
    _id, command, bookingId: { $exists: false },
    'bookingDispatch.preDigest': bookingDispatch.preDigest,
    'bookingDispatch.startedAt': bookingDispatch.startedAt,
    'bookingDispatch.leaseUntil': bookingDispatch.leaseUntil,
    'bookingDispatch.preBookingIds': bookingDispatch.preBookingIds,
    'bookingDispatch.linkedAt': { $exists: false }
  };
}

export async function expireResidency7291BookingDispatch(attempts: Attempts, attempt: Residency7291Attempt): Promise<boolean> {
  const original = originalBookingDispatch(attempt);
  if (!original) return false;
  const expiry = await attempts.updateOne({
    ...original, stage: 'BOOKING_DISPATCHED', 'bookingDispatch.expiredAt': { $exists: false },
    $expr: { $gte: [mongoNow, '$command.target.startsAt'] }
  }, [{ $set: { stage: 'BOOKING_EXPIRED_UNVERIFIED', 'bookingDispatch.expiredAt': '$$NOW' } }], { writeConcern });
  return expiry.modifiedCount === 1;
}

export async function settleResidency7291BookingAck(attempts: Attempts, attempt: Residency7291Attempt,
  bookingId: string, source: BookingAcknowledgementSource, dispatchDeadlineMs?: number): Promise<boolean> {
  const original = originalBookingDispatch(attempt);
  if (!original || !validBookingId(bookingId) || attempt.bookingDispatch!.preBookingIds.includes(bookingId)) return false;
  await assertResidency7291BookingIndex(attempts);
  const deadlines: { $lt: [typeof mongoNow, string | number] }[] = [{ $lt: [mongoNow, '$command.target.startsAt'] }];
  if (source === 'VIVA_ACK') deadlines.push({ $lt: [mongoNow, '$bookingDispatch.leaseUntil'] });
  if (dispatchDeadlineMs !== undefined) deadlines.push({ $lt: [mongoNow, dispatchDeadlineMs] });
  try {
    const linked = await attempts.updateOne({
      ...original, stage: 'BOOKING_DISPATCHED', 'bookingDispatch.expiredAt': { $exists: false },
      $expr: { $and: deadlines }
    }, [{ $set: { stage: 'BOOKING_LINKED', bookingId: { $literal: bookingId },
      'bookingDispatch.custodyVersion': 2, 'bookingDispatch.linkedAt': '$$NOW',
      'bookingDispatch.acknowledgementSource': source } }], { writeConcern });
    if (linked.modifiedCount === 1) return true;
  } catch (error) {
    if (!(error instanceof MongoServerError) || error.code !== 11000
      || !isDeepStrictEqual(error.keyPattern, RESIDENCY_7291_BOOKING_INDEX.key)) throw error;
  }
  await retainResidency7291BookingAck(attempts, attempt, bookingId, source);
  return false;
}

export async function retainResidency7291BookingAck(attempts: Attempts, attempt: Residency7291Attempt,
  bookingId: string, source: BookingAcknowledgementSource): Promise<void> {
  const original = originalBookingDispatch(attempt);
  if (!original || !validBookingId(bookingId) || attempt.bookingDispatch!.preBookingIds.includes(bookingId)) return;
  await expireResidency7291BookingDispatch(attempts, attempt);
  await attempts.updateOne({
    ...original, stage: { $in: ['BOOKING_DISPATCHED', 'BOOKING_EXPIRED_UNVERIFIED'] },
    'bookingDispatch.unlinkedAcknowledgement': { $exists: false }
  }, [{ $set: { 'bookingDispatch.unlinkedAcknowledgement': {
    bookingId: { $literal: bookingId }, source, recordedAt: '$$NOW'
  } } }], { writeConcern });
}
