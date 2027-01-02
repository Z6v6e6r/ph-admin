import { ConflictException, ForbiddenException } from '@nestjs/common';
import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { bindCatalog, type CatalogOwner } from '../pilot-admin/catalog-adapter';
import { catalogView, publishSchedule, type CatalogBinding, type CatalogOperator,
  type SchedulePublisher } from './pilot-catalog';

type Station = Readonly<{ tenantId: string; stationId: string }>;
type Target = Station & Readonly<{
  serviceId: string; serviceVersion: number; termsVersion: number; day: string;
}>;
interface Rate {
  dayType: 'weekday' | 'weekend'; fromMinute: number; untilMinute: number;
  hourlyMinor: number; priceVersion: number;
}
export interface TestYasenevoSources {
  environment: 'test';
  yasenevoStation: Station;
  readCatalog(): Promise<{ binding: CatalogBinding; day: string; termsVersion: number; rates: readonly Rate[] }>;
  readTariff(target: Target): Promise<unknown>;
  // The trusted owner must revoke a superseded snapshot, including during an await.
  current(): boolean;
  clock(): number;
}

function requireMatch(value: unknown): asserts value {
  if (!value) throw new ConflictException('CATALOG_STALE');
}
function shape(value: unknown, fields: string[]): asserts value is Record<string, unknown> {
  requireMatch(value && typeof value === 'object' && !Array.isArray(value) &&
    Object.keys(value).length === fields.length && fields.every(k => Object.prototype.hasOwnProperty.call(value, k)));
}
function identifier(value: unknown) {
  requireMatch(typeof value === 'string' &&
    /^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i.test(value));
  return value.toLowerCase();
}
function integer(value: unknown, min: number, max: number): asserts value is number {
  requireMatch(typeof value === 'number' && Number.isSafeInteger(value) && value >= min && value <= max);
}
function epoch(value: unknown) {
  requireMatch(typeof value === 'string' &&
    /^\d{4}-\d\d-\d\dT(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d{1,3})?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/.test(value));
  const day = value.slice(0, 10);
  requireMatch(Number.isFinite(Date.parse(day)) && new Date(day).toISOString().slice(0, 10) === day);
  return Date.parse(value);
}

const local = new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/Moscow', year: 'numeric',
  month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
function minuteOnDay(time: number, day: string) {
  const part = Object.fromEntries(local.formatToParts(time).map(p => [p.type, p.value]));
  requireMatch([part.year, part.month, part.day].join('-') === day);
  return Number(part.hour) * 60 + Number(part.minute);
}

// The grid must match the independent approval, including every later band.
// Only the first minute selects the rate. Rounding happens once per whole court.
function verifyPlan(target: Target, rates: readonly Rate[], plan: unknown,
  view: ReturnType<typeof catalogView>, now: number) {
  shape(plan, ['tenantId', 'stationId', 'serviceId', 'serviceVersion', 'termsVersion', 'day',
    'priceVersion', 'confirmed', 'confirmedAt', 'validUntil', 'rates']);
  integer(now, 0, Number.MAX_SAFE_INTEGER);
  integer(plan.priceVersion, 1, 2147483647);
  const from = epoch(plan.confirmedAt), until = epoch(plan.validUntil);
  requireMatch(plan.confirmed === true && identifier(plan.tenantId) === target.tenantId &&
    identifier(plan.stationId) === target.stationId && identifier(plan.serviceId) === target.serviceId &&
    plan.serviceVersion === target.serviceVersion && plan.termsVersion === target.termsVersion &&
    plan.day === target.day && from <= now && now < until && Array.isArray(plan.rates) &&
    plan.rates.length > 0 && plan.rates.length <= 2880 && isDeepStrictEqual(plan.rates, rates));

  const weekday = new Date(target.day).getUTCDay();
  const kind = weekday === 6 || weekday === 0 ? 'weekend' : 'weekday';
  const prices = new Int32Array(1440);
  const grid = [];
  for (const row of plan.rates) {
    shape(row, ['dayType', 'fromMinute', 'untilMinute', 'hourlyMinor', 'priceVersion']);
    integer(row.fromMinute, 0, 1439);
    integer(row.untilMinute, row.fromMinute + 1, 1440);
    integer(row.hourlyMinor, 1, 10000000);
    requireMatch((row.dayType === 'weekday' || row.dayType === 'weekend') && row.priceVersion === plan.priceVersion);
    grid.push([row.dayType, row.fromMinute, row.untilMinute, row.hourlyMinor, row.priceVersion]);
    if (row.dayType !== kind) continue;
    for (let m = row.fromMinute; m < row.untilMinute; m++) {
      prices[m] = prices[m] === 0 ? row.hourlyMinor : -1;
    }
  }
  for (const slot of view.slots) {
    const start = epoch(slot.startsAt), end = epoch(slot.endsAt);
    const first = minuteOnDay(start, target.day), last = minuteOnDay(end - 60000, target.day);
    requireMatch(now < start && end <= until && last + 1 - first === view.durationMinutes &&
      slot.priceVersion === plan.priceVersion && prices.subarray(first, last + 1).every(value => value > 0) &&
      slot.amountMinor === Math.round(prices[first] * view.durationMinutes / 60));
  }
  // Pin even a changed approval with identical amounts. No tariff fields leave the server.
  return createHash('sha256').update(JSON.stringify([view.revision, target, plan.priceVersion,
    plan.confirmedAt, plan.validUntil, grid])).digest('hex');
}

// Explicit server-only test composition for the registered station. All other
// stations keep bindCatalog unchanged. No controller, additional grant or live source.
export function bindTestYasenevoCatalog(sources: TestYasenevoSources, desk: SchedulePublisher): CatalogOwner {
  const { yasenevoStation, current, clock, readCatalog, readTariff } = sources;
  const send = desk.publish;
  shape(yasenevoStation, ['tenantId', 'stationId']);
  const station = Object.freeze({ tenantId: identifier(yasenevoStation.tenantId),
    stationId: identifier(yasenevoStation.stationId) });
  function active() {
    if (sources.environment !== 'test' || sources.current !== current || sources.clock !== clock ||
        sources.readCatalog !== readCatalog || sources.readTariff !== readTariff ||
        typeof current !== 'function' || typeof clock !== 'function' || typeof readTariff !== 'function' ||
        typeof readCatalog !== 'function' || sources.current() !== true ||
        typeof send !== 'function' || desk.publish !== send) throw new ForbiddenException();
    requireMatch(station.tenantId === identifier(sources.yasenevoStation?.tenantId) &&
      station.stationId === identifier(sources.yasenevoStation?.stationId));
  }
  async function load(actor: CatalogOperator, key: string) {
    active();
    const actorId = actor.user.id;
    const raw = await sources.readCatalog();
    active();
    const snapshot = structuredClone(raw);
    const { binding, day, termsVersion, rates } = snapshot;
    requireMatch(identifier(binding.tenantId) === station.tenantId && identifier(binding.station.id) === station.stationId &&
      typeof day === 'string' && /^\d{4}-\d\d-\d\d$/.test(day) && Number.isFinite(Date.parse(day)) &&
      new Date(day).toISOString().slice(0, 10) === day);
    integer(termsVersion, 1, 2147483647);
    const adapter = bindCatalog<CatalogBinding>({
      catalogView,
      publishSchedule: (user, data, draft, id, owner) => publishSchedule(user, data, draft, id, owner, sources.clock())
    }, async () => binding, {
      publish(schedule, idempotencyKey) {
        // No await or mutable method lookup between the final check and dispatch.
        if (desk.publish !== send) throw new ForbiddenException();
        return send.call(desk, schedule, idempotencyKey);
      }
    });
    const view = await adapter.read(actor, key);
    const target = Object.freeze({ ...station, serviceId: identifier(binding.service.id),
      serviceVersion: binding.service.version, termsVersion, day });
    function check() {
      active();
      if (actor.user.id !== actorId || actor.scheduleWriteStationIds.length !== 1) throw new ForbiddenException();
      requireMatch(isDeepStrictEqual(snapshot, raw) && catalogView(actor, binding).revision === view.revision);
    }
    check();
    const approval = await sources.readTariff(target);
    const plan = structuredClone(approval);
    function verify() {
      check();
      requireMatch(isDeepStrictEqual(plan, approval));
      return verifyPlan(target, rates, plan, view, sources.clock());
    }
    return { view, adapter, verify };
  }
  return Object.freeze({
    async read(actor, stationKey) {
      const { view, verify } = await load(actor, stationKey);
      return { ...view, revision: verify() };
    },
    async publish(actor, stationKey, draft, key, check) {
      check();
      const { view, adapter, verify } = await load(actor, stationKey);
      shape(draft, ['revision', 'selected']);
      const revision = verify();
      requireMatch(draft.revision === revision);
      return adapter.publish(actor, stationKey, { revision: view.revision, selected: draft.selected }, key, () => {
        check();
        requireMatch(verify() === revision);
      });
    }
  } satisfies CatalogOwner);
}
