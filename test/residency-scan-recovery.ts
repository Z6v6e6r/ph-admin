import * as assert from 'node:assert/strict';
import { mock } from 'node:test';
import { ResidencyPublicPaymentWorker } from '../src/subscriptions/residency-public-payment.worker';

const settings = { studios: 1, studioId: 'fixture', graceMinutes: 5, activate: true };
const row = { clientId: 'synthetic-owner', transactionId: 'synthetic-transaction' };
const candidate = { eligible: true, clientSubscriptionId: 'synthetic-instance', paidAt: 1, until: 2 };
const tick = async (ms: number) => {
  mock.timers.tick(ms);
  await new Promise<void>(resolve => setImmediate(resolve));
};

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}

export async function checkScanRecovery() {
  const env = {
    SUBSCRIPTIONS_RESIDENCY_PUBLIC_SCAN_MODE: 'activate',
    SUBSCRIPTIONS_RESIDENCY_PUBLIC_EXPECTED_STUDIOS: '1',
    SUBSCRIPTIONS_RESIDENCY_PUBLIC_ALERT_GRACE_MINUTES: '5',
    SUBSCRIPTIONS_RESIDENCY_SYNC_STUDIO_ID: 'fixture',
    SUBSCRIPTIONS_RESIDENCY_PUBLIC_EXACT_PAYMENT: 'false',
  };
  const saved = Object.keys(env).map(key => [key, process.env[key]] as const);
  Object.assign(process.env, env);
  // An unresolved fixture promise alone would let Node exit successfully before assertions.
  const watchdog = setTimeout(() => assert.fail('scan recovery fixture stalled'), 15_000);
  mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() });
  try {
    // A GET that ignores cancellation must not be able to submit a late purchase.
    const late = deferred<typeof candidate>();
    let attempts = 0, writes = 0;
    let signal!: AbortSignal;
    const reader = new ResidencyPublicPaymentWorker({
      scanResidencyTransactions: async () => [row],
      readResidencyPaymentCandidate: async (_r: unknown, _d: number, _f: boolean, s: AbortSignal) => {
        if (++attempts > 1) return null;
        signal = s;
        return late.promise;
      },
    } as never, { reconcilePublicPayment: async () => { writes++; } } as never);
    const interrupted = reader.runCycle(settings);
    await tick(0);
    await tick(30_001);
    const report = await interrupted;
    assert.equal(signal.aborted, true);
    assert.equal(report.state, 'INCOMPLETE_SCAN');
    assert.equal(report.stage, 'candidate');
    assert.equal(report.unverified, 1);
    assert.equal((await reader.runCycle(settings)).state, 'CLEAR');
    late.resolve(candidate);
    await tick(0);
    assert.equal(writes, 0);

    // setTime advances the clock without delivering timer callbacks.
    for (const delay of [30_000, 181_000]) {
      const visited: string[] = [];
      const slow = new ResidencyPublicPaymentWorker({
        scanResidencyTransactions: async () => [row, { ...row, transactionId: 'second' }],
        readResidencyPaymentCandidate: async (item: typeof row) => {
          visited.push(item.transactionId);
          if (visited.length !== 1) return null;
          mock.timers.setTime(Date.now() + delay);
          return candidate;
        },
      } as never, { reconcilePublicPayment: async () => { writes++; } } as never);
      const result = await slow.runCycle(settings);
      assert.equal(result.state, 'INCOMPLETE_SCAN');
      assert.equal(result.reason, delay === 30_000 ? 'READ_INTERRUPTED' : 'SCAN_STALLED');
      assert.equal(result.stage, 'candidate');
      assert.equal(writes, 0);
      assert.equal((await slow.runCycle(settings)).state, 'CLEAR');
      assert.deepEqual(visited, [row.transactionId, row.transactionId, 'second']);
    }

    for (const reject of [false, true]) {
      const delayed = new ResidencyPublicPaymentWorker({
        scanResidencyTransactions: async () => [row],
        readResidencyPaymentCandidate: async () => candidate,
      } as never, { reconcilePublicPayment: async () => {
        mock.timers.setTime(Date.now() + 181_000);
        if (reject) throw Error('late failure');
        return { active: true, activated: true };
      } } as never);
      const result = await delayed.runCycle(settings);
      assert.equal(result.state, 'INCOMPLETE_SCAN');
      assert.equal(result.reason, 'SCAN_STALLED');
      assert.equal(result.stage, 'binding');
      assert.equal(result.unverified, 1);
      assert.equal(result.sliceFailed, true);
      assert.equal(result.activated, 0);
    }

    const monitoring = deferred<{ active: boolean; activated: boolean }>();
    const modes: boolean[] = [];
    const monitor = new ResidencyPublicPaymentWorker({
      scanResidencyTransactions: async () => [row],
      readResidencyPaymentCandidate: async () => candidate,
    } as never, { reconcilePublicPayment: async (_dto: unknown, activate: boolean) => {
      modes.push(activate);
      return modes.length === 1 ? monitoring.promise : { active: true, activated: false };
    } } as never);
    const check = () => monitor.runCycle({ ...settings, activate: false });
    const waiting = check();
    await tick(0);
    await tick(32_001);
    const timeout = await waiting;
    assert.equal(timeout.stage, 'binding');
    assert.equal(timeout.reason, 'READ_INTERRUPTED');
    assert.equal(timeout.state, 'INCOMPLETE_SCAN');
    assert.equal((await check()).state, 'CLEAR');
    monitoring.resolve({ active: false, activated: false });
    await tick(0);
    assert.deepEqual(modes, [false, false]);

    // A transport ignoring abort cannot accumulate an unlimited queue of orphan reads.
    const orphans = [deferred<typeof row[]>(), deferred<typeof row[]>()];
    let lookups = 0;
    const capped = new ResidencyPublicPaymentWorker({
      scanResidencyTransactions: async () => orphans[lookups++]?.promise ?? [],
    } as never, {} as never);
    for (let i = 0; i < 2; i++) {
      const read = capped.runCycle(settings);
      await tick(0);
      await tick(180_001);
      assert.equal((await read).state, 'INCOMPLETE_SCAN');
    }
    assert.equal((await capped.runCycle(settings)).state, 'INCOMPLETE_SCAN');
    assert.equal(lookups, 2);
    orphans[0].resolve([row]);
    await tick(0);
    assert.equal((await capped.runCycle(settings)).state, 'CLEAR');
    assert.equal(lookups, 3);
    orphans[1].resolve([]);
    await tick(0);

    {
      // A slow complete refresh must preserve the cursor and process a new purchase first.
      let lists = 0;
      const reads: string[] = [];
      const refresh = deferred<typeof row[]>();
      const scanner = new ResidencyPublicPaymentWorker({
        scanResidencyTransactions: async () => ++lists === 2 ? refresh.promise : [row, { ...row, transactionId: 'second' }],
        readResidencyPaymentCandidate: async (item: typeof row) => {
          reads.push(item.transactionId);
          return reads.length === 1 ? candidate : null;
        },
      } as never, {
        reconcilePublicPayment: async () => {
          if (reads.length === 1) mock.timers.setTime(Date.now() + 90_001);
          return { active: true, activated: false };
        },
      } as never);
      assert.equal((await scanner.runCycle(settings)).state, 'IN_PROGRESS');
      const stalled = scanner.runCycle(settings);
      await tick(0);
      assert.equal(lists, 2);
      await tick(67_000);
      assert.deepEqual(reads, [row.transactionId]);
      refresh.resolve([row, { ...row, transactionId: 'second' }, { ...row, transactionId: 'new' }]);
      assert.equal((await stalled).state, 'CLEAR');
      assert.deepEqual(reads, [row.transactionId, 'new', 'second']);
    }

    // Lose the refresh of a partial scan. A clean discovery must revisit the first item.
    let lists = 0;
    const reads: string[] = [];
    const refresh = deferred<typeof row[]>();
    const scanner = new ResidencyPublicPaymentWorker({
      scanResidencyTransactions: async () => ++lists === 2 ? refresh.promise : [row, { ...row, transactionId: 'second' }],
      readResidencyPaymentCandidate: async (item: typeof row) => {
        reads.push(item.transactionId);
        return reads.length === 1 ? candidate : null;
      },
    } as never, {
      reconcilePublicPayment: async () => {
        if (reads.length === 1) mock.timers.setTime(Date.now() + 90_001);
        return { active: true, activated: false };
      },
    } as never);
    assert.equal((await scanner.runCycle(settings)).state, 'IN_PROGRESS');
    const stalled = scanner.runCycle(settings);
    await tick(0);
    assert.equal(lists, 2);
    await tick(80_001);
    assert.equal((await stalled).stage, 'refresh');
    assert.equal((await scanner.runCycle(settings)).state, 'CLEAR');
    refresh.resolve([]);
    await tick(0);
    assert.deepEqual(reads, [row.transactionId, row.transactionId, 'second']);

    // Stall a write for half an hour. Only its settlement may release the slot.
    const pending = deferred<{ active: boolean; activated: boolean }>();
    const events: string[] = [];
    let calls = 0, discoveries = 0;
    const writer = new ResidencyPublicPaymentWorker({
      scanResidencyTransactions: async () => { discoveries++; return [row]; },
      readResidencyPaymentCandidate: async () => candidate,
    } as never, {
      reconcilePublicPayment: async () => ++calls === 1 ? pending.promise : { active: true, activated: false },
    } as never);
    const log = (message: string) => events.push(message);
    Object.assign(writer, { logger: { error: log, warn: log, log } });
    writer.onModuleInit();
    writer.onModuleInit();
    await tick(0);
    await tick(1_800_000);
    assert.equal(calls, 1);
    assert.equal(discoveries, 1);
    await assert.rejects(writer.runCycle(settings));
    assert.equal(JSON.parse(events[0]).stage, 'binding');
    assert.equal(JSON.parse(events[0]).reason, 'SCAN_STALLED');
    pending.resolve({ active: true, activated: true });
    await tick(0);
    assert.equal(JSON.parse(events.at(-1)!).state, 'INCOMPLETE_SCAN');
    await tick(30_000);
    assert.equal(discoveries, 2);
    assert.equal(JSON.parse(events.at(-1)!).activeRights, 1);
    assert.equal(JSON.parse(events.at(-1)!).activated, 0);
    assert.ok(!events.join('').includes('synthetic-'));
    writer.onModuleDestroy();

    // Even a result held up between runCycle and the scheduler cannot publish CLEAR.
    const publication = new ResidencyPublicPaymentWorker({} as never, {} as never);
    Object.assign(publication, { logger: { error: log, warn: log, log }, runCycle: async () => {
      mock.timers.setTime(Date.now() + 180_000);
      return { state: 'CLEAR' };
    } });
    publication.onModuleInit();
    await tick(0);
    assert.equal(JSON.parse(events.at(-1)!).state, 'INCOMPLETE_SCAN');
    assert.equal(JSON.parse(events.at(-1)!).reason, 'SCAN_STALLED');
    publication.onModuleDestroy();

    // An unexpected rejection outside the item handlers must not orphan the scheduler.
    const restart = new ResidencyPublicPaymentWorker({} as never, {} as never);
    let cycles = 0;
    Object.assign(restart, { logger: { error: log, warn: log, log }, runCycle: async () => {
      if (++cycles === 1) throw Error('private-detail');
      return { state: 'CLEAR' };
    } });
    restart.onModuleInit();
    await tick(0);
    assert.equal(JSON.parse(events.at(-1)!).reason, 'UNEXPECTED_FAILURE');
    assert.ok(!events.join('').includes('private-detail'));
    await tick(30_000);
    assert.equal(cycles, 2);
    restart.onModuleDestroy();

    const blocked = deferred<typeof row[]>();
    let starts = 0;
    const stopping = new ResidencyPublicPaymentWorker({
      scanResidencyTransactions: async () => { starts++; return blocked.promise; },
    } as never, {} as never);
    stopping.onModuleInit();
    await tick(0);
    stopping.onModuleDestroy();
    blocked.resolve([row]);
    await tick(0);
    await tick(600_000);
    assert.equal(starts, 1);
  } finally {
    mock.timers.reset();
    clearTimeout(watchdog);
    for (const [k, value] of saved) {
      if (value === undefined) delete process.env[k];
      else process.env[k] = value;
    }
  }
}
