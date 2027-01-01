import { createHash } from 'node:crypto';
import { getStationScopeForPermission, hasAdminPermission } from '../common/rbac/permissions';
import type { RequestUser } from '../common/rbac/request-user.interface';
import { STAFF_ROLES } from '../common/rbac/role.enum';

// Supplied by C06 from the verified admin session and current owner snapshots
// on every call. These are server inputs, never a browser request or an ACL grant.
export interface CatalogOperator {
  tenantId: string;
  user: RequestUser;
  // Only stations covered by game_sales.schedule.write in the LK2 admin grant.
  scheduleWriteStationIds: readonly string[];
}

interface PriceSlot {
  startsAt: string;
  endsAt: string;
  amountMinor: number;
  priceVersion: number;
  currency: 'RUB';
}

export interface CatalogBinding {
  tenantId: string;
  cupStationKey: string;
  // Projection of LocationAdminView. Its counts must never generate physical IDs.
  station: {
    id: string;
    title: string;
    address: string | null;
    timezone: string;
    version: number;
    publicationStatus: 'DRAFT' | 'PUBLISHED' | 'ARCHIVED';
  };
  court: {
    id: string;
    stationId: string;
    title: string;
    kind: string;
    capacity: number;
    enabled: boolean;
  };
  category: { id: string; sportId: string; title: string };
  direction: { id: string; categoryId: string; title: string; enabled: boolean };
  service: {
    id: string;
    version: number;
    title: string;
    directionId: string;
    courtId: string;
    receiptName: string;
    cancellationTerms: string;
    durationMinutes: number;
    unit: 'whole_court';
    state: 'published' | 'archived';
  };
  profile: {
    sellerProfileId: string;
    sellerProfileVersion: number;
    tenantId: string;
    stationId: string;
    serviceId: string;
    serviceVersion: number;
    channel: 'lk2_web';
    validFrom: string;
    validUntil: string;
    state: 'published' | 'revoked';
  };
  sellerDisplayName: string;
  // Owner-supplied tariff candidates. This is neither availability nor a hold.
  mode: 'PREBLOCKED';
  poolVersion: number;
  expectedVersion: number;
  slots: readonly PriceSlot[];
}

export type CatalogErrorCode =
  | 'CATALOG_FORBIDDEN' | 'CATALOG_BINDING_INVALID' | 'CATALOG_SLOT_INVALID'
  | 'CATALOG_DRAFT_INVALID' | 'CATALOG_STALE' | 'CATALOG_ARCHIVED'
  | 'CATALOG_RECEIPT_UNKNOWN';

export class CatalogError extends Error {
  constructor(readonly code: CatalogErrorCode) {
    super(code);
  }
}

function ensure(condition: unknown, code: CatalogErrorCode = 'CATALOG_BINDING_INVALID'): asserts condition {
  if (!condition) throw new CatalogError(code);
}

const uuid = (value: string) => typeof value === 'string' &&
  /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(value);
const version = (value: number) => Number.isInteger(value) && value >= 1 && value <= 2147483647;
const label = (value: string) => typeof value === 'string' && value.trim().length > 0 && value.length <= 500;

function instant(value: unknown): number {
  if (typeof value !== 'string' ||
      !/^\d{4}-\d\d-\d\dT(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d{1,3})?(?:Z|[+-]\d\d:\d\d)$/.test(value)) return NaN;
  const day = value.slice(0, 10);
  if (!Number.isFinite(Date.parse(day)) || new Date(day).toISOString().slice(0, 10) !== day) return NaN;
  return Date.parse(value);
}

function hasFields(input: unknown, fields: string[]): input is Record<string, unknown> {
  return !!input && typeof input === 'object' && !Array.isArray(input) &&
    Object.keys(input).length === fields.length &&
    fields.every(field => Object.prototype.hasOwnProperty.call(input, field));
}

// One prepared service on one physical court. Additional rooms and arbitrary
// prices cannot be injected into the publication through the browser.
export function catalogView(actor: CatalogOperator, source: CatalogBinding) {
  const { station, court, category, direction, service, profile } = source;
  const user = actor?.user;
  ensure(user && label(user.id) && user.id !== 'anonymous' && user.authSource === 'token' &&
    user.storedRightsConfirmed === true && Array.isArray(user.roles) && user.roles.some(role => STAFF_ROLES.includes(role)) &&
    Array.isArray(user.permissions) && hasAdminPermission(user.permissions, 'schedule:write') &&
    Array.isArray(user.stationIds) && uuid(actor.tenantId) && actor.tenantId === source.tenantId &&
    Array.isArray(actor.scheduleWriteStationIds) && actor.scheduleWriteStationIds.includes(station.id),
    'CATALOG_FORBIDDEN');
  const scope = getStationScopeForPermission(user, 'schedule:write');
  ensure(label(source.cupStationKey) && (scope === null
    ? user.permissionStationScopes?.['schedule:write'] === null
    : Array.isArray(scope) && scope.includes(source.cupStationKey)), 'CATALOG_FORBIDDEN');
  ensure([station.id, court.id, category.id, category.sportId, direction.id, service.id,
    profile.sellerProfileId].every(uuid));
  ensure(source.mode === 'PREBLOCKED' &&
    [station.version, service.version, source.poolVersion, profile.sellerProfileVersion].every(version) &&
    (source.expectedVersion === 0 || version(source.expectedVersion)));
  ensure([station.title, court.title, court.kind, category.title, direction.title, service.title,
    service.receiptName, service.cancellationTerms, source.sellerDisplayName].every(label));
  ensure((station.address === null || label(station.address)) &&
    station.publicationStatus === 'PUBLISHED' && station.timezone === 'Europe/Moscow' &&
    court.stationId === station.id && court.enabled === true && Number.isInteger(court.capacity) &&
    court.capacity >= 4 && service.courtId === court.id && direction.categoryId === category.id &&
    direction.enabled === true && service.directionId === direction.id && service.unit === 'whole_court' &&
    [60, 90, 120].includes(service.durationMinutes));
  ensure(service.state === 'published', 'CATALOG_ARCHIVED');
  const from = instant(profile.validFrom);
  const until = instant(profile.validUntil);
  ensure(profile.tenantId === actor.tenantId && profile.stationId === station.id &&
    profile.serviceId === service.id && profile.serviceVersion === service.version &&
    profile.state === 'published' && profile.channel === 'lk2_web' && from < until);
  ensure(Array.isArray(source.slots) && source.slots.length <= 250, 'CATALOG_SLOT_INVALID');

  const slots: PriceSlot[] = source.slots.map(({ startsAt, endsAt, amountMinor, currency, priceVersion }) => {
    const start = instant(startsAt);
    const end = instant(endsAt);
    ensure(start >= from && end <= until && end - start === service.durationMinutes * 60000 &&
      start % 60000 === 0 && currency === 'RUB' && Number.isSafeInteger(amountMinor) &&
      amountMinor >= 1 && amountMinor <= 10000000 && version(priceVersion), 'CATALOG_SLOT_INVALID');
    return { startsAt, endsAt, amountMinor, currency, priceVersion };
  }).sort((a, b) => instant(a.startsAt) - instant(b.startsAt));
  // A single service and duration cannot have two prices for the same start.
  ensure(slots.every((slot, i) => !i || instant(slots[i - 1].startsAt) !== instant(slot.startsAt)),
    'CATALOG_SLOT_INVALID');

  const view = {
    stationId: station.id, station: station.title, address: station.address, timeZone: station.timezone,
    courtId: court.id, court: court.title, courtKind: court.kind, capacity: court.capacity,
    category: category.title, direction: direction.title,
    service: service.title, serviceVersion: service.version, receiptName: service.receiptName,
    seller: source.sellerDisplayName, sellerProfileVersion: profile.sellerProfileVersion,
    durationMinutes: service.durationMinutes, cancellationTerms: service.cancellationTerms,
    poolVersion: source.poolVersion, expectedVersion: source.expectedVersion, slots
  };
  const revision = createHash('sha256').update(JSON.stringify([
    actor.tenantId, user.id, station.version, source.cupStationKey, category.sportId, category.id, direction.id,
    service.id, profile.sellerProfileId, from, until, view
  ])).digest('hex');
  return { ...view, revision };
}

export interface ScheduleDraft {
  revision: string;
  selected: number[];
}

// Only the selected positions in the pinned, sorted snapshot cross the boundary.
// The authenticated owner must still check price, pool, isolation and occupancy.
export function prepareSchedule(actor: CatalogOperator, source: CatalogBinding, input: unknown, now: number) {
  const view = catalogView(actor, source);
  ensure(hasFields(input, ['revision', 'selected']) && Array.isArray(input.selected) &&
    input.selected.length > 0 && input.selected.length <= view.slots.length, 'CATALOG_DRAFT_INVALID');
  ensure(input.revision === view.revision, 'CATALOG_STALE');
  const selected = Array.from(input.selected);
  ensure(new Set(selected).size === selected.length &&
    selected.every(i => Number.isInteger(i) && i >= 0 && i < view.slots.length), 'CATALOG_DRAFT_INVALID');
  const slots = selected.sort((a, b) => a - b).map(i => view.slots[i]);
  ensure(Number.isSafeInteger(now) && slots.every((s, i) => instant(s.startsAt) > now &&
    (!i || instant(slots[i - 1].endsAt) <= instant(s.startsAt))), 'CATALOG_SLOT_INVALID');
  return {
    stationId: view.stationId, courtId: view.courtId,
    serviceId: source.service.id, serviceVersion: view.serviceVersion,
    categoryId: source.category.id, directionId: source.direction.id,
    poolVersion: view.poolVersion, expectedVersion: view.expectedVersion,
    timeZone: view.timeZone, mode: 'PREBLOCKED' as const, slots
  };
}

// Structural subset of LK2 #835's admin SDK, bound to one authorized tenant.
// No HTTP client, fallback write, local price book or inventory in this module.
export interface SchedulePublisher {
  publish(schedule: ReturnType<typeof prepareSchedule>, idempotencyKey: string): Promise<unknown>;
}

export async function publishSchedule(actor: CatalogOperator, source: CatalogBinding, draft: unknown,
  idempotencyKey: string, owner: SchedulePublisher, now = Date.now()) {
  ensure(typeof idempotencyKey === 'string' && /^[A-Za-z0-9][A-Za-z0-9._:-]{7,127}$/.test(idempotencyKey),
    'CATALOG_DRAFT_INVALID');
  const schedule = prepareSchedule(actor, source, draft, now);
  const receipt = await owner.publish(schedule, idempotencyKey);
  ensure(hasFields(receipt, ['stationId', 'courtId', 'version', 'publishedAt']) &&
    receipt.stationId === schedule.stationId && receipt.courtId === schedule.courtId &&
    typeof receipt.version === 'number' && version(receipt.version) && receipt.version > schedule.expectedVersion &&
    typeof receipt.publishedAt === 'string' && Number.isFinite(instant(receipt.publishedAt)),
    'CATALOG_RECEIPT_UNKNOWN');
  return { stationId: schedule.stationId, courtId: schedule.courtId,
    version: receipt.version, publishedAt: receipt.publishedAt };
}
