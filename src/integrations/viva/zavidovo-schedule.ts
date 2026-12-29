import { createHash, randomUUID } from 'node:crypto';
import { Injectable, Logger } from '@nestjs/common';
import { VivaAdminService, ZAVIDOVO_RENTALS, ZAVIDOVO_STUDIO_ID } from './viva-admin.service';
import { VivaCircuitOpenError, VivaRequestGovernorService, VivaRequestTimeoutError } from './viva-request-governor.service';

const studio = ZAVIDOVO_STUDIO_ID;
// Public Viva directory and LK1 zavidovoCourt. The two courts numbered 1 are distinct.
const rooms = [
  '82bae79d-8df6-4690-a8af-41264f0b7117',
  'fd26d911-f11b-42dc-8704-3afe603bc48f',
  '2da33138-e1a0-4dee-b3ae-1fc174a69ff4',
  '3b701f77-7c04-405f-b583-bbf9aae76609',
  '1779c4a4-fd48-477f-bd2d-25706611172e',
  '7240febc-d242-4735-b90c-8c8770d842fc'
];

export const zavidovoCourtOneRoomId = rooms[0];
export function mirrorRoom(courtId:string) {
  if (!/^court-[1-6]$/.test(courtId)) throw Error('VIVA_BREAK_ROOM');
  return rooms[Number(courtId.slice(-1))-1];
}
export const zavidovoCourts = rooms.map((_, index) => ({
  id: 'court-' + (index + 1),
  name: index === 5 ? 'Сингл №1' : 'Корт №' + (index + 1),
  number: index + 1
}));

export type VivaSlot = {
  courtId: string;
  startMinute: number;
  durationMinutes: number;
  activity?: 'game' | 'group' | 'promoGroup' | 'personal' | 'split' | 'coached';
  kind: 'training' | 'tournament' | 'rental' | 'closure' | 'busy';
};

type Row = Record<string, unknown>;
function valid(condition: unknown): asserts condition {
  if (!condition) throw Object.assign(new Error('VIVA_SCHEDULE_INCOMPLETE'), { status: 502 });
}
function record(value: unknown): value is Row {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}
function identity(...values: unknown[]): string {
  const ids = values.filter(v => v != null).map(v => {
    valid(typeof v === 'string' && v.trim());
    return v.trim().toLowerCase();
  });
  valid(new Set(ids).size === 1);
  return ids[0];
}

// Only a fixed classification crosses into the schedule, never a provider title or comment.
function activity(row: Row): VivaSlot['activity'] {
  const direction = record(row.direction) ? row.direction.name : null;
  const category = record(row.type) ? row.type.name : row.typeName;
  const name = [direction, category].filter(value => typeof value === 'string').join(' ');
  if (!name) return;
  if (/игра\s*\+\s*трен/i.test(name)) return 'coached';
  if (/игра\s*2\s*на\s*2/i.test(name)) return 'game';
  if (/сплит/i.test(name)) return 'split';
  if (/групповая тренировка/i.test(name)) return /акция/i.test(name) ? 'promoGroup' : 'group';
  if (/(персональная|индивидуальная) тренировка/i.test(name)) return 'personal';
}

function kind(row: Row): VivaSlot['kind'] {
  const category = record(row.type) ? row.type.name : row.typeName;
  if (typeof category !== 'string') return 'busy';
  if (/техническ|закрыти|блокировк/i.test(category)) return 'closure';
  if (/турнир/i.test(category)) return 'tournament';
  if (/тренировк|игра\s*\+\s*тренер/i.test(category)) return 'training';
  if (/аренда/i.test(category)) return 'rental';
  return 'busy';
}

// Convert explicitly offset times to Moscow wall minutes. Unzoned provider clocks are local.
function minute(raw: unknown, date: string) {
  valid(typeof raw === 'string');
  const parsed = /^(?:(\d{4}-\d\d-\d\d)T)?([01]\d|2[0-3]):([0-5]\d)(?::00(?:\.0+)?)?(Z|[+-]\d\d:\d\d)?$/.exec(raw);
  valid(parsed && (parsed[1] || !parsed[4]));
  const day = parsed[1] ?? date;
  const midnight = Date.parse(day + 'T00:00:00Z');
  valid(Number.isFinite(midnight) && new Date(midnight).toISOString().startsWith(day));
  const instant = Date.parse(day + 'T' + parsed[2] + ':' + parsed[3] + ':00' + (parsed[4] ?? '+03:00'));
  const offset = (instant - Date.parse(date + 'T00:00:00+03:00')) / 60000;
  valid(Number.isSafeInteger(offset));
  return offset;
}

function readSlot(row: Row, date: string): VivaSlot | null {
  const station = identity(row.studioId, record(row.studio) ? row.studio.id : null,
    row.stationId, record(row.station) ? row.station.id : null);
  const candidates = [row.roomId, row.courtId, record(row.room) ? row.room.id : null,
    record(row.court) ? row.court.id : null];
  if (station !== studio) {
    valid(!candidates.some(v => rooms.includes(String(v).toLowerCase())));
    return null;
  }
  const statuses = [row.status, row.exerciseStatus, row.state].filter(x => x != null);
  valid(statuses.every(x => typeof x === 'string'));
  const isCancelled = (s: string) => ['CANCELLED', 'CANCELED', 'DELETED'].includes(s.toUpperCase());
  const flags = [row.canceled, row.cancelled, row.isCancelled, row.deleted].filter(x => x != null);
  valid(flags.every(x => typeof x === 'boolean'));
  // This spelling can contradict an established signal, never grant a new release on its own.
  valid(row.isCanceled == null || typeof row.isCanceled === 'boolean');
  const cancelled = statuses.some(isCancelled);
  if (flags.includes(true) || cancelled) {
    valid(statuses.every(isCancelled));
    valid(![row.canceled, row.cancelled, row.isCancelled, row.isCanceled].includes(false));
    return null;
  }
  valid(!row.isCanceled && !row.cancellationDate && !row.cancelledAt && !row.canceledAt && !row.deletedAt);
  valid(row.date == null || row.date === date);
  valid(row.roomPartGroup == null && row.roomPartGroupId == null);
  for (const key of ['rooms','courts','roomIds','courtIds','allocations','resources']) {
    const value = row[key];
    valid(value == null || (Array.isArray(value) && value.length === 0));
  }
  const index = rooms.indexOf(identity(...candidates));
  valid(index >= 0);
  const start = minute(row.timeFrom ?? row.startTime, date);
  const rawEnd = row.timeTo ?? row.endTime;
  const end = typeof rawEnd === 'string' && /^00:00(:00)?$/.test(rawEnd) && start > 0
    ? 1440 : minute(rawEnd, date);
  valid(start >= 0 && start < 1440 && end > start && end - start <= 1440);
  return { courtId: zavidovoCourts[index].id, startMinute: start, durationMinutes: end - start, kind: kind(row), activity: activity(row) };
}

// The cabinet has a separate, non-paginated break list. Read the previous day too for midnight carry.
export function closureSlots(raw: unknown, date: string): VivaSlot[] {
  valid(Array.isArray(raw) && raw.length < 1000);
  const seen = new Set<string>();
  const slots: VivaSlot[] = [];
  for (const row of raw) {
    valid(record(row));
    const id = identity(row.id);
    valid(!seen.has(id));
    seen.add(id);
    valid(identity(row.studioId, record(row.studio) ? row.studio.id : null, row.stationId) === studio);
    valid(typeof row.canceled === 'boolean');
    const flags = [row.cancelled, row.isCancelled, row.isCanceled, row.deleted].filter(x => x != null);
    valid(flags.every(x => typeof x === 'boolean' && x === row.canceled));
    const statuses = [row.status, row.state, row.breakStatus].filter(x => x != null);
    valid(statuses.every(x => typeof x === 'string' && (row.canceled
      ? ['CANCELED', 'CANCELLED', 'DELETED'].includes(x.toUpperCase()) : x.toUpperCase() === 'ACTIVE')));
    if (row.canceled) continue;
    valid(!row.canceledAt && !row.cancelledAt && !row.cancellationDate && !row.deletedAt &&
      row.roomPartGroup == null && row.roomPartGroupId == null);
    for (const key of ['rooms', 'courts', 'roomIds', 'courtIds', 'allocations', 'resources']) {
      const value = row[key];
      valid(value == null || (Array.isArray(value) && value.length === 0));
    }
    const index = rooms.indexOf(identity(row.roomId, record(row.room) ? row.room.id : null, row.courtId,
      record(row.court) ? row.court.id : null));
    valid(index >= 0);
    const parse = (value: unknown) => {
      valid(typeof value === 'string' && /^\d{4}-\d\d-\d\dT/.test(value) && /(Z|[+-]\d\d:\d\d)$/.test(value));
      return minute(value, date);
    };
    const start = parse(row.timeFrom), end = parse(row.timeTo);
    valid(start >= -1440 && start < 1440 && end > start);
    if (end <= 0) continue;
    slots.push({ courtId: zavidovoCourts[index].id, startMinute: Math.max(0, start),
      durationMinutes: Math.min(1440, end) - Math.max(0, start), kind: 'closure' });
  }
  return slots;
}

// Private source identity for the isolated simulator. Never attach it to the day DTO or its cache.
export type VivaObservation = { key: string; slot: VivaSlot | null };
async function readDate(date: string, fetchPage: (date: string, page: number) => Promise<unknown>,
  observations?: VivaObservation[]) {
  const slots: VivaSlot[] = [];
  const seen = new Set<string>();
  let total: number | undefined;
  let pages: number | undefined;
  for (let page = 0; page < 5; page++) {
    const raw = await fetchPage(date, page);
    const data = record(raw) && record(raw.data) ? raw.data : raw;
    let last = true;
    let rows: unknown;
    if (Array.isArray(data)) {
      valid(page === 0 && data.length < 1000);
      rows = data;
    } else {
      valid(record(data));
      rows = data.content ?? data.items ?? data.data;
      valid(data.number == null || data.number === page);
      valid(typeof data.last === 'boolean' || Number.isSafeInteger(data.totalPages));
      if (data.totalPages != null) {
        const n = data.totalPages;
        valid(typeof n === 'number' && Number.isSafeInteger(n) && n >= 0 && n <= 5 && (pages == null || pages === n));
        pages = n;
        last = page + 1 >= n;
        valid(data.last == null || data.last === last);
      } else {
        valid(pages == null);
        last = data.last === true;
      }
      if (data.totalElements != null) {
        const n = data.totalElements;
        valid(typeof n === 'number' && Number.isSafeInteger(n) && n >= 0 && (total == null || total === n));
        total = n;
      }
    }
    valid(Array.isArray(rows) && rows.length <= 1000 && (rows.length || (last && page === 0)));
    valid(pages !== 0 || !rows.length);
    for (const row of rows) {
      valid(record(row));
      const id = identity(row.id, row.exerciseId, row.uuid);
      valid(!seen.has(id));
      seen.add(id);
      const slot = readSlot(row, date);
      if (slot) slots.push(slot);
      if (observations && (slot || identity(row.studioId, record(row.studio) ? row.studio.id : null,
        row.stationId, record(row.station) ? row.station.id : null) === studio)) {
        // readSlot only returns null for a foreign studio or explicit cancellation.
        valid(row.date == null || row.date === date);
        observations.push({ key:createHash('sha256').update('Zavidovo/viva/' + id).digest('hex'), slot });
      }
    }
    if (last) {
      valid(total == null || total === seen.size);
      return slots;
    }
  }
  throw new Error('VIVA_SCHEDULE_INCOMPLETE');
}

// A public listing is a lower bound. Never splice fields from it into the admin snapshot.
function checkPublished(administrative: VivaSlot[], published: VivaSlot[], carryOnly = false) {
  const counts = new Map<string, number>();
  const fingerprint = (s: VivaSlot) => [s.courtId, s.startMinute, s.durationMinutes].join('/');
  for (const slot of administrative) {
    const id = fingerprint(slot);
    counts.set(id, (counts.get(id) ?? 0) + 1);
  }
  for (const slot of published) {
    if (carryOnly && slot.startMinute + slot.durationMinutes <= 1440) continue;
    const id = fingerprint(slot);
    const remaining = counts.get(id) ?? 0;
    valid(remaining > 0);
    counts.set(id, remaining - 1);
  }
}

export type RentalStart = Pick<VivaSlot, 'courtId' | 'startMinute' | 'durationMinutes'>;
type RentalFormat = keyof typeof ZAVIDOVO_RENTALS;
// Only fixed reason codes cross the adapter boundary. Never propagate response bodies or error text.
export function scheduleFailure(error: unknown) {
  if (error instanceof VivaRequestTimeoutError) return 'TIMEOUT';
  if (error instanceof VivaCircuitOpenError) return 'BACKOFF';
  if (error instanceof Error) {
    if (error.message === 'VIVA_SCHEDULE_BUSY') return 'BUSY';
    if (error.message === 'VIVA_SCHEDULE_NETWORK') return 'NETWORK';
    if (['VIVA_SCHEDULE_INCOMPLETE','VIVA_SCHEDULE_SIZE','VIVA_SCHEDULE_PAYLOAD'].includes(error.message)) return 'INVALID';
  }
  if (record(error)) {
    if (error.status === 429) return 'LIMIT';
    if (error.status === 401 || error.status === 403) return 'ACCESS';
    if (typeof error.status === 'number' && error.status >= 500) return 'SERVER';
  }
  return 'FAILED';
}
export type ScheduleFailure = ReturnType<typeof scheduleFailure>;
export class VivaClosureReadError extends Error {
  readonly status = 502;
  constructor(readonly failure: ScheduleFailure) { super('VIVA_SCHEDULE_INCOMPLETE'); }
}
export type ZavidovoSnapshot = {
  closureFailure?: ScheduleFailure;
  rentalFailures?: Partial<Record<RentalFormat,ScheduleFailure>>;
  slots: VivaSlot[];
  closures: VivaSlot[] | null;
  checkedAt: string;
  offers: RentalStart[];
  unverifiedCourts: string[];
};

// Viva may advance to the next available date. Never shift those times back onto the requested day.
export function rentalStarts(raw: unknown, date: string, format: RentalFormat): RentalStart[] {
  valid(record(raw) && record(raw.byTrainer) && Object.keys(raw.byTrainer).length === 1);
  const group = raw.byTrainer.NO_TRAINER;
  valid(record(group) && group.trainer == null && Array.isArray(group.slots) && group.slots.length <= 48 * rooms.length);
  const entries = new Map<string, RentalStart>();
  // Courts may resume at different minutes after a booking. Bound the total
  // number of half-hours independently of their grouping into start rows.
  let count = 0;
  let responseDate: string | undefined;
  const seen = new Set<string>();
  for (const line of group.slots) {
    valid(Array.isArray(line) && line.length <= rooms.length);
    for (const row of line) {
      valid(record(row) && row.studioId === studio && row.subServiceId === ZAVIDOVO_RENTALS[format]);
      for (const [nested, id] of [[row.studio, row.studioId], [row.subService, row.subServiceId], [row.room, row.roomId]] as const) {
        valid(nested == null || (record(nested) && nested.id === id));
      }
      const index = rooms.indexOf(identity(row.roomId, row.courtId, record(row.court) ? row.court.id : null));
      valid(index >= 0 && (index === 5) === (format === 'single'));
      // A single, valid later day means no offers for this date. Still validate every row,
      // including its room, product, offset and end time. Mixed and earlier days are errors.
      valid(typeof row.timeFrom === 'string');
      responseDate ??= row.timeFrom.slice(0,10);
      const day = responseDate;
      valid(/^\d{4}-\d{2}-\d{2}$/.test(day) && day >= date);
      valid(row.roomPartGroupId == null && row.roomPartGroup == null && row.roomPartGroupName == null &&
        row.trainerId == null && row.trainer == null && (row.date == null || row.date === day));
      valid(row.roomFormat == null || row.roomFormat === 'FULL_ROOM');
      const courtId = zavidovoCourts[index].id;
      const times = [row.timeFrom, row.timeTo].map(value => {
        valid(typeof value === 'string' && value.startsWith(day + 'T') && value.endsWith('+03:00'));
        return minute(value, day);
      });
      const [startMinute, end] = times;
      valid(++count <= 48 * rooms.length && end === startMinute + 30);
      const key = courtId + '/' + startMinute;
      valid(!seen.has(key));
      seen.add(key);
      if (startMinute < 660 || end > 1380 || row.available === false || row.isAvailable === false) continue;
      valid((row.available == null || row.available === true) && (row.isAvailable == null || row.isAvailable === true));
      const match = typeof row.availableDuration === 'string' && /^PT(?:(\d{1,2})H)?(?:(\d{1,2})M)?$/.exec(row.availableDuration);
      valid(match && Number(match[2] ?? 0) < 60);
      const max = Number(match[1] ?? 0) * 60 + Number(match[2] ?? 0);
      valid(max >= 30 && max <= 1440);
      entries.set(key, { courtId, startMinute, durationMinutes: max });
    }
  }
  if (responseDate && responseDate !== date) return [];
  // Both the advertised duration and every consecutive half-hour must cover the interval.
  return [...entries.values()].map(item => {
    let durationMinutes = 30;
    while (durationMinutes + 30 <= item.durationMinutes &&
        entries.has(item.courtId + '/' + (item.startMinute + durationMinutes))) durationMinutes += 30;
    return { ...item, durationMinutes };
  });
}

@Injectable()
export class ZavidovoSchedule {
  constructor(private readonly admin: VivaAdminService, private readonly governor: VivaRequestGovernorService) {}

  private readonly cache = new Map<string, ZavidovoSnapshot>();
  private readonly logger = new Logger('ZavidovoSchedule');
  private readonly limits = new Map<string, { since: number; count: number }>();
  private reading = 0;
  private nextRead = 0;

  async day(date: string, actor: string, fresh = false, publicOnly = false) {
    return this.readDay(date,actor,fresh,publicOnly);
  }

  async simulationDay(date: string) {
    const observations: VivaObservation[] = [];
    const snapshot = await this.readDay(date,'zavidovo-simulation',true,false,observations);
    if (snapshot.closures === null) throw new VivaClosureReadError(snapshot.closureFailure ?? 'FAILED');
    return {snapshot, observations};
  }

  private admit(actor: string, dates: readonly string[]) {
    const now = Date.now();
    for (const date of dates) {
      const distance = Date.parse(date + 'T00:00:00+03:00') - now;
      valid(distance >= -32 * 86400000 && distance < 183 * 86400000);
    }
    for (const [id, entry] of this.limits) {
      if (now - entry.since >= 60000) this.limits.delete(id);
    }
    const limit = this.limits.get(actor) ?? { since: now, count: 0 };
    valid((this.limits.has(actor) || this.limits.size < 1000) && ++limit.count <= 30);
    this.limits.set(actor, limit);
    return now;
  }

  private async pace(signal: AbortSignal) {
    const start = Math.max(this.nextRead, Date.now());
    this.nextRead = start + 500;
    const delay = start - Date.now();
    if (delay > 0) await new Promise(resolve => setTimeout(resolve, delay));
    signal.throwIfAborted();
  }

  // Only for excluding a cross-date move after an explicit cancellation.
  // Charge up to three dates (normally six pages) as one logical read. Each
  // date still has its own deadline so pagination can't consume the next one.
  async excludesExercise(dates: readonly string[], key: string): Promise<boolean> {
    valid(dates.length > 0 && dates.length <= 3 && /^[a-f0-9]{64}$/.test(key));
    this.admit('zavidovo-simulation', dates);
    for (const date of dates) {
      const clear = await this.governor.run({
        bucket: 'viva:zavidovo:schedule', key: 'viva:zavidovo:simulation:' + randomUUID(), timeoutMs: 8500,
        execute: async signal => {
          if (this.reading >= 2) throw new Error('VIVA_SCHEDULE_BUSY');
          this.reading++;
          try {
            const observations: VivaObservation[] = [];
            const load = async (publicOnly: boolean) => {
              const fetchPage = await this.admin.scheduleExercisesReader(signal, publicOnly);
              return readDate(date, async (day, page) => {
                await this.pace(signal);
                return fetchPage(day, page);
              }, observations);
            };
            const slots = await load(false);
            checkPublished(slots, await load(true));
            signal.throwIfAborted();
            return !observations.some(item => item.key === key);
          } finally { this.reading--; }
        }
      });
      if (!clear) return false;
    }
    return true;
  }

  private async readDay(date: string, actor: string, fresh: boolean, publicOnly: boolean,
    observations?: VivaObservation[]) {
    const now = this.admit(actor, [date]);
    const key = (observations ? 'observed:' : publicOnly ? 'public:' : 'admin:') + date;
    const cached = this.cache.get(key);
    if (!fresh && cached && now - Date.parse(cached.checkedAt) < 5000) return cached;
    if (fresh) this.cache.delete(key);
    return this.governor.run({
      bucket: 'viva:zavidovo:schedule', key: observations ? 'viva:zavidovo:simulation:' + randomUUID() : 'viva:zavidovo:' + (fresh ? 'check:' : 'day:') + key,
      timeoutMs: 8500,
      execute: async signal => {
        if (this.reading >= 2) throw new Error('VIVA_SCHEDULE_BUSY');
        this.reading++;
        try {
          const checkedAt = new Date().toISOString();
          let fetchPage = await this.admin.scheduleExercisesReader(signal, publicOnly);
          const pace = () => this.pace(signal);
          const read = async (target: string, page: number) => {
            await pace();
            return fetchPage(target, page);
          };
          const previous = new Date(Date.parse(date + 'T00:00:00Z') - 86400000).toISOString().slice(0, 10);
          const prior = await readDate(previous, read);
          const today = await readDate(date, read, observations);
          if (!publicOnly) {
            fetchPage = await this.admin.scheduleExercisesReader(signal, true);
            checkPublished(prior, await readDate(previous, read), true);
            // A different exercise occupying the same time can mask a still-published cancellation.
            const cancelled = new Set(observations?.filter(item => !item.slot).map(item => item.key));
            const visible: VivaObservation[] = [];
            checkPublished(today, await readDate(date, read, cancelled.size ? visible : undefined));
            for (const item of visible) {
              if (item.slot) valid(!cancelled.has(item.key));
            }
          }
          const carry = prior.flatMap(item => {
            const durationMinutes = item.startMinute + item.durationMinutes - 1440;
            return durationMinutes > 0 ? [{ ...item, startMinute: 0, durationMinutes }] : [];
          });
          const slots = [...carry, ...today.map(item => ({
            ...item, durationMinutes: Math.min(item.durationMinutes, 1440 - item.startMinute)
          }))];
          let closures: VivaSlot[] | null = null;
          let closureFailure: ScheduleFailure | undefined;
          const rentalFailures: NonNullable<ZavidovoSnapshot['rentalFailures']> = {};
          if (!publicOnly) {
            await pace();
            try {
              const bucket = 'viva:zavidovo:breaks';
              closures = await this.governor.run({
                bucket, key: bucket + (fresh ? ':check:' : ':day:') + date, timeoutMs: 2600,
                execute: async inner => closureSlots(
                  await this.admin.scheduleBreaks(previous, date, AbortSignal.any([signal, inner])), date)
              });
            } catch (error) {
              signal.throwIfAborted();
              closureFailure = scheduleFailure(error);
              this.logger.warn('VIVA_CLOSURES_UNVERIFIED');
            }
          }
          const offers: RentalStart[] = [];
          const unverifiedCourts: string[] = [];
          if (closures && Date.parse(date + 'T23:00:00+03:00') > Date.now()) {
            for (const format of ['panoramic', 'single'] as const) {
              await pace();
              try {
                const bucket = 'viva:zavidovo:rentals:' + format;
                const raw = await this.governor.run({
                  bucket, key: bucket + (fresh ? ':check:' : ':day:') + date, timeoutMs: 2600,
                  execute: inner => this.admin.scheduleRentalTimes(date, format, AbortSignal.any([signal, inner]))
                });
                const starts = rentalStarts(raw, date, format);
                // Only the standalone readers consume off-grid starts. Keep
                // the public and staff booking interfaces on their original grid.
                offers.push(...(observations ? starts : starts.filter(o => o.startMinute % 30 === 0)));
              } catch (error) {
                signal.throwIfAborted();
                rentalFailures[format] = scheduleFailure(error);
                this.logger.warn('VIVA_RENTALS_UNVERIFIED ' + format);
                unverifiedCourts.push(...zavidovoCourts.filter(c => (c.number === 6) === (format === 'single')).map(c => c.id));
              }
            }
          }
          signal.throwIfAborted();
          const snapshot: ZavidovoSnapshot = { slots, closures, checkedAt, offers, unverifiedCourts,
            ...(closureFailure ? {closureFailure} : {}),
            ...(unverifiedCourts.length ? {rentalFailures} : {}) };
          if (this.cache.size >= 24) this.cache.delete(this.cache.keys().next().value!);
          const recent = this.cache.get(key);
          if (!recent || recent.checkedAt <= checkedAt) this.cache.set(key, snapshot);
          return snapshot;
        } finally { this.reading--; }
      }
    });
  }
}
