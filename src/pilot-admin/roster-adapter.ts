import {
  BadRequestException, ConflictException, ForbiddenException, ServiceUnavailableException
} from '@nestjs/common';
import type { RequestUser } from '../common/rbac/request-user.interface';
import { uuid, version, type DeskScope } from '../pilot-desk/shift';
import {
  invitationFingerprint, PilotRosterService, RosterError, type AdminOpenGameRoster, type InviteReference,
  rosterSchedule, type RosterDay, type RosterSchedule, type RosterDispatch, type RosterPort
} from '../pilot-roster/roster';

const read = 'game_sales.roster.read', invite = 'game_sales.roster.invite';
type Grant = typeof read | typeof invite;
type Target = Parameters<RosterPort['load']>[0];
type Subject = Pick<Target, 'tenantId' | 'stationId' | 'actorId'>;
type Invitation = RosterDispatch['body'];
type Station = { tenantId: string; stationId: string; environment: 'test' | 'production' };

type CourtDirectory = RosterDay & { courts: readonly { courtId: string; name: string }[] };
type ShiftRow = ReturnType<typeof rosterSchedule>[number] & { courtName?: string };

function namedRows(t: RosterDay, page: CourtDirectory, rows: ShiftRow[]) {
  const incomplete = () => new RosterError('ROSTER_INCOMPLETE');
  if (!page || page.tenantId !== t.tenantId || page.stationId !== t.stationId ||
      page.actorId !== t.actorId || page.day !== t.day ||
      !Array.isArray(page.courts) || page.courts.length > 100) throw incomplete();
  const names = new Map<string, string>();
  for (const court of page.courts) {
    if (!court || !uuid(court.courtId) || names.has(court.courtId) || typeof court.name !== 'string' ||
        court.name !== court.name.trim() || !/^[\p{L}\p{M}\d №#.,()\/«»–—-]{1,64}$/u.test(court.name) ||
        !/[\p{L}\d]/u.test(court.name)) throw incomplete();
    names.set(court.courtId, court.name);
  }
  return rows.map(row => {
    const courtName = names.get(row.courtId);
    if (!courtName) throw incomplete();
    return { ...row, courtName };
  });
}

// The journal pointer and D07 key stay on the server. Neither is browser input.
function assertReference(t: Target, ref: InviteReference) {
  const iso = (value: string) => typeof value === 'string' && Number.isFinite(Date.parse(value)) &&
    new Date(value).toISOString() === value;
  const now = Date.now();
  if (!ref || ref.tenantId !== t.tenantId || ref.stationId !== t.stationId ||
      ref.actorId !== t.actorId || ref.gameId !== t.gameId || ref.day !== t.day ||
      !uuid(ref.key) || typeof ref.fingerprint !== 'string' || !/^[a-f0-9]{64}$/.test(ref.fingerprint) ||
      !iso(ref.issuedAt) || !iso(ref.expiresAt) || Date.parse(ref.issuedAt) > now ||
      Date.parse(ref.expiresAt) <= now || Date.parse(ref.expiresAt) - Date.parse(ref.issuedAt) > 300000)
    throw new RosterError('ROSTER_UNKNOWN');
}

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
  courts?(target: RosterDay): Promise<CourtDirectory>;
  // Null means the trusted source has no outstanding or recent reference.
  recentInvite?(target: Target): Promise<InviteReference | null>;
  // The LK2 host owns the transaction and keeps unresolved keys across session changes.
  reserveInvite?(ref: InviteReference): Promise<'inserted' | 'existing'>;
  // D07 readOpenInvite. Only confirmed absence permits a new dispatch.
  lookup?(target: Target, key: string): Promise<(Invitation & { rosterVersion: number }) | null>;
}

export interface BoundRoster extends RosterPort {
  readonly hasCourtNames?: true;
  allowed(subject: Subject, grant: Grant): boolean;
  list?(target: RosterDay): Promise<ShiftRow[]>;
  recentInvite?(target: Target): Promise<InviteReference | null>;
}

export function bindRoster(owner: RosterOwner): BoundRoster {
  const { tenantId, stationId, actorId, client, lookup, list, courts, recentInvite, reserveInvite } = owner;
  const send = client?.invite, load = client?.roster;
  const writable = typeof lookup === 'function' && typeof client?.invite === 'function';
  const allowed = (subject: Subject, grant: Grant) =>
    owner.environment === 'test' && owner.client === client && owner.lookup === lookup &&
    owner.reserveInvite === reserveInvite && (reserveInvite === undefined ||
      (typeof reserveInvite === 'function' && !!recentInvite && writable &&
       client.invite === send && client.roster === load)) &&
    owner.courts === courts && (courts === undefined || (typeof courts === 'function' && !!list)) &&
    owner.recentInvite === recentInvite && (recentInvite === undefined || (typeof recentInvite === 'function' && !!list)) &&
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
    ...(courts ? { hasCourtNames: true as const } : {}),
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
      const rows = rosterSchedule(target, page);
      if (!courts || !rows.length) return rows;
      const directory = await courts(target);
      if (!allowed(target, read)) throw new RosterError('ROSTER_FORBIDDEN');
      return namedRows(target, directory, rows);
    };
  }
  if (writable) {
    if (recentInvite) port.recentInvite = async target => {
      verify(target, true);
      const ref = await recentInvite(target);
      verify(target, true);
      if (ref === null) return null;
      assertReference(target, ref);
      return Object.freeze({ ...ref });
    };
    if (reserveInvite) port.reserveInvite = async ref => {
      verify(ref, true);
      assertReference(ref, ref);
      const result = await reserveInvite(ref);
      verify(ref, true);
      return result;
    };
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
  if (!has(read)) return;
  const mayInvite = has(invite);
  return { roster: true as const, rosterInvite: mayInvite,
    ...(typeof owner.list === 'function' ? { rosterList: true as const } : {}),
    ...(owner.hasCourtNames ? { rosterNames: true as const } : {}),
    ...(mayInvite && owner.recentInvite ? { rosterRecovery: true as const } : {}),
    ...(mayInvite && owner.reserveInvite ? { rosterReservation: true as const } : {}) };
}

export function rosterRequest(raw: unknown) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new BadRequestException();
  const { op, gameId, day, command } = raw as Record<string, unknown>;
  const fields = op === 'list' ? ['op', 'day'] : op === 'card' ? ['op', 'gameId', 'day'] :
    ['op', 'gameId', 'day', 'command'];
  if (op !== 'list' && op !== 'card' && op !== 'invite' ||
      Object.keys(raw).length !== fields.length || !fields.every(k => Object.prototype.hasOwnProperty.call(raw, k)) ||
      typeof day !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(day) ||
      !Number.isFinite(Date.parse(day)) || new Date(day).toISOString().slice(0, 10) !== day)
    throw new BadRequestException();
  if (op === 'list') return { op, day } as const;
  if (!uuid(gameId)) throw new BadRequestException();
  return { op, gameId, day, command } as const;
}

export async function rosterOperation(owner: BoundRoster, station: Omit<DeskScope, 'day'>, raw: unknown,
  key: string, correlationId: string, allowInvite: boolean, active: () => void) {
  const { op, gameId, day, command } = rosterRequest(raw);
  if (op === 'invite' && !allowInvite) throw new ForbiddenException();
  if (op === 'list' && !owner.list) throw new ForbiddenException();
  const scope = { ...station, day };
  let listed: ShiftRow | undefined;
  let reserved: InviteReference | undefined;
  let previous: InviteReference | null = null;
  let verified: { fingerprint: string; rosterVersion: number } | null = null;
  const service = new PilotRosterService({
    current: (t, grant) => { active(); return owner.current(t, grant); },
    load: async t => {
      active();
      const data = await owner.load(t);
      active();
      if (previous) assertReference(t, previous);
      if (verified && !(data.roster.rosterVersion >= verified.rosterVersion))
        throw new RosterError('ROSTER_UNKNOWN');
      if (listed && (data.roster.courtId !== listed.courtId ||
          Date.parse(data.roster.startsAt) !== Date.parse(listed.startsAt) ||
          data.roster.rosterVersion < listed.rosterVersion)) throw new RosterError('ROSTER_INCOMPLETE');
      return data;
    },
    ...(allowInvite && owner.lookup && owner.invite ? {
      lookup: (t, token) => {
        active();
        // Never re-dispatch a key whose original receipt has just been read.
        return previous?.key === token ? Promise.resolve(verified) : owner.lookup!(t, token);
      },
      ...(owner.reserveInvite ? {
        reserveInvite: async (ref: InviteReference) => {
          active();
          if (!owner.recentInvite || !owner.list || !listed || listed.gameId !== ref.gameId)
            throw new RosterError('ROSTER_FORBIDDEN');
          const result = await owner.reserveInvite!(ref);
          active();
          if (result !== 'inserted') return result;
          // Re-read the owner pointer and the current station day after the atomic insert.
          const { tenantId, stationId, actorId, gameId, day } = ref;
          const current = await owner.recentInvite(Object.freeze({ tenantId, stationId, actorId, gameId, day }));
          active();
          if (!current || current.key !== ref.key || current.fingerprint !== ref.fingerprint ||
              current.issuedAt !== ref.issuedAt || current.expiresAt !== ref.expiresAt)
            throw new RosterError('ROSTER_UNKNOWN');
          assertReference(ref, current);
          const items = await owner.list(Object.freeze({ tenantId, stationId, actorId, day }));
          active();
          const item = items.find(row => row.gameId === gameId);
          if (!item || item.courtId !== listed.courtId || item.courtName !== listed.courtName ||
              Date.parse(item.startsAt) !== Date.parse(listed.startsAt) || item.rosterVersion < listed.rosterVersion)
            throw new RosterError('ROSTER_UNKNOWN');
          listed = item;
          reserved = ref;
          return result;
        }
      } : {}),
      invite: item => {
        active();
        if (previous) assertReference(item, previous);
        if (owner.reserveInvite) {
          if (!reserved || reserved.key !== item.idempotencyKey || reserved.fingerprint !== item.fingerprint)
            throw new RosterError('ROSTER_UNKNOWN');
          assertReference(item, reserved);
          reserved = undefined;
        }
        return owner.invite!(item);
      }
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
    if (allowInvite && owner.recentInvite) {
      if (!listed || !owner.lookup) throw new RosterError('ROSTER_FORBIDDEN');
      const target = Object.freeze({ tenantId: station.tenantId, stationId: station.stationId,
        actorId: station.user.id, gameId, day });
      previous = await owner.recentInvite(target);
      active();
      if (previous !== null) {
        assertReference(target, previous);
        verified = await owner.lookup(target, previous.key);
        active();
        assertReference(target, previous);
        if (verified && verified.fingerprint !== previous.fingerprint)
          throw new RosterError('ROSTER_UNKNOWN');
        if (op === 'invite' && !verified) throw new RosterError('ROSTER_UNKNOWN');
      }
    }
    if (op === 'card') {
      const row = await service.card(scope, gameId);
      return { ...row, day, ...(listed?.courtName ? { courtName: listed.courtName } : {}),
        ...(previous ? verified ? { inviteReceipt: 'confirmed' as const }
          : { inviteReceipt: 'unresolved' as const, offer: null } : {}) };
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
