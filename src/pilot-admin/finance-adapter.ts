import { isUuid, isVersion } from '../legal-entities/seller-profile';
import { isPilotActorId } from '../common/rbac/game-sales-identity';
import type { FinanceRefund, FinanceSnapshot } from '../pilot-finance/finance-queue';
import type { FinanceDispatch, FinancePort } from '../pilot-finance/finance-service';

type Command = FinanceDispatch['command'];
type Scope = Parameters<FinancePort['load']>[0];
type Shift = Pick<FinanceSnapshot, 'stationId' | 'day' | 'asOf' | 'orders' | 'differences' | 'nextCursor'>;
type RefundPage = { refunds: FinanceRefund[]; nextCursor: string | null };
type Body<Id extends Command['operationId']> = Extract<Command, { operationId: Id }>['body'];
type Evidence = { expectedVersion: number; evidenceId: string };

// The six methods follow #835 createGameSalesDeskClient. The owner binds one
// tenant, station, actor and correlation ID before exposing this capability.
export interface Desk {
  shift(stationId: string, day: string, cursor?: string): Promise<Shift>;
  refunds(orderId: string, cursor?: string): Promise<RefundPage>;
  refund(orderId: string, input: Body<'requestGameSaleRefund'>, key: string): Promise<FinanceRefund>;
  decide(refundId: string, input: Body<'decideGameSaleRefund'>, key: string): Promise<FinanceRefund>;
  recordEvidence(refundId: string, input: Evidence, key: string): Promise<FinanceRefund>;
  verify(refundId: string, input: Evidence, key: string): Promise<FinanceRefund>;
}

export interface FinanceOwner {
  desk: Desk;
  // #835 does not contain reviewer identities or command lookup. Both are
  // separate server-only capabilities, never reconstructed from visible data.
  audit(scope: Scope, asOf: string, refunds: readonly FinanceRefund[]): Promise<FinanceSnapshot['historyByRefund']>;
  lookup: FinancePort['lookup'];
  // Reserve actor + key + fingerprint durably before invoking send. Persist
  // receipt or unknown state; never call send again on an unresolved operation.
  deliverOnce(dispatch: FinanceDispatch, send: () => Promise<FinanceRefund>): Promise<void>;
}

function requireComplete(ok: unknown): asserts ok {
  if (!ok) throw new Error('SALE_FINANCE_INCOMPLETE');
}

async function pages<T extends { nextCursor: string | null }>(
  read: (cursor?: string) => Promise<T>, consume: (page: T) => void, check: () => void
) {
  const seen = new Set<string>();
  let cursor: string | undefined;
  for (let count = 0; count < 20; count++) {
    check();
    const page = await read(cursor);
    consume(page);
    if (page.nextCursor === null) return;
    requireComplete(isUuid(page.nextCursor) && !seen.has(page.nextCursor));
    cursor = page.nextCursor;
    seen.add(cursor);
  }
  throw new Error('SALE_FINANCE_INCOMPLETE');
}

export function financeAdapter(owner: FinanceOwner, check: () => void): FinancePort {
  const desk = owner.desk;
  const known = new Map<string, FinanceRefund>();
  return {
    lookup: (scope, key) => { check(); return owner.lookup(scope, key); },
    async load(scope) {
      known.clear();
      const { tenantId, stationId, day } = scope;
      const orders: Shift['orders'] = [], differences: Shift['differences'] = [];
      let stamp: string | undefined;
      await pages(cursor => desk.shift(stationId, day, cursor), page => {
        requireComplete(page.stationId === stationId && page.day === day && typeof page.asOf === 'string' &&
          (stamp === undefined || stamp === page.asOf) && Array.isArray(page.orders) && page.orders.length <= 250 &&
          Array.isArray(page.differences) && page.differences.length <= 250);
        stamp = page.asOf;
        orders.push(...page.orders);
        differences.push(...page.differences);
      }, check);
      requireComplete(stamp && orders.every(o => o.stationId === stationId && isUuid(o.orderId) &&
        o.saleScope === 'NEW_SALE_PREBLOCKED') && new Set(orders.map(o => o.orderId)).size === orders.length);
      const refundsByOrder = new Map<string, RefundPage>();
      const ids = new Set(orders.map(o => o.orderId));
      requireComplete(differences.every(d => ids.has(d.orderId)));
      for (const orderId of ids) {
        const refunds: FinanceRefund[] = [];
        await pages(cursor => desk.refunds(orderId, cursor), page => {
          requireComplete(Array.isArray(page.refunds) && page.refunds.length <= 100);
          for (const refund of page.refunds) {
            requireComplete(isUuid(refund.refundId) && !known.has(refund.refundId) && refund.orderId === orderId);
            known.set(refund.refundId, refund);
            refunds.push(refund);
          }
        }, check);
        refundsByOrder.set(orderId, { refunds, nextCursor: null });
      }
      check();
      const historyByRefund = await owner.audit(scope, stamp, [...known.values()]);
      check();
      // An unknown or aliased actor could bypass requester/approver or
      // recorder/verifier separation. History is always in LK2's UUID space.
      for (const [refundId, history] of historyByRefund) {
        requireComplete(known.has(refundId) && Array.isArray(history) &&
          history.every(event => isPilotActorId(event.actorId)));
      }
      return { tenantId, stationId, day, orders, differences, asOf: stamp,
        refundsByOrder, historyByRefund, nextCursor: null };
    },
    async submit(dispatch) {
      check();
      const { command: c, idempotencyKey: key } = dispatch;
      await owner.deliverOnce(dispatch, async () => {
        check();
        const previous = 'refundId' in c ? known.get(c.refundId) : undefined;
        if ('refundId' in c) requireComplete(previous?.version === c.body.expectedVersion);
        let receipt: FinanceRefund;
        switch (c.operationId) {
          case 'requestGameSaleRefund':
            receipt = await desk.refund(c.orderId, c.body, key);
            break;
          case 'decideGameSaleRefund':
            receipt = await desk.decide(c.refundId, c.body, key);
            break;
          case 'recordGameSaleRefundEvidence':
            receipt = await desk.recordEvidence(c.refundId, c.body, key);
            break;
          case 'verifyGameSaleRefund':
            receipt = await desk.verify(c.refundId, c.body, key);
            break;
        }
        const status = c.operationId === 'requestGameSaleRefund' ? 'requested' :
          c.operationId === 'decideGameSaleRefund' ? (c.body.decision === 'approve' ? 'approved' : 'rejected') :
            c.operationId === 'recordGameSaleRefundEvidence' ? 'pending' : 'confirmed';
        requireComplete(isUuid(receipt.refundId) && receipt.status === status && receipt.currency === 'RUB' &&
          isVersion(receipt.version) && ('refundId' in c
            ? receipt.refundId === c.refundId && receipt.orderId === previous?.orderId &&
              receipt.amountMinor === previous.amountMinor && receipt.version > c.body.expectedVersion
            : receipt.orderId === c.orderId && receipt.amountMinor === c.body.amountMinor && !known.has(receipt.refundId)));
        return receipt;
      });
      check();
      const { tenantId, stationId, day, actorId } = dispatch;
      const result = await owner.lookup({ tenantId, stationId, day, actorId }, dispatch.idempotencyKey);
      requireComplete(result?.fingerprint === dispatch.fingerprint);
    }
  };
}
