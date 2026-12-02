import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { Collection, Filter, MongoServerError } from 'mongodb';
import type { RequestUser } from '../common/rbac/request-user.interface';
import type { VivaAdminService } from '../integrations/viva/viva-admin.service';
import { classifyBookingDispatch, type BookingDispatchReview } from './residency-7291-booking-review';
import type { Residency7291Attempt } from './residency-7291-checkout';

export const BOOKING_LINK_PERMISSION = 'tournaments:residency:link';
export const BOOKING_EXPIRED = 'BOOKING_EXPIRED_UNVERIFIED' as const;
export const BOOKING_BINDING_INDEX = {
  key: { 'command.tenantId': 1 as const, bookingId: 1 as const },
  name: 'residency_7291_unique_booking',
  unique: true,
  partialFilterExpression: { bookingId: { $type: 'string' } }
};

const writeConcern = { w: 'majority' as const, j: true, wtimeoutMS: 5000 };
const id = (value: unknown): value is string => typeof value === 'string' && /^[A-Za-z0-9._:-]{1,200}$/.test(value);
const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
type Attempts = Collection<Residency7291Attempt>;
type RecoveryAttempt = Pick<Residency7291Attempt, '_id' | 'command' | 'stage' | 'bookingDispatch'>;

export type BookingLinkRequest = { candidateId: string; reason: string; evidenceDigest: string };
export type BookingResolution = { source: 'ACK' | 'OPERATOR'; reviewerId?: string; evidenceDigest?: string; reason?: string; readDigest?: string };
export type BookingObservation = { state: typeof BOOKING_EXPIRED | 'LATE_RESULT_UNLINKED' | BookingDispatchReview['state'];
  checkedAt: Date; bookingId?: string; readDigest?: string; reason?: string;
  classification?: BookingDispatchReview['state']; candidateIds?: string[] };

// CUP staff IDs and Viva client IDs belong to different namespaces. The server
// configuration must explicitly bind each reviewer to a Viva identity and scope.
export function bookingReviewer(user: RequestUser | undefined, attempt: Residency7291Attempt, config: string | undefined) {
  if (!user || user.authSource !== 'token' || user.storedRightsConfirmed === false
    || !user.permissions?.includes(BOOKING_LINK_PERMISSION)) return;
  const { tenantId, clientId, target } = attempt.command;
  const stations = user.permissionStationScopes?.[BOOKING_LINK_PERMISSION];
  if (!Array.isArray(stations) || !stations.includes(target.studioId)) return;
  let scopes: unknown;
  try { scopes = JSON.parse(config ?? 'null'); } catch { return; }
  if (!Array.isArray(scopes)) return;
  const entries = scopes.filter(entry => entry?.reviewerId === user.id);
  if (entries.length !== 1) return;
  const scope = entries[0];
  if (!id(user.id) || !id(scope.providerClientId) || scope.providerClientId === clientId || user.id === clientId
    || scope.tenantId !== tenantId || !Array.isArray(scope.studioIds) || !scope.studioIds.includes(target.studioId)) return;
  return user.id;
}

export function parseBookingLinkRequest(body: unknown): BookingLinkRequest | undefined {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return;
  const request = body as Record<string, unknown>;
  if (Object.keys(request).length !== 3 || !id(request.candidateId) || typeof request.reason !== 'string'
    || request.reason.length > 240 || !request.reason.trim() || /[\x00-\x1f\x7f]/.test(request.reason)
    || typeof request.evidenceDigest !== 'string' || !/^[a-f0-9]{64}$/.test(request.evidenceDigest)) return;
  return { candidateId: request.candidateId, reason: request.reason.trim(), evidenceDigest: request.evidenceDigest };
}

export async function readBookingResolutionAttempt(attempts: Attempts, _id: string) {
  return attempts.findOne({ _id }, { readConcern: { level: 'majority' }, readPreference: 'primary', maxTimeMS: 5000 });
}

export function bookingLinkConflicts(attempt: Residency7291Attempt): boolean {
  if (!['BOOKING_LINKED', 'PAYMENT_DISPATCHED', 'PAYMENT_LINKED', 'ZERO_CONFIRM_DISPATCHED'].includes(attempt.stage)) {
    return false;
  }
  if (!id(attempt.bookingId)) return true;
  if (attempt.bookingDispatch?.recoveryVersion !== 2) return false;
  const resolution = attempt.bookingDispatch.resolution;
  return resolution?.source !== 'ACK' && resolution?.source !== 'OPERATOR';
}

export async function requireBookingBindingIndex(attempts: Attempts) {
  const installed = await attempts.listIndexes({ maxTimeMS: 5000 }).toArray();
  const expected = BOOKING_BINDING_INDEX;
  if (!installed.some(index => index.name === expected.name && index.unique === true && !index.sparse && !index.collation
    && isDeepStrictEqual(Object.entries(index.key), Object.entries(expected.key))
    && isDeepStrictEqual(index.partialFilterExpression, expected.partialFilterExpression))) {
    throw new Error('RESIDENCY_7291_BOOKING_BINDING_INDEX_REQUIRED');
  }
}

function resolutionIdentity(attempt: RecoveryAttempt): Filter<Residency7291Attempt> {
  const { tenantId, clientId, requestOperationId, ownerOperationId, target } = attempt.command;
  return { _id: attempt._id, bookingId: { $exists: false },
    'command.tenantId': tenantId, 'command.clientId': clientId, 'command.requestOperationId': requestOperationId,
    'command.ownerOperationId': ownerOperationId, 'command.target': target,
    'bookingDispatch.preDigest': attempt.bookingDispatch!.preDigest,
    'bookingDispatch.resolution': { $exists: false } };
}

export async function expireBookingDispatch(attempts: Attempts, attempt: RecoveryAttempt, late?: BookingObservation) {
  if (attempt.stage !== 'BOOKING_DISPATCHED' || !attempt.bookingDispatch) return false;
  const reason = 'slot_started_without_link';
  const result = await attempts.updateOne({ ...resolutionIdentity(attempt), stage: 'BOOKING_DISPATCHED',
    'bookingDispatch.expiredAt': { $exists: false },
    $expr: { $gte: [{ $toLong: '$$NOW' }, '$command.target.startsAt'] }
  }, [{ $set: { stage: BOOKING_EXPIRED, 'bookingDispatch.expiredAt': '$$NOW',
    'bookingDispatch.expiryReason': reason,
    'bookingDispatch.unknownHistory': { $concatArrays: [
      { $ifNull: ['$bookingDispatch.unknownHistory', []] },
      [{ state: BOOKING_EXPIRED, checkedAt: '$$NOW', reason }, ...(late ? [{ $literal: late }] : [])]
    ] }
  } }], { writeConcern });
  return result.modifiedCount === 1;
}

export async function retainLateBookingAck(attempts: Attempts, attempt: Residency7291Attempt, bookingId: string, checkedAt: number) {
  if (!id(bookingId) || !attempt.bookingDispatch || attempt.bookingDispatch.preBookingIds.includes(bookingId)) return;
  const readDigest = digest([attempt.bookingDispatch.preDigest, 'CREATED', bookingId]);
  return recordLateBookingObservation(attempts, attempt, {
    state: 'LATE_RESULT_UNLINKED', bookingId, checkedAt: new Date(checkedAt), readDigest
  });
}

export function retainLateBookingReview(attempts: Attempts, attempt: RecoveryAttempt, review: BookingDispatchReview) {
  const { state, checkedAt, candidateIds, candidateSetDigest } = review;
  return recordLateBookingObservation(attempts, attempt, {
    state: 'LATE_RESULT_UNLINKED', checkedAt: new Date(checkedAt), classification: state, candidateIds,
    ...(state === 'CANDIDATE' ? { bookingId: candidateIds[0] } : {}), readDigest: candidateSetDigest
  });
}

async function recordLateBookingObservation(attempts: Attempts, attempt: RecoveryAttempt,
  late: BookingObservation & { readDigest: string }) {
  if (!attempt.bookingDispatch || !Number.isFinite(late.checkedAt.getTime())) return;
  // The provider read can finish before the cutoff while its link CAS reaches Mongo after it.
  if (await expireBookingDispatch(attempts, attempt, late)) return;
  // A concurrent expiry may have won. Retain the completed evidence exactly once.
  await attempts.updateOne({ ...resolutionIdentity(attempt), stage: BOOKING_EXPIRED,
    'bookingDispatch.expiredAt': { $type: 'date' },
    'bookingDispatch.unknownHistory': { $not: { $elemMatch: { state: late.state, readDigest: late.readDigest } } }
  }, [{ $set: { 'bookingDispatch.unknownHistory': { $concatArrays: [
    { $ifNull: ['$bookingDispatch.unknownHistory', []] }, [{ $literal: late }]
  ] } } }], { writeConcern });
}

async function linkBooking(attempts: Attempts, attempt: Residency7291Attempt, bookingId: string,
  resolution: BookingResolution, reviewFilter: Filter<Residency7291Attempt> = {}) {
  try {
    const result = await attempts.updateOne({ ...resolutionIdentity(attempt), ...reviewFilter,
      stage: 'BOOKING_DISPATCHED', 'bookingDispatch.expiredAt': { $exists: false },
      $expr: { $lt: [{ $toLong: '$$NOW' }, '$command.target.startsAt'] }
    }, [{ $set: {
      stage: 'BOOKING_LINKED', bookingId: { $literal: bookingId },
      'bookingDispatch.resolution': { $literal: resolution }, 'bookingDispatch.linkedAt': '$$NOW'
    } }], { writeConcern });
    return result.modifiedCount === 1;
  } catch (error) {
    if (error instanceof MongoServerError && error.code === 11000) return false;
    throw error;
  }
}

export function linkBookingAcknowledgement(attempts: Attempts, attempt: Residency7291Attempt, bookingId: string) {
  const snapshot = attempt.bookingDispatch;
  if (!snapshot || !id(bookingId) || snapshot.preBookingIds.includes(bookingId)) return false;
  return linkBooking(attempts, attempt, bookingId, { source: 'ACK' },
    { $and: [{ $expr: { $lt: [{ $toLong: '$$NOW' }, '$bookingDispatch.leaseUntil'] } }] });
}

export async function adoptBookingDispatch(attempts: Attempts, attempt: Residency7291Attempt,
  provider: Pick<VivaAdminService, 'readResidency7291BookingHistory'>, reviewerId: string, request: BookingLinkRequest) {
  const snapshot = attempt.bookingDispatch;
  const slot = snapshot?.followupReview ? 'followupReview' : 'review';
  const prior = snapshot?.[slot];
  if (!snapshot || attempt.stage !== 'BOOKING_DISPATCHED' || prior?.state !== 'CANDIDATE'
    || prior.candidateSetDigest !== request.evidenceDigest || prior.candidateIds.length !== 1
    || prior.candidateIds[0] !== request.candidateId || !id(reviewerId)) return false;
  await requireBookingBindingIndex(attempts);
  const rows = await provider.readResidency7291BookingHistory(attempt.command.clientId).catch(() => undefined);
  const checkedAt = Date.now();
  const fresh = rows && classifyBookingDispatch(attempt.command, snapshot, [...rows.values()], checkedAt);
  if (checkedAt >= attempt.command.target.startsAt) {
    if (fresh) await retainLateBookingReview(attempts, attempt, fresh);
    else await expireBookingDispatch(attempts, attempt);
    return false;
  }
  if (fresh?.state !== 'CANDIDATE' || fresh.candidateIds[0] !== request.candidateId) return false;
  const reviewFilter: Filter<Residency7291Attempt> = { [`bookingDispatch.${slot}.candidateSetDigest`]: prior.candidateSetDigest };
  if (slot === 'review') reviewFilter['bookingDispatch.followupReview'] = { $exists: false };
  const linked = await linkBooking(attempts, attempt, request.candidateId, {
    source: 'OPERATOR', reviewerId, reason: request.reason,
    evidenceDigest: request.evidenceDigest, readDigest: fresh.candidateSetDigest
  }, reviewFilter);
  if (!linked) await retainLateBookingReview(attempts, attempt, fresh);
  return linked;
}
