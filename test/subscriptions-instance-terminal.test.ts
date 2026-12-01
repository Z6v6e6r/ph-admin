import * as assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { MongoClient } from 'mongodb';
import {
  buildSubscriptionInstanceTerminalPlan,
  parseSubscriptionInstanceTerminalCommand,
  subscriptionInstanceTerminalOperationId,
  SubscriptionInstanceTerminalPlan
} from '../src/subscriptions/subscription-instance-terminal';
import {
  assertSubscriptionInstanceTerminalBoundary
} from '../src/subscriptions/subscription-instance-terminal.service';
import {
  computeSubscriptionUsageLedgerEventHash,
  SubscriptionRuntimeContractError
} from '../src/subscriptions/subscription-runtime-contracts';
import { SubscriptionsRepository } from '../src/subscriptions/subscriptions.repository';
import {
  StoredSubscriptionInstance,
  StoredSubscriptionOutboxEvent,
  StoredSubscriptionRuntimeOperation,
  StoredSubscriptionUsageLedgerEvent
} from '../src/subscriptions/subscriptions.types';

const NOW = '2026-12-01T12:00:00.000Z';
const TENANT = 'tenant:residency';
const INSTANCE_ID = 'subscription_instance:ecp1-terminal';
const PRODUCT_ID = '4037a3a3-e551-4f9a-a9db-1410e46b8635';
const PROVIDER_CLIENT_ID = 'provider-client:ecp1';
const CLIENT_SUBSCRIPTION_ID = 'client-subscription:ecp1';
const DIGEST = `sha256:${'a'.repeat(64)}`;
const SETTLEMENT_EVIDENCE = `provider_settlement_evidence:sha256:${'c'.repeat(64)}`;
const TERMINATION_EVIDENCE = `provider_termination_evidence:sha256:${'d'.repeat(64)}`;

const instance = (overrides: Partial<StoredSubscriptionInstance> = {}): StoredSubscriptionInstance => ({
  schemaVersion: 1,
  subscriptionInstanceId: INSTANCE_ID,
  tenantId: TENANT,
  subscriptionTypeId: 'subscription_type:residency',
  policyVersion: 3,
  policyDigest: DIGEST,
  mappingId: 'mapping:residency',
  provider: 'VIVA',
  providerProductId: PRODUCT_ID,
  providerClientId: PROVIDER_CLIENT_ID,
  clientSubscriptionId: CLIENT_SUBSCRIPTION_ID,
  clientRefHash: 'b'.repeat(64),
  homeStationId: 'station:ecp1',
  releaseProgramId: 'release:ecp1',
  releasePhaseId: 'phase:ecp1',
  purchasePrice: { amountMinor: 79000, currency: 'RUB' },
  state: 'ACTIVE',
  purchasedAt: '2026-11-10T10:00:00.000Z',
  activeFrom: '2026-11-10T10:00:00.000Z',
  activeTo: '2026-12-10T09:59:59.999Z',
  frozenUntil: null,
  renewalPredecessorId: null,
  renewalSuccessorId: null,
  evidence: {
    paymentEvidenceRef: `provider_payment_evidence:sha256:${'e'.repeat(64)}`,
    providerInstanceEvidenceRef: `provider_instance_evidence:sha256:${'f'.repeat(64)}`,
    lastReadBackEvidenceRef: `provider_readback_evidence:sha256:${'1'.repeat(64)}`
  },
  reconciliation: {
    state: 'CURRENT',
    asOf: '2026-11-20T10:00:00.000Z',
    evidenceRef: `provider_readback_evidence:sha256:${'1'.repeat(64)}`
  },
  revision: 3,
  createdAt: '2026-11-10T10:00:00.000Z',
  updatedAt: '2026-11-20T10:00:00.000Z',
  ...overrides
});

const command = (overrides: Record<string, unknown> = {}) => ({
  schemaVersion: 1,
  tenantId: TENANT,
  subscriptionInstanceId: INSTANCE_ID,
  expectedRevision: 3,
  expectedState: 'ACTIVE',
  reason: 'PROVIDER_REFUND',
  provider: 'VIVA',
  providerProductId: PRODUCT_ID,
  providerClientId: PROVIDER_CLIENT_ID,
  clientSubscriptionId: CLIENT_SUBSCRIPTION_ID,
  providerTerminationId: null,
  settlement: {
    providerTransactionId: 'viva-transaction:ecp1',
    providerRefundId: 'viva-refund:ecp1',
    amountMinor: 79000,
    currency: 'RUB',
    settledAt: '2026-11-25T12:00:00.000Z',
    kind: 'FULL'
  },
  evidenceRef: SETTLEMENT_EVIDENCE,
  idempotencyKey: 'ecp1-terminal-refund-20261125',
  correlationId: 'corr:ecp1-terminal-refund',
  actorId: 'admin:cup-lifecycle',
  ...overrides
});

const plan = (
  source: StoredSubscriptionInstance = instance(),
  input: unknown = command(),
  existingOperation: StoredSubscriptionRuntimeOperation | null = null
): SubscriptionInstanceTerminalPlan => buildSubscriptionInstanceTerminalPlan({
  instance: source,
  command: input,
  now: new Date(NOW),
  existingOperation
});

const errorCode = async (promise: Promise<unknown>): Promise<string> => {
  try {
    await promise;
  } catch (error) {
    if (error instanceof SubscriptionRuntimeContractError) return error.code;
    throw error;
  }
  throw new Error('EXPECTED_REJECTION');
};

async function main(): Promise<void> {
  process.env.SUBSCRIPTIONS_RUNTIME_CONTRACTS_ENABLED = '1';

  const refund = plan();
  assert.equal(refund.status, 'READY');
  assert.equal(refund.targetState, 'REFUNDED');
  assert.equal(refund.nextInstance!.state, 'REFUNDED');
  assert.equal(refund.nextInstance!.revision, 4);
  assert.equal(refund.nextInstance!.activeFrom, '2026-11-10T10:00:00.000Z');
  assert.equal(refund.nextInstance!.activeTo, '2026-12-10T09:59:59.999Z');
  assert.equal(refund.nextInstance!.frozenUntil, null);
  assert.equal(refund.operation.kind, 'REFUND');
  assert.equal(refund.operation.state, 'CONFIRMED');
  assert.equal(refund.operation.settlement!.providerRefundId, 'viva-refund:ecp1');
  assert.equal(refund.operation.providerCorrelationId, 'viva-transaction:ecp1');
  assert.equal(refund.ledger!.eventType, 'PURCHASE_REFUNDED');
  assert.equal(refund.ledger!.moneyDeltaMinor, -79000);
  assert.equal(refund.ledger!.eventHash, computeSubscriptionUsageLedgerEventHash(refund.ledger!));
  assert.equal(refund.outbox!.status, 'PENDING');
  console.log('instance terminal: active refund plan OK');

  const pending = instance({
    state: 'PENDING_ACTIVATION',
    activeFrom: null,
    activeTo: null,
    revision: 1
  });
  const pendingPlan = plan(pending, command({ expectedRevision: 1, expectedState: 'PENDING_ACTIVATION' }));
  assert.equal(pendingPlan.targetState, 'REFUNDED_PRE_ACTIVATION');
  assert.equal(pendingPlan.nextInstance!.state, 'REFUNDED_PRE_ACTIVATION');
  assert.equal(pendingPlan.nextInstance!.activeFrom, null);
  assert.equal(pendingPlan.nextInstance!.activeTo, null);
  console.log('instance terminal: pre-activation refund plan OK');

  const revoked = plan(instance({ state: 'FROZEN', frozenUntil: '2026-12-01T00:00:00.000Z' }), command({
    expectedState: 'FROZEN',
    reason: 'PROVIDER_REVOCATION',
    settlement: null,
    providerTerminationId: 'viva-termination:ecp1',
    evidenceRef: TERMINATION_EVIDENCE,
    idempotencyKey: 'ecp1-terminal-revocation-20261125'
  }));
  assert.equal(revoked.targetState, 'REVOKED');
  assert.equal(revoked.nextInstance!.state, 'REVOKED');
  assert.equal(revoked.nextInstance!.frozenUntil, null);
  assert.equal(revoked.operation.kind, 'ADMIN_ADJUSTMENT');
  assert.equal(revoked.operation.settlement, null);
  assert.equal(revoked.ledger!.eventType, 'INSTANCE_REVOKED');
  assert.equal(revoked.ledger!.moneyDeltaMinor, 0);
  console.log('instance terminal: frozen revocation plan OK');

  const replay = plan(refund.nextInstance!, command(), refund.operation);
  assert.equal(replay.status, 'EXACT_REPLAY');
  assert.equal(replay.nextInstance, null);
  assert.equal(replay.operation.operationId, refund.operation.operationId);
  assert.equal(replay.planSha256.length, 71);
  console.log('instance terminal: exact replay plan OK');

  assert.equal(
    await errorCode(Promise.resolve().then(() => plan(refund.nextInstance!))),
    'SUBSCRIPTIONS_INSTANCE_TERMINAL_ALREADY_TERMINAL'
  );
  assert.equal(
    await errorCode(Promise.resolve().then(() => plan(instance(), command({ expectedRevision: 4 })))),
    'SUBSCRIPTIONS_INSTANCE_TERMINAL_REVISION_CONFLICT'
  );
  assert.equal(
    await errorCode(Promise.resolve().then(() => plan(instance(), command({
      settlement: { ...command().settlement, amountMinor: 1 }
    })))),
    'SUBSCRIPTIONS_INSTANCE_TERMINAL_SETTLEMENT_NOT_FULL'
  );
  assert.equal(
    await errorCode(Promise.resolve().then(() => plan(instance(), command({ tenantId: 'tenant:foreign' })))),
    'SUBSCRIPTIONS_INSTANCE_TERMINAL_IDENTITY_MISMATCH'
  );
  assert.equal(
    await errorCode(Promise.resolve().then(() => plan(instance(), command({ providerProductId: 'foreign-product' })))),
    'SUBSCRIPTIONS_INSTANCE_TERMINAL_IDENTITY_MISMATCH'
  );
  assert.equal(
    await errorCode(Promise.resolve().then(() => plan(instance({ state: 'EXPIRED' }), command({ expectedState: 'EXPIRED' })))),
    'SUBSCRIPTIONS_INSTANCE_TERMINAL_COMMAND_INVALID'
  );
  assert.equal(
    await errorCode(Promise.resolve().then(() => plan(instance(), command({
      settlement: { ...command().settlement, settledAt: '2026-12-02T12:00:00.000Z' }
    })))),
    'SUBSCRIPTIONS_INSTANCE_TERMINAL_SETTLEMENT_IN_FUTURE'
  );
  assert.equal(
    await errorCode(Promise.resolve().then(() => plan(instance(), command({
      evidenceRef: 'provider_termination_evidence:sha256:' + 'd'.repeat(64)
    })))),
    'SUBSCRIPTIONS_INSTANCE_TERMINAL_COMMAND_INVALID'
  );
  console.log('instance terminal: negative controls OK');

  assert.equal(
    subscriptionInstanceTerminalOperationId(TENANT, INSTANCE_ID, 'ecp1-terminal-refund-20261125').length <= 200,
    true
  );
  const parsed = parseSubscriptionInstanceTerminalCommand(command());
  assert.equal(parsed.idempotencyKey, 'ecp1-terminal-refund-20261125');
  console.log('instance terminal: command parser OK');

  assert.throws(() => assertSubscriptionInstanceTerminalBoundary(parsed, false, {}),
    (error: unknown) => error instanceof SubscriptionRuntimeContractError
      && error.code === 'SUBSCRIPTIONS_RUNTIME_CONTRACTS_DISABLED');
  assert.throws(() => assertSubscriptionInstanceTerminalBoundary(parsed, true, {
    SUBSCRIPTIONS_RUNTIME_CONTRACTS_ENABLED: '1',
    SUBSCRIPTIONS_INSTANCE_TERMINAL_CONTRACTS_ENABLED: '1',
    SUBSCRIPTIONS_RUNTIME_TENANT_ID: TENANT,
    SUBSCRIPTIONS_INSTANCE_TERMINAL_ACTOR_ID: 'admin:cup-lifecycle',
    SUBSCRIPTIONS_INSTANCE_TERMINAL_EVIDENCE_REF: SETTLEMENT_EVIDENCE,
    SUBSCRIPTIONS_MONGODB_DB: 'cup_test',
    SUBSCRIPTIONS_INSTANCE_TERMINAL_EXPECTED_DB: 'cup_test',
    SUBSCRIPTIONS_MONGODB_URI: 'mongodb://127.0.0.1:27017',
    SUBSCRIPTIONS_INSTANCE_TERMINAL_TARGET_SHA256: 'sha256:' + 'a'.repeat(64),
    SUBSCRIPTIONS_AUTO_CREATE_INDEXES: 'false'
  }), (error: unknown) => error instanceof SubscriptionRuntimeContractError
    && error.code === 'SUBSCRIPTIONS_INSTANCE_TERMINAL_TARGET_ATTESTATION_MISMATCH');
  console.log('instance terminal: boundary attestation OK');

  await verifyRealMongo();
  console.log('subscriptions instance terminal tests: OK');
}

function activationOperation(input: {
  instance: StoredSubscriptionInstance;
  ledger: StoredSubscriptionUsageLedgerEvent;
  outbox: StoredSubscriptionOutboxEvent;
}): StoredSubscriptionRuntimeOperation {
  const evidenceRef = input.ledger.providerEvidenceRef!;
  return {
    schemaVersion: 1,
    operationId: 'activation:ecp1-terminal',
    revision: 1,
    tenantId: input.instance.tenantId,
    subscriptionInstanceId: input.instance.subscriptionInstanceId,
    kind: 'ACTIVATION',
    state: 'CONFIRMED',
    actor: { type: 'SYSTEM', actorId: 'system:ecp1-terminal-test' },
    idempotency: { keyHash: '2'.repeat(64), requestHash: '3'.repeat(64) },
    correlationId: 'corr:ecp1-terminal-activation',
    decision: null,
    providerCorrelationId: null,
    providerEvidenceRefs: [evidenceRef],
    attempts: 1,
    nextAttemptAt: null,
    compensationState: 'NONE',
    lastReconciledAt: NOW,
    lastReconciliationResult: 'TEST',
    createdAt: NOW,
    updatedAt: NOW,
    terminalAt: NOW
  };
}

async function verifyRealMongo(): Promise<void> {
  const uri = String(process.env.SUBSCRIPTIONS_INSTANCE_TERMINAL_MONGODB_TEST_URI
    ?? process.env.SUBSCRIPTIONS_INSTANCE_PROJECTOR_MONGODB_TEST_URI ?? '').trim();
  if (!uri) {
    console.log('subscriptions instance terminal MongoDB test: SKIP');
    return;
  }
  const parsedUri = new URL(uri);
  assert.equal(parsedUri.protocol, 'mongodb:');
  assert.equal(parsedUri.username, '');
  assert.equal(parsedUri.password, '');
  assert.equal(parsedUri.pathname, '/');
  assert.ok(['127.0.0.1', 'localhost', '[::1]'].includes(parsedUri.hostname));
  const dbName = `it_${randomUUID().replaceAll('-', '').slice(0, 12)}`;
  const client = new MongoClient(uri, { serverSelectionTimeoutMS: 10_000, directConnection: true });
  await client.connect();
  const db = client.db(dbName);
  const repositoryFor = (): SubscriptionsRepository => {
    const repository = new SubscriptionsRepository() as any;
    repository.client = client;
    repository.db = db;
    return repository as SubscriptionsRepository;
  };
  try {
    const source = instance();
    await db.collection('subscription_instances').insertOne(structuredClone(source));
    const repository = repositoryFor();
    let refundPlan = plan(source);
    const applied = await repository.applyRuntimeInstanceTerminalTransition({
      tenantId: TENANT,
      subscriptionInstanceId: INSTANCE_ID,
      expectedRevision: refundPlan.instance.revision,
      expectedState: refundPlan.instance.state,
      targetState: refundPlan.targetState,
      reconciliation: refundPlan.nextInstance!.reconciliation,
      operation: refundPlan.operation,
      ledger: refundPlan.ledger!,
      outbox: refundPlan.outbox!
    });
    assert.equal(applied.replayed, false);
    assert.equal(applied.instance.state, 'REFUNDED');
    assert.equal(applied.instance.revision, 4);
    assert.equal(await db.collection('subscription_operations').countDocuments({}), 1);
    assert.equal(await db.collection('subscription_usage_ledger').countDocuments({}), 1);
    assert.equal(await db.collection('subscription_outbox').countDocuments({}), 1);

    const replayPlan = plan(applied.instance, command(), refundPlan.operation);
    assert.equal(replayPlan.status, 'EXACT_REPLAY');
    const replay = await repository.applyRuntimeInstanceTerminalTransition({
      tenantId: TENANT,
      subscriptionInstanceId: INSTANCE_ID,
      expectedRevision: replayPlan.instance.revision,
      expectedState: replayPlan.instance.state,
      targetState: replayPlan.targetState,
      reconciliation: replayPlan.instance.reconciliation,
      operation: replayPlan.operation,
      ledger: refundPlan.ledger!,
      outbox: refundPlan.outbox!
    });
    assert.equal(replay.replayed, true);
    assert.equal(await db.collection('subscription_operations').countDocuments({}), 1);
    assert.equal(await db.collection('subscription_usage_ledger').countDocuments({}), 1);
    console.log('instance terminal MongoDB: apply + exact replay OK');

    const activationLedger: StoredSubscriptionUsageLedgerEvent = {
      schemaVersion: 1,
      eventId: 'event:activation:ecp1-terminal',
      eventHash: '5'.repeat(64),
      eventType: 'INSTANCE_ACTIVATED',
      tenantId: TENANT,
      subscriptionInstanceId: INSTANCE_ID,
      operationId: 'activation:ecp1-terminal',
      correlationId: 'corr:ecp1-terminal-activation',
      policyVersion: 3,
      policyDigest: DIGEST,
      stationId: 'station:ecp1',
      eventTypeId: null,
      productTypeId: null,
      moneyDeltaMinor: 0,
      currency: 'RUB',
      usageDelta: 0,
      providerEvidenceRef: source.evidence.providerInstanceEvidenceRef,
      actor: { type: 'SYSTEM', actorId: 'system:ecp1-terminal-test' },
      occurredAt: NOW,
      recordedAt: NOW
    };
    activationLedger.eventHash = computeSubscriptionUsageLedgerEventHash(activationLedger);
    const activationOutbox: StoredSubscriptionOutboxEvent = {
      schemaVersion: 1,
      outboxEventId: 'outbox:event:activation:ecp1-terminal',
      ledgerEventId: activationLedger.eventId,
      subscriptionInstanceId: INSTANCE_ID,
      topic: 'SUBSCRIPTION_LEDGER_EVENT',
      status: 'PENDING',
      attempts: 0,
      nextAttemptAt: NOW,
      deliveredAt: null,
      lastErrorCode: null,
      createdAt: NOW,
      updatedAt: NOW
    };
    const activation = activationOperation({ instance: applied.instance, ledger: activationLedger, outbox: activationOutbox });
    const activationError = await errorCode(repository.activateRuntimeInstance({
      tenantId: TENANT,
      subscriptionInstanceId: INSTANCE_ID,
      expectedRevision: applied.instance.revision,
      activeFrom: NOW,
      activeTo: '2027-01-01T00:00:00.000Z',
      updatedAt: NOW,
      providerEvidenceRef: source.evidence.providerInstanceEvidenceRef!,
      reconciliation: { state: 'CURRENT', asOf: NOW, evidenceRef: source.evidence.lastReadBackEvidenceRef },
      operation: activation,
      ledger: activationLedger,
      outbox: activationOutbox
    }));
    assert.equal(activationError, 'SUBSCRIPTION_ACTIVATION_CAS_CONFLICT');
    assert.equal(await db.collection('subscription_operations').countDocuments({}), 1);
    assert.equal(await db.collection('subscription_usage_ledger').countDocuments({}), 1);
    console.log('instance terminal MongoDB: no reactivation after terminal OK');

    const duplicate = () => plan(applied.instance, command({ idempotencyKey: 'ecp1-terminal-refund-duplicate' }));
    assert.equal(await errorCode(Promise.resolve().then(duplicate)), 'SUBSCRIPTIONS_INSTANCE_TERMINAL_ALREADY_TERMINAL');
    const restarted = repositoryFor();
    const restartedReplay = await restarted.applyRuntimeInstanceTerminalTransition({
      tenantId: TENANT,
      subscriptionInstanceId: INSTANCE_ID,
      expectedRevision: replayPlan.instance.revision,
      expectedState: replayPlan.instance.state,
      targetState: replayPlan.targetState,
      reconciliation: replayPlan.instance.reconciliation,
      operation: replayPlan.operation,
      ledger: refundPlan.ledger!,
      outbox: refundPlan.outbox!
    });
    assert.equal(restartedReplay.replayed, true);
    console.log('instance terminal MongoDB: duplicate key rejected and restart replay OK');

    const pendingSource = instance({
      subscriptionInstanceId: 'subscription_instance:ecp1-pending',
      state: 'PENDING_ACTIVATION',
      activeFrom: null,
      activeTo: null,
      revision: 1,
      createdAt: '2026-11-28T10:00:00.000Z',
      updatedAt: '2026-11-28T10:00:00.000Z',
      evidence: {
        paymentEvidenceRef: `provider_payment_evidence:sha256:${'2'.repeat(64)}`,
        providerInstanceEvidenceRef: `provider_instance_evidence:sha256:${'3'.repeat(64)}`,
        lastReadBackEvidenceRef: `provider_readback_evidence:sha256:${'4'.repeat(64)}`
      }
    });
    await db.collection('subscription_instances').insertOne(structuredClone(pendingSource));
    const pendingPlan = plan(pendingSource, command({
      subscriptionInstanceId: 'subscription_instance:ecp1-pending',
      expectedRevision: 1,
      expectedState: 'PENDING_ACTIVATION',
      idempotencyKey: 'ecp1-terminal-pending-refund-20261128'
    }));
    const pendingApplied = await repositoryFor().applyRuntimeInstanceTerminalTransition({
      tenantId: TENANT,
      subscriptionInstanceId: pendingPlan.instance.subscriptionInstanceId,
      expectedRevision: pendingPlan.instance.revision,
      expectedState: pendingPlan.instance.state,
      targetState: pendingPlan.targetState,
      reconciliation: pendingPlan.nextInstance!.reconciliation,
      operation: pendingPlan.operation,
      ledger: pendingPlan.ledger!,
      outbox: pendingPlan.outbox!
    });
    assert.equal(pendingApplied.instance.state, 'REFUNDED_PRE_ACTIVATION');
    assert.equal(pendingApplied.instance.activeFrom, null);
    const pendingActivationLedger: StoredSubscriptionUsageLedgerEvent = {
      ...activationLedger,
      eventId: 'event:activation:ecp1-pending',
      subscriptionInstanceId: 'subscription_instance:ecp1-pending',
      operationId: 'activation:ecp1-pending',
      providerEvidenceRef: pendingSource.evidence.providerInstanceEvidenceRef,
      eventHash: ''
    };
    pendingActivationLedger.eventHash = computeSubscriptionUsageLedgerEventHash(pendingActivationLedger);
    const pendingActivationOutbox: StoredSubscriptionOutboxEvent = {
      ...activationOutbox,
      outboxEventId: 'outbox:event:activation:ecp1-pending',
      ledgerEventId: pendingActivationLedger.eventId,
      subscriptionInstanceId: 'subscription_instance:ecp1-pending'
    };
    const pendingActivation = {
      ...activationOperation({ instance: pendingApplied.instance, ledger: pendingActivationLedger, outbox: pendingActivationOutbox }),
      operationId: 'activation:ecp1-pending',
      subscriptionInstanceId: 'subscription_instance:ecp1-pending'
    };
    const pendingActivationError = await errorCode(repositoryFor().activateRuntimeInstance({
      tenantId: TENANT,
      subscriptionInstanceId: 'subscription_instance:ecp1-pending',
      expectedRevision: pendingApplied.instance.revision,
      activeFrom: NOW,
      activeTo: '2027-01-01T00:00:00.000Z',
      updatedAt: NOW,
      providerEvidenceRef: pendingSource.evidence.providerInstanceEvidenceRef!,
      reconciliation: { state: 'CURRENT', asOf: NOW, evidenceRef: pendingSource.evidence.lastReadBackEvidenceRef },
      operation: pendingActivation,
      ledger: pendingActivationLedger,
      outbox: pendingActivationOutbox
    }));
    assert.equal(pendingActivationError, 'SUBSCRIPTION_ACTIVATION_CAS_CONFLICT');
    console.log('instance terminal MongoDB: refund before activation stays terminal OK');
  } finally {
    await db.dropDatabase();
    await client.close();
  }
}

main().catch((error) => {
  console.error('FAILED', error);
  process.exit(1);
});
