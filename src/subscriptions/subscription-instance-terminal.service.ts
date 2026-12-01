import { Injectable } from '@nestjs/common';
import {
  buildSubscriptionInstanceTerminalPlan,
  parseSubscriptionInstanceTerminalCommand,
  SubscriptionInstanceTerminalCommand,
  SubscriptionInstanceTerminalPlan,
  subscriptionInstanceTerminalOperationId
} from './subscription-instance-terminal';
import { subscriptionInstanceProjectionTargetFingerprint } from './subscription-provider-instance-projector.service';
import {
  SUBSCRIPTION_INSTANCE_TERMINAL_CAS_CONFLICT,
  SubscriptionRuntimeContractError
} from './subscription-runtime-contracts';
import { SubscriptionsRepository } from './subscriptions.repository';

export interface SubscriptionInstanceTerminalResult {
  schemaVersion: 1;
  status: 'READY' | 'EXACT_REPLAY' | 'APPLIED';
  write: boolean;
  tenantId: string;
  subscriptionInstanceId: string;
  sourceState: string;
  targetState: string;
  instanceRevision: number;
  operationId: string;
  planSha256: string;
  settlement: {
    amountMinor: number;
    currency: 'RUB';
    settledAt: string;
    kind: 'FULL';
  } | null;
}

function fail(code: string): never {
  throw new SubscriptionRuntimeContractError(code);
}

function flag(env: NodeJS.ProcessEnv, name: string): boolean {
  return ['1', 'true', 'yes'].includes(String(env[name] ?? '').trim().toLowerCase());
}

export function assertSubscriptionInstanceTerminalBoundary(
  command: SubscriptionInstanceTerminalCommand,
  apply: boolean,
  env: NodeJS.ProcessEnv = process.env
): void {
  if (!flag(env, 'SUBSCRIPTIONS_RUNTIME_CONTRACTS_ENABLED')) {
    fail('SUBSCRIPTIONS_RUNTIME_CONTRACTS_DISABLED');
  }
  if (!flag(env, 'SUBSCRIPTIONS_INSTANCE_TERMINAL_CONTRACTS_ENABLED')) {
    fail('SUBSCRIPTIONS_INSTANCE_TERMINAL_CONTRACTS_DISABLED');
  }
  if (String(env.SUBSCRIPTIONS_RUNTIME_TENANT_ID ?? '').trim() !== command.tenantId) {
    fail('SUBSCRIPTIONS_INSTANCE_TERMINAL_TENANT_ATTESTATION_MISMATCH');
  }
  if (String(env.SUBSCRIPTIONS_INSTANCE_TERMINAL_ACTOR_ID ?? '').trim() !== command.actorId) {
    fail('SUBSCRIPTIONS_INSTANCE_TERMINAL_ACTOR_ATTESTATION_MISMATCH');
  }
  if (String(env.SUBSCRIPTIONS_INSTANCE_TERMINAL_EVIDENCE_REF ?? '').trim() !== command.evidenceRef) {
    fail('SUBSCRIPTIONS_INSTANCE_TERMINAL_EVIDENCE_ATTESTATION_MISMATCH');
  }
  const database = String(env.SUBSCRIPTIONS_MONGODB_DB ?? '').trim();
  if (String(env.SUBSCRIPTIONS_INSTANCE_TERMINAL_EXPECTED_DB ?? '').trim() !== database) {
    fail('SUBSCRIPTIONS_INSTANCE_TERMINAL_DATABASE_ATTESTATION_MISMATCH');
  }
  const target = subscriptionInstanceProjectionTargetFingerprint(
    env.SUBSCRIPTIONS_MONGODB_URI ?? env.MONGODB_URI,
    database
  );
  if (String(env.SUBSCRIPTIONS_INSTANCE_TERMINAL_TARGET_SHA256 ?? '').trim() !== target) {
    fail('SUBSCRIPTIONS_INSTANCE_TERMINAL_TARGET_ATTESTATION_MISMATCH');
  }
  const autoIndexes = String(env.SUBSCRIPTIONS_AUTO_CREATE_INDEXES ?? '').trim().toLowerCase();
  if (!['0', 'false', 'no'].includes(autoIndexes)) {
    fail('SUBSCRIPTIONS_INSTANCE_TERMINAL_AUTO_INDEX_FALSE_REQUIRED');
  }
  if (apply && String(env.SUBSCRIPTIONS_INSTANCE_TERMINAL_APPLY_CONFIRM ?? '').trim()
    !== 'APPLY_CONFIRMED_INSTANCE_TERMINAL_TRANSITION') {
    fail('SUBSCRIPTIONS_INSTANCE_TERMINAL_APPLY_CONFIRM_REQUIRED');
  }
}

@Injectable()
export class SubscriptionInstanceTerminalService {
  constructor(private readonly repository: SubscriptionsRepository) {}

  async check(input: unknown): Promise<SubscriptionInstanceTerminalResult> {
    const command = parseSubscriptionInstanceTerminalCommand(input);
    assertSubscriptionInstanceTerminalBoundary(command, false);
    await this.repository.connectReadOnly();
    const plan = await this.plan(command);
    return this.sanitized(plan, plan.status, false);
  }

  async apply(input: unknown): Promise<SubscriptionInstanceTerminalResult> {
    const command = parseSubscriptionInstanceTerminalCommand(input);
    assertSubscriptionInstanceTerminalBoundary(command, true);
    await this.repository.connect();
    let plan = await this.plan(command);
    if (plan.status === 'EXACT_REPLAY') return this.sanitized(plan, 'EXACT_REPLAY', false);
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        const persisted = await this.repository.applyRuntimeInstanceTerminalTransition({
          tenantId: plan.instance.tenantId,
          subscriptionInstanceId: plan.instance.subscriptionInstanceId,
          expectedRevision: plan.instance.revision,
          expectedState: plan.instance.state,
          targetState: plan.targetState,
          reconciliation: plan.nextInstance!.reconciliation,
          operation: plan.operation,
          ledger: plan.ledger!,
          outbox: plan.outbox!
        });
        return this.sanitized(plan, persisted.replayed ? 'EXACT_REPLAY' : 'APPLIED', !persisted.replayed);
      } catch (error) {
        if (!(error instanceof SubscriptionRuntimeContractError)
          || error.code !== SUBSCRIPTION_INSTANCE_TERMINAL_CAS_CONFLICT) throw error;
        plan = await this.plan(command);
        if (plan.status === 'EXACT_REPLAY') return this.sanitized(plan, 'EXACT_REPLAY', false);
      }
    }
    fail('SUBSCRIPTIONS_INSTANCE_TERMINAL_REVISION_CONFLICT');
  }

  protected now(): Date {
    return new Date();
  }

  private async plan(command: SubscriptionInstanceTerminalCommand): Promise<SubscriptionInstanceTerminalPlan> {
    const instance = await this.repository.runtimeInstanceByTenantAndId(
      command.tenantId,
      command.subscriptionInstanceId
    );
    if (!instance) fail('SUBSCRIPTIONS_INSTANCE_TERMINAL_INSTANCE_NOT_FOUND');
    const operationId = subscriptionInstanceTerminalOperationId(
      command.tenantId,
      command.subscriptionInstanceId,
      command.idempotencyKey
    );
    const existingOperation = await this.repository.runtimeOperationById(operationId);
    return buildSubscriptionInstanceTerminalPlan({
      instance,
      command,
      now: this.now(),
      existingOperation
    });
  }

  private sanitized(
    plan: SubscriptionInstanceTerminalPlan,
    status: SubscriptionInstanceTerminalResult['status'],
    write: boolean
  ): SubscriptionInstanceTerminalResult {
    return {
      schemaVersion: 1,
      status,
      write,
      tenantId: plan.instance.tenantId,
      subscriptionInstanceId: plan.instance.subscriptionInstanceId,
      sourceState: plan.instance.state,
      targetState: plan.targetState,
      instanceRevision: plan.nextInstance?.revision ?? plan.instance.revision,
      operationId: plan.operation.operationId,
      planSha256: plan.planSha256,
      settlement: plan.command.settlement
        ? {
            amountMinor: plan.command.settlement.amountMinor,
            currency: plan.command.settlement.currency,
            settledAt: plan.command.settlement.settledAt,
            kind: plan.command.settlement.kind
          }
        : null
    };
  }
}
