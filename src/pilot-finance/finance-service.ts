import { BadRequestException, ConflictException, ForbiddenException, ServiceUnavailableException } from '@nestjs/common';
import { createHash } from 'node:crypto';
import { isUuid, isVersion } from '../legal-entities/seller-profile';
import { allowed, FinanceAction, financeQueue, FinanceScope, FinanceSnapshot, requireFinance } from './finance-queue';

type RefundCommand =
  | { operationId: 'requestGameSaleRefund'; orderId: string; body: {
      expectedVersion: number; amountMinor: number; currency: 'RUB';
      reason: 'cancellation' | 'overpayment' | 'service_adjustment'
    } }
  | { operationId: 'decideGameSaleRefund'; refundId: string; body: {
      expectedVersion: number; decision: 'approve' | 'reject'
    } }
  | { operationId: 'recordGameSaleRefundEvidence' | 'verifyGameSaleRefund'; refundId: string; body: {
      expectedVersion: number; evidenceId: string
    } };

interface Target {
  tenantId: string;
  stationId: string;
  day: string;
  actorId: string;
}

export interface FinanceDispatch extends Target {
  idempotencyKey: string;
  correlationId: string;
  fingerprint: string;
  command: RefundCommand;
}

// C06 must bind all reads, original command receipts and writes to the authenticated subject.
// LK2 owns atomic version/amount checks, evidence validation, separation and idempotent audit.
export interface FinancePort {
  load(target: Target): Promise<FinanceSnapshot>;
  lookup(target: Target, key: string): Promise<{ fingerprint: string } | null>;
  submit(dispatch: FinanceDispatch): Promise<void>;
}

const invalid = () => new BadRequestException('SALE_FINANCE_COMMAND_INVALID');
const unavailable = () => new ServiceUnavailableException('SALE_FINANCE_RECONCILE');
const forbidden = () => new ForbiddenException('SALE_FINANCE_FORBIDDEN');
const stale = () => new ConflictException('SALE_VERSION_CONFLICT');
const keyPattern = /^[A-Za-z0-9][A-Za-z0-9._:-]{7,127}$/;

function parse(raw: unknown) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw invalid();
  const body = raw as Record<string, unknown>;
  const { action, differenceId, orderId, expectedVersion, refundId, evidenceId, reason, amountMinor } = body;
  const fields = ['action', 'differenceId', 'orderId', 'expectedVersion'];
  if (!isUuid(differenceId) || !isUuid(orderId) || !isVersion(expectedVersion)) throw invalid();
  let command: RefundCommand;
  if (action === 'request') {
    fields.push('reason', 'amountMinor');
    if (!isVersion(amountMinor) || amountMinor > 10_000_000 ||
        (reason !== 'cancellation' && reason !== 'overpayment' && reason !== 'service_adjustment')) throw invalid();
    command = { operationId: 'requestGameSaleRefund', orderId,
      body: { expectedVersion, amountMinor, currency: 'RUB', reason } };
  } else {
    fields.push('refundId');
    if (!isUuid(refundId)) throw invalid();
    if (action === 'approve' || action === 'reject') {
      command = { operationId: 'decideGameSaleRefund', refundId, body: { expectedVersion, decision: action } };
    } else {
      fields.push('evidenceId');
      if ((action !== 'record' && action !== 'verify') || !isUuid(evidenceId)) throw invalid();
      command = { operationId: action === 'record' ? 'recordGameSaleRefundEvidence' : 'verifyGameSaleRefund',
        refundId, body: { expectedVersion, evidenceId } };
    }
  }
  if (Object.keys(body).length !== fields.length || !fields.every(k => Object.prototype.hasOwnProperty.call(body, k))) {
    throw invalid();
  }
  return { action: action as FinanceAction, orderId, differenceId, command };
}

function target(scope: FinanceScope): Target {
  requireFinance(scope);
  return { tenantId: scope.tenantId, stationId: scope.stationId, day: scope.day, actorId: scope.user.id };
}

export class PilotFinanceService {
  constructor(private readonly port: FinancePort) {}

  private async snapshot(scope: FinanceScope) {
    const source = target(scope);
    try {
      return await this.port.load(source);
    } catch {
      throw unavailable();
    }
  }

  async list(scope: FinanceScope) {
    return financeQueue(scope, await this.snapshot(scope));
  }

  async submit(scope: FinanceScope, raw: unknown, idempotencyKey: string, correlationId: string) {
    const subject = target(scope);
    if (typeof idempotencyKey !== 'string' || !keyPattern.test(idempotencyKey) ||
        typeof correlationId !== 'string' || !keyPattern.test(correlationId)) throw invalid();
    const { differenceId, orderId, action, command } = parse(raw);
    if (!allowed(scope, action)) throw forbidden();

    // A prior success may already have changed the version. Never submit again on replay.
    const fingerprint = createHash('sha256')
      .update(JSON.stringify([subject, differenceId, orderId, command])).digest('hex');
    let prior;
    try {
      prior = await this.port.lookup(subject, idempotencyKey);
    } catch {
      throw unavailable();
    }
    if (prior) {
      if (prior.fingerprint !== fingerprint) throw new ConflictException('IDEMPOTENCY_KEY_REUSED');
      return { replayed: true };
    }

    const snapshot = await this.snapshot(scope);
    const row = financeQueue(scope, snapshot).cases.find(c => c.differenceId === differenceId && c.orderId === orderId);
    if (!row) throw stale();
    if (command.operationId === 'requestGameSaleRefund') {
      if (command.body.expectedVersion !== row.orderVersion) throw stale();
      if (command.body.amountMinor > row.requestLimitMinor) throw new ConflictException('SALE_REFUND_LIMIT');
    } else {
      const refund = row.refunds.find(r => r.refundId === command.refundId);
      if (!refund || refund.version !== command.body.expectedVersion) throw stale();
      if (!refund.actions.includes(action)) throw new ConflictException('SALE_SEPARATION_REQUIRED');
      if (command.operationId === 'verifyGameSaleRefund') {
        const recorded = snapshot.historyByRefund.get(command.refundId)?.find(e => e.action === 'recorded');
        if (!recorded || recorded.evidenceId === command.body.evidenceId) {
          throw new ConflictException('SALE_SEPARATION_REQUIRED');
        }
      }
    }
    try {
      await this.port.submit({ ...subject, command, idempotencyKey, correlationId, fingerprint });
    } catch {
      // An ambiguous result must be read back with its original key. Never expose provider details.
      throw unavailable();
    }
    return { replayed: false };
  }
}
