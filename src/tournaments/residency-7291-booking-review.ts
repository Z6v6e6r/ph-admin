import { createHash } from 'node:crypto';
import { providerPaymentInstant } from '../subscriptions/residency-provider-observation';
import type { BookingObservation, BookingResolution } from './residency-7291-booking-resolution';
import type { ResidencyEntryCommand } from './residency-included-entry';

type ProviderBooking = Record<string, unknown>;
type ReviewState = 'CANDIDATE' | 'CANDIDATE_CANCELLED' | 'CONFLICT' | 'ABSENT_SUSPECTED';

export type BookingDispatchReview = {
  state: ReviewState;
  checkedAt: number;
  candidateIds: string[];
  candidateSetDigest: string;
};

export type BookingDispatchSnapshot = {
  recoveryVersion?: 2;
  startedAt: number;
  leaseUntil: number;
  preBookingIds: string[];
  preDigest: string;
  review?: BookingDispatchReview;
  followupReview?: BookingDispatchReview;
  reviewLeaseUntil?: number;
  resolution?: BookingResolution;
  linkedAt?: Date;
  expiredAt?: Date;
  expiryReason?: string;
  unknownHistory?: BookingObservation[];
};

const LEASE_MS = 120_000;
export const BOOKING_REVIEW_BACKOFF_MS = 30_000;
const PROVIDER_CLOCK_SKEW_MS = 2_000;
const MAX_TARGET_ROWS = 32;
const record = (value: unknown) => value && typeof value === 'object' && !Array.isArray(value)
  ? value as ProviderBooking : undefined;
const id = (value: unknown): value is string => typeof value === 'string'
  && /^[A-Za-z0-9][A-Za-z0-9._:-]{2,199}$/.test(value);
const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');

function targetBookings(command: ResidencyEntryCommand, rows: readonly ProviderBooking[]) {
  return rows.filter(row => row.exerciseId === command.target.exerciseId
    || record(row.exercise)?.id === command.target.exerciseId);
}

function targetIdentityMatches(command: ResidencyEntryCommand, row: ProviderBooking): row is ProviderBooking & { id: string } {
  const { exerciseId, studioId } = command.target;
  return id(row.id)
    && (row.bookingId === undefined || row.bookingId === row.id)
    && row.exerciseId === exerciseId
    && (record(row.exercise)?.id === undefined || record(row.exercise)?.id === exerciseId)
    && record(row.client)?.id === command.clientId
    && (row.clientId === undefined || row.clientId === command.clientId)
    && (row.studioId === undefined || row.studioId === studioId)
    && (record(row.studio)?.id === undefined || record(row.studio)?.id === studioId)
    && record(row.exerciseDirection)?.id === 7291
    && record(row.exerciseType)?.id === 839;
}

function snapshotDigest(command: ResidencyEntryCommand, startedAt: number, ids: readonly string[]) {
  return digest([command.tenantId, command.clientId, command.requestOperationId,
    command.ownerOperationId, command.target, startedAt, ids]);
}

export function captureBookingDispatchSnapshot(command: ResidencyEntryCommand,
  rows: readonly ProviderBooking[], startedAt: number): BookingDispatchSnapshot | undefined {
  const bookings = targetBookings(command, rows);
  if (!Number.isSafeInteger(startedAt) || startedAt >= command.target.startsAt
    || bookings.length > MAX_TARGET_ROWS || !bookings.every(row => targetIdentityMatches(command, row))) return;
  const preBookingIds = bookings.map(row => row.id).sort();
  if (new Set(preBookingIds).size !== preBookingIds.length) return;
  return { startedAt, leaseUntil: startedAt + LEASE_MS, preBookingIds,
    preDigest: snapshotDigest(command, startedAt, preBookingIds) };
}

export function bookingDispatchReviewSlot(command: ResidencyEntryCommand,
  snapshot: BookingDispatchSnapshot, now: number): 'review' | 'followupReview' | undefined {
  const valid = Number.isSafeInteger(snapshot.startedAt)
    && snapshot.leaseUntil === snapshot.startedAt + LEASE_MS
    && snapshot.leaseUntil <= now && now < command.target.startsAt
    && Array.isArray(snapshot.preBookingIds) && snapshot.preBookingIds.length <= MAX_TARGET_ROWS
    && snapshot.preBookingIds.every(id)
    && new Set(snapshot.preBookingIds).size === snapshot.preBookingIds.length
    && snapshot.preDigest === snapshotDigest(command, snapshot.startedAt, snapshot.preBookingIds);
  if (!valid || snapshot.followupReview) return;
  if (!snapshot.review) return 'review';
  if (snapshot.review.state === 'ABSENT_SUSPECTED' && Number.isSafeInteger(snapshot.review.checkedAt)
    && snapshot.review.checkedAt + BOOKING_REVIEW_BACKOFF_MS <= now) return 'followupReview';
}

export function reviewBookingDispatch(command: ResidencyEntryCommand, snapshot: BookingDispatchSnapshot,
  rows: readonly ProviderBooking[], checkedAt: number): BookingDispatchReview | undefined {
  if (!bookingDispatchReviewSlot(command, snapshot, checkedAt)) return;
  return classifyBookingDispatch(command, snapshot, rows, checkedAt);
}

export function classifyBookingDispatch(command: ResidencyEntryCommand, snapshot: BookingDispatchSnapshot,
  rows: readonly ProviderBooking[], checkedAt: number): BookingDispatchReview {
  const prior = new Set(snapshot.preBookingIds);
  const candidates = new Map<string, boolean>();
  const bookings = targetBookings(command, rows);
  let state: ReviewState = bookings.length > MAX_TARGET_ROWS ? 'CONFLICT' : 'ABSENT_SUSPECTED';
  if (state !== 'CONFLICT') {
    for (const row of bookings) {
      if (!targetIdentityMatches(command, row)) { state = 'CONFLICT'; break; }
      if (prior.has(row.id)) continue;
      let createdAt: number;
      try { createdAt = providerPaymentInstant(row.createdAt).floorMs; }
      catch { state = 'CONFLICT'; break; }
      if (createdAt < snapshot.startedAt - PROVIDER_CLOCK_SKEW_MS || createdAt > checkedAt + PROVIDER_CLOCK_SKEW_MS
        || row.paymentType !== 'ON_PLACE' || row.cost !== 0 || row.clientSubscriptionId !== null
        || row.freeVisitId !== null || typeof row.isCancelled !== 'boolean'
        || candidates.has(row.id)) { state = 'CONFLICT'; break; }
      candidates.set(row.id, row.isCancelled || row.cancelled === true || row.canceled === true
        || row.isCanceled === true || !!(row.cancelledAt || row.canceledAt || row.cancellationDate)
        || /CANCEL|VOID|REJECT/.test(String(row.status ?? row.state ?? '').toUpperCase()));
    }
  }
  const candidateIds = [...candidates.keys()].sort();
  if (candidateIds.length > 1) state = 'CONFLICT';
  if (state !== 'CONFLICT' && candidateIds.length === 1) {
    state = candidates.get(candidateIds[0]) ? 'CANDIDATE_CANCELLED' : 'CANDIDATE';
  }
  return { state, checkedAt, candidateIds,
    candidateSetDigest: digest([snapshot.preDigest, checkedAt, state, candidateIds]) };
}
