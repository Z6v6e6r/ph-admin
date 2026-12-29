import { BadRequestException, ConflictException, ForbiddenException, ServiceUnavailableException } from '@nestjs/common';
import { hasAdminPermission } from '../common/rbac/permissions';
import type { RequestUser } from '../common/rbac/request-user.interface';
import { STAFF_ROLES } from '../common/rbac/role.enum';
import { requirePilotActor, type PilotActorDirectory } from '../common/rbac/game-sales-identity';
import { freeOfLocal } from './lunda';
import type { ScheduleOccurrenceView, ScheduleWriteInput } from './scheduling.types';
import { overlaps } from './viva-grid';

type LocalSlot = Pick<ScheduleWriteInput, 'date' | 'courtId' | 'startMinute' | 'durationMinutes'>;
type SaleState = 'AVAILABLE' | 'HELD' | 'BOOKED' | 'CLOSED' | 'CONFLICT';
export type DeskWindow = Omit<LocalSlot, 'date'> & { poolVersion: number; state: SaleState; canHold: boolean };
type Binding = {
  environment: 'test' | 'production';
  tenantId: string; stationId: string; courtId: string; cupStationId: 'Yasenevo'; cupCourtId: string;
  mode: 'PREBLOCKED'; poolVersion: number; slots: Omit<LocalSlot, 'courtId'>[];
};
type HoldRequest = { stationId: string; courtId: string; startsAt: string; endsAt: string; poolVersion: number };
type Operator = {
  tenantId: string; subject: string; identityRevision: number; environment: 'test' | 'production';
  // Only game_sales.schedule.hold stations from the verified LK2 admin delegation.
  holdStationIds: string[];
  // #835 createGameSalesDeskClient, scoped to this subject and tenant.
  hold(input: HoldRequest, key: string): Promise<unknown>;
};
type Observation = {
  poolVersion: number; protection: 'VERIFIED' | 'UNKNOWN' | 'LOST';
  validUntil: string; state: SaleState;
  // Only for replaying an already held interval after a lost response. Never sent to the browser.
  replay?: { subject: string; key: string };
};
export interface DeskSource {
  binding: Binding;
  actorDirectory: PilotActorDirectory;
  // Trusted projection for this exact interval. Never read credentials or availability from the browser.
  observe(slot: Readonly<HoldRequest>): Observation | undefined;
  operator(user: RequestUser, actorId: string, identityRevision: number): Operator | undefined;
}

function uuid(value: unknown): value is string {
  return typeof value === 'string' && /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(value);
}
function version(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value > 0 && value <= 2147483647;
}
function future(value: unknown): value is string {
  // Date.parse normalizes 24:00 and impossible dates. A proof must name a real instant.
  if (typeof value !== 'string' ||
      !/^\d{4}-\d{2}-\d{2}T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d+)?(?:Z|[+-](?:(?:0\d|1[0-3]):[0-5]\d|14:00))$/.test(value)) {
    return false;
  }
  const day = value.slice(0, 10);
  return Number.isFinite(Date.parse(day)) && new Date(day).toISOString().slice(0, 10) === day &&
    Date.parse(value) > Date.now();
}
function instant(date: string, minutes: number) {
  return date + 'T' + String(Math.floor(minutes / 60)).padStart(2, '0') + ':' +
    String(minutes % 60).padStart(2, '0') + ':00+03:00';
}
function conflict() {
  return new ConflictException({ code: 'SCHEDULE_DESK_CONFLICT', message: 'Окно ЛК2 недоступно. Обновите расписание.' });
}
function uncertain() {
  return new ServiceUnavailableException({ code: 'SCHEDULE_DESK_UNKNOWN',
    message: 'Результат ЛК2 не подтверждён. Повторите эту же команду или сверьте окно.' });
}

// No provider is registered by default. Once assigned, ownership survives stale observations,
// missing grants and transport failures. No mutable capacity or idempotency ledger in CUP.
export class PreblockedDesk {
  private readonly binding: Binding;

  constructor(private readonly source: DeskSource) {
    const b = source.binding;
    if (b.mode !== 'PREBLOCKED' || b.cupStationId !== 'Yasenevo' || !version(b.poolVersion) ||
        ![b.tenantId, b.stationId, b.courtId].every(uuid) || !b.cupCourtId?.trim() ||
        !Array.isArray(b.slots) || !b.slots.length) throw new Error('SCHEDULE_DESK_BINDING_INVALID');
    this.binding = { ...b, slots: b.slots.map(({ date, startMinute, durationMinutes }) =>
      ({ date, startMinute, durationMinutes })) };
  }

  validate(validateSlot: (slot: LocalSlot & { stationId: string }) => void) {
    const b = this.binding;
    for (const [index, slot] of b.slots.entries()) {
      validateSlot({ ...slot, stationId: b.cupStationId, courtId: b.cupCourtId });
      if (b.slots.slice(0, index).some(other => other.date === slot.date &&
          overlaps({ ...slot, courtId: b.cupCourtId }, { ...other, courtId: b.cupCourtId }))) {
        throw new Error('SCHEDULE_DESK_OVERLAP');
      }
    }
  }

  assertLocal(slot: LocalSlot & { stationId: string }) {
    const b = this.binding;
    if (slot.stationId.trim().toLowerCase() === b.cupStationId.toLowerCase() && b.slots.some(other =>
      other.date === slot.date && overlaps(slot, { ...other, courtId: b.cupCourtId }))) throw conflict();
  }

  private command(slot: Omit<LocalSlot, 'courtId'>): HoldRequest {
    const b = this.binding;
    return Object.freeze({ stationId: b.stationId, courtId: b.courtId, poolVersion: b.poolVersion,
      startsAt: instant(slot.date, slot.startMinute), endsAt: instant(slot.date, slot.startMinute + slot.durationMinutes) });
  }

  private operator(user?: RequestUser) {
    if (!user || !user.id?.trim() || user.id === 'anonymous' || user.authSource !== 'token' ||
        user.storedRightsConfirmed !== true || !Array.isArray(user.roles) || !user.roles.some(r => STAFF_ROLES.includes(r)) ||
        !Array.isArray(user.permissions) || !hasAdminPermission(user.permissions, 'schedule:write') ||
        !Array.isArray(user.stationIds) || !user.permissionStationScopes ||
        !Object.prototype.hasOwnProperty.call(user.permissionStationScopes, 'schedule:write') ||
        (user.stationIds.length > 0 && !user.stationIds.includes(this.binding.cupStationId))) return;
    const scope = user.permissionStationScopes['schedule:write'];
    const b = this.binding;
    if (scope !== null && (!user.stationIds.length || !Array.isArray(scope) || !scope.includes(b.cupStationId))) return;
    try {
      const link = requirePilotActor(this.source.actorDirectory, b, user.id);
      const op = this.source.operator(user, link.actorId, link.identityRevision);
      if (op && op.subject === link.actorId && op.identityRevision === link.identityRevision &&
          op.environment === b.environment && op.tenantId === b.tenantId && Array.isArray(op.holdStationIds) &&
          op.holdStationIds.includes(b.stationId) && typeof op.hold === 'function') return { op, link };
    } catch { /* No verified delegation. */ }
  }

  private state(request: HoldRequest, retry?: { subject: string; key: string }): SaleState {
    try {
      const observation = this.source.observe(request);
      if (observation?.poolVersion === request.poolVersion && observation.protection === 'VERIFIED' &&
          future(observation.validUntil) && ['AVAILABLE', 'HELD', 'BOOKED', 'CLOSED'].includes(observation.state)) {
        if (observation.state === 'HELD' && retry && observation.replay?.subject === retry.subject &&
            observation.replay.key === retry.key && future(request.startsAt)) return 'AVAILABLE';
        return observation.state === 'AVAILABLE' && !future(request.startsAt) ? 'CLOSED' : observation.state;
      }
    } catch { /* A missing protection proof cannot release the interval. */ }
    return 'CONFLICT';
  }

  day(stationId: string, date: string, active: ScheduleOccurrenceView[], user?: RequestUser) {
    const b = this.binding;
    if (stationId !== b.cupStationId) return;
    const windows: DeskWindow[] = [];
    let conflicts = 0;
    for (const slot of b.slots) {
      if (slot.date !== date) continue;
      const interval = { courtId: b.cupCourtId, startMinute: slot.startMinute, durationMinutes: slot.durationMinutes };
      const collisions = active.filter(item => overlaps(item, interval));
      for (const item of collisions) {
        if (!item.deskConflict) item.issue = ['Конфликт с окном ЛК2', item.issue].filter(Boolean).join(' · ');
        item.deskConflict = true;
      }
      const state = collisions.length ? 'CONFLICT' : this.state(this.command(slot));
      if (state === 'CONFLICT') conflicts++;
      for (const part of freeOfLocal([interval], collisions)) {
        windows.push({ ...part, poolVersion: b.poolVersion, state, canHold: state === 'AVAILABLE' && !!this.operator(user) });
      }
    }
    return { windows, conflicts };
  }

  async hold(input: ScheduleWriteInput, poolVersion: number, user: RequestUser, key: string | undefined,
    checkLegacy: () => Promise<void>, refresh?: () => Promise<RequestUser>) {
    const b = this.binding;
    const grant = this.operator(user);
    if (!grant) throw new ForbiddenException({ code: 'SCHEDULE_DESK_FORBIDDEN', message: 'Нет права на резерв ЛК2' });
    if (!key || !/^lk2desk\.[A-Za-z0-9._:-]{8,120}$/.test(key) || input.type !== 'COURT_RENTAL' ||
        input.title !== 'Резерв ЛК2' || input.paymentStatus !== undefined || input.notes !== undefined ||
        input.meta !== undefined || input.participants !== undefined || input.capacity !== undefined) {
      throw new BadRequestException({ code: 'SCHEDULE_DESK_INVALID', message: 'Некорректная команда резерва' });
    }
    const slot = b.slots.find(s => s.date === input.date && s.startMinute === input.startMinute &&
      s.durationMinutes === input.durationMinutes);
    if (!slot || poolVersion !== b.poolVersion || input.stationId !== b.cupStationId || input.courtId !== b.cupCourtId) {
      throw conflict();
    }
    const request = this.command(slot);
    // The operator may have only schedule:write. Do not expose a legacy event or its title.
    try {
      await checkLegacy();
    } catch (error) {
      if (error instanceof ConflictException) throw conflict();
      throw uncertain();
    }
    const current = refresh ? await refresh() : user;
    if (this.state(request, { subject: grant.link.actorId, key }) !== 'AVAILABLE') throw conflict();
    const latest = this.operator(current);
    if (!latest || latest.link.cupActorId !== grant.link.cupActorId ||
        latest.link.actorId !== grant.link.actorId || latest.link.identityRevision !== grant.link.identityRevision ||
        latest.link.expiresAt !== grant.link.expiresAt) {
      throw new ForbiddenException({ code: 'SCHEDULE_DESK_FORBIDDEN', message: 'Доступ к резерву ЛК2 отозван' });
    }
    let result: unknown;
    try {
      result = await latest.op.hold(request, key);
    } catch (error) {
      if ((error as { status?: number })?.status === 409) throw conflict();
      throw uncertain();
    }
    const receipt = result as Record<string, unknown> | null;
    if (!receipt || !uuid(receipt.holdId) || !uuid(receipt.quoteId) || receipt.holdId === receipt.quoteId ||
        !future(receipt.expiresAt) ||
        !version(receipt.version) || Object.keys(receipt).length !== 4) throw uncertain();
    return { state: 'HELD' as const, expiresAt: receipt.expiresAt };
  }
}
