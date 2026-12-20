import { validTeamCommand, type TeamCommand } from './customer-team';
import { createHash, KeyObject, randomUUID, sign } from 'node:crypto';
import type { Request } from 'express';
import type { AuthService } from '../auth/auth.service';

export type OwnerKind = 'CONTACT' | 'LEVEL' | 'CANCEL' | 'MOVE' | 'RESTORE';
export type Command =
  | { action: 'lunda'; id: string; userId: string | null; offset?: number; money?: true }
  | { action: 'offers'; id: string; source: string; kind: OwnerKind }
  | { action: 'requestOwner'; id: string; source: string; kind: OwnerKind; plan: string; reason: 'CUSTOMER_REQUEST' | 'CORRECTION'; commandKey: string }
  | TeamCommand
  | { action: 'search'; query: string; after?: string; kind?: 'GUEST' | 'LINKED' | 'REVIEW' | 'REVOKED'; provider?: 'VIVA' | 'LUNDA'
      level?: string; entitlement?: string; channel?: string; activity?: 'ACTIVE' | 'INACTIVE' }
  | { action: 'overview' | 'facts'; id: string; days: 7 | 30 | 90 }
  | { action: 'diagnostics' }
  | { action: 'incidents'; id: string }
  | { action: 'rights'; id: string; after?: string; checkEvents?: true }
  | { action: 'activities' | 'sport' | 'finance'; id: string; after?: string }
  | { action: 'events'; id: string; after?: string; filters?: Record<string, string> }
  | { action: 'queue'; after?: string }
  | { action: 'compare' | 'history' | 'card'; id: string }
  | { action: 'confirm'; id: string; version: number; candidate: string; proof: string; commandKey: string; reason: 'SOURCE_VERIFIED' }
  | { action: 'revoke'; id: string; version: number; proof: string; commandKey: string; reason: 'WRONG_PERSON' };

type Audit = { correlation: string; result: 'denied' | 'issued'; staff?: string; action?: Command['action']; station: string };
export type Binding = {
  tenant: string;
  station: string;
  cupStation: string;
  key: KeyObject;
  // Independent, server-owned allowlist. No role, even '*', activates this bridge by itself.
  permits: (scope: { tenant: string; station: string; cupStation: string;
    userId: string; action: Command['action']; command: Readonly<Command> }) => Promise<boolean>;
  audit: (entry: Audit) => Promise<void>;
};

const isId = (value: unknown) => typeof value === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(value);
const channels = ['LK1', 'WIDGET', 'LK2_WEB', 'IOS', 'ANDROID', 'CUP', 'WORKER'];
function validFilters(filters: Record<string, string>): boolean {
  if (!filters || typeof filters !== 'object' || Array.isArray(filters)) return false;
  return Object.entries(filters).every(([key, value]) => {
    if (typeof value !== 'string') return false;
    switch (key) {
      case 'from':
      case 'to':
        return /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,3})?Z$/.test(value) && Number.isFinite(Date.parse(value));
      case 'eventId':
      case 'operationId': return isId(value);
      case 'objectType': return ['QUOTE', 'BOOKING', 'PAYMENT'].includes(value);
      case 'channel': return channels.includes(value);
      case 'code': return ['STARTED', 'TECHNICAL', 'OUTCOME_UNKNOWN', 'ACTIVE_SERVICES_LIMIT_REACHED',
        'DISCOUNT_APPLIED', 'BOOKED', 'CANCELLED', 'SLOT_TAKEN', 'INVALID_INPUT', 'PAID', 'BANK_DECLINED'].includes(value);
      default: return false;
    }
  }) && (!filters.from || !filters.to || Date.parse(filters.from) < Date.parse(filters.to));
}
function valid(command: Command): boolean {
  const keys = Object.keys(command).sort().join(',');
  switch (command.action) {
    case 'search':
      return Object.keys(command).every(key => ['action', 'query', 'after', 'kind', 'provider', 'channel', 'activity', 'entitlement', 'level'].includes(key)) &&
        typeof command.query === 'string' && command.query.length <= 120 && !/\p{Cc}/u.test(command.query) &&
        (command.after === undefined || isId(command.after)) &&
        (command.kind === undefined || ['GUEST', 'LINKED', 'REVIEW', 'REVOKED'].includes(command.kind)) &&
        (command.level === undefined || ['D', 'D+', 'C', 'C+', 'B', 'B+', 'A'].includes(command.level)) &&
        (command.channel === undefined || channels.includes(command.channel)) &&
        (command.entitlement === undefined || (typeof command.entitlement === 'string' && /^(?!.*\d{10})[A-Z][A-Z0-9_-]{0,31}$/.test(command.entitlement))) &&
        (command.activity === undefined || ['ACTIVE', 'INACTIVE'].includes(command.activity)) &&
        (command.provider === undefined || ['VIVA', 'LUNDA'].includes(command.provider));
    case 'lunda':
      return isId(command.id) && (command.userId === null || isId(command.userId)) &&
        Object.keys(command).every(k => ['action', 'id', 'userId', 'money', 'offset'].includes(k)) &&
        (command.money === undefined || command.money === true) &&
        (command.offset === undefined || (Number.isSafeInteger(command.offset) && command.offset >= 0 && command.offset <= 100000));
    case 'offers':
    case 'requestOwner':
      return isId(command.id) && isId(command.source) && ['CONTACT', 'LEVEL', 'CANCEL', 'MOVE', 'RESTORE'].includes(command.kind) &&
        (command.action === 'offers' ? keys === 'action,id,kind,source' :
          keys === 'action,commandKey,id,kind,plan,reason,source' && isId(command.commandKey) && isId(command.plan) &&
          ['CUSTOMER_REQUEST', 'CORRECTION'].includes(command.reason));
    case 'activities':
    case 'sport':
    case 'rights':
    case 'finance':
      if (command.action === 'rights' && command.checkEvents === true)
        return isId(command.id) && (keys === 'action,checkEvents,id' || (keys === 'action,after,checkEvents,id' &&
          typeof command.after === 'string' && /^[A-Za-z0-9_-]{1,512}$/.test(command.after)));
      return isId(command.id) && (keys === 'action,id' || (keys === 'action,after,id' &&
        typeof command.after === 'string' && /^[A-Za-z0-9_-]{1,512}$/.test(command.after)));
    case 'events':
      return isId(command.id) && Object.keys(command).every(key => ['action', 'id', 'after', 'filters'].includes(key)) &&
        (command.filters === undefined || validFilters(command.filters)) &&
        (command.after === undefined || (typeof command.after === 'string' && /^[A-Za-z0-9_-]{1,512}$/.test(command.after)));
    case 'overview':
    case 'facts':
      return keys === 'action,days,id' && [7, 30, 90].includes(command.days) && isId(command.id);
    case 'diagnostics':
      return keys === 'action';
    case 'queue':
      return keys === 'action' || (keys === 'action,after' && isId(command.after ?? ''));
    case 'incidents':
    case 'compare':
    case 'card':
    case 'history':
      return keys === 'action,id' && isId(command.id);
    case 'confirm':
    case 'revoke':
      return isId(command.id) && isId(command.proof) && isId(command.commandKey) && Number.isSafeInteger(command.version) &&
        command.version > 0 && (command.action === 'confirm'
          ? keys === 'action,candidate,commandKey,id,proof,reason,version' && isId(command.candidate) && command.reason === 'SOURCE_VERIFIED'
          : keys === 'action,commandKey,id,proof,reason,version' && command.reason === 'WRONG_PERSON');
    default:
      return validTeamCommand(command);
  }
}

// Narrow internal server call. Neither a bearer token nor a browser-supplied grant crosses the boundary.
export async function runCustomerOperation<T>(
  auth: Pick<AuthService, 'resolveCustomerStaff'>, request: Request, binding: Binding,
  input: Command, receive: (envelope: string, stillCurrent: (signed: string) => Promise<boolean>) => Promise<T>
): Promise<T> {
  const { tenant, station, cupStation, key, permits, audit } = binding;
  const correlation = randomUUID();
  let staff: string | undefined;
  let action: Command['action'] | undefined;
  let signed: string;
  let current: () => Promise<string | undefined>;
  try {
    const command: Command = Object.freeze(JSON.parse(JSON.stringify(input)));
    if (!valid(command) || !isId(tenant) || !isId(station) ||
        !cupStation.trim() || key.asymmetricKeyType !== 'ed25519') throw new Error();
    if (command.action === 'events' && command.filters) Object.freeze(command.filters);
    action = command.action;
    current = async () => {
      const user = await auth.resolveCustomerStaff(request);
      if (!user?.id || user.id === 'anonymous') return;
      const subject = createHash('sha256').update(JSON.stringify(['cup-staff-v1', tenant, user.id])).digest('hex');
      if (!staff) staff = subject;
      if (!user.stationIds.includes(cupStation) || !user.roleIds?.length ||
          await permits({ tenant, station, cupStation, userId: user.id, action: command.action, command }) !== true) return;
      return subject;
    };
    if (!(await current()) || !staff) throw new Error();
    const issued = Date.now();
    const data = Buffer.from(JSON.stringify({
      aud: 'lk2.customers.v1', purpose: 'customer-support', staff,
      tenant, station, issued, expires: issued + 15000,
      nonce: randomUUID(), correlation, command
    })).toString('base64url');
    signed = data + '.' + sign(null, Buffer.from(data), key).toString('base64url');
  } catch {
    await audit({ result: 'denied', correlation, staff, action, station });
    throw new Error('CUSTOMER_ACCESS_DENIED');
  }
  await audit({ result: 'issued', correlation, staff, action, station });
  return receive(signed, async (value) => {
    if (value === signed && await current().catch(() => undefined) === staff) return true;
    await audit({ result: 'denied', correlation, staff, action, station });
    return false;
  });
}
