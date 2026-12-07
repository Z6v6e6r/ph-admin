import { createHash } from 'node:crypto';
import { ConflictException, ServiceUnavailableException } from '@nestjs/common';
import type { VivaExerciseTypeCatalog } from '../integrations/viva/viva-admin.service';

// Keep the wire contract stable. The publication below is the narrower commercial scope.
export const FPR_V5_TOURNAMENT_CATEGORIES = Object.freeze([839, 1013] as const);
const confirmedCategoryId = 839;
const confirmedDirectionIds = Object.freeze([2617, 5278] as const);
const confirmedDirections = new Map<number, readonly number[]>([[confirmedCategoryId, confirmedDirectionIds]]);

export const FPR_V5_CONTRACT = Object.freeze({
  policyVersion: 5, contractVersion: 3, category: 'TOURNAMENT', action: 'BOOK_TOURNAMENT',
  selector: 'VERIFIED_NETWORK_TOURNAMENT', percent: 50, currency: 'RUB',
  rounding: 'FLOOR_DISCOUNT_MINOR', residentDay: 'B21_ONLY',
  classificationAuthority: 'VIVA_ADMIN_TYPE_CATALOG',
  tournamentCategoryIds: FPR_V5_TOURNAMENT_CATEGORIES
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

export interface FprSeatOperation {
  ownerOperationId: string;
  requestDigest: string;
  admission: FprAdmission;
  originalEvent?: FprEvent;
}

export const FPR_WITHDRAWN_BEFORE_DISPATCH = 'FPR_V5_WITHDRAWN_BEFORE_DISPATCH';

export function isFprWithdrawnBeforeDispatch(operation: Record<string, any>): boolean {
  return operation.ownerCommand?.kind === 'FPR_V5' && operation.state === 'FAILED'
    && operation.ownerNoDispatch === true && operation.ownerRefusal === FPR_WITHDRAWN_BEFORE_DISPATCH
    && [operation.providerCreateAttemptedAt, operation.fprPaymentAttemptedAt, operation.fprBookingId,
      operation.providerBookingId, operation.providerTransactionId, operation.ownerReceipt].every(value => value === undefined);
}

export interface FprRebookSource {
  tournamentId: string;
  generation: number;
  operation: Record<string, any>;
  withdrawn: boolean;
}

export interface FprRebookProof extends FprRebookSource {
  bookingId: string;
  financialOutcome: 'NO_PAYMENT_DISPATCHED' | 'FULLY_REFUNDED';
  transactionId?: string;
  verifiedAt?: string;
}

export interface FprClassification {
  directionId: string;
  exerciseTypeId: string;
  startsAt: number;
  endsAt: number;
  mappingDigest: string;
}

export function fprV5Dictionary(event: FprEvent, catalog: VivaExerciseTypeCatalog, organizationId: string,
  categoryIds: readonly number[], now: number) {
  const observed = Date.parse(catalog.observedAt);
  if (catalog.request.method !== 'GET' || catalog.request.path !== '/api/v1/exercises/types'
    || catalog.studioScope?.studioId !== event.studioId || catalog.studioScope.organizationId !== organizationId
    || !Number.isFinite(observed) || observed > now || now - observed > 30_000) {
    throw new ServiceUnavailableException({ code: 'FPR_CATALOG_UNVERIFIED' });
  }
  const categories = new Map<number, number[]>();
  for (const entry of catalog.types) {
    if (!categoryIds.includes(entry.typeId)) continue;
    if (categories.has(entry.typeId) || entry.deleted || entry.format !== 'GROUP' || !entry.directions
      || entry.directionCount !== entry.directions.length
      || new Set(entry.directions.map(direction => direction.id)).size !== entry.directions.length) {
      throw new ServiceUnavailableException({ code: 'FPR_CATALOG_UNVERIFIED' });
    }
    categories.set(entry.typeId, entry.directions.filter(direction => !direction.deleted).map(direction => direction.id)
      .sort((left, right) => left - right));
  }
  if (categories.size !== categoryIds.length) {
    throw new ServiceUnavailableException({ code: 'FPR_CATALOG_UNVERIFIED' });
  }
  return { categories, validUntil: observed + 30_000, dictionaryRevision: fprDigest([event.tenantKey, organizationId,
    categoryIds.map(category => [category, categories.get(category)])]) };
}

export function classifyFprTournament(
  event: FprEvent, exercise: Record<string, any>,
  categories: ReadonlyMap<number, readonly number[]>, now: number
): FprClassification {
  const identity = (value: unknown) => typeof value === 'string' || typeof value === 'number' ? String(value) : '';
  const type = identity(exercise.type?.id);
  const direction = identity(exercise.direction?.id);
  if (direction === '7291' && type === '839') {
    throw new ConflictException({ code: 'FPR_B21_EXCLUSIVE' });
  }
  const startsAt = Date.parse(exercise.timeFrom);
  const endsAt = Date.parse(exercise.timeTo);
  if (exercise.id !== event.exerciseId || exercise.studio?.id !== event.studioId
    || (exercise.studioId !== undefined && exercise.studioId !== event.studioId)
    || (exercise.exerciseTypeId !== undefined && identity(exercise.exerciseTypeId) !== type)
    || (exercise.directionId !== undefined && identity(exercise.directionId) !== direction)
    || !/^[1-9][0-9]{0,9}$/.test(direction) || !/^[1-9][0-9]{0,9}$/.test(type) || exercise.type?.format !== 'GROUP'
    || !confirmedDirections.get(Number(type))?.includes(Number(direction))
    || !categories.get(Number(type))?.includes(Number(direction))
    || exercise.inBooking !== false || exercise.inWaitlist === true || exercise.inReserve === true
    || [exercise.cancelled, exercise.canceled, exercise.isCancelled, exercise.archived, exercise.deleted]
      .some(flag => flag !== undefined && flag !== false)
    || !Number.isFinite(startsAt) || !Number.isFinite(endsAt) || startsAt <= now || endsAt <= startsAt) {
    throw new ConflictException({ code: 'FPR_TOURNAMENT_UNVERIFIED' });
  }
  return { directionId: direction, exerciseTypeId: type, startsAt, endsAt,
    mappingDigest: fprDigest([event.tenantKey, event.tournamentId, event.exerciseId, event.studioId,
      direction, type, startsAt, endsAt]) };
}

export function matchesFprV5BookingMapping(
  event: FprEvent, exercise: Record<string, any>, mappingDigest: string, now: number
): boolean {
  try {
    return classifyFprTournament(event, exercise, confirmedDirections, now).mappingDigest === mappingDigest;
  } catch (error) {
    if (error instanceof ConflictException) return false;
    throw error;
  }
}

const fprScopeId = (value: unknown): value is string =>
  typeof value === 'string' && /^[A-Za-z0-9._:-]{1,200}$/.test(value);

function readFprStudioScope(raw: string): Array<[string, string, string]> {
  let rows: unknown;
  try { rows = JSON.parse(raw); } catch { rows = null; }
  if (!Array.isArray(rows) || rows.length < 1 || rows.length > 512 || !rows.every(row =>
    Array.isArray(row) && row.length === 3 && row.every(fprScopeId))) {
    throw new ServiceUnavailableException({ code: 'FPR_STUDIO_SCOPE_INVALID' });
  }
  const scope = rows as Array<[string, string, string]>;
  if (new Set(scope.map(([tenant, studio]) => JSON.stringify([tenant, studio]))).size !== scope.length) {
    throw new ServiceUnavailableException({ code: 'FPR_STUDIO_SCOPE_INVALID' });
  }
  return scope.sort(([leftTenant, leftStudio], [rightTenant, rightStudio]) => {
    const left = JSON.stringify([leftTenant, leftStudio]);
    const right = JSON.stringify([rightTenant, rightStudio]);
    return left < right ? -1 : left > right ? 1 : 0;
  });
}

export const fprVivaEventKey = ({ tenantKey, exerciseId, studioId }: Omit<FprEvent, 'tournamentId'>) =>
  fprDigest([tenantKey, exerciseId, studioId]);

export function fprV5Publication(consumerDigest: string | undefined, tenantKey: string, now: number, studioId?: string) {
  const effectiveAt = process.env.SUBSCRIPTIONS_RESIDENCY_FPR_V5_EFFECTIVE_AT;
  const ts = Date.parse(effectiveAt ?? '');
  const rawScope = process.env.SUBSCRIPTIONS_RESIDENCY_FPR_V5_CATALOG_STUDIO_ORGANIZATIONS;
  const studioScope = rawScope === undefined ? undefined : readFprStudioScope(rawScope);
  const organizationId = studioScope
    ? studioScope.find(([widget, studio]) => widget === tenantKey && studio === studioId)?.[2] ?? ''
    : process.env.SUBSCRIPTIONS_RESIDENCY_FPR_V5_CATALOG_ORGANIZATION ?? '';
  const tenants = (process.env.SUBSCRIPTIONS_RESIDENCY_FPR_V5_CATALOG_TENANTS ?? '')
    .split(',').map(value => value.trim()).sort();
  const categoryIds = [confirmedCategoryId];
  const matchesCategory = process.env.SUBSCRIPTIONS_RESIDENCY_FPR_V5_TOURNAMENT_CATEGORY_IDS?.trim()
    === String(confirmedCategoryId);
  const tenantAllowed = studioScope !== undefined || (tenants.length <= 64
    && new Set(tenants).size === tenants.length && tenants.every(fprScopeId) && tenants.includes(tenantKey));
  const publicationScope = studioScope ? ['VIVA_STUDIO_ORGANIZATIONS_V1', studioScope] : [organizationId, tenants];
  const policyDigest = fprDigest([
    FPR_V5_COMPATIBILITY_DIGEST, effectiveAt, ...publicationScope, categoryIds, confirmedDirectionIds
  ]);
  if (process.env.SUBSCRIPTIONS_RESIDENCY_FPR_V5_ENABLED !== 'true'
    || !fprScopeId(organizationId) || !tenantAllowed || !matchesCategory || !effectiveAt || !Number.isFinite(ts) || new Date(ts).toISOString() !== effectiveAt || ts > now
    || process.env.SUBSCRIPTIONS_RESIDENCY_FPR_V5_PUBLICATION_DIGEST !== policyDigest
    || consumerDigest !== FPR_V5_COMPATIBILITY_DIGEST) {
    throw new ServiceUnavailableException({ code: 'FPR_V5_NOT_PUBLISHED' });
  }
  return { effectiveAt, policyDigest, compatibilityDigest: FPR_V5_COMPATIBILITY_DIGEST, organizationId, categoryIds };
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
