import { ForbiddenException, ServiceUnavailableException } from '@nestjs/common';
import type { RequestUser } from '../common/rbac/request-user.interface';
import { isUuid, isVersion } from '../legal-entities/seller-profile';

export type FinanceAction = 'request' | 'approve' | 'reject' | 'record' | 'verify';
export type FinanceScope = { tenantId: string; stationId: string; day: string; user: RequestUser };
export type DifferenceReason = 'CAPTURE_WITHOUT_CONFIRMED_SLOT' | 'UNKNOWN_ATTEMPT' | 'RECEIPT_OVERDUE'
  | 'REFUND_UNVERIFIED' | 'PAYOUT_MISMATCH' | 'PROTECTION_LOST';
type RefundStatus = 'requested' | 'approved' | 'rejected' | 'pending' | 'unknown' | 'confirmed';
type AuditAction = 'requested' | 'approved' | 'rejected' | 'recorded' | 'verified';
type History = { action: AuditAction; actorId: string; at: string; version: number; evidenceId?: string };

export interface FinanceRefund {
  refundId: string;
  orderId: string;
  version: number;
  amountMinor: number;
  currency: 'RUB';
  status: RefundStatus;
}

export interface FinanceSnapshot {
  tenantId: string;
  stationId: string;
  day: string;
  asOf: string;
  // C06 assembles all cursor pages of one LK2 snapshot or fails closed.
  nextCursor: string | null;
  orders: Array<{
    orderId: string; stationId: string; version: number; paymentStatus: string;
    saleScope: 'NEW_SALE_PREBLOCKED'; amountMinor: number; currency: 'RUB';
  }>;
  differences: Array<{
    differenceId: string; orderId: string; reason: DifferenceReason; dueAt: string;
    assigneeRole: 'finance' | 'operations'; blockNewSale: boolean;
  }>;
  refundsByOrder: ReadonlyMap<string, { refunds: FinanceRefund[]; nextCursor: string | null }>;
  // Trusted, internal audit from the owner, never supplied by the operator.
  historyByRefund: ReadonlyMap<string, readonly History[]>;
}

const instructions: Record<DifferenceReason, string> = {
  CAPTURE_WITHOUT_CONFIRMED_SLOT: 'Сверить оплату и резерв корта',
  UNKNOWN_ATTEMPT: 'Уточнить статус исходного платежа',
  RECEIPT_OVERDUE: 'Проверить отправку чека и ответ кассы',
  REFUND_UNVERIFIED: 'Сверить возврат с исходным банком и кассой',
  PAYOUT_MISMATCH: 'Сверить выплату и комиссию',
  PROTECTION_LOST: 'Проверить изоляцию времени до новых продаж'
};

export function allowed(scope: FinanceScope, action: FinanceAction | 'shift' | 'refunds'): boolean {
  const permission = action === 'shift' ? 'game_sales.shift.read' :
    'game_sales.refund.' + (action === 'approve' || action === 'reject' ? 'decide' :
      action === 'refunds' ? 'read' : action);
  const user = scope?.user;
  const stations = user?.permissionStationScopes?.[permission];
  return user?.authSource === 'token' && user.storedRightsConfirmed === true &&
    typeof user.id === 'string' && !!user.id.trim() && Array.isArray(user.permissions) &&
    user.permissions.includes(permission) && Array.isArray(stations) && stations.includes(scope.stationId) &&
    Array.isArray(user.stationIds) && (!user.stationIds.length || user.stationIds.includes(scope.stationId));
}

function calendarDay(value: string) {
  return typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value) &&
    Number.isFinite(Date.parse(value)) && new Date(value).toISOString().slice(0, 10) === value;
}

export function requireFinance(scope: FinanceScope): void {
  if (!scope || !isUuid(scope.tenantId) || !isUuid(scope.stationId) ||
      !calendarDay(scope.day) ||
      !allowed(scope, 'shift') || !allowed(scope, 'refunds')) {
    throw new ForbiddenException('SALE_FINANCE_FORBIDDEN');
  }
}

function timestamp(value: string) {
  // Date.parse alone accepts e.g. February 31 and 24:00. Check the original
  // calendar day before timezone conversion, including on the local midnight boundary.
  return typeof value === 'string' && calendarDay(value.slice(0, 10)) &&
    /^\d{4}-\d\d-\d\dT(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d+)?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/.test(value) &&
    Number.isFinite(Date.parse(value));
}

const unavailable = () => new ServiceUnavailableException('SALE_FINANCE_INCOMPLETE');
const sequences: Record<RefundStatus, readonly AuditAction[]> = {
  requested: ['requested'],
  approved: ['requested', 'approved'],
  rejected: ['requested', 'rejected'],
  pending: ['requested', 'approved', 'recorded'],
  confirmed: ['requested', 'approved', 'recorded', 'verified'],
  unknown: []
};

// Only complete, owner-attested history can authorize a transition. Never infer authors from UI.
function presentRefund(scope: FinanceScope, refund: FinanceRefund, history?: readonly History[]) {
  const sequence = sequences[refund.status];
  const known = !!history && !!sequence.length && sequence.length === history.length &&
    history.every((e, i) => e.action === sequence[i] && isVersion(e.version) &&
      typeof e.actorId === 'string' && !!e.actorId.trim() && timestamp(e.at) &&
      (!i || e.version > history[i - 1].version) &&
      (i !== 1 || e.actorId !== history[0].actorId) &&
      (i < 2 || isUuid(e.evidenceId)) &&
      (i !== 3 || (e.actorId !== history[2].actorId && e.evidenceId !== history[2].evidenceId))) &&
    history[history.length - 1].version === refund.version;
  const actions: FinanceAction[] = [];
  if (known) {
    if (refund.status === 'requested' && history[0].actorId !== scope.user.id && allowed(scope, 'approve')) {
      actions.push('approve', 'reject');
    }
    if (refund.status === 'approved' && allowed(scope, 'record')) actions.push('record');
    if (refund.status === 'pending' && history[2].actorId !== scope.user.id && allowed(scope, 'verify')) {
      actions.push('verify');
    }
  }
  return {
    refundId: refund.refundId, version: refund.version, amountMinor: refund.amountMinor, status: refund.status,
    actions, history: known ? history.map(e => ({ action: e.action, at: e.at })) : null
  };
}

export function financeQueue(scope: FinanceScope, snapshot: FinanceSnapshot) {
  requireFinance(scope);
  if (snapshot.tenantId !== scope.tenantId || snapshot.stationId !== scope.stationId ||
      snapshot.day !== scope.day || snapshot.nextCursor !== null || !timestamp(snapshot.asOf)) throw unavailable();
  const orders = new Map(snapshot.orders.map(o => [o.orderId, o]));
  if (orders.size !== snapshot.orders.length || snapshot.orders.some(o =>
    !isUuid(o.orderId) || !isVersion(o.version) || o.stationId !== scope.stationId ||
    o.saleScope !== 'NEW_SALE_PREBLOCKED' || !isVersion(o.amountMinor) || o.amountMinor > 10_000_000 ||
    o.currency !== 'RUB')) throw unavailable();

  // The LK2 decision path and history are keyed by refundId alone. Validate
  // every page once, before projecting possibly several reasons per order.
  const refundIds = new Set<string>();
  for (const [orderId, page] of snapshot.refundsByOrder) {
    if (!orders.has(orderId) || page.nextCursor !== null) throw unavailable();
    for (const refund of page.refunds) {
      if (refund.orderId !== orderId || !isUuid(refund.refundId) || refundIds.has(refund.refundId)) {
        throw unavailable();
      }
      refundIds.add(refund.refundId);
    }
  }
  const seen = new Set<string>();
  const cases = snapshot.differences.map(d => {
    const order = orders.get(d.orderId);
    if (!order || seen.has(d.differenceId) || !isUuid(d.differenceId) ||
        !Object.prototype.hasOwnProperty.call(instructions, d.reason) || !timestamp(d.dueAt) ||
        !['finance', 'operations'].includes(d.assigneeRole) || typeof d.blockNewSale !== 'boolean') throw unavailable();
    seen.add(d.differenceId);
    const page = snapshot.refundsByOrder.get(d.orderId);
    if (!page) throw unavailable();
    let balance = order.amountMinor;
    const refunds = page.refunds.map(r => {
      if (!isVersion(r.amountMinor) || r.amountMinor > order.amountMinor || !isVersion(r.version) ||
          r.currency !== 'RUB' || !Object.prototype.hasOwnProperty.call(sequences, r.status)) throw unavailable();
      if (r.status !== 'rejected') balance -= r.amountMinor;
      return presentRefund(scope, r, snapshot.historyByRefund.get(r.refundId));
    });
    if (balance < 0) throw unavailable();
    const ready = order.paymentStatus === 'captured' && refunds.every(r => r.history !== null);
    if (!ready) refunds.forEach(r => { r.actions = []; });
    return {
      differenceId: d.differenceId, orderId: order.orderId, orderVersion: order.version,
      reason: d.reason, nextStep: instructions[d.reason], assigneeRole: d.assigneeRole,
      dueAt: d.dueAt, overdue: Date.parse(d.dueAt) <= Date.parse(snapshot.asOf),
      blockNewSale: d.blockNewSale, amountMinor: order.amountMinor, refunds,
      requestLimitMinor: ready && allowed(scope, 'request') ? balance : 0
    };
  });
  return { asOf: snapshot.asOf, stationId: scope.stationId, day: scope.day,
    cases: cases.sort((a, b) => Date.parse(a.dueAt) - Date.parse(b.dueAt)) };
}
