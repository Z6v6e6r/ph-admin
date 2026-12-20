import { isTeamAction, teamReader } from './customer-team';
import { createPrivateKey } from 'node:crypto';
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
  grants: Array<{ userId: string; actions: Grant[] }>;
}

const id = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;

export async function customerBridge(): Promise<Bridge | undefined> {
  const path = process.env.CUSTOMER_BRIDGE_FILE;
  if (!path) return;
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

export function canRun(config: Bridge, userId: string, action: Grant): boolean {
  return config.grants.some(entry => entry.userId === userId && entry.actions.includes(action));
}

export function bindCustomerBridge(config: Bridge, audit: Binding['audit']): Binding {
  return {
    tenant: config.tenant, station: config.station, cupStation: config.cupStation,
    analyticsSites: config.analyticsSites,
    key: createPrivateKey(config.signingKey), audit,
    permits: async scope => {
      // Re-read policy on every challenge. Any change to the trusted endpoint invalidates this call.
      const current = await customerBridge();
      if (!current) return false;
      const allowed = (action: Grant) => canRun(current, scope.userId, action);
      const cmd = scope.command;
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
