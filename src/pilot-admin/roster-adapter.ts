import {
  BadRequestException, ConflictException, ForbiddenException, ServiceUnavailableException
} from '@nestjs/common';
import type { RequestUser } from '../common/rbac/request-user.interface';
import { uuid, version, type DeskScope } from '../pilot-desk/shift';
import {
  invitationFingerprint, PilotRosterService, RosterError, type AdminOpenGameRoster,
  rosterSchedule, type RosterDay, type RosterSchedule, type RosterDispatch, type RosterPort
} from '../pilot-roster/roster';

const read = 'game_sales.roster.read', invite = 'game_sales.roster.invite';
type Grant = typeof read | typeof invite;
type Target = Parameters<RosterPort['load']>[0];
type Subject = Pick<Target, 'tenantId' | 'stationId' | 'actorId'>;
type Invitation = RosterDispatch['body'];
type Station = { tenantId: string; stationId: string; environment: 'test' | 'production' };

interface RosterOwner extends Subject {
  environment: 'test';
  // This SDK client is created per open() with the personal session, correlation
  // ID and abort signal. There is no browser-supplied actor or tenant.
  client: {
    roster(gameId: string): Promise<AdminOpenGameRoster>;
    invite?(gameId: string, command: Invitation, key: string): Promise<AdminOpenGameRoster>;
  };
  current(grant: Grant): boolean;
  list?(target: RosterDay): Promise<RosterSchedule>;
  // D07 readOpenInvite. Only confirmed absence permits a new dispatch.
  lookup?(target: Target, key: string): Promise<(Invitation & { rosterVersion: number }) | null>;
}

export interface BoundRoster extends RosterPort {
  allowed(subject: Subject, grant: Grant): boolean;
  list?(target: RosterDay): Promise<ReturnType<typeof rosterSchedule>>;
}

export function bindRoster(owner: RosterOwner): BoundRoster {
  const { tenantId, stationId, actorId, client, lookup, list } = owner;
  const writable = typeof lookup === 'function' && typeof client?.invite === 'function';
  const allowed = (subject: Subject, grant: Grant) =>
    owner.environment === 'test' && owner.client === client && owner.lookup === lookup &&
    owner.list === list && (list === undefined || typeof list === 'function') &&
    typeof client?.roster === 'function' && uuid(tenantId) && uuid(stationId) && uuid(actorId) &&
    subject.tenantId === tenantId && owner.tenantId === tenantId &&
    subject.stationId === stationId && owner.stationId === stationId &&
    subject.actorId === actorId && owner.actorId === actorId &&
    (grant === read || (grant === invite && writable)) && owner.current(grant) === true;
  function verify(t: Target, write: boolean) {
    if (!uuid(t.gameId) || !allowed(t, read) || (write && !allowed(t, invite)))
      throw new RosterError('ROSTER_FORBIDDEN');
  }
  const port: BoundRoster = {
    allowed,
    current: allowed,
    async load(t) {
      verify(t, false);
      const roster = await client.roster(t.gameId);
      verify(t, false);
      return { tenantId, actorId, roster };
    }
  };
  if (list) {
    port.list = async target => {
      if (!allowed(target, read)) throw new RosterError('ROSTER_FORBIDDEN');
      const page = await list(target);
      if (!allowed(target, read)) throw new RosterError('ROSTER_FORBIDDEN');
      return rosterSchedule(target, page);
    };
  }
  if (writable) {
    port.lookup = async (target, key) => {
      verify(target, true);
      const receipt = await lookup!(target, key);
      verify(target, true);
      if (receipt === null) return null;
      if (!receipt || !version(receipt.expectedVersion) || !uuid(receipt.applicationId) ||
          !version(receipt.seat) || receipt.seat > 4 || !version(receipt.rosterVersion) ||
          receipt.rosterVersion !== receipt.expectedVersion + 1) throw new RosterError('ROSTER_UNKNOWN');
      return { fingerprint: invitationFingerprint(target, receipt), rosterVersion: receipt.rosterVersion };
    };
    port.invite = async command => {
      verify(command, true);
      const response = await client.invite!(command.gameId, command.body, command.idempotencyKey);
      verify(command, true);
      return response;
    };
  }
  return Object.freeze(port);
}

export function rosterAccess(owner: BoundRoster | undefined, user: RequestUser, station: Station) {
  if (station.environment !== 'test' || !owner || typeof owner.allowed !== 'function') return;
  const subject = { tenantId: station.tenantId, stationId: station.stationId, actorId: user.id };
  const has = (grant: Grant) => user.permissions?.includes(grant) === true &&
    user.permissionStationScopes?.[grant]?.includes(station.stationId) === true &&
    owner.allowed(subject, grant) === true;
  if (has(read)) return { roster: true as const, rosterInvite: has(invite),
    ...(typeof owner.list === 'function' ? { rosterList: true as const } : {}) };
}

export async function rosterOperation(owner: BoundRoster, station: Omit<DeskScope, 'day'>, raw: unknown,
  key: string, correlationId: string, allowInvite: boolean, active: () => void) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new BadRequestException();
  const { op, gameId, day, command } = raw as Record<string, unknown>;
  const fields = op === 'list' ? ['op', 'day'] : op === 'card' ? ['op', 'gameId', 'day'] :
    ['op', 'gameId', 'day', 'command'];
  if (op !== 'list' && op !== 'card' && op !== 'invite' ||
      Object.keys(raw).length !== fields.length || !fields.every(k => Object.prototype.hasOwnProperty.call(raw, k)) ||
      (op !== 'list' && !uuid(gameId)) || typeof day !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(day) ||
      !Number.isFinite(Date.parse(day)) || new Date(day).toISOString().slice(0, 10) !== day)
    throw new BadRequestException();
  if (op === 'invite' && !allowInvite) throw new ForbiddenException();
  if (op === 'list' && !owner.list) throw new ForbiddenException();
  const scope = { ...station, day };
  let listed: ReturnType<typeof rosterSchedule>[number] | undefined;
  const service = new PilotRosterService({
    current: (t, grant) => { active(); return owner.current(t, grant); },
    load: async t => {
      active();
      const data = await owner.load(t);
      active();
      if (listed && (data.roster.courtId !== listed.courtId ||
          Date.parse(data.roster.startsAt) !== Date.parse(listed.startsAt) ||
          data.roster.rosterVersion < listed.rosterVersion)) throw new RosterError('ROSTER_INCOMPLETE');
      return data;
    },
    ...(allowInvite && owner.lookup && owner.invite ? {
      lookup: (t, token) => { active(); return owner.lookup!(t, token); },
      invite: item => { active(); return owner.invite!(item); }
    } : {})
  });
  active();
  try {
    if (owner.list) {
      // Recheck server-side even for direct calls to card/invite with a guessed UUID.
      const target = Object.freeze({ tenantId: station.tenantId, stationId: station.stationId,
        actorId: station.user.id, day });
      const items = await owner.list(target);
      active();
      if (op === 'list') return { stationId: station.stationId, day, complete: true, items };
      listed = items.find(row => row.gameId === gameId);
      if (!listed) throw new RosterError('ROSTER_FORBIDDEN');
    }
    if (!uuid(gameId)) throw new RosterError('ROSTER_INVALID');
    if (op === 'card') {
      const row = await service.card(scope, gameId);
      return { ...row, day };
    }
    const result = await service.invite(scope, gameId, command, key, correlationId);
    return { ...result, stationId: station.stationId, gameId, day };
  } catch (error) {
    if (error instanceof RosterError) {
      if (error.code === 'ROSTER_INVALID') throw new BadRequestException();
      if (error.code === 'ROSTER_FORBIDDEN') throw new ForbiddenException();
      if (error.code === 'ROSTER_CONFLICT' || error.code === 'IDEMPOTENCY_KEY_REUSED')
        throw new ConflictException();
    }
    throw new ServiceUnavailableException();
  } finally {
    active();
  }
}
