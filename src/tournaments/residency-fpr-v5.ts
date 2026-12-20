import { createHash } from 'node:crypto';
import { ConflictException, ServiceUnavailableException } from '@nestjs/common';
import type { VivaExerciseTypeCatalog } from '../integrations/viva/viva-admin.service';

export const FPR_V5_TOURNAMENT_CATEGORIES = Object.freeze([839, 1013] as const);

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
  cutoffAt: number;
  mappingDigest: string;
}

export const FPR_REGISTRATION_DEADLINE_FIELDS = ['registrationClosesAt', 'registrationDeadline'] as const;
export const FPR_CUP_REGISTRATION_PATHS = [
  ...FPR_REGISTRATION_DEADLINE_FIELDS,
  ...FPR_REGISTRATION_DEADLINE_FIELDS.map(field => 'details.booking.' + field)
] as const;

function fprTimestamp(value: unknown): number {
  if (value instanceof Date) return value.getTime();
  if (typeof value !== 'string') return NaN;
  const date = /^(\d{4})-(\d{2})-(\d{2})T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/.exec(value);
  if (!date) return NaN;
  const [year, month, day] = date.slice(1).map(Number);
  const calendar = new Date(Date.UTC(year, month - 1, day));
  return calendar.getUTCFullYear() === year && calendar.getUTCMonth() === month - 1
    && calendar.getUTCDate() === day ? Date.parse(value) : NaN;
}

export function fprRegistrationCutoff(startsAt: number, cupStart: unknown,
  cupDeadlines: readonly unknown[], providerDeadlines: readonly unknown[]): number {
  const readDeadline = (values: readonly unknown[]) => {
    const times = [...new Set(values.filter(value => value != null).map(fprTimestamp))];
    if (times.length === 0) return startsAt;
    return times.length === 1 ? times[0] : NaN;
  };
  const cutoff = Math.min(startsAt, readDeadline(cupDeadlines), readDeadline(providerDeadlines));
  if (!Number.isSafeInteger(cutoff) || (cupStart != null && fprTimestamp(cupStart) !== startsAt)) {
    throw new ConflictException({ code: 'FPR_TOURNAMENT_UNVERIFIED' });
  }
  return cutoff;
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
      || new Set(entry.directions.map(direction => direction.directionId)).size !== entry.directions.length) {
      throw new ServiceUnavailableException({ code: 'FPR_CATALOG_UNVERIFIED' });
    }
    categories.set(entry.typeId, entry.directions.filter(direction => !direction.deleted).map(direction => direction.directionId)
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
  categories: ReadonlyMap<number, readonly number[]>, now: number,
  cupStart?: unknown, cupDeadlines: readonly unknown[] = []
): FprClassification {
  const identity = (value: unknown) => typeof value === 'string' || typeof value === 'number' ? String(value) : '';
  const type = identity(exercise.type?.id);
  const direction = identity(exercise.direction?.id);
  if (direction === '7291' && type === '839') {
    throw new ConflictException({ code: 'FPR_B21_EXCLUSIVE' });
  }
  const startsAt = fprTimestamp(exercise.timeFrom);
  const endsAt = fprTimestamp(exercise.timeTo);
  const cutoffAt = fprRegistrationCutoff(startsAt, cupStart, cupDeadlines,
    FPR_REGISTRATION_DEADLINE_FIELDS.map(field => exercise[field]));
  if (exercise.id !== event.exerciseId || exercise.studio?.id !== event.studioId
    || (exercise.studioId !== undefined && exercise.studioId !== event.studioId)
    || (exercise.exerciseTypeId !== undefined && identity(exercise.exerciseTypeId) !== type)
    || (exercise.directionId !== undefined && identity(exercise.directionId) !== direction)
    || !/^[1-9][0-9]{0,9}$/.test(direction) || !/^[1-9][0-9]{0,9}$/.test(type) || exercise.type?.format !== 'GROUP'
    || type === '2572' || !categories.get(Number(type))?.includes(Number(direction))
    || exercise.inBooking !== false || exercise.inWaitlist === true || exercise.inReserve === true
    || ((exercise.clientsCount !== undefined || exercise.maxClientsCount !== undefined)
      && (!Number.isSafeInteger(exercise.clientsCount) || !Number.isSafeInteger(exercise.maxClientsCount)
        || exercise.clientsCount < 0 || exercise.clientsCount >= exercise.maxClientsCount))
    || (exercise.availableSpots !== undefined && (!Array.isArray(exercise.availableSpots)
      || exercise.availableSpots.length === 0 || !exercise.availableSpots.every(Number.isSafeInteger)))
    || [exercise.cancelled, exercise.canceled, exercise.isCancelled, exercise.archived, exercise.deleted]
      .some(flag => flag !== undefined && flag !== false)
    || !Number.isFinite(endsAt) || cutoffAt <= now || endsAt <= startsAt) {
    throw new ConflictException({ code: 'FPR_TOURNAMENT_UNVERIFIED' });
  }
  return { directionId: direction, exerciseTypeId: type, startsAt, endsAt, cutoffAt,
    mappingDigest: fprDigest([event.tenantKey, event.tournamentId, event.exerciseId, event.studioId,
      direction, type, startsAt, endsAt, ...(cutoffAt < startsAt ? [cutoffAt] : [])]) };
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

type FprVerifiedPromotion = [eventKey: string, tariffId: string, baseMinor: number, availableMinor: number];

const fprEventKeyValid = (key: unknown): key is string => typeof key === 'string' && /^sha256:[a-f0-9]{64}$/.test(key);

function readFprVerifiedPromotions(raw: string, events?: string[]): FprVerifiedPromotion[] | undefined {
  let rows: unknown;
  try { rows = JSON.parse(raw); } catch { return; }
  if (!Array.isArray(rows) || rows.length === 0 || rows.length > (events?.length ?? 4096)
    || !rows.every(row => Array.isArray(row) && row.length === 4 && fprEventKeyValid(row[0])
      && (!events || events.includes(row[0]))
      && fprScopeId(row[1]) && Number.isSafeInteger(row[2]) && row[2] >= 2 && row[2] <= 2_000_000
      && Number.isSafeInteger(row[3]) && row[3] >= 0 && row[3] < row[2])
    || new Set(rows.map(row => row[0])).size !== rows.length) return;
  return (rows as FprVerifiedPromotion[]).sort(([left], [right]) => left.localeCompare(right));
}

export function fprV5Publication(consumerDigest: string | undefined, event: Omit<FprEvent, 'tournamentId'>, now: number) {
  const unpublished = () => new ServiceUnavailableException({ code: 'FPR_V5_NOT_PUBLISHED' });
  if (process.env.SUBSCRIPTIONS_RESIDENCY_FPR_V5_ENABLED !== 'true'
    || consumerDigest !== FPR_V5_COMPATIBILITY_DIGEST) throw unpublished();
  const { tenantKey, studioId } = event;
  const effectiveAt = process.env.SUBSCRIPTIONS_RESIDENCY_FPR_V5_EFFECTIVE_AT;
  const ts = Date.parse(effectiveAt ?? '');
  const rawScope = process.env.SUBSCRIPTIONS_RESIDENCY_FPR_V5_CATALOG_STUDIO_ORGANIZATIONS;
  const studioScope = rawScope === undefined ? undefined : readFprStudioScope(rawScope);
  const organizationId = studioScope
    ? studioScope.find(([widget, studio]) => widget === tenantKey && studio === studioId)?.[2] ?? ''
    : process.env.SUBSCRIPTIONS_RESIDENCY_FPR_V5_CATALOG_ORGANIZATION ?? '';
  const tenants = (process.env.SUBSCRIPTIONS_RESIDENCY_FPR_V5_CATALOG_TENANTS ?? '')
    .split(',').map(value => value.trim()).sort();
  const rawIds = (process.env.SUBSCRIPTIONS_RESIDENCY_FPR_V5_TOURNAMENT_CATEGORY_IDS ?? '')
    .split(',').map(value => value.trim());
  const categoryIds = rawIds.map(Number).sort((left, right) => left - right);
  const tenantAllowed = studioScope !== undefined || (tenants.length <= 64
    && new Set(tenants).size === tenants.length && tenants.every(fprScopeId) && tenants.includes(tenantKey));
  const scopeValid = fprScopeId(organizationId) && tenantAllowed && rawIds.length === FPR_V5_TOURNAMENT_CATEGORIES.length
    && FPR_V5_TOURNAMENT_CATEGORIES.every(category => rawIds.includes(String(category)));
  const catalogMode = process.env.SUBSCRIPTIONS_RESIDENCY_FPR_V5_MAPPED_CATALOG_ENABLED;
  const rawEvents = process.env.SUBSCRIPTIONS_RESIDENCY_FPR_V5_CONFIRMED_EVENTS;
  const mappedCatalog = catalogMode === 'true';
  const eventKey = fprVivaEventKey(event);
  if (catalogMode !== undefined && catalogMode !== 'false' && !mappedCatalog) throw unpublished();
  let approvedEvents: string[] | undefined;
  if (mappedCatalog) {
    if (!studioScope || rawEvents !== undefined) throw unpublished();
  } else {
    let rows: unknown;
    try { rows = JSON.parse(rawEvents ?? 'null'); } catch { throw unpublished(); }
    if (!Array.isArray(rows) || rows.length === 0 || rows.length > 4096 || !rows.every(fprEventKeyValid)
      || new Set(rows).size !== rows.length || !rows.includes(eventKey)) throw unpublished();
    approvedEvents = rows.sort();
  }
  const scope = studioScope
    ? ['VIVA_STUDIO_ORGANIZATIONS_V1', studioScope] : [organizationId, tenants];
  const eventScope = mappedCatalog ? ['VIVA_MAPPED_CATALOG_V1'] : ['VIVA_CONFIRMED_EVENTS_V1', approvedEvents];
  const rawPromotions = process.env.SUBSCRIPTIONS_RESIDENCY_FPR_V5_VERIFIED_PROMOTIONS;
  const promotions = rawPromotions === undefined ? undefined : readFprVerifiedPromotions(rawPromotions, approvedEvents);
  if (rawPromotions !== undefined && !promotions) throw unpublished();
  const policyDigest = fprDigest([FPR_V5_COMPATIBILITY_DIGEST, effectiveAt,
    ...scope, categoryIds, ...eventScope,
    ...(promotions ? ['VIVA_VERIFIED_PROMOTIONS_V1', promotions] : [])]);
  if (!scopeValid || !effectiveAt || !Number.isFinite(ts) || new Date(ts).toISOString() !== effectiveAt || ts > now
    || process.env.SUBSCRIPTIONS_RESIDENCY_FPR_V5_PUBLICATION_DIGEST !== policyDigest) throw unpublished();
  const promotion = promotions?.find(([key]) => key === eventKey);
  return { effectiveAt, policyDigest, compatibilityDigest: FPR_V5_COMPATIBILITY_DIGEST, organizationId, categoryIds,
    verifiedPromotion: promotion && { tariffId: promotion[1], baseMinor: promotion[2], availableMinor: promotion[3] } };
}

export function fprV5Price(baseMinor: number, availableMinor = baseMinor) {
  if (!Number.isSafeInteger(baseMinor) || baseMinor < 2 || baseMinor > 2_000_000
    || !Number.isSafeInteger(availableMinor) || availableMinor < 0 || availableMinor > baseMinor) {
    throw new ConflictException({ code: 'FPR_PRICE_UNVERIFIED' });
  }
  return Math.min(availableMinor, baseMinor - Math.floor(baseMinor / 2));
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
  availableMinor?: number;
}
