import { isTeamAction, teamReader } from './customer-team';
import { createHash, createPrivateKey } from 'node:crypto';
import { readFile, stat } from 'node:fs/promises';
import { isAbsolute } from 'node:path';
import { connect } from 'node:tls';
import type { Binding, Command, OwnerKind } from './customer-delegation';

type Grant = Command['action'] | `owner.${OwnerKind}`;
export interface Bridge {
  tenant: string;
  station: string;
  cupStation: string;
  origin: string;
  host: string;
  port: number;
  serverName: string;
  peer: string;
  ca: string;
  cert: string;
  key: string;
  signingKey: string;
  dialogSources?: Array<{ binding: string; sourceId: string; expiresAt: number }>;
  analyticsSites?: { station: string; cupStation: string }[];
  pilot?: { run: string; station: string; from?: number; until?: number; mode: 'STOP'|'READ'|'SUPPORT';
    requiredRole?: 'SUPER_ADMIN'; staff: string[]; standing?: true };
  grants: Array<{ userId: string; actions: Grant[] }>;
}

const id = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const STANDING_CUP_STATION = 'Lyubertsy';
const STANDING_ORIGIN = 'https://padlhub.su';

type ReadShift = Pick<Bridge, 'tenant' | 'station' | 'cupStation' | 'origin'> &
  Pick<NonNullable<Bridge['pilot']>, 'run' | 'from' | 'until' | 'staff' | 'requiredRole'>;

// Independent of the mutable permissions file. STOP and individual grant revocation
// must remain possible without changing the approved roster or the time window.
export function readShiftPin(shift: ReadShift): string {
  const { tenant, station, cupStation, origin, run, from, until, staff, requiredRole } = shift;
  const superOnly = requiredRole === 'SUPER_ADMIN';
  if (![tenant,station,run].every(v => typeof v === 'string' && id.test(v)) ||
      typeof cupStation !== 'string' || !/^[A-Za-z0-9_-]{1,80}$/.test(cupStation) ||
      typeof origin !== 'string' || new URL(origin).origin !== origin ||
      typeof from !== 'number' || !Number.isSafeInteger(from) || !from || from < 0 ||
      typeof until !== 'number' || !Number.isSafeInteger(until) ||
      until <= from || until > 8640000000000000 ||
      (requiredRole !== undefined && !superOnly) ||
      !Array.isArray(staff) || staff.length < (superOnly ? 1 : 2) || staff.length > 100 ||
      staff.some(s => typeof s !== 'string' || !s || s.trim() !== s || /[\x00-\x1f\x7f]/.test(s)) ||
      new Set(staff).size !== staff.length) throw new Error('CUSTOMER_SHIFT_INVALID');
  const prefix = superOnly ? 'super-admin-read-v1:' : 'read-shift-v1:';
  return prefix + createHash('sha256').update(JSON.stringify([
    tenant, station, cupStation, origin, run, from, until, [...staff].sort()
  ])).digest('hex');
}

type StandingSuperAdminRead = Pick<Bridge, 'tenant' | 'station' | 'cupStation' | 'origin'> &
  Pick<NonNullable<Bridge['pilot']>, 'run' | 'staff'> & { requiredRole: 'SUPER_ADMIN' };

// Indefinite read access for the reviewed SUPER_ADMIN roster. It has no time
// window and is independent of the mutating grants; STOP stays just as cheap.
export function readStandingSuperAdminPin(shift: StandingSuperAdminRead): string {
  const { tenant, station, cupStation, origin, run, staff, requiredRole } = shift;
  if (![tenant,station,run].every(v => typeof v === 'string' && id.test(v)) ||
      cupStation !== STANDING_CUP_STATION || origin !== STANDING_ORIGIN ||
      requiredRole !== 'SUPER_ADMIN' ||
      !Array.isArray(staff) || staff.length < 1 || staff.length > 100 ||
      staff.some(s => typeof s !== 'string' || !s || s.trim() !== s || /[\x00-\x1f\x7f]/.test(s)) ||
      new Set(staff).size !== staff.length) throw new Error('CUSTOMER_SHIFT_INVALID');
  return 'super-admin-read-standing-v1:' + createHash('sha256').update(JSON.stringify([
    tenant, station, cupStation, origin, run, [...staff].sort()
  ])).digest('hex');
}

function pinned(config: Bridge, expected: string | undefined) {
  const pilot = config.pilot;
  if (!pilot || !expected || pilot.station !== config.station) return false;
  if (pilot.standing === true) {
    return pilot.from === undefined && pilot.until === undefined &&
      pilot.requiredRole === 'SUPER_ADMIN' &&
      (pilot.mode === 'STOP' || pilot.mode === 'READ') &&
      readStandingSuperAdminPin({ ...config, ...pilot, requiredRole: 'SUPER_ADMIN' }) === expected;
  }
  if (pilot.standing !== undefined) return false;
  if (pilot.from === undefined) return pilot.requiredRole === undefined && id.test(expected) && pilot.run === expected;
  return (pilot.mode === 'STOP' || pilot.mode === 'READ') &&
    readShiftPin({ ...config, ...pilot, requiredRole: pilot.requiredRole }) === expected;
}

export async function customerBridge(): Promise<Bridge | undefined> {
  const path = process.env.CUSTOMER_BRIDGE_FILE;
  // Installation STOP needs no roster, signing material or receiver.
  if (!path || process.env.CUSTOMER_PILOT_RUN === 'STOP') return;
  try {
    const file = await stat(path);
    if (!isAbsolute(path) || !file.isFile() || (file.mode & 0o077) || file.size > 262144) throw new Error();
    const config: Bridge = JSON.parse(await readFile(path, 'utf8'));
    const origin = new URL(config.origin);
    if (origin.origin !== config.origin ||
        (origin.protocol !== 'https:' && !(origin.protocol === 'http:' && ['localhost', '127.0.0.1'].includes(origin.hostname))) ||
        !id.test(config.tenant) || !id.test(config.station) || !/^[A-Za-z0-9_-]{1,80}$/.test(config.cupStation) ||
        !Number.isInteger(config.port) || config.port < 1 || config.port > 65535 ||
        !/^[a-f0-9]{64}$/.test(config.peer) ||
        [config.ca, config.cert, config.key, config.signingKey, config.host, config.serverName].some(s => typeof s !== 'string' || !s) ||
        !Array.isArray(config.grants) || config.grants.some(g => !g.userId || !Array.isArray(g.actions))) throw new Error();
    const pilot = config.pilot;
    // Pin the pilot independently of the grants file. Dropping the section in a
    // partial update must never silently restore regular permissions.
    const expected = process.env.CUSTOMER_PILOT_RUN;
    if (expected !== undefined || pilot !== undefined) {
      if (!pilot || !pinned(config, expected) ||
          Object.keys(pilot).some(k => !['run','station','mode','from','until','staff','requiredRole','standing'].includes(k)) ||
          (pilot.standing !== undefined && pilot.standing !== true) ||
          !['STOP','READ','SUPPORT'].includes(pilot.mode) ||
          (pilot.standing === true
            ? pilot.from !== undefined || pilot.until !== undefined || pilot.requiredRole !== 'SUPER_ADMIN' ||
              (pilot.mode !== 'STOP' && pilot.mode !== 'READ')
            : !Number.isSafeInteger(pilot.until)) ||
          !Array.isArray(pilot.staff) || pilot.staff.length > 100 || !pilot.staff.every(s => typeof s === 'string' && s.length > 0) ||
          new Set(pilot.staff).size !== pilot.staff.length) throw new Error();
    }
    const sites = config.analyticsSites;
    if (sites && (!Array.isArray(sites) || sites.length < 2 || sites.length > 32 ||
        !sites.every(s => id.test(s.station) && /^[A-Za-z0-9_-]{1,80}$/.test(s.cupStation)) ||
        !sites.some(s => s.station === config.station && s.cupStation === config.cupStation) ||
        new Set(sites.map(s => s.station)).size !== sites.length || new Set(sites.map(s => s.cupStation)).size !== sites.length)) throw new Error();
    return config;
  } catch {
    throw new Error('CUSTOMER_BRIDGE_UNAVAILABLE');
  }
}

// The basic directory includes guest identities. Mixed financial summaries, provider
// details and automation commands require separate acceptance outside the pilot.
const pilotRead = new Set<Grant>(['search','card']);
const pilotSupport = new Set<Grant>(['tasks','taskQueue','notes','preferences',
  'noteAdd','noteEdit','noteErase','taskAdd','taskAssign','taskMove','preferenceEdit']);

export function canRun(config: Bridge, userId: string, action: Grant): boolean {
  const pilot = config.pilot;
  if (pilot || process.env.CUSTOMER_PILOT_RUN !== undefined) {
    const now = Date.now();
    const active = pilot !== undefined && (pilot.standing === true ||
      (pilot.until !== undefined && (pilot.from === undefined || now >= pilot.from) && now < pilot.until));
    if (!pilot || !pinned(config, process.env.CUSTOMER_PILOT_RUN) || !active || !pilot.staff.includes(userId) ||
        (pilot.mode !== 'READ' && pilot.mode !== 'SUPPORT') ||
        (!pilotRead.has(action) && !(pilot.mode === 'SUPPORT' && pilotSupport.has(action)))) return false;
  }
  return config.grants.some(entry => entry.userId === userId && entry.actions.includes(action));
}

export function bindCustomerBridge(config: Bridge, audit: Binding['audit']): Binding {
  return {
    tenant: config.tenant, station: config.station, cupStation: config.cupStation,
    analyticsSites: config.analyticsSites, directoryOnly: !!config.pilot,
    requiredRole: config.pilot?.requiredRole,
    key: createPrivateKey(config.signingKey), audit,
    permits: async scope => {
      // Re-read policy on every challenge. Any change to the trusted endpoint invalidates this call.
      const current = await customerBridge();
      if (!current || config.pilot?.run !== current.pilot?.run ||
          config.pilot?.requiredRole !== current.pilot?.requiredRole) return false;
      const allowed = (action: Grant) => canRun(current, scope.userId, action);
      const cmd = scope.command;
      if (current.pilot && cmd.action === 'search' && (cmd.channel || cmd.level || cmd.activity || cmd.entitlement))
        return false;
      if (cmd.action.startsWith('automation')) {
        if (!(['automationList','search','card','events','finance','rights','tasks','taskQueue'] as const).every(allowed)) return false;
        if (cmd.action === 'automationSave' && !allowed('automationPreview')) return false;
        if (cmd.action === 'automationRun' && (!allowed('automationState') || !allowed('taskAdd') || !allowed('taskMove'))) return false;
        if (cmd.action === 'automationPauseAll' && !allowed('automationState')) return false;
      }
      if (cmd.action === 'networkAnalytics' && (!current.analyticsSites || JSON.stringify(current.analyticsSites) !== JSON.stringify(config.analyticsSites))) return false;
      if (cmd.action === 'analytics' || cmd.action === 'networkAnalytics' || cmd.action === 'segmentPreview' || cmd.action === 'segmentSave') {
        if (!(['analytics','card','search','finance','activities','lunda','events'] as const).every(allowed)) return false;
        if (cmd.action === 'segmentSave' && !allowed('segmentPreview')) return false;
      }
      if (cmd.action === 'lunda' && (!allowed('search') || !allowed('card') || (cmd.money && !allowed('finance')))) return false;
      if (cmd.action === 'offers' || cmd.action === 'requestOwner') {
        const ownerRead = { CONTACT: 'preferences', LEVEL: 'sport', MOVE: 'activities', CANCEL: 'activities', RESTORE: 'rights' } as const;
        if (!allowed('search') || !allowed('card') || !allowed('offers') || !allowed(`owner.${cmd.kind}`) ||
            !allowed(ownerRead[cmd.kind]) || (cmd.kind === 'RESTORE' && !allowed('finance'))) return false;
      }
      if (isTeamAction(scope.action) && (!allowed('search') || !allowed('card') || !allowed(teamReader(scope.action)))) return false;
      if ((('includeQuotes' in cmd && cmd.includeQuotes) || ('ref' in cmd && cmd.ref)) && !allowed('rights')) return false;
      if (cmd.action === 'rights' && cmd.checkEvents && !allowed('events')) return false;
      return current.tenant === scope.tenant && current.station === scope.station &&
        current.cupStation === scope.cupStation && current.peer === config.peer &&
        current.origin === config.origin && current.signingKey === config.signingKey &&
        canRun(current, scope.userId, scope.action);
    }
  };
}

type Reply = { ok: true; data: unknown } | { ok: false; conflict?: true };
export async function exchangeCustomerCommand(
  config: Bridge, signed: string, stillCurrent: (value: string) => Promise<boolean>
): Promise<Reply> {
  const socket = connect({
    host: config.host, port: config.port, servername: config.serverName,
    key: config.key, ca: config.ca, cert: config.cert, minVersion: 'TLSv1.3', rejectUnauthorized: true
  });
  const timer = setTimeout(() => socket.destroy(), 12000);
  try {
    socket.setEncoding('utf8');
    socket.once('secureConnect', () => {
      if (!socket.authorized || socket.getPeerCertificate().fingerprint256.replaceAll(':', '').toLowerCase() !== config.peer) {
        socket.destroy();
        return;
      }
      socket.write(JSON.stringify(signed) + '\n');
    });
    return await readCustomerReply(socket, line => socket.write(line), signed, stillCurrent);
  } finally {
    clearTimeout(timer);
    socket.destroy();
  }
}

export async function readCustomerReply(
  frames: AsyncIterable<unknown>, send: (line: string) => void, signed: string,
  stillCurrent: (value: string) => Promise<boolean>
): Promise<Reply> {
  let pending = '';
  const checks = new Set<string>();
  for await (const chunk of frames) {
    pending += String(chunk);
    if (pending.length > 131072) break;
    while (pending.includes('\n')) {
      const end = pending.indexOf('\n');
      const message = JSON.parse(pending.slice(0, end));
      pending = pending.slice(end + 1);
      if (typeof message?.check === 'string' && id.test(message.check) && checks.size < 2 && !checks.has(message.check)) {
        const current = await stillCurrent(signed);
        send(JSON.stringify({ challenge: message.check, current }) + '\n');
        if (!current) return { ok: false };
        checks.add(message.check);
      } else if (message?.result?.ok === false) {
        if (checks.size === 2 && message.result.error === 'CUSTOMER_VERSION_CONFLICT') return { ok: false, conflict: true };
        return { ok: false };
      } else if (message?.result?.ok === true && checks.size === 2 && Object.prototype.hasOwnProperty.call(message.result, 'data')) {
        return { ok: true, data: message.result.data };
      } else {
        throw new Error('CUSTOMER_BRIDGE_INVALID_REPLY');
      }
    }
  }
  throw new Error('CUSTOMER_BRIDGE_CLOSED');
}
