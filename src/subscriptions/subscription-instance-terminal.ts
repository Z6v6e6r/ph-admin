import { createHash } from 'node:crypto';
import {
  computeSubscriptionUsageLedgerEventHash,
  SubscriptionRuntimeContractError,
  validateStoredSubscriptionInstance,
  validateStoredSubscriptionOutboxEvent,
  validateStoredSubscriptionRuntimeOperation,
  validateStoredSubscriptionUsageLedgerEvent
} from './subscription-runtime-contracts';
import {
  StoredSubscriptionInstance,
  StoredSubscriptionOutboxEvent,
  StoredSubscriptionRuntimeOperation,
  StoredSubscriptionUsageLedgerEvent,
  SubscriptionInstanceState,
  SubscriptionInstanceSettlementEvidence
} from './subscriptions.types';

const ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{2,199}$/;
const SETTLEMENT_EVIDENCE_PATTERN = /^provider_settlement_evidence:sha256:[a-f0-9]{64}$/;
const TERMINATION_EVIDENCE_PATTERN = /^provider_termination_evidence:sha256:[a-f0-9]{64}$/;
const INSTANT_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const MAX_IDEMPOTENCY_KEY = 200;

export type SubscriptionInstanceTerminalReason = 'PROVIDER_REFUND' | 'PROVIDER_REVOCATION';
export type SubscriptionInstanceTerminalTargetState =
  | 'REFUNDED_PRE_ACTIVATION'
  | 'REFUNDED'
  | 'CANCELLED_PRE_ACTIVATION'
  | 'REVOKED';

const TERMINAL_INSTANCE_STATES: ReadonlySet<SubscriptionInstanceState> = new Set([
  'CANCELLED_PRE_ACTIVATION', 'REFUNDED_PRE_ACTIVATION',
  'EXPIRED', 'CANCELLED', 'REFUNDED', 'REVOKED'
]);
const TERMINALIZABLE_INSTANCE_STATES: ReadonlySet<SubscriptionInstanceState> = new Set([
  'PENDING_ACTIVATION', 'ACTIVE', 'FROZEN'
]);
const TERMINAL_TARGET_STATES: ReadonlySet<SubscriptionInstanceState> = new Set([
  'REFUNDED_PRE_ACTIVATION', 'REFUNDED', 'CANCELLED_PRE_ACTIVATION', 'REVOKED'
]);

export interface SubscriptionInstanceTerminalCommand {
  schemaVersion: 1;
  tenantId: string;
  subscriptionInstanceId: string;
  expectedRevision: number;
  expectedState: SubscriptionInstanceState;
  reason: SubscriptionInstanceTerminalReason;
  provider: 'VIVA';
  providerProductId: string;
  providerClientId: string;
  clientSubscriptionId: string;
  providerTerminationId: string | null;
  settlement: SubscriptionInstanceSettlementEvidence | null;
  evidenceRef: string;
  idempotencyKey: string;
  correlationId: string;
  actorId: string;
}

export interface SubscriptionInstanceTerminalPlan {
  schemaVersion: 1;
  status: 'READY' | 'EXACT_REPLAY';
  command: SubscriptionInstanceTerminalCommand;
  targetState: SubscriptionInstanceTerminalTargetState;
  instance: StoredSubscriptionInstance;
  nextInstance: StoredSubscriptionInstance | null;
  operation: StoredSubscriptionRuntimeOperation;
  ledger: StoredSubscriptionUsageLedgerEvent | null;
  outbox: StoredSubscriptionOutboxEvent | null;
  planSha256: `sha256:${string}`;
}

function fail(code: string): never {
  throw new SubscriptionRuntimeContractError(code);
}

function stableValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stableValue);
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(Object.keys(value as Record<string, unknown>).sort()
    .map((key) => [key, stableValue((value as Record<string, unknown>)[key])]));
}

function sha256(value: unknown): `sha256:${string}` {
  return `sha256:${createHash('sha256').update(JSON.stringify(stableValue(value))).digest('hex')}`;
}

function exactObject(value: unknown, keys: readonly string[], code: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) fail(code);
  const object = value as Record<string, unknown>;
  const actual = Object.keys(object).sort();
  const expected = [...keys].sort();
  if (JSON.stringify(actual) !== JSON.stringify(expected)) fail(code);
  return object;
}

function requiredId(value: unknown, code: string): string {
  if (typeof value !== 'string' || !ID_PATTERN.test(value)) fail(code);
  return value;
}

function requiredCanonicalInstant(value: unknown, code: string): string {
  if (typeof value !== 'string' || !INSTANT_PATTERN.test(value)
    || !Number.isFinite(Date.parse(value))) fail(code);
  return value;
}

function nonNegativeInteger(value: unknown, code: string): number {
  if (!Number.isSafeInteger(value) || Number(value) < 0) fail(code);
  return value as number;
}

export function parseSubscriptionInstanceTerminalCommand(input: unknown): SubscriptionInstanceTerminalCommand {
  const code = 'SUBSCRIPTIONS_INSTANCE_TERMINAL_COMMAND_INVALID';
  const raw = exactObject(input, [
    'schemaVersion', 'tenantId', 'subscriptionInstanceId', 'expectedRevision', 'expectedState',
    'reason', 'provider', 'providerProductId', 'providerClientId', 'clientSubscriptionId',
    'providerTerminationId', 'settlement', 'evidenceRef', 'idempotencyKey', 'correlationId',
    'actorId'
  ], code);
  if (raw.schemaVersion !== 1 || raw.provider !== 'VIVA') fail(code);
  const reason = raw.reason;
  if (reason !== 'PROVIDER_REFUND' && reason !== 'PROVIDER_REVOCATION') fail(code);
  const expectedState = raw.expectedState as SubscriptionInstanceState;
  if (!TERMINALIZABLE_INSTANCE_STATES.has(expectedState)) fail(code);
  if (!Number.isSafeInteger(raw.expectedRevision) || Number(raw.expectedRevision) < 1) fail(code);
  const idempotencyKey = typeof raw.idempotencyKey === 'string' ? raw.idempotencyKey : '';
  if (idempotencyKey !== idempotencyKey.trim() || /\s/.test(idempotencyKey)
    || idempotencyKey.length < 8 || idempotencyKey.length > MAX_IDEMPOTENCY_KEY) fail(code);
  const settlement = raw.settlement === null ? null : parseSettlement(raw.settlement, code);
  const providerTerminationId = raw.providerTerminationId === null
    ? null : requiredId(raw.providerTerminationId, code);
  const evidenceRef = typeof raw.evidenceRef === 'string' ? raw.evidenceRef : '';
  if (reason === 'PROVIDER_REFUND') {
    if (!settlement || providerTerminationId !== null || !SETTLEMENT_EVIDENCE_PATTERN.test(evidenceRef)) fail(code);
  } else if (settlement !== null || providerTerminationId === null
    || !TERMINATION_EVIDENCE_PATTERN.test(evidenceRef)) {
    fail(code);
  }
  return {
    schemaVersion: 1,
    tenantId: requiredId(raw.tenantId, code),
    subscriptionInstanceId: requiredId(raw.subscriptionInstanceId, code),
    expectedRevision: raw.expectedRevision as number,
    expectedState,
    reason,
    provider: 'VIVA',
    providerProductId: requiredId(raw.providerProductId, code),
    providerClientId: requiredId(raw.providerClientId, code),
    clientSubscriptionId: requiredId(raw.clientSubscriptionId, code),
    providerTerminationId,
    settlement,
    evidenceRef,
    idempotencyKey,
    correlationId: requiredId(raw.correlationId, code),
    actorId: requiredId(raw.actorId, code)
  };
}

function parseSettlement(value: unknown, code: string): SubscriptionInstanceSettlementEvidence {
  const raw = exactObject(value, [
    'providerTransactionId', 'providerRefundId', 'amountMinor', 'currency', 'settledAt', 'kind'
  ], code);
  if (raw.currency !== 'RUB' || raw.kind !== 'FULL') fail(code);
  return {
    providerTransactionId: requiredId(raw.providerTransactionId, code),
    providerRefundId: requiredId(raw.providerRefundId, code),
    amountMinor: nonNegativeInteger(raw.amountMinor, code),
    currency: 'RUB',
    settledAt: requiredCanonicalInstant(raw.settledAt, code),
    kind: 'FULL'
  };
}

export function subscriptionInstanceTerminalTargetState(
  reason: SubscriptionInstanceTerminalReason,
  sourceState: SubscriptionInstanceState
): SubscriptionInstanceTerminalTargetState {
  if (!TERMINALIZABLE_INSTANCE_STATES.has(sourceState)) {
    fail('SUBSCRIPTIONS_INSTANCE_TERMINAL_STATE_NOT_TERMINALIZABLE');
  }
  if (reason === 'PROVIDER_REFUND') {
    return sourceState === 'PENDING_ACTIVATION' ? 'REFUNDED_PRE_ACTIVATION' : 'REFUNDED';
  }
  return sourceState === 'PENDING_ACTIVATION' ? 'CANCELLED_PRE_ACTIVATION' : 'REVOKED';
}

export function subscriptionInstanceTerminalOperationId(
  tenantId: string,
  subscriptionInstanceId: string,
  idempotencyKey: string
): string {
  const keyHash = createHash('sha256').update(idempotencyKey).digest('hex');
  return `instance_terminal:${createHash('sha256')
    .update([tenantId, subscriptionInstanceId, keyHash].join('\0'))
    .digest('hex')
    .slice(0, 56)}`;
}

export function subscriptionInstanceTerminalRequestHash(
  command: SubscriptionInstanceTerminalCommand,
  targetState: SubscriptionInstanceTerminalTargetState
): string {
  return sha256({
    schemaVersion: 1,
    tenantId: command.tenantId,
    subscriptionInstanceId: command.subscriptionInstanceId,
    expectedRevision: command.expectedRevision,
    expectedState: command.expectedState,
    reason: command.reason,
    provider: command.provider,
    providerProductId: command.providerProductId,
    providerClientId: command.providerClientId,
    clientSubscriptionId: command.clientSubscriptionId,
    providerTerminationId: command.providerTerminationId,
    settlement: command.settlement,
    evidenceRef: command.evidenceRef,
    targetState,
    actorId: command.actorId
  }).slice('sha256:'.length);
}

function assertInstanceEntityIdentity(
  instance: StoredSubscriptionInstance,
  command: SubscriptionInstanceTerminalCommand
): void {
  if (instance.tenantId !== command.tenantId
    || instance.subscriptionInstanceId !== command.subscriptionInstanceId
    || instance.provider !== command.provider
    || instance.providerProductId !== command.providerProductId
    || instance.providerClientId !== command.providerClientId
    || instance.clientSubscriptionId !== command.clientSubscriptionId) {
    fail('SUBSCRIPTIONS_INSTANCE_TERMINAL_IDENTITY_MISMATCH');
  }
}

function assertInstanceExpectation(
  instance: StoredSubscriptionInstance,
  command: SubscriptionInstanceTerminalCommand
): void {
  if (instance.state !== command.expectedState) {
    fail('SUBSCRIPTIONS_INSTANCE_TERMINAL_EXPECTATION_MISMATCH');
  }
  if (instance.revision !== command.expectedRevision) {
    fail('SUBSCRIPTIONS_INSTANCE_TERMINAL_REVISION_CONFLICT');
  }
}

function assertSettlement(
  instance: StoredSubscriptionInstance,
  command: SubscriptionInstanceTerminalCommand,
  now: Date
): void {
  if (command.reason === 'PROVIDER_REVOCATION') return;
  const settlement = command.settlement!;
  if (settlement.amountMinor !== instance.purchasePrice.amountMinor) {
    fail('SUBSCRIPTIONS_INSTANCE_TERMINAL_SETTLEMENT_NOT_FULL');
  }
  if (settlement.settledAt < instance.purchasedAt) {
    fail('SUBSCRIPTIONS_INSTANCE_TERMINAL_SETTLEMENT_BEFORE_PURCHASE');
  }
  if (Date.parse(settlement.settledAt) > now.getTime()) {
    fail('SUBSCRIPTIONS_INSTANCE_TERMINAL_SETTLEMENT_IN_FUTURE');
  }
}

function terminalInstance(
  instance: StoredSubscriptionInstance,
  targetState: SubscriptionInstanceTerminalTargetState,
  command: SubscriptionInstanceTerminalCommand,
  recordedAt: string
): StoredSubscriptionInstance {
  if (instance.state === 'PENDING_ACTIVATION') {
    if (instance.activeFrom !== null || instance.activeTo !== null) {
      fail('SUBSCRIPTIONS_INSTANCE_TERMINAL_PRE_ACTIVATION_RANGE_INVALID');
    }
  } else if (!instance.activeFrom || !instance.activeTo) {
    fail('SUBSCRIPTIONS_INSTANCE_TERMINAL_ACTIVE_RANGE_REQUIRED');
  }
  const next: StoredSubscriptionInstance = {
    ...instance,
    state: targetState,
    frozenUntil: null,
    reconciliation: { state: 'CURRENT', asOf: recordedAt, evidenceRef: command.evidenceRef },
    revision: instance.revision + 1,
    updatedAt: recordedAt
  };
  validateStoredSubscriptionInstance(next);
  return next;
}

function operationFor(
  instance: StoredSubscriptionInstance,
  command: SubscriptionInstanceTerminalCommand,
  targetState: SubscriptionInstanceTerminalTargetState,
  requestHash: string,
  recordedAt: string
): StoredSubscriptionRuntimeOperation {
  const keyHash = createHash('sha256').update(command.idempotencyKey).digest('hex');
  const refund = command.reason === 'PROVIDER_REFUND';
  const operation: StoredSubscriptionRuntimeOperation = {
    schemaVersion: 1,
    operationId: subscriptionInstanceTerminalOperationId(
      instance.tenantId,
      instance.subscriptionInstanceId,
      command.idempotencyKey
    ),
    revision: 1,
    tenantId: instance.tenantId,
    subscriptionInstanceId: instance.subscriptionInstanceId,
    kind: refund ? 'REFUND' : 'ADMIN_ADJUSTMENT',
    state: 'CONFIRMED',
    actor: { type: 'ADMIN', actorId: command.actorId },
    idempotency: { keyHash, requestHash },
    correlationId: command.correlationId,
    decision: refund ? {
      decisionKind: 'PURCHASE',
      policyVersion: instance.policyVersion,
      policyDigest: instance.policyDigest,
      mappingId: instance.mappingId,
      providerProductId: instance.providerProductId,
      releaseProgramId: instance.releaseProgramId,
      releasePhaseId: instance.releasePhaseId,
      stationId: instance.homeStationId,
      quantity: 1,
      price: instance.purchasePrice
    } : null,
    providerCorrelationId: refund
      ? command.settlement!.providerTransactionId
      : command.providerTerminationId,
    providerEvidenceRefs: refund
      ? [command.evidenceRef, `viva:refund:${command.settlement!.providerRefundId}`]
      : [command.evidenceRef, `viva:termination:${command.providerTerminationId}`],
    settlement: command.settlement,
    attempts: 1,
    nextAttemptAt: null,
    compensationState: refund ? 'APPLIED' : 'NONE',
    lastReconciledAt: recordedAt,
    lastReconciliationResult: command.reason,
    createdAt: recordedAt,
    updatedAt: recordedAt,
    terminalAt: recordedAt
  };
  validateStoredSubscriptionRuntimeOperation(operation);
  return operation;
}

function ledgerFor(
  instance: StoredSubscriptionInstance,
  command: SubscriptionInstanceTerminalCommand,
  operation: StoredSubscriptionRuntimeOperation,
  recordedAt: string
): StoredSubscriptionUsageLedgerEvent {
  const refund = command.reason === 'PROVIDER_REFUND';
  const withoutHash: Omit<StoredSubscriptionUsageLedgerEvent, 'eventHash'> = {
    schemaVersion: 1,
    eventId: `event:instance-terminal:${createHash('sha256')
      .update(`${operation.operationId}\0${command.reason}`)
      .digest('hex')
      .slice(0, 56)}`,
    eventType: refund ? 'PURCHASE_REFUNDED' : 'INSTANCE_REVOKED',
    tenantId: instance.tenantId,
    subscriptionInstanceId: instance.subscriptionInstanceId,
    operationId: operation.operationId,
    correlationId: command.correlationId,
    policyVersion: instance.policyVersion,
    policyDigest: instance.policyDigest,
    stationId: instance.homeStationId,
    eventTypeId: null,
    productTypeId: instance.providerProductId,
    moneyDeltaMinor: refund ? -command.settlement!.amountMinor : 0,
    currency: 'RUB',
    usageDelta: 0,
    providerEvidenceRef: command.evidenceRef,
    actor: operation.actor,
    occurredAt: refund ? command.settlement!.settledAt : recordedAt,
    recordedAt
  };
  const ledger: StoredSubscriptionUsageLedgerEvent = {
    ...withoutHash,
    eventHash: computeSubscriptionUsageLedgerEventHash(withoutHash)
  };
  validateStoredSubscriptionUsageLedgerEvent(ledger);
  return ledger;
}

function outboxFor(
  ledger: StoredSubscriptionUsageLedgerEvent,
  subscriptionInstanceId: string,
  recordedAt: string
): StoredSubscriptionOutboxEvent {
  const outbox: StoredSubscriptionOutboxEvent = {
    schemaVersion: 1,
    outboxEventId: `outbox:${ledger.eventId}`,
    ledgerEventId: ledger.eventId,
    subscriptionInstanceId,
    topic: 'SUBSCRIPTION_LEDGER_EVENT',
    status: 'PENDING',
    attempts: 0,
    nextAttemptAt: recordedAt,
    deliveredAt: null,
    lastErrorCode: null,
    createdAt: recordedAt,
    updatedAt: recordedAt
  };
  validateStoredSubscriptionOutboxEvent(outbox);
  return outbox;
}

export function buildSubscriptionInstanceTerminalPlan(input: {
  instance: StoredSubscriptionInstance;
  command: unknown;
  now: Date;
  existingOperation?: StoredSubscriptionRuntimeOperation | null;
}): SubscriptionInstanceTerminalPlan {
  const instance = input.instance;
  validateStoredSubscriptionInstance(instance);
  const command = parseSubscriptionInstanceTerminalCommand(input.command);
  assertInstanceEntityIdentity(instance, command);
  const terminalTarget = TERMINAL_TARGET_STATES.has(instance.state)
    ? instance.state as SubscriptionInstanceTerminalTargetState
    : null;
  if (TERMINAL_INSTANCE_STATES.has(instance.state) && !terminalTarget) {
    fail('SUBSCRIPTIONS_INSTANCE_TERMINAL_CONFLICT');
  }
  const targetState = terminalTarget
    ?? subscriptionInstanceTerminalTargetState(command.reason, instance.state);
  const requestHash = subscriptionInstanceTerminalRequestHash(command, targetState);
  const operationId = subscriptionInstanceTerminalOperationId(
    command.tenantId,
    command.subscriptionInstanceId,
    command.idempotencyKey
  );
  if (input.existingOperation) {
    const operation = input.existingOperation;
    validateStoredSubscriptionRuntimeOperation(operation);
    if (operation.operationId !== operationId
      || operation.tenantId !== command.tenantId
      || operation.subscriptionInstanceId !== command.subscriptionInstanceId
      || operation.idempotency.requestHash !== requestHash
      || operation.actor.type !== 'ADMIN'
      || operation.actor.actorId !== command.actorId) {
      fail('SUBSCRIPTIONS_INSTANCE_TERMINAL_IDEMPOTENCY_CONFLICT');
    }
    if (instance.state !== targetState) {
      fail('SUBSCRIPTIONS_INSTANCE_TERMINAL_REPLAY_STATE_CONFLICT');
    }
    return {
      schemaVersion: 1,
      status: 'EXACT_REPLAY',
      command,
      targetState,
      instance,
      nextInstance: null,
      operation,
      ledger: null,
      outbox: null,
      planSha256: sha256({
        status: 'EXACT_REPLAY',
        targetState,
        operationId
      })
    };
  }
  if (terminalTarget) {
    fail('SUBSCRIPTIONS_INSTANCE_TERMINAL_ALREADY_TERMINAL');
  }
  assertInstanceExpectation(instance, command);
  if (!TERMINALIZABLE_INSTANCE_STATES.has(instance.state)) {
    fail('SUBSCRIPTIONS_INSTANCE_TERMINAL_STATE_NOT_TERMINALIZABLE');
  }
  assertSettlement(instance, command, input.now);
  const recordedAt = input.now.toISOString();
  const nextInstance = terminalInstance(instance, targetState, command, recordedAt);
  const operation = operationFor(instance, command, targetState, requestHash, recordedAt);
  const ledger = ledgerFor(instance, command, operation, recordedAt);
  const outbox = outboxFor(ledger, instance.subscriptionInstanceId, recordedAt);
  return {
    schemaVersion: 1,
    status: 'READY',
    command,
    targetState,
    instance,
    nextInstance,
    operation,
    ledger,
    outbox,
    planSha256: sha256({
      instance: nextInstance,
      operation,
      ledger: { ...ledger, eventHash: ledger.eventHash }
    })
  };
}
