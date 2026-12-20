import { createHash, KeyObject, randomUUID, sign } from 'node:crypto';
import type { Request } from 'express';
import type { AuthService } from '../auth/auth.service';

export type Command =
  | { action: 'search'; query: string; after?: string; kind?: 'GUEST' | 'LINKED' | 'REVIEW' | 'REVOKED'; provider?: 'VIVA' | 'LUNDA' }
  | { action: 'events'; id: string; after?: string }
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
function valid(command: Command): boolean {
  const keys = Object.keys(command).sort().join(',');
  switch (command.action) {
    case 'search':
      return Object.keys(command).every(key => ['action', 'query', 'after', 'kind', 'provider'].includes(key)) &&
        typeof command.query === 'string' && command.query.length <= 120 && !/\p{Cc}/u.test(command.query) &&
        (command.after === undefined || isId(command.after)) &&
        (command.kind === undefined || ['GUEST', 'LINKED', 'REVIEW', 'REVOKED'].includes(command.kind)) &&
        (command.provider === undefined || ['VIVA', 'LUNDA'].includes(command.provider));
    case 'events':
      return isId(command.id) && (keys === 'action,id' || (keys === 'action,after,id' &&
        typeof command.after === 'string' && /^[A-Za-z0-9_-]{1,512}$/.test(command.after)));
    case 'queue':
      return keys === 'action' || (keys === 'action,after' && isId(command.after ?? ''));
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
      return false;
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
