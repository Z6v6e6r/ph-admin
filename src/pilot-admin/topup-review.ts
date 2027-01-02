import { ForbiddenException, ServiceUnavailableException } from '@nestjs/common';
import { isPilotActorId } from '../common/rbac/game-sales-identity';
import { grant, version } from '../pilot-desk/shift';
import { requireFinance, type FinanceScope } from '../pilot-finance/finance-queue';
import { rosterAccess, rosterOperation, type BoundRoster } from './roster-adapter';

type Target = Readonly<{ tenantId: string; stationId: string; actorId: string; gameId: string; day: string }>;
type Review = { reason: 'LATE_CAPTURE' | 'UNKNOWN_ATTEMPT'; amountMinor: number };
type Observation = Pick<Target, 'tenantId' | 'stationId' | 'gameId'> & {
  rosterVersion: number;
  items: readonly (Review & { orderId: string; kind: 'TOPUP'; currency: 'RUB' })[];
};

// A server-only test host, bound to one personal session. Never accept a
// snapshot, its target, or a finance grant from the browser.
export interface TopUpReviewOwner {
  environment: 'test';
  tenantId: string;
  stationId: string;
  actorId: string;
  roster: BoundRoster;
  current(target: Target): boolean;
  read(target: Target & Readonly<{ rosterVersion: number }>): Promise<Observation>;
}

const exact = (row: unknown, keys: string[]) => !!row && typeof row === 'object' && !Array.isArray(row) &&
  Object.keys(row).length === keys.length && keys.every(key => Object.prototype.hasOwnProperty.call(row, key));

function project(target: Target, rosterVersion: number, status: string, page: Observation): Review | undefined {
  if (!exact(page, ['tenantId', 'stationId', 'gameId', 'rosterVersion', 'items']) ||
      page.tenantId !== target.tenantId || page.stationId !== target.stationId || page.gameId !== target.gameId ||
      !version(page.rosterVersion) || page.rosterVersion !== rosterVersion ||
      !Array.isArray(page.items) || page.items.length > 1) throw new ServiceUnavailableException();
  if (!page.items.length) return;
  const item = page.items[0];
  if (status !== 'reconciling' || !exact(item, ['orderId', 'kind', 'reason', 'amountMinor', 'currency']) ||
      !isPilotActorId(item.orderId) || item.kind !== 'TOPUP' || item.currency !== 'RUB' ||
      !version(item.amountMinor) || item.amountMinor > 10_000_000 ||
      (item.reason !== 'LATE_CAPTURE' && item.reason !== 'UNKNOWN_ATTEMPT')) throw new ServiceUnavailableException();
  return { reason: item.reason, amountMinor: item.amountMinor };
}

// D08 remains unchanged for the regular shift. This separate read-only card
// requires a complete station day and the finance operator's scoped grants.
export async function readTestTopUpCard(owner: TopUpReviewOwner, scope: FinanceScope, gameId: string,
  active?: () => void) {
  const { tenantId, stationId, day, user } = scope;
  const actorId = user.id;
  const target = Object.freeze({ tenantId, stationId, day, actorId, gameId });
  const { roster, current, read } = owner;
  const verify = () => {
    try {
      active?.();
      requireFinance(scope);
      if (scope.tenantId !== tenantId || scope.stationId !== stationId || scope.day !== day ||
          scope.user !== user || user.id !== actorId || ![tenantId, stationId, actorId, gameId].every(isPilotActorId) ||
          owner.environment !== 'test' || owner.tenantId !== tenantId || owner.stationId !== stationId ||
          owner.actorId !== actorId || owner.roster !== roster || owner.current !== current || owner.read !== read ||
          !grant(scope, 'game_sales.shift.read') || !rosterAccess(roster, user, owner)?.rosterList ||
          !['game_sales.shift.read', 'game_sales.refund.read', 'game_sales.roster.read'].every(key => {
            const stations = user.permissionStationScopes?.[key];
            return Object.prototype.hasOwnProperty.call(user.permissionStationScopes, key) &&
              Array.isArray(stations) && stations.includes(stationId);
          }) ||
          owner.current(target) !== true) throw new ForbiddenException();
    } catch { throw new ForbiddenException(); }
  };
  verify();
  try {
    const card = await rosterOperation(roster, scope, { op: 'card', gameId, day }, '', '', false, verify);
    verify();
    if (!('status' in card) || card.offer !== null) throw new ServiceUnavailableException();
    const page = await owner.read(Object.freeze({ ...target, rosterVersion: card.rosterVersion }));
    verify();
    const topUpReview = project(target, card.rosterVersion, card.status, page);
    if (topUpReview && !card.seats.some(seat => seat.state === 'covered')) throw new ServiceUnavailableException();
    return { ...card, ...(topUpReview ? { topUpReview } : {}) };
  } catch (error) {
    if (error instanceof ForbiddenException) throw new ForbiddenException();
    throw new ServiceUnavailableException();
  } finally { verify(); }
}
