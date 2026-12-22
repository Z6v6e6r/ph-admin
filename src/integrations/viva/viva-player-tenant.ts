import { createPublicKey, verify } from 'node:crypto';
import { uuid } from '../../lk-identity/player-card-protocol';

const issuer = 'https://kc.vivacrm.ru/realms/prod';
const tenant = 'iSkq6G';
const organizationCount = 6;

export type PlayerScope = { single: string } | { shared: ReadonlySet<string> };

export function playerScope(): PlayerScope | undefined {
  const single = process.env.CUP_PLAYER_LOOKUP_ORGANIZATION_ID;
  const list = process.env.CUP_PLAYER_LOOKUP_ORGANIZATION_IDS;
  if (list === undefined) {
    return single && /^[a-zA-Z0-9_-]{1,100}$/.test(single) ? { single } : undefined;
  }
  const ids = list.split(',');
  if (single !== undefined || ids.length !== organizationCount ||
      ids.some(id => !uuid.test(id) || id !== id.toLowerCase())) return undefined;
  const shared = new Set(ids);
  return shared.size === organizationCount ? { shared } : undefined;
}

function requireScope(ok: unknown): asserts ok {
  if (!ok) throw Error('PLAYER_CARD_SCOPE');
}

function object(value: unknown): Record<string, unknown> {
  requireScope(value && typeof value === 'object' && !Array.isArray(value));
  return value as Record<string, unknown>;
}

export function tenantMatches(row: Record<string, unknown>): boolean {
  return [row.tenant_key, row.tenantKey, row.tenant, row.widgetId, row.widget_id]
    .every(value => value === undefined || value === tenant);
}

// Only the server's password grant is accepted. No token, key URL or tenant from LK2.
export async function verifyPlayerTenant(
  token: string, clientId: string, allowed: ReadonlySet<string>, signal: AbortSignal
): Promise<number> {
  const parts = token.split('.');
  requireScope(parts.length === 3 && parts.every(p => /^[a-zA-Z0-9_-]+$/.test(p)));
  const [header, payload, signature] = parts;
  const h = object(JSON.parse(Buffer.from(header, 'base64url').toString()));
  requireScope(h.alg === 'RS256' && h.typ === 'JWT' && typeof h.kid === 'string' && h.kid &&
    h.crit === undefined && h.jku === undefined && h.jwk === undefined);
  const keys = await fetch(issuer + '/protocol/openid-connect/certs', {
    method: 'GET', headers: { Accept: 'application/json' }, redirect: 'error', signal
  });
  requireScope(keys.status === 200);
  const jwks = object(await keys.json());
  requireScope(Array.isArray(jwks.keys));
  const matching = jwks.keys.map(object).filter(k => k.kid === h.kid);
  requireScope(matching.length === 1);
  const k = matching[0];
  requireScope(k.use === 'sig' && k.alg === 'RS256' && k.kty === 'RSA' &&
    typeof k.n === 'string' && typeof k.e === 'string');
  const key = createPublicKey({ key: { kty: 'RSA', n: k.n, e: k.e }, format: 'jwk' });
  requireScope((key.asymmetricKeyDetails?.modulusLength ?? 0) >= 2048 &&
    verify('RSA-SHA256', Buffer.from(header + '.' + payload), key, Buffer.from(signature, 'base64url')));

  const claims = object(JSON.parse(Buffer.from(payload, 'base64url').toString()));
  const { exp, iat, nbf, aud } = claims;
  const now = Date.now() / 1000;
  requireScope(claims.iss === issuer && claims.azp === clientId && claims.typ === 'Bearer' &&
    typeof claims.sub === 'string' && claims.sub.trim() && claims.tenant_key === tenant &&
    tenantMatches(claims) && (aud === 'account' || (Array.isArray(aud) && aud.includes('account'))) &&
    typeof exp === 'number' && Number.isSafeInteger(exp) && exp > now &&
    typeof iat === 'number' && Number.isSafeInteger(iat) && iat <= now + 30 && iat < exp &&
    (nbf === undefined || (typeof nbf === 'number' && Number.isSafeInteger(nbf) && nbf <= now)));

  // This tenant fits in one page. Never infer membership from a partial list.
  const response = await fetch('https://api.vivacrm.ru/api/v1/studios?size=100&page=0', {
    method: 'GET', redirect: 'error', signal,
    headers: { Authorization: 'Bearer ' + token, Accept: 'application/json' }
  });
  requireScope(response.status === 200);
  const page = object(await response.json());
  requireScope(Array.isArray(page.content) && page.content.length <= 100 && page.first === true &&
    page.last === true && page.empty === false && page.number === 0 && page.totalPages === 1 &&
    page.size === 100 && page.totalElements === page.content.length &&
    page.numberOfElements === page.content.length);
  const studios = new Set<string>();
  const seen = new Set<string>();
  for (const item of page.content) {
    const studio = object(item);
    const org = object(studio.organization);
    requireScope(typeof studio.id === 'string' && uuid.test(studio.id) && !studios.has(studio.id) &&
      tenantMatches(studio) && tenantMatches(org) && org.franchise === false &&
      typeof org.id === 'string' && allowed.has(org.id) &&
      [studio.organizationId, studio.organization_id].every(id => id === undefined || id === org.id));
    studios.add(studio.id);
    seen.add(org.id);
  }
  requireScope(seen.size === organizationCount && allowed.size === seen.size && exp * 1000 > Date.now());
  return exp * 1000;
}
