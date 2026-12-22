import { createHash } from 'node:crypto';
import { phonePattern, uuid } from '../../lk-identity/player-card-protocol';
import { tenantMatches, type PlayerScope } from './viva-player-tenant';

interface Account {
  baseUrl: string;
  tokenUrl: string;
  clientId: string;
  username?: string;
  password?: string;
  staticToken?: string;
}
export type CardResult =
  { kind: 'MATCHED'; providerClientId: string } | { kind: 'NOT_FOUND' | 'AMBIGUOUS' };

const origin = 'https://api.vivacrm.ru';
const issuer = 'https://kc.vivacrm.ru/realms/prod/protocol/openid-connect/token';

function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw Error('PLAYER_CARD_INVALID');
  return value as Record<string, unknown>;
}

function matches(card: Record<string, unknown>, digits: string): boolean {
  if (card.deleted !== false || typeof card.phone !== 'string' || !/^[+\d ()-]{11,24}$/.test(card.phone))
    return false;
  const normalized = card.phone.replace(/[\s()+-]/g, '').replace(/^8/, '7');
  return normalized === digits;
}

// Both scopes pin the operator-verified CUP login.
// The credential stays in VivaAdminService. Never infer ownership from search order.
export function playerAccount(config: Account): string | undefined {
  if (
    !config.username ||
    !config.password ||
    !config.clientId ||
    config.staticToken ||
    config.baseUrl !== origin ||
    config.tokenUrl !== issuer
  )
    return undefined;
  return createHash('sha256')
    .update(JSON.stringify([config.clientId, config.username]))
    .digest('hex');
}

function withinScope(scope: PlayerScope, ...cards: Record<string, unknown>[]): boolean {
  const ids: unknown[] = [];
  for (const card of cards) {
    if (!tenantMatches(card) || card.organizations !== undefined ||
        card.organizationIds !== undefined || card.organization_ids !== undefined) return false;
    ids.push(card.organizationId, card.organization_id);
    if (card.organization !== undefined) {
      const org = record(card.organization);
      if (!tenantMatches(org)) return false;
      ids.push(org.id ?? null);
    }
  }
  const explicit = ids.filter(id => id !== undefined);
  return new Set(explicit).size <= 1 &&
    explicit.every(id => typeof id === 'string' &&
      ('single' in scope ? id === scope.single : scope.shared.has(id)));
}

export async function readPlayerCard(
  token: string,
  scope: PlayerScope,
  phone: string,
  signal: AbortSignal
): Promise<CardResult> {
  if (!phonePattern.test(phone) || !scope || signal.aborted) throw Error('PLAYER_CARD_INVALID');
  const get = async (url: URL) => {
    const res = await fetch(url, {
      method: 'GET',
      redirect: 'error',
      signal,
      headers: { Authorization: 'Bearer ' + token, Accept: 'application/json' }
    });
    if (res.status !== 200) {
      throw Error('PLAYER_CARD_UNAVAILABLE');
    }
    return record(await res.json());
  };
  const digits = phone.slice(1);
  const url = new URL('/api/v1/clients', origin);
  url.search = new URLSearchParams({ phone: digits, page: '0', size: '2' }).toString();
  const page = await get(url);
  if (!Array.isArray(page.content)) throw Error('PLAYER_CARD_INVALID');
  if (!page.content.length && page.totalElements === 0) return { kind: 'NOT_FOUND' };
  if (
    page.first !== true ||
    page.last !== true ||
    page.empty !== false ||
    page.number !== 0 ||
    page.size !== 2 ||
    page.numberOfElements !== 1 ||
    page.totalElements !== 1 ||
    page.totalPages !== 1 ||
    page.content.length !== 1
  )
    return { kind: 'AMBIGUOUS' };
  const candidate = record(page.content[0]);
  const id = candidate.id;
  if (
    typeof id !== 'string' ||
    !uuid.test(id) ||
    !withinScope(scope, candidate) ||
    !matches(candidate, digits)
  )
    return { kind: 'AMBIGUOUS' };
  const card = await get(new URL('/api/v1/clients/' + id, origin));
  if (card.id !== id || !withinScope(scope, candidate, card) || !matches(card, digits))
    return { kind: 'AMBIGUOUS' };
  return { kind: 'MATCHED', providerClientId: id };
}
