import * as assert from 'node:assert/strict';
import {
  buildSubscriptionInstanceTerminalPlan,
  SubscriptionInstanceTerminalPlan
} from '../src/subscriptions/subscription-instance-terminal';
import { SubscriptionInstanceTerminalService } from '../src/subscriptions/subscription-instance-terminal.service';
import { subscriptionInstanceProjectionTargetFingerprint } from '../src/subscriptions/subscription-provider-instance-projector.service';
import {
  SUBSCRIPTION_INSTANCE_TERMINAL_CAS_CONFLICT,
  SubscriptionRuntimeContractError
} from '../src/subscriptions/subscription-runtime-contracts';
import { StoredSubscriptionInstance, StoredSubscriptionRuntimeOperation } from '../src/subscriptions/subscriptions.types';

/**
 * Regression for Hermes #1/7319350308: the repository threw
 * SUBSCRIPTION_INSTANCE_TERMINAL_CAS_CONFLICT while the service compared against
 * SUBSCRIPTIONS_INSTANCE_TERMINAL_CAS_CONFLICT, so a lost CAS race after a concurrent
 * winner turned an exact replay into a hard failure. The service now uses the same
 * exported constant as the repository, and this probe throws the real error class.
 */

const NOW = '2026-12-01T12:00:00.000Z';
const TENANT = 'tenant:residency';
const INSTANCE_ID = 'subscription_instance:ecp1-terminal';
const PRODUCT_ID = '4037a3a3-e551-4f9a-a9db-1410e46b8635';
const PROVIDER_CLIENT_ID = 'provider-client:ecp1';
const CLIENT_SUBSCRIPTION_ID = 'client-subscription:ecp1';
const DIGEST = `sha256:${'a'.repeat(64)}`;
const SETTLEMENT_EVIDENCE = `provider_settlement_evidence:sha256:${'c'.repeat(64)}`;
const DB = 'cup_terminal_cas_test';
const URI = 'mongodb://127.0.0.1:27017/?replicaSet=synthetic';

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
  process.env.SUBSCRIPTIONS_INSTANCE_TERMINAL_CONTRACTS_ENABLED = '1';
  process.env.SUBSCRIPTIONS_RUNTIME_TENANT_ID = TENANT;
  process.env.SUBSCRIPTIONS_INSTANCE_TERMINAL_ACTOR_ID = 'admin:cup-lifecycle';
  process.env.SUBSCRIPTIONS_INSTANCE_TERMINAL_EVIDENCE_REF = SETTLEMENT_EVIDENCE;
  process.env.SUBSCRIPTIONS_MONGODB_DB = DB;
  process.env.SUBSCRIPTIONS_MONGODB_URI = URI;
  process.env.SUBSCRIPTIONS_INSTANCE_TERMINAL_EXPECTED_DB = DB;
  process.env.SUBSCRIPTIONS_INSTANCE_TERMINAL_TARGET_SHA256 =
    subscriptionInstanceProjectionTargetFingerprint(URI, DB);
  process.env.SUBSCRIPTIONS_AUTO_CREATE_INDEXES = 'false';
  process.env.SUBSCRIPTIONS_INSTANCE_TERMINAL_APPLY_CONFIRM =
    'APPLY_CONFIRMED_INSTANCE_TERMINAL_TRANSITION';

  assert.equal(SUBSCRIPTION_INSTANCE_TERMINAL_CAS_CONFLICT, 'SUBSCRIPTION_INSTANCE_TERMINAL_CAS_CONFLICT');
  const winner: SubscriptionInstanceTerminalPlan = buildSubscriptionInstanceTerminalPlan({
    instance: instance(), command: command(), now: new Date(NOW)
  });
  assert.equal(winner.status, 'READY');
  assert.equal(winner.targetState, 'REFUNDED');

  const scenario = () => {
    const state: { instance: StoredSubscriptionInstance; operation: StoredSubscriptionRuntimeOperation | null } = {
      instance: instance(), operation: null
    };
    const counter = { apply: 0 };
    const repository = {
      connect: async () => undefined,
      connectReadOnly: async () => undefined,
      runtimeInstanceByTenantAndId: async () => state.instance,
      runtimeOperationById: async () => state.operation,
      applyRuntimeInstanceTerminalTransition: async () => {
        counter.apply += 1;
        return { instance: state.instance, replayed: false };
      }
    };
    const service = new SubscriptionInstanceTerminalService(repository as never);
    return { state, repository, service, counter, calls: () => counter.apply };
  };

  // 1. A concurrent winner is persisted, the repository reports the real CAS conflict, the
  //    service re-reads and returns the exact replay instead of failing after one attempt.
  const raced = scenario();
  raced.repository.applyRuntimeInstanceTerminalTransition = async () => {
    raced.counter.apply += 1;
    raced.state.instance = winner.nextInstance!;
    raced.state.operation = winner.operation;
    throw new SubscriptionRuntimeContractError(SUBSCRIPTION_INSTANCE_TERMINAL_CAS_CONFLICT);
  };
  const replay = await raced.service.apply(command());
  assert.equal(replay.status, 'EXACT_REPLAY');
  assert.equal(replay.write, false);
  assert.equal(replay.operationId, winner.operation.operationId);
  assert.equal(raced.calls(), 1);
  console.log('terminal CAS: concurrent winner replays exactly');

  // 2. A conflicting intent still fails, and no write is attempted.
  const conflict = scenario();
  conflict.state.instance = winner.nextInstance!;
  conflict.state.operation = {
    ...winner.operation,
    idempotency: { ...winner.operation.idempotency, requestHash: 'f'.repeat(64) }
  };
  assert.equal(
    await errorCode(conflict.service.apply(command({ idempotencyKey: 'ecp1-terminal-refund-other' }))),
    'SUBSCRIPTIONS_INSTANCE_TERMINAL_IDEMPOTENCY_CONFLICT'
  );
  assert.equal(conflict.calls(), 0);
  console.log('terminal CAS: conflicting intent still refuses');

  // 3. Without a winner the service retries once and fails closed; it never loops.
  const lost = scenario();
  lost.repository.applyRuntimeInstanceTerminalTransition = async () => {
    lost.counter.apply += 1;
    throw new SubscriptionRuntimeContractError(SUBSCRIPTION_INSTANCE_TERMINAL_CAS_CONFLICT);
  };
  assert.equal(
    await errorCode(lost.service.apply(command())),
    'SUBSCRIPTIONS_INSTANCE_TERMINAL_REVISION_CONFLICT'
  );
  assert.equal(lost.calls(), 2);
  console.log('terminal CAS: no winner retries once and fails closed');

  // 4. Any other repository error is not swallowed as a replay.
  const other = scenario();
  other.repository.applyRuntimeInstanceTerminalTransition = async () => {
    other.counter.apply += 1;
    throw new SubscriptionRuntimeContractError('SUBSCRIPTION_INSTANCE_TERMINAL_TRANSACTION_EMPTY');
  };
  assert.equal(
    await errorCode(other.service.apply(command())),
    'SUBSCRIPTION_INSTANCE_TERMINAL_TRANSACTION_EMPTY'
  );
  assert.equal(other.calls(), 1);
  console.log('terminal CAS: unrelated repository error propagates');

  console.log('terminal CAS reconciliation: 4 scenarios PASS');
}

if (require.main === module) main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
