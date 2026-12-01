import { lstat, readFile } from 'node:fs/promises';
import { isAbsolute, resolve } from 'node:path';
import {
  SubscriptionInstanceTerminalResult,
  SubscriptionInstanceTerminalService
} from '../src/subscriptions/subscription-instance-terminal.service';
import { SubscriptionRuntimeContractError } from '../src/subscriptions/subscription-runtime-contracts';
import { SubscriptionsRepository } from '../src/subscriptions/subscriptions.repository';

const MAX_INPUT_BYTES = 65_536;

export function parseTerminalInputJson(value: string): unknown {
  try {
    return JSON.parse(value) as unknown;
  } catch {
    throw new Error('SUBSCRIPTIONS_INSTANCE_TERMINAL_INPUT_JSON_INVALID');
  }
}

export function safeTerminalErrorCode(error: unknown): string {
  if (error instanceof SubscriptionRuntimeContractError) return error.code;
  const message = error instanceof Error ? error.message : '';
  return /^SUBSCRIPTIONS_INSTANCE_TERMINAL_[A-Z0-9_]+$/.test(message)
    ? message
    : 'SUBSCRIPTIONS_INSTANCE_TERMINAL_FAILED';
}

export function sanitizedTerminalOutput(result: SubscriptionInstanceTerminalResult) {
  return {
    status: result.status,
    write: result.write,
    tenantId: result.tenantId,
    subscriptionInstanceId: result.subscriptionInstanceId,
    sourceState: result.sourceState,
    targetState: result.targetState,
    instanceRevision: result.instanceRevision,
    operationId: result.operationId,
    planSha256: result.planSha256,
    settlement: result.settlement
  };
}

async function readPrivateInput(): Promise<unknown> {
  const configured = String(process.env.SUBSCRIPTIONS_INSTANCE_TERMINAL_INPUT ?? '').trim();
  if (!configured || !isAbsolute(configured)) {
    throw new Error('SUBSCRIPTIONS_INSTANCE_TERMINAL_INPUT_ABSOLUTE_PATH_REQUIRED');
  }
  const path = resolve(configured);
  const info = await lstat(path);
  if (!info.isFile() || info.isSymbolicLink() || info.size < 2 || info.size > MAX_INPUT_BYTES) {
    throw new Error('SUBSCRIPTIONS_INSTANCE_TERMINAL_INPUT_FILE_INVALID');
  }
  if ((info.mode & 0o077) !== 0) {
    throw new Error('SUBSCRIPTIONS_INSTANCE_TERMINAL_INPUT_FILE_PRIVATE_REQUIRED');
  }
  if (typeof process.getuid === 'function' && info.uid !== process.getuid()) {
    throw new Error('SUBSCRIPTIONS_INSTANCE_TERMINAL_INPUT_FILE_OWNER_MISMATCH');
  }
  return parseTerminalInputJson(await readFile(path, 'utf8'));
}

async function main(): Promise<void> {
  const mode = process.argv[2];
  if (!['--check', '--apply'].includes(mode)) {
    throw new Error('SUBSCRIPTIONS_INSTANCE_TERMINAL_MODE_INVALID');
  }
  const input = await readPrivateInput();
  const repository = new SubscriptionsRepository();
  try {
    const service = new SubscriptionInstanceTerminalService(repository);
    const result = mode === '--apply' ? await service.apply(input) : await service.check(input);
    console.log(JSON.stringify(sanitizedTerminalOutput(result)));
  } finally {
    await repository.close();
  }
}

if (require.main === module) {
  main().catch((error) => {
    console.error(safeTerminalErrorCode(error));
    process.exitCode = 1;
  });
}
