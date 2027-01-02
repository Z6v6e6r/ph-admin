import { createHash } from 'node:crypto';
import { uuid, version, type DeskScope } from '../pilot-desk/shift';
import { STAFF_ROLES } from '../common/rbac/role.enum';

const read = 'game_sales.roster.read', invite = 'game_sales.roster.invite';
type Grant = typeof read | typeof invite;
type Scope = Pick<DeskScope, 'user' | 'tenantId' | 'stationId' | 'day'>;
type Target = Readonly<Omit<Scope, 'user'> & { actorId: string; gameId: string }>;
type SeatState = 'available' | 'invited' | 'held' | 'pending' | 'paid' | 'covered';
type Application = {
  applicationId: string; applicationVersion: number; seat?: number; expiresAt?: string;
  state: 'queued' | 'invited' | 'held' | 'pending' | 'paid' | 'left' | 'expired'; queuePosition?: number;
};

export interface AdminOpenGameRoster {
  gameId: string; bookingId: string; stationId: string; courtId: string;
  rosterVersion: number; startsAt: string; recruitmentClosesAt: string; topUpExpiresAt: string;
  status: 'draft' | 'recruiting' | 'reconciling' | 'topup' | 'confirmed' | 'converted' | 'cancelled';
  seats: readonly { seat: number; state: SeatState; seatVersion: number }[];
  applications: readonly Application[];
}
type ShiftItem = Pick<AdminOpenGameRoster, 'gameId' | 'courtId' | 'startsAt' | 'rosterVersion'>;
export type RosterDay = Omit<Target, 'gameId'>;
export type RosterSchedule = RosterDay & { complete: true; items: readonly ShiftItem[] };

type Invitation = Readonly<{ expectedVersion: number; seat: number; applicationId: string }>;
export interface RosterDispatch extends Target {
  body: Invitation; idempotencyKey: string; correlationId: string; fingerprint: string;
}
export type InviteReference = Readonly<Target & {
  key: string; issuedAt: string; expiresAt: string; fingerprint: string;
}>;
export interface RosterPort {
  // D08 binds these server-only functions to the same personal session and LK2 tenant.
  current(target: Target, grant: Grant): boolean;
  load(target: Target): Promise<{ tenantId: string; actorId: string; roster: AdminOpenGameRoster }>;
  // Only a committed receipt from the original owner is admissible. No in-memory journal here.
  lookup?(target: Target, key: string): Promise<{ fingerprint: string; rosterVersion: number } | null>;
  reserveInvite?(ref: InviteReference): Promise<'inserted' | 'existing'>;
  invite?(command: RosterDispatch): Promise<AdminOpenGameRoster>;
}

type Code = 'ROSTER_FORBIDDEN' | 'ROSTER_INVALID' | 'ROSTER_CONFLICT' | 'ROSTER_INCOMPLETE' |
  'ROSTER_UNKNOWN' | 'IDEMPOTENCY_KEY_REUSED';
export class RosterError extends Error {
  constructor(readonly code: Code) { super(code); }
}
function check(value: unknown, code: Code = 'ROSTER_INCOMPLETE'): asserts value {
  if (!value) throw new RosterError(code);
}
function instant(value: unknown) {
  check(typeof value === 'string' &&
    /^\d{4}-\d\d-\d\dT(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d{1,3})?(?:Z|[+-](?:0\d|1[0-3]):[0-5]\d)$/.test(value) &&
    Number.isFinite(Date.parse(value)) &&
    new Date(value.slice(0, 10)).toISOString().slice(0, 10) === value.slice(0, 10));
  return Date.parse(value);
}
// A complete station day or no projection. Never return the identity envelope or owner extras.
export function rosterSchedule(target: RosterDay, page: RosterSchedule): ShiftItem[] {
  check(page?.tenantId === target.tenantId && page.actorId === target.actorId &&
    page.stationId === target.stationId && page.day === target.day && page.complete === true &&
    Array.isArray(page.items) && page.items.length <= 100);
  const seen = new Set<string>();
  const entries: ShiftItem[] = [];
  for (const row of page.items) {
    check(row && uuid(row.gameId) && !seen.has(row.gameId) && uuid(row.courtId) && version(row.rosterVersion));
    const at = instant(row.startsAt);
    check(new Date(at + 3 * 3600000).toISOString().slice(0, 10) === target.day);
    seen.add(row.gameId);
    entries.push({ gameId: row.gameId, courtId: row.courtId, startsAt: row.startsAt, rosterVersion: row.rosterVersion });
  }
  return entries.sort((a, b) => Date.parse(a.startsAt) - Date.parse(b.startsAt) ||
    a.courtId.localeCompare(b.courtId) || a.gameId.localeCompare(b.gameId));
}

const isSeat = (n: unknown): n is number => version(n) && n <= 4;

function project(t: Target, row: AdminOpenGameRoster, now: number, canInvite: boolean) {
  check(row && row.gameId === t.gameId && row.stationId === t.stationId && uuid(row.courtId) &&
    uuid(row.bookingId) && version(row.rosterVersion) && Array.isArray(row.seats) &&
    row.seats.length === 4 && Array.isArray(row.applications) &&
    ['draft','recruiting','reconciling','topup','confirmed','converted','cancelled'].includes(row.status));
  const start = instant(row.startsAt), closes = instant(row.recruitmentClosesAt);
  check(new Date(start + 3 * 3600000).toISOString().slice(0, 10) === t.day &&
    start - closes === 2 * 3600000 && instant(row.topUpExpiresAt) - closes === 15 * 60000);

  const active = new Map<number, Application>();
  const queue: Application[] = [];
  const seen = new Set<string>();
  const left = new Set<number>();
  let reconcile = row.status === 'reconciling';
  for (const app of row.applications as readonly Application[]) {
    check(app && uuid(app.applicationId) && !seen.has(app.applicationId) && version(app.applicationVersion));
    seen.add(app.applicationId);
    if (app.state === 'queued') {
      check(version(app.queuePosition) && app.seat === undefined && app.expiresAt === undefined);
      queue.push(app);
      continue;
    }
    check(app.queuePosition === undefined);
    if (app.state === 'expired' || app.state === 'left') {
      check((app.seat === undefined || isSeat(app.seat)) && app.expiresAt === undefined);
      if (app.seat && app.state === 'left') left.add(app.seat);
      continue;
    }
    check(isSeat(app.seat) && !active.has(app.seat) && ['invited','held','pending','paid'].includes(app.state));
    if (app.state === 'invited' || app.state === 'held') {
      const until = instant(app.expiresAt);
      check(until <= closes);
      if (until <= now) reconcile = true;
    } else {
      check(app.expiresAt === undefined);
      if (app.state === 'pending') reconcile = true;
    }
    active.set(app.seat, app);
  }
  queue.sort((a, b) => a.queuePosition! - b.queuePosition!);
  check(queue.every((app, index) => app.queuePosition === index + 1));
  const seats = row.seats.map(s => {
    check(s && isSeat(s.seat) && version(s.seatVersion));
    const app = active.get(s.seat);
    check(app ? s.state === app.state : s.state === 'available' || s.state === 'covered');
    return { seat: s.seat, state: s.state as SeatState, expiresAt: app?.expiresAt ?? null,
      replacement: left.has(s.seat) };
  }).sort((a, b) => a.seat - b.seat);
  check(seats.every((s, index) => s.seat === index + 1));
  const empty = seats.find(s => s.state === 'available');
  const offer = canInvite && row.status === 'recruiting' && !reconcile && now < closes &&
    row.rosterVersion < 2147483647 && empty && queue.length > 0
    ? { expectedVersion: row.rosterVersion, seat: empty.seat, applicationId: queue[0].applicationId } : null;
  return { gameId: t.gameId, stationId: t.stationId, bookingId: row.bookingId, courtId: row.courtId,
    rosterVersion: row.rosterVersion, status: row.status, startsAt: row.startsAt,
    recruitmentClosesAt: row.recruitmentClosesAt, topUpExpiresAt: row.topUpExpiresAt,
    seats, queueLength: queue.length, asOf: new Date(now).toISOString(), reconcile, offer };
}

function parse(input: unknown): Invitation {
  const cmd = input as Invitation;
  check(cmd && typeof cmd === 'object' && !Array.isArray(cmd) && Object.keys(cmd).length === 3 &&
    ['expectedVersion', 'seat', 'applicationId'].every(k => Object.prototype.hasOwnProperty.call(cmd, k)) &&
    version(cmd.expectedVersion) && isSeat(cmd.seat) && uuid(cmd.applicationId), 'ROSTER_INVALID');
  return Object.freeze({ expectedVersion: cmd.expectedVersion, seat: cmd.seat, applicationId: cmd.applicationId });
}

export function invitationFingerprint(t: Target, body: Invitation) {
  const { tenantId, stationId, day, actorId, gameId } = t;
  const { expectedVersion, seat, applicationId } = body;
  return createHash('sha256').update(JSON.stringify([invite, { tenantId, stationId, day, actorId, gameId },
    { expectedVersion, seat, applicationId }])).digest('hex');
}

export class PilotRosterService {
  constructor(private readonly port: RosterPort, private readonly clock: () => number = Date.now) {}

  private context(scope: Scope, gameId: string) {
    check(uuid(gameId) && uuid(scope?.tenantId) && uuid(scope.stationId) && /^\d{4}-\d\d-\d\d$/.test(scope.day),
      'ROSTER_INVALID');
    const t = Object.freeze({ tenantId: scope.tenantId, stationId: scope.stationId, day: scope.day,
      actorId: scope.user?.id, gameId });
    const allows = (permission: Grant) => {
      try {
        const u = scope.user, stations = u.permissionStationScopes?.[permission];
        return u.authSource === 'token' && u.storedRightsConfirmed === true && typeof u.id === 'string' &&
          !!u.id.trim() && u.id !== 'anonymous' && u.id === t.actorId && scope.tenantId === t.tenantId &&
          scope.stationId === t.stationId && scope.day === t.day && Array.isArray(u.roles) &&
          u.roles.some(role => STAFF_ROLES.includes(role)) && Array.isArray(u.stationIds) &&
          (!u.stationIds.length || u.stationIds.includes(t.stationId)) && Array.isArray(u.permissions) &&
          u.permissions.includes(permission) && Array.isArray(stations) && stations.includes(t.stationId) &&
          this.port.current(t, permission) === true;
      } catch { return false; }
    };
    const mayInvite = () => typeof this.port.invite === 'function' && typeof this.port.lookup === 'function' &&
      allows(invite);
    const authorize = (write: boolean) => check(allows(read) && (!write || mayInvite()), 'ROSTER_FORBIDDEN');
    return { t, authorize, mayInvite };
  }

  private async load(t: Target) {
    try {
      const data = await this.port.load(t);
      check(data?.tenantId === t.tenantId && data.actorId === t.actorId);
      return data.roster;
    } catch { throw new RosterError('ROSTER_INCOMPLETE'); }
  }

  async card(scope: Scope, gameId: string) {
    const { t, authorize, mayInvite } = this.context(scope, gameId);
    authorize(false);
    const row = await this.load(t);
    authorize(false);
    return project(t, row, this.clock(), mayInvite());
  }

  async invite(scope: Scope, gameId: string, input: unknown, key: string, correlationId: string) {
    const { t, authorize } = this.context(scope, gameId);
    authorize(true);
    const body = parse(input);
    check(uuid(key) && uuid(correlationId), 'ROSTER_INVALID');
    const fingerprint = invitationFingerprint(t, body);
    const row = await this.load(t);
    authorize(true);
    const lookup = async () => {
      authorize(true);
      try { return await this.port.lookup!(t, key); }
      catch { throw new RosterError('ROSTER_UNKNOWN'); }
      finally { authorize(true); }
    };
    const replay = (receipt: { fingerprint: string; rosterVersion: number }, current: AdminOpenGameRoster) => {
      const view = project(t, current, this.clock(), true);
      check(receipt.fingerprint === fingerprint, 'IDEMPOTENCY_KEY_REUSED');
      check(receipt.rosterVersion === body.expectedVersion + 1 && view.rosterVersion >= receipt.rosterVersion,
        'ROSTER_UNKNOWN');
      return { replayed: true, rosterVersion: receipt.rosterVersion };
    };
    // A competing request or an ambiguous return can only resolve from D07.
    const reconcile = async () => {
      const receipt = await lookup();
      check(receipt, 'ROSTER_UNKNOWN');
      const current = await this.load(t);
      authorize(true);
      return replay(receipt, current);
    };
    const receipt = await lookup();
    authorize(true);
    if (receipt !== null) return replay(receipt, row);
    function eligible(view: ReturnType<typeof project>) {
      check(view.offer && view.offer.expectedVersion === body.expectedVersion &&
        view.offer.applicationId === body.applicationId && view.offer.seat === body.seat, 'ROSTER_CONFLICT');
    }
    const now = this.clock();
    const view = project(t, row, now, true);
    eligible(view);
    if (this.port.reserveInvite) {
      const expires = Math.min(now + 300000, instant(view.recruitmentClosesAt));
      const reference = Object.freeze({ ...t, key, fingerprint, issuedAt: new Date(now).toISOString(),
        expiresAt: new Date(expires).toISOString() });
      let result;
      try { result = await this.port.reserveInvite(reference); }
      catch { return reconcile(); }
      authorize(true);
      if (result !== 'inserted') return reconcile();
      const refreshed = await this.load(t);
      authorize(true);
      const at = this.clock();
      check(at >= now && at < expires, 'ROSTER_UNKNOWN');
      const current = project(t, refreshed, at, true);
      check(current.bookingId === view.bookingId && current.courtId === view.courtId &&
        current.startsAt === view.startsAt, 'ROSTER_CONFLICT');
      eligible(current);
    }
    // LK2 checks the first queued application, version, deadline and grant atomically with the receipt.
    let response: AdminOpenGameRoster;
    try {
      response = await this.port.invite!({ ...t, body, fingerprint, correlationId, idempotencyKey: key });
    } catch (error) {
      const status = (error as { status?: number })?.status;
      if (status === 409) throw new RosterError('ROSTER_CONFLICT');
      if (status === 401 || status === 403) throw new RosterError('ROSTER_FORBIDDEN');
      if (this.port.reserveInvite) return reconcile();
      throw new RosterError('ROSTER_UNKNOWN');
    }
    authorize(true);
    try {
      const updated = project(t, response, this.clock(), false);
      check(updated.rosterVersion === body.expectedVersion + 1 && updated.bookingId === view.bookingId &&
        updated.courtId === view.courtId && updated.startsAt === view.startsAt &&
        response.applications.some(a => a.applicationId === body.applicationId &&
          a.seat === body.seat && a.state === 'invited'));
      return { replayed: false, rosterVersion: updated.rosterVersion };
    } catch { throw new RosterError('ROSTER_UNKNOWN'); }
  }
}
