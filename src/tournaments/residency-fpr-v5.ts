import { createHash } from 'node:crypto';
import { ConflictException, ServiceUnavailableException } from '@nestjs/common';

export const FPR_V5_CONTRACT = Object.freeze({
  policyVersion: 5, contractVersion: 1, category: 'TOURNAMENT', action: 'BOOK_TOURNAMENT',
  selector: 'VERIFIED_NETWORK_TOURNAMENT', percent: 50, currency: 'RUB',
  rounding: 'FLOOR_DISCOUNT_MINOR', residentDay: 'B21_ONLY'
} as const);

export const fprDigest = (value: unknown) =>
  'sha256:' + createHash('sha256').update(JSON.stringify(value)).digest('hex');
export const FPR_V5_COMPATIBILITY_DIGEST = fprDigest(FPR_V5_CONTRACT);

export interface FprEvent {
  tenantKey: string;
  tournamentId: string;
  exerciseId: string;
  studioId: string;
}

export interface FprRequest extends FprEvent {
  clientId: string;
  clientSubscriptionId: string;
  operationId: string;
}

export interface FprClassification {
  directionId: string;
  exerciseTypeId: string;
  startsAt: number;
  endsAt: number;
  mappingDigest: string;
}

export function classifyFprTournament(
  event: FprEvent, exercise: Record<string, any>,
  confirmedSelectors: readonly string[], now: number
): FprClassification {
  const identity = (value: unknown) => typeof value === 'string' || typeof value === 'number' ? String(value) : '';
  const type = identity(exercise.type?.id);
  const direction = identity(exercise.direction?.id);
  const selector = `viva:direction:${direction}:type:${type}`;
  if (direction === '7291' && type === '839') {
    throw new ConflictException({ code: 'FPR_B21_EXCLUSIVE' });
  }
  const startsAt = Date.parse(exercise.timeFrom);
  const endsAt = Date.parse(exercise.timeTo);
  if (exercise.id !== event.exerciseId || exercise.studio?.id !== event.studioId
    || (exercise.studioId !== undefined && exercise.studioId !== event.studioId)
    || (exercise.exerciseTypeId !== undefined && identity(exercise.exerciseTypeId) !== type)
    || (exercise.directionId !== undefined && identity(exercise.directionId) !== direction)
    || !/^[1-9][0-9]*$/.test(direction) || exercise.type?.format !== 'GROUP'
    || type === '2572' || !confirmedSelectors.includes(selector)
    || exercise.inBooking !== false || exercise.inWaitlist === true || exercise.inReserve === true
    || exercise.archived === true || exercise.deleted === true || exercise.isCancelled !== false
    || !Number.isFinite(startsAt) || !Number.isFinite(endsAt) || startsAt <= now || endsAt <= startsAt) {
    throw new ConflictException({ code: 'FPR_TOURNAMENT_UNVERIFIED' });
  }
  return { directionId: direction, exerciseTypeId: type, startsAt, endsAt,
    mappingDigest: fprDigest([event.tenantKey, event.tournamentId, event.exerciseId, event.studioId,
      direction, type, startsAt, endsAt]) };
}

export function fprV5Publication(consumerDigest: string | undefined, now: number) {
  const effectiveAt = process.env.SUBSCRIPTIONS_RESIDENCY_FPR_V5_EFFECTIVE_AT;
  const ts = Date.parse(effectiveAt ?? '');
  const confirmedSelectors = (process.env.SUBSCRIPTIONS_RESIDENCY_FPR_V5_CONFIRMED_SELECTORS ?? '')
    .split(',').map(value => value.trim()).filter(Boolean).sort();
  const validSelectors = confirmedSelectors.length > 0 && confirmedSelectors.length <= 512
    && new Set(confirmedSelectors).size === confirmedSelectors.length
    && confirmedSelectors.every(value => /^viva:direction:[1-9][0-9]{0,9}:type:[1-9][0-9]{0,9}$/.test(value));
  const dictionaryRevision = fprDigest(confirmedSelectors);
  const policyDigest = fprDigest([FPR_V5_COMPATIBILITY_DIGEST, effectiveAt, dictionaryRevision]);
  if (process.env.SUBSCRIPTIONS_RESIDENCY_FPR_V5_ENABLED !== 'true'
    || !validSelectors || !effectiveAt || !Number.isFinite(ts) || new Date(ts).toISOString() !== effectiveAt || ts > now
    || process.env.SUBSCRIPTIONS_RESIDENCY_FPR_V5_PUBLICATION_DIGEST !== policyDigest
    || consumerDigest !== FPR_V5_COMPATIBILITY_DIGEST) {
    throw new ServiceUnavailableException({ code: 'FPR_V5_NOT_PUBLISHED' });
  }
  return { effectiveAt, policyDigest, dictionaryRevision, compatibilityDigest: FPR_V5_COMPATIBILITY_DIGEST, confirmedSelectors };
}

export function fprV5Price(baseMinor: number) {
  if (!Number.isSafeInteger(baseMinor) || baseMinor < 2 || baseMinor > 2_000_000) {
    throw new ConflictException({ code: 'FPR_PRICE_UNVERIFIED' });
  }
  return baseMinor - Math.floor(baseMinor / 2);
}

export const fprEventDigest = (event: FprEvent) =>
  fprDigest([event.tenantKey, event.tournamentId, event.exerciseId, event.studioId]);
export type FprOperationIdentity = Pick<FprRequest, 'tenantKey' | 'clientId' | 'operationId'>;
export const fprOperationKey = (request: FprOperationIdentity) =>
  fprDigest([request.tenantKey, request.clientId, request.operationId]);
export const fprRequestDigest = (request: FprRequest) =>
  fprDigest([fprEventDigest(request), request.clientId, request.clientSubscriptionId, request.operationId]);

export interface FprException {
  eventDigest: string;
  previousEventDigest?: string;
  revision: number;
  excluded: boolean;
  reason: string;
  actorId: string;
  updatedAt: string;
}

export interface FprAdmission {
  policyVersion: 5;
  compatibilityDigest: string;
  policyDigest: string;
  effectiveAt: string;
  eventDigest: string;
  mappingDigest: string;
  dictionaryRevision: string;
  exceptionRevision: number;
  tariffId: string;
  baseMinor: number;
  priceMinor: number;
}
