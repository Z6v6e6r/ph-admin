import { ForbiddenException } from '@nestjs/common';

export interface PilotActorScope {
  tenantId: string;
  stationId: string;
  environment: 'test' | 'production';
}
export interface PilotActorLink extends PilotActorScope {
  version: 1;
  cupActorId: string;
  actorId: string;
  identityRevision: number;
  active: boolean;
  expiresAt: string;
}

// Both indexes belong to a trusted server-side directory. Each call must
// observe current revocations and return ALL matches or fail closed. No fallback
// to email, phone, display name or a browser-provided ID.
export interface PilotActorDirectory {
  byCup(scope: Readonly<PilotActorScope>, cupActorId: string): readonly PilotActorLink[];
  byLk2(scope: Readonly<PilotActorScope>, actorId: string): readonly PilotActorLink[];
}

export function isPilotActorId(value: unknown): value is string {
  return typeof value === 'string' &&
    /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(value);
}
const deny = () => new ForbiddenException('GAME_SALES_FORBIDDEN');

function unique(rows: readonly PilotActorLink[], scope: PilotActorScope, cupActorId: string) {
  if (!Array.isArray(rows) || rows.length !== 1) throw deny();
  const link: PilotActorLink = rows[0];
  if (!link || link.version !== 1 || link.active !== true || link.cupActorId !== cupActorId ||
      !isPilotActorId(link.actorId) || link.tenantId !== scope.tenantId || link.stationId !== scope.stationId ||
      link.environment !== scope.environment || !Number.isInteger(link.identityRevision) ||
      link.identityRevision < 1 || link.identityRevision > 2147483647 ||
      typeof link.expiresAt !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(link.expiresAt) ||
      !(Date.parse(link.expiresAt) > Date.now()) || new Date(link.expiresAt).toISOString() !== link.expiresAt) throw deny();
  return Object.freeze({ cupActorId, actorId: link.actorId, identityRevision: link.identityRevision, expiresAt: link.expiresAt });
}

// Pin immutable scalar values. A mutable directory object must never be able to
// rewrite a grant that was already used to open a session or authorize a retry.
export function requirePilotActor(directory: PilotActorDirectory, source: PilotActorScope, cupActorId: string) {
  const { tenantId, stationId, environment } = source;
  const scope = Object.freeze({ tenantId, stationId, environment });
  if (!isPilotActorId(tenantId) || !isPilotActorId(stationId) || !['test', 'production'].includes(environment) ||
      typeof cupActorId !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$/.test(cupActorId) ||
      cupActorId === 'anonymous' || isPilotActorId(cupActorId.toLowerCase())) throw deny();
  try {
    const direct = unique(directory.byCup(scope, cupActorId), scope, cupActorId);
    const reverse = unique(directory.byLk2(scope, direct.actorId), scope, cupActorId);
    if (reverse.actorId !== direct.actorId || reverse.identityRevision !== direct.identityRevision ||
        reverse.expiresAt !== direct.expiresAt || !(Date.parse(direct.expiresAt) > Date.now())) throw deny();
    return direct;
  } catch {
    throw deny();
  }
}
