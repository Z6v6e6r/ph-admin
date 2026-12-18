import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Inject,
  Injectable,
  NotFoundException,
  OnModuleDestroy
} from '@nestjs/common';
import { createHash, randomUUID } from 'node:crypto';
import { hasAdminPermission, getStationScopeForPermission } from '../common/rbac/permissions';
import { RequestUser } from '../common/rbac/request-user.interface';
import { SCHEDULING_STORE, ScheduleCommitResult, SchedulingStore } from './scheduling.store';
import {
  SCHEDULE_OCCURRENCE_TYPES,
  SCHEDULE_PAYMENT_STATUSES,
  ScheduleCancelInput,
  ScheduleDaySummary,
  ScheduleDayView,
  ScheduleEvent,
  ScheduleEventType,
  ScheduleIdempotencyRecord,
  ScheduleOccurrence,
  ScheduleOccurrenceType,
  ScheduleOccurrenceView,
  SchedulePaymentStatus,
  ScheduleResource,
  ScheduleStation,
  ScheduleUpdateInput,
  ScheduleWriteInput
} from './scheduling.types';

const DEFAULT_STATIONS: ScheduleStation[] = [
  { id: 'Terehovo', name: 'Терехово' },
  { id: 'Lyubertsy', name: 'Люберцы' },
  { id: 'Yasenevo', name: 'Ясенево' },
  { id: 'Nagatinskaya', name: 'Нагатинская' },
  { id: 'NagatinskayaP', name: 'Нагатинская Премиум' },
  { id: 'Skolkovo', name: 'Сколково' },
  { id: 'Sochi', name: 'Сочи' },
  { id: 'seleger', name: 'Селигерская' }
];

const DEFAULT_RESOURCES: ScheduleResource[] = [
  { id: 'court-1', name: 'Корт №1', number: 1 },
  { id: 'court-2', name: 'Корт №2', number: 2 },
  { id: 'court-3', name: 'Корт №3', number: 3 },
  { id: 'court-4', name: 'Корт №4', number: 4 },
  { id: 'court-5', name: 'Открытый корт №5', number: 5 },
  { id: 'court-6', name: 'Открытый корт №6', number: 6 }
];

interface ScheduleConfig {
  stations: ScheduleStation[];
  defaultResources: ScheduleResource[];
  resourcesByStation: Record<string, ScheduleResource[]>;
  workdayStartMinute: number;
  workdayEndMinute: number;
  slotMinutes: number;
  defaultStationId: string;
}

function readBoolean(value: string | undefined): boolean {
  return ['1', 'true', 'yes', 'on'].includes(String(value ?? '').trim().toLowerCase());
}

function readJson<T>(name: string): T | null {
  const raw = String(process.env[name] ?? '').trim();
  if (!raw) return null;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

function normalizeResources(raw: unknown): ScheduleResource[] | null {
  if (!Array.isArray(raw)) return null;
  const result: ScheduleResource[] = [];
  for (let index = 0; index < raw.length; index += 1) {
    const item = raw[index] as Record<string, unknown>;
    if (!item || typeof item !== 'object') continue;
    const id = String(item.id ?? '').trim();
    const name = String(item.name ?? '').trim();
    if (!id || !name) continue;
    result.push({ id, name, number: Number.isFinite(Number(item.number)) ? Number(item.number) : index + 1 });
  }
  return result.length ? result : null;
}

function readConfig(): ScheduleConfig {
  const rawStations = readJson<unknown>('SCHEDULING_STATIONS_JSON');
  const stations: ScheduleStation[] = [];
  if (Array.isArray(rawStations)) {
    for (const item of rawStations) {
      const record = item as Record<string, unknown>;
      const id = String(record?.id ?? '').trim();
      const name = String(record?.name ?? '').trim();
      if (id && name) stations.push({ id, name });
    }
  }
  const defaultResources = normalizeResources(readJson<unknown>('SCHEDULING_COURTS_JSON')) ?? DEFAULT_RESOURCES;
  const rawByStation = readJson<Record<string, unknown>>('SCHEDULING_COURTS_BY_STATION_JSON');
  const resourcesByStation: Record<string, ScheduleResource[]> = {};
  if (rawByStation && typeof rawByStation === 'object' && !Array.isArray(rawByStation)) {
    for (const [stationId, value] of Object.entries(rawByStation)) {
      const resources = normalizeResources(value);
      if (resources) resourcesByStation[stationId] = resources;
    }
  }
  const startHour = Number(process.env.SCHEDULING_WORKDAY_START_HOUR ?? 8);
  const endHour = Number(process.env.SCHEDULING_WORKDAY_END_HOUR ?? 23);
  const startMinute = Number.isFinite(startHour) && startHour >= 0 && startHour < 24 ? Math.round(startHour * 60) : 8 * 60;
  const endMinute = Number.isFinite(endHour) && endHour > 0 && endHour <= 24 ? Math.round(endHour * 60) : 23 * 60;
  return {
    stations: stations.length ? stations : DEFAULT_STATIONS,
    defaultResources,
    resourcesByStation,
    workdayStartMinute: startMinute < endMinute ? startMinute : 8 * 60,
    workdayEndMinute: endMinute > startMinute ? endMinute : 23 * 60,
    slotMinutes: 30,
    defaultStationId: String(process.env.SCHEDULING_DEFAULT_STATION ?? '').trim() || 'Terehovo'
  };
}

function moscowDateString(now = new Date()): string {
  return new Date(now.getTime() + 3 * 60 * 60 * 1000).toISOString().slice(0, 10);
}

function assertDate(value: string): string {
  const date = String(value ?? '').trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) {
    throw new BadRequestException({ code: 'SCHEDULE_DATE_INVALID', message: 'Дата должна быть в формате YYYY-MM-DD' });
  }
  const parsed = new Date(date + 'T00:00:00Z');
  if (Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== date) {
    throw new BadRequestException({ code: 'SCHEDULE_DATE_INVALID', message: 'Некорректная дата' });
  }
  return date;
}

function formatMinutes(value: number): string {
  const hours = Math.floor(value / 60);
  const minutes = value % 60;
  return String(hours).padStart(2, '0') + ':' + String(minutes).padStart(2, '0');
}

function stableStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return '[' + value.map(stableStringify).join(',') + ']';
  const record = value as Record<string, unknown>;
  return '{' + Object.keys(record).sort().map((key) => JSON.stringify(key) + ':' + stableStringify(record[key])).join(',') + '}';
}

function hashRequest(operation: string, payload: unknown): string {
  return createHash('sha256').update(operation + ':' + stableStringify(payload)).digest('hex');
}

function occurrenceIssue(occurrence: ScheduleOccurrence): { issue: string | null; issueType: 'payment' | 'roster' | null } {
  if (occurrence.status !== 'CONFIRMED') return { issue: null, issueType: null };
  if (occurrence.type === 'TECHNICAL_CLOSURE') return { issue: null, issueType: null };
  if (
    occurrence.capacity !== null &&
    occurrence.capacity > 0 &&
    occurrence.participants < occurrence.capacity &&
    ['OPEN_GAME', 'GROUP_TRAINING', 'PERSONAL_TRAINING', 'TOURNAMENT'].includes(occurrence.type)
  ) {
    const need = occurrence.capacity - occurrence.participants;
    return { issue: 'Не хватает ' + need + ' уч. из ' + occurrence.capacity, issueType: 'roster' };
  }
  if (occurrence.paymentStatus === 'UNPAID') return { issue: 'Не оплачено', issueType: 'payment' };
  if (occurrence.paymentStatus === 'PARTIAL') return { issue: 'Частичная оплата', issueType: 'payment' };
  return { issue: null, issueType: null };
}

function toView(occurrence: ScheduleOccurrence): ScheduleOccurrenceView {
  return { ...occurrence, ...occurrenceIssue(occurrence) };
}

@Injectable()
export class SchedulingService implements OnModuleDestroy {
  private readonly config = readConfig();
  private mutationQueue: Promise<void> = Promise.resolve();

  constructor(@Inject(SCHEDULING_STORE) private readonly store: SchedulingStore) {}

  async onModuleDestroy(): Promise<void> {
    await this.store.close?.();
  }

  private async exclusive<T>(fn: () => Promise<T>): Promise<T> {
    const previous = this.mutationQueue;
    let release!: () => void;
    this.mutationQueue = new Promise<void>((resolve) => {
      release = resolve;
    });
    await previous;
    try {
      return await fn();
    } finally {
      release();
    }
  }

  private resourcesFor(stationId: string): ScheduleResource[] {
    return this.config.resourcesByStation[stationId] ?? this.config.defaultResources;
  }

  private stationName(stationId: string): string {
    return this.config.stations.find((item) => item.id === stationId)?.name ?? stationId;
  }

  private stationAllowed(user: RequestUser | undefined, stationId: string, permission: string): boolean {
    if (!user || !hasAdminPermission(user.permissions, permission)) return false;
    const scope = getStationScopeForPermission(user, permission);
    return scope === null || scope.includes(stationId);
  }

  private assertStationPermission(
    user: RequestUser | undefined,
    stationId: string,
    permission: string
  ): void {
    if (!user) throw new ForbiddenException({ code: 'SCHEDULE_FORBIDDEN', message: 'Нет доступа к расписанию' });
    if (!this.stationAllowed(user, stationId, permission)) {
      throw new ForbiddenException({
        code: 'SCHEDULE_STATION_FORBIDDEN',
        message: 'Нет доступа к расписанию этой станции'
      });
    }
  }

  private stationsFor(user: RequestUser | undefined): ScheduleStation[] {
    if (!user) return [];
    const scope = getStationScopeForPermission(user, 'schedule:read');
    if (scope === null) return this.config.stations.slice();
    const known = new Map(this.config.stations.map((item) => [item.id, item.name]));
    return scope.map((id) => ({ id, name: known.get(id) ?? id }));
  }

  private resolveStationId(user: RequestUser | undefined, requested?: string): string {
    const raw = String(requested ?? '').trim();
    const allowed = new Set(this.stationsFor(user).map((item) => item.id));
    const fallback = this.config.defaultStationId;
    const stationId = raw || (allowed.has(fallback) ? fallback : Array.from(allowed)[0] || fallback);
    if (!stationId) {
      throw new BadRequestException({ code: 'SCHEDULE_STATION_REQUIRED', message: 'Выберите станцию' });
    }
    if (!this.stationAllowed(user, stationId, 'schedule:read')) {
      throw new ForbiddenException({
        code: 'SCHEDULE_STATION_FORBIDDEN',
        message: 'Нет доступа к расписанию этой станции'
      });
    }
    return stationId;
  }

  async getDay(
    user: RequestUser | undefined,
    stationIdInput?: string,
    dateInput?: string
  ): Promise<ScheduleDayView> {
    const stationId = this.resolveStationId(user, stationIdInput);
    const date = assertDate(dateInput || moscowDateString());
    const resources = this.resourcesFor(stationId);
    const stored = await this.store.listByDay(stationId, date);
    const active = stored
      .filter((item) => item.status === 'CONFIRMED')
      .map(toView)
      .sort((a, b) => {
        const courtA = resources.findIndex((resource) => resource.id === a.courtId);
        const courtB = resources.findIndex((resource) => resource.id === b.courtId);
        return courtA - courtB || a.startMinute - b.startMinute;
      });
    const summary = this.buildSummary(date, resources, active);
    const stations = this.stationsFor(user);
    if (!stations.some((item) => item.id === stationId)) {
      stations.push({ id: stationId, name: this.stationName(stationId) });
    }
    return {
      stationId,
      stationName: this.stationName(stationId),
      stations,
      date,
      timezone: 'Europe/Moscow',
      workday: {
        startMinute: this.config.workdayStartMinute,
        endMinute: this.config.workdayEndMinute,
        slotMinutes: this.config.slotMinutes
      },
      resources,
      occurrences: active,
      summary,
      permissions: {
        read: this.stationAllowed(user, stationId, 'schedule:read'),
        write: this.stationAllowed(user, stationId, 'schedule:write'),
        cancel: this.stationAllowed(user, stationId, 'schedule:cancel')
      },
      serverTime: new Date().toISOString()
    };
  }

  private buildSummary(
    date: string,
    resources: ScheduleResource[],
    occurrences: ScheduleOccurrenceView[]
  ): ScheduleDaySummary {
    const dayMinutes = Math.max(0, this.config.workdayEndMinute - this.config.workdayStartMinute);
    let closureMinutes = 0;
    let occupiedMinutes = 0;
    let payment = 0;
    let roster = 0;
    for (const occurrence of occurrences) {
      if (occurrence.type === 'TECHNICAL_CLOSURE') {
        closureMinutes += occurrence.durationMinutes;
      } else {
        occupiedMinutes += occurrence.durationMinutes;
      }
      if (occurrence.issueType === 'payment') payment += 1;
      if (occurrence.issueType === 'roster') roster += 1;
    }
    const sellableMinutes = Math.max(0, resources.length * dayMinutes - closureMinutes);
    let freeWindowCount = 0;
    for (const resource of resources) {
      const items = occurrences
        .filter((item) => item.courtId === resource.id)
        .map((item) => [item.startMinute, item.startMinute + item.durationMinutes] as [number, number])
        .sort((a, b) => a[0] - b[0]);
      let cursor = this.config.workdayStartMinute;
      for (const [start, end] of items) {
        if (start - cursor >= 60) freeWindowCount += 1;
        cursor = Math.max(cursor, end);
      }
      if (this.config.workdayEndMinute - cursor >= 60) freeWindowCount += 1;
    }
    return {
      date,
      loadPercent: sellableMinutes > 0 ? Math.round((occupiedMinutes / sellableMinutes) * 100) : 0,
      occupiedMinutes,
      sellableMinutes,
      freeWindowCount,
      attentionCount: payment + roster,
      attention: { payment, roster },
      occurrenceCount: occurrences.length
    };
  }

  private async requireIdempotency(
    user: RequestUser,
    idempotencyKey: string | undefined,
    operation: string,
    payload: unknown
  ): Promise<{ hash: string; key: string } | { replay: unknown }> {
    const key = String(idempotencyKey ?? '').trim();
    if (!key || key.length > 200) {
      throw new BadRequestException({
        code: 'IDEMPOTENCY_KEY_REQUIRED',
        message: 'Требуется заголовок Idempotency-Key'
      });
    }
    const hash = hashRequest(operation, payload);
    const existing = await this.store.findIdempotency(user.id, key);
    if (existing) {
      if (existing.requestHash !== hash) {
        throw new ConflictException({
          code: 'IDEMPOTENCY_KEY_REUSED',
          message: 'Idempotency-Key уже использован для другой команды'
        });
      }
      return { replay: existing.result };
    }
    return { hash, key };
  }

  private idempotencyReplay(existing: ScheduleIdempotencyRecord, hash: string): unknown {
    if (existing.requestHash !== hash) {
      throw new ConflictException({
        code: 'IDEMPOTENCY_KEY_REUSED',
        message: 'Idempotency-Key уже использован для другой команды'
      });
    }
    return existing.result;
  }

  private buildIdempotencyRecord(
    actorId: string,
    key: string,
    hash: string,
    result: unknown,
    createdAt: string
  ): ScheduleIdempotencyRecord {
    return { actorId, key, requestHash: hash, result, createdAt };
  }

  private async finishCommit(
    outcome: ScheduleCommitResult,
    hash: string
  ): Promise<ScheduleOccurrenceView> {
    if (outcome.status === 'version_conflict') {
      throw new ConflictException({
        code: 'SCHEDULE_VERSION_CONFLICT',
        message: 'Событие уже изменено другим сотрудником'
      });
    }
    if (outcome.status === 'replayed') {
      return this.idempotencyReplay(outcome.existing, hash) as ScheduleOccurrenceView;
    }
    return outcome.result as ScheduleOccurrenceView;
  }

  private normalizeOccurrence(
    stationId: string,
    input: ScheduleWriteInput | (ScheduleUpdateInput & { stationId?: string }),
    base: ScheduleOccurrence | null
  ): Omit<ScheduleOccurrence, 'id' | 'version' | 'createdAt' | 'updatedAt' | 'createdBy' | 'updatedBy' | 'source' | 'status' | 'cancellationReason'> {
    const type = (input.type ?? base?.type) as ScheduleOccurrenceType | undefined;
    if (!type || !SCHEDULE_OCCURRENCE_TYPES.includes(type)) {
      throw new BadRequestException({ code: 'SCHEDULE_TYPE_INVALID', message: 'Неизвестный тип события' });
    }
    const title = String(input.title ?? base?.title ?? '').trim();
    if (!title || title.length > 200) {
      throw new BadRequestException({ code: 'SCHEDULE_TITLE_INVALID', message: 'Укажите название события (до 200 символов)' });
    }
    const date = assertDate(String(input.date ?? base?.date ?? ''));
    const courtId = String(input.courtId ?? base?.courtId ?? '').trim();
    const resources = this.resourcesFor(stationId);
    if (!resources.some((resource) => resource.id === courtId)) {
      throw new BadRequestException({ code: 'SCHEDULE_COURT_UNKNOWN', message: 'Корт не найден на станции' });
    }
    const startMinute = Number(input.startMinute ?? base?.startMinute);
    const durationMinutes = Number(input.durationMinutes ?? base?.durationMinutes);
    if (!Number.isInteger(startMinute) || !Number.isInteger(durationMinutes)) {
      throw new BadRequestException({ code: 'SCHEDULE_TIME_INVALID', message: 'Время должно быть указано в минутах' });
    }
    if (startMinute % this.config.slotMinutes !== 0 || durationMinutes % this.config.slotMinutes !== 0) {
      throw new BadRequestException({ code: 'SCHEDULE_TIME_GRID_INVALID', message: 'Время и длительность должны быть кратны 30 минутам' });
    }
    if (durationMinutes < this.config.slotMinutes || durationMinutes > 12 * 60) {
      throw new BadRequestException({ code: 'SCHEDULE_DURATION_INVALID', message: 'Некорректная длительность события' });
    }
    if (
      startMinute < this.config.workdayStartMinute ||
      startMinute + durationMinutes > this.config.workdayEndMinute
    ) {
      throw new BadRequestException({ code: 'SCHEDULE_OUTSIDE_WORKDAY', message: 'Событие выходит за пределы рабочего дня' });
    }
    const meta = input.meta !== undefined ? input.meta : base?.meta ?? null;
    const notes = input.notes !== undefined ? input.notes : base?.notes ?? null;
    if (meta !== null && (typeof meta !== 'string' || meta.trim().length > 240)) {
      throw new BadRequestException({ code: 'SCHEDULE_META_INVALID', message: 'Краткое описание должно быть до 240 символов' });
    }
    if (notes !== null && (typeof notes !== 'string' || notes.length > 2000)) {
      throw new BadRequestException({ code: 'SCHEDULE_NOTES_INVALID', message: 'Комментарий должен быть до 2000 символов' });
    }
    const rawPayment = input.paymentStatus !== undefined ? input.paymentStatus : base?.paymentStatus ?? 'UNPAID';
    if (!SCHEDULE_PAYMENT_STATUSES.includes(rawPayment as SchedulePaymentStatus)) {
      throw new BadRequestException({ code: 'SCHEDULE_PAYMENT_STATUS_INVALID', message: 'Неизвестный статус оплаты' });
    }
    let paymentStatus = rawPayment as SchedulePaymentStatus;
    let capacity = input.capacity !== undefined ? input.capacity : base?.capacity ?? null;
    let participants = input.participants !== undefined ? Number(input.participants) : base?.participants ?? 0;
    if (type === 'TECHNICAL_CLOSURE') {
      paymentStatus = 'FREE';
      capacity = null;
      participants = 0;
    } else {
      if (paymentStatus === 'FREE') {
        throw new BadRequestException({ code: 'SCHEDULE_PAYMENT_STATUS_INVALID', message: 'Бесплатный статус доступен только техническому закрытию' });
      }
      if (capacity !== null) {
        if (!Number.isInteger(capacity) || capacity < 0 || capacity > 200) {
          throw new BadRequestException({ code: 'SCHEDULE_CAPACITY_INVALID', message: 'Вместимость должна быть от 0 до 200' });
        }
      }
      if (!Number.isInteger(participants) || participants < 0 || participants > 200) {
        throw new BadRequestException({ code: 'SCHEDULE_PARTICIPANTS_INVALID', message: 'Число участников должно быть от 0 до 200' });
      }
      if (capacity !== null && participants > capacity) {
        throw new BadRequestException({ code: 'SCHEDULE_CAPACITY_EXCEEDED', message: 'Участников больше вместимости' });
      }
    }
    return {
      stationId,
      date,
      courtId,
      startMinute,
      durationMinutes,
      type,
      title,
      meta: meta === null ? null : String(meta).trim() || null,
      paymentStatus,
      capacity,
      participants,
      notes: notes === null ? null : String(notes).trim() || null
    };
  }

  private async assertNoConflict(
    stationId: string,
    date: string,
    courtId: string,
    startMinute: number,
    durationMinutes: number,
    excludeId?: string
  ): Promise<void> {
    const day = await this.store.listByDay(stationId, date);
    const end = startMinute + durationMinutes;
    const conflict = day.find(
      (item) =>
        item.id !== excludeId &&
        item.status === 'CONFIRMED' &&
        item.courtId === courtId &&
        item.startMinute < end &&
        item.startMinute + item.durationMinutes > startMinute
    );
    if (conflict) {
      throw new ConflictException({
        code: 'SCHEDULE_RESOURCE_CONFLICT',
        message:
          'Слот уже занят: ' +
          conflict.title +
          ' (' +
          formatMinutes(conflict.startMinute) +
          '–' +
          formatMinutes(conflict.startMinute + conflict.durationMinutes) +
          ')',
        conflict: {
          id: conflict.id,
          title: conflict.title,
          courtId: conflict.courtId,
          startMinute: conflict.startMinute,
          durationMinutes: conflict.durationMinutes
        }
      });
    }
  }

  async create(
    input: ScheduleWriteInput,
    user: RequestUser | undefined,
    idempotencyKey?: string
  ): Promise<ScheduleOccurrenceView> {
    if (!user) throw new ForbiddenException({ code: 'SCHEDULE_FORBIDDEN', message: 'Нет доступа к расписанию' });
    return this.exclusive(async () => {
      const idem = await this.requireIdempotency(user, idempotencyKey, 'create', input);
      if ('replay' in idem) return idem.replay as ScheduleOccurrenceView;
      const stationId = String(input.stationId ?? '').trim();
      if (!stationId) {
        throw new BadRequestException({ code: 'SCHEDULE_STATION_REQUIRED', message: 'Выберите станцию' });
      }
      this.assertStationPermission(user, stationId, 'schedule:write');
      const normalized = this.normalizeOccurrence(stationId, input, null);
      return this.store.withDayLocks([stationId + ':' + normalized.date], async () => {
        const existing = await this.store.findIdempotency(user.id, idem.key);
        if (existing) return this.idempotencyReplay(existing, idem.hash) as ScheduleOccurrenceView;
        await this.assertNoConflict(
          stationId,
          normalized.date,
          normalized.courtId,
          normalized.startMinute,
          normalized.durationMinutes
        );
        const now = new Date().toISOString();
        const occurrence: ScheduleOccurrence = {
          ...normalized,
          id: randomUUID(),
          status: 'CONFIRMED',
          cancellationReason: null,
          source: 'CUP',
          version: 1,
          createdAt: now,
          updatedAt: now,
          createdBy: user.id,
          updatedBy: user.id
        };
        const view = toView(occurrence);
        const event = this.buildEvent(
          occurrence,
          'CREATED',
          user.id,
          now,
          'Создано событие',
          null,
          occurrence
        );
        const outcome = await this.store.commit({
          actorId: user.id,
          key: idem.key,
          requestHash: idem.hash,
          write: { kind: 'insert', occurrence },
          event,
          idempotency: this.buildIdempotencyRecord(user.id, idem.key, idem.hash, view, now)
        });
        return this.finishCommit(outcome, idem.hash);
      });
    });
  }

  async update(
    id: string,
    input: ScheduleUpdateInput,
    user: RequestUser | undefined,
    idempotencyKey?: string
  ): Promise<ScheduleOccurrenceView> {
    if (!user) throw new ForbiddenException({ code: 'SCHEDULE_FORBIDDEN', message: 'Нет доступа к расписанию' });
    return this.exclusive(async () => {
      const idem = await this.requireIdempotency(user, idempotencyKey, 'update:' + id, { id, input });
      if ('replay' in idem) return idem.replay as ScheduleOccurrenceView;
      const initial = await this.store.getById(id);
      if (!initial) throw new NotFoundException({ code: 'SCHEDULE_OCCURRENCE_NOT_FOUND', message: 'Событие не найдено' });
      this.assertStationPermission(user, initial.stationId, 'schedule:write');
      if (initial.status === 'CANCELLED') {
        throw new ConflictException({ code: 'SCHEDULE_OCCURRENCE_CANCELLED', message: 'Отменённое событие нельзя изменить' });
      }
      const targetDate = input.date !== undefined ? assertDate(String(input.date)) : initial.date;
      const lockKeys = [initial.stationId + ':' + initial.date];
      if (targetDate !== initial.date) lockKeys.push(initial.stationId + ':' + targetDate);
      return this.store.withDayLocks(lockKeys, async () => {
        const existing = await this.store.findIdempotency(user.id, idem.key);
        if (existing) return this.idempotencyReplay(existing, idem.hash) as ScheduleOccurrenceView;
        const current = await this.store.getById(id);
        if (!current) throw new NotFoundException({ code: 'SCHEDULE_OCCURRENCE_NOT_FOUND', message: 'Событие не найдено' });
        this.assertStationPermission(user, current.stationId, 'schedule:write');
        if (current.status === 'CANCELLED') {
          throw new ConflictException({ code: 'SCHEDULE_OCCURRENCE_CANCELLED', message: 'Отменённое событие нельзя изменить' });
        }
        if (!Number.isInteger(input.expectedVersion) || input.expectedVersion !== current.version) {
          throw new ConflictException({
            code: 'SCHEDULE_VERSION_CONFLICT',
            message: 'Событие уже изменено другим сотрудником',
            currentVersion: current.version
          });
        }
        const normalized = this.normalizeOccurrence(current.stationId, input, current);
        await this.assertNoConflict(
          current.stationId,
          normalized.date,
          normalized.courtId,
          normalized.startMinute,
          normalized.durationMinutes,
          current.id
        );
        const now = new Date().toISOString();
        const next: ScheduleOccurrence = {
          ...current,
          ...normalized,
          version: current.version + 1,
          updatedAt: now,
          updatedBy: user.id
        };
        const moved =
          current.date !== next.date ||
          current.courtId !== next.courtId ||
          current.startMinute !== next.startMinute ||
          current.durationMinutes !== next.durationMinutes;
        const eventType: ScheduleEventType = moved ? 'MOVED' : 'UPDATED';
        const view = toView(next);
        const event = this.buildEvent(
          next,
          eventType,
          user.id,
          now,
          moved ? 'Событие перенесено' : 'Событие изменено',
          current,
          next
        );
        const outcome = await this.store.commit({
          actorId: user.id,
          key: idem.key,
          requestHash: idem.hash,
          write: {
            kind: 'replace',
            id: current.id,
            expectedVersion: current.version,
            next
          },
          event,
          idempotency: this.buildIdempotencyRecord(user.id, idem.key, idem.hash, view, now)
        });
        return this.finishCommit(outcome, idem.hash);
      });
    });
  }

  async cancel(
    id: string,
    input: ScheduleCancelInput,
    user: RequestUser | undefined,
    idempotencyKey?: string
  ): Promise<ScheduleOccurrenceView> {
    if (!user) throw new ForbiddenException({ code: 'SCHEDULE_FORBIDDEN', message: 'Нет доступа к расписанию' });
    return this.exclusive(async () => {
      const idem = await this.requireIdempotency(user, idempotencyKey, 'cancel:' + id, { id, input });
      if ('replay' in idem) return idem.replay as ScheduleOccurrenceView;
      const initial = await this.store.getById(id);
      if (!initial) throw new NotFoundException({ code: 'SCHEDULE_OCCURRENCE_NOT_FOUND', message: 'Событие не найдено' });
      this.assertStationPermission(user, initial.stationId, 'schedule:cancel');
      return this.store.withDayLocks([initial.stationId + ':' + initial.date], async () => {
        const existing = await this.store.findIdempotency(user.id, idem.key);
        if (existing) return this.idempotencyReplay(existing, idem.hash) as ScheduleOccurrenceView;
        const current = await this.store.getById(id);
        if (!current) throw new NotFoundException({ code: 'SCHEDULE_OCCURRENCE_NOT_FOUND', message: 'Событие не найдено' });
        this.assertStationPermission(user, current.stationId, 'schedule:cancel');
        if (!Number.isInteger(input.expectedVersion) || input.expectedVersion !== current.version) {
          throw new ConflictException({
            code: 'SCHEDULE_VERSION_CONFLICT',
            message: 'Событие уже изменено другим сотрудником',
            currentVersion: current.version
          });
        }
        const now = new Date().toISOString();
        if (current.status === 'CANCELLED') {
          const view = toView(current);
          const outcome = await this.store.commit({
            actorId: user.id,
            key: idem.key,
            requestHash: idem.hash,
            write: { kind: 'none' },
            event: null,
            idempotency: this.buildIdempotencyRecord(user.id, idem.key, idem.hash, view, now)
          });
          return this.finishCommit(outcome, idem.hash);
        }
        const reason = String(input.reason ?? '').trim();
        const next: ScheduleOccurrence = {
          ...current,
          status: 'CANCELLED',
          cancellationReason: reason ? reason.slice(0, 500) : null,
          version: current.version + 1,
          updatedAt: now,
          updatedBy: user.id
        };
        const view = toView(next);
        const event = this.buildEvent(
          next,
          'CANCELLED',
          user.id,
          now,
          'Событие отменено',
          current,
          next
        );
        const outcome = await this.store.commit({
          actorId: user.id,
          key: idem.key,
          requestHash: idem.hash,
          write: {
            kind: 'replace',
            id: current.id,
            expectedVersion: current.version,
            next
          },
          event,
          idempotency: this.buildIdempotencyRecord(user.id, idem.key, idem.hash, view, now)
        });
        return this.finishCommit(outcome, idem.hash);
      });
    });
  }

  async listEvents(id: string, user: RequestUser | undefined): Promise<ScheduleEvent[]> {
    if (!user) throw new ForbiddenException({ code: 'SCHEDULE_FORBIDDEN', message: 'Нет доступа к расписанию' });
    const occurrence = await this.store.getById(id);
    if (!occurrence) throw new NotFoundException({ code: 'SCHEDULE_OCCURRENCE_NOT_FOUND', message: 'Событие не найдено' });
    this.assertStationPermission(user, occurrence.stationId, 'schedule:read');
    return this.store.listEvents(id);
  }

  private buildEvent(
    occurrence: ScheduleOccurrence,
    type: ScheduleEventType,
    actorId: string,
    at: string,
    summary: string,
    before: ScheduleOccurrence | null,
    after: ScheduleOccurrence
  ): ScheduleEvent {
    return {
      id: randomUUID(),
      occurrenceId: occurrence.id,
      stationId: occurrence.stationId,
      date: occurrence.date,
      type,
      actorId,
      at,
      summary,
      before: before ? { ...before } : null,
      after: { ...after }
    };
  }
}

