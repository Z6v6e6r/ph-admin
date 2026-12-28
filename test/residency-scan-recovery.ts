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
    // A prior success locates a right, never substitutes for the current owner's check.
    for (const change of ['same', 'removed', 'reissued', 'foreign', 'expired', 'error', 'monitor', 'promo', 'stalled']) {
      let discoveries = 0, checks = 0, activations = 0;
      const lateCheck = deferred<{ paidAt: number; until: number }>();
      const current = { ...candidate, paidAt: Date.now() - 600000, until: Date.now() + 50000 };
      const group = [{ ...row }];
      const service = new ResidencyPublicPaymentWorker({
        scanResidencyTransactions: async () => group.map(r => ({ ...r })),
        readResidencyPaymentCandidate: async () => {
          discoveries++;
          if (discoveries > 1 && change === 'removed') {
            return { ...current, eligible: false, clientSubscriptionId: null };
          }
          return { ...current, standardCard: change !== 'promo',
            clientSubscriptionId: discoveries > 1 && change === 'reissued' ? 'replacement' : candidate.clientSubscriptionId };
        }
      } as never, {
        reconcilePublicPayment: async (binding: any) => {
          activations++;
          if (change === 'reissued' && discoveries > 1) assert.equal(binding.clientSubscriptionId, 'replacement');
          return { active: true, activated: false };
        },
        recheckPublicPayment: async (binding: any) => {
          checks++;
          assert.equal(binding.providerClientId, row.clientId);
          assert.equal(binding.providerTransactionId, row.transactionId);
          assert.equal(binding.clientSubscriptionId, candidate.clientSubscriptionId);
          if (change === 'error') throw Error('unavailable');
          if (change === 'stalled') return lateCheck.promise;
          return change === 'same' ? { paidAt: current.paidAt, until: current.until } : null;
        }
      } as never);
      assert.equal((await service.runCycle(settings)).state, 'CLEAR');
      if (change === 'foreign') group[0].clientId = 'other-owner';
      if (change === 'expired') await tick(50001);
      const next = service.runCycle({ ...settings, activate: change !== 'monitor' });
      if (change === 'stalled') {
        await tick(0);
        await tick(30001);
        assert.equal((await next).state, 'INCOMPLETE_SCAN');
        lateCheck.resolve(current);
        await tick(0);
        assert.deepEqual([discoveries, checks, activations], [1, 1, 1]);
        continue;
      }
      const result = await next;
      assert.equal(result.confirmedPayments, 1);
      assert.equal(result.activeRights, change === 'removed' ? 0 : 1);
      assert.equal(result.noIssuedInstance, change === 'removed' ? 1 : 0);
      assert.equal(result.state, change === 'error' ? 'INCOMPLETE' : change === 'removed' ? 'ALERT' : 'CLEAR');
      assert.equal(checks, ['same', 'removed', 'reissued', 'error'].includes(change) ? 1 : 0);
      assert.equal(discoveries, change === 'same' ? 1 : 2);
      assert.equal(activations, ['same', 'removed'].includes(change) ? 1 : 2);
    }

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

    // A single missed refresh suspends all work until a new full list arrives.
    // The failed transport may still complete, but its result must never change the cursor.
    let lists = 0;
    const reads: string[] = [];
    const refresh = deferred<typeof row[]>();
    const scanner = new ResidencyPublicPaymentWorker({
      scanResidencyTransactions: async () => {
        if (++lists === 2) return refresh.promise;
        const batch = [row, { ...row, transactionId: 'second' }];
        if (lists === 3) batch.push({ ...row, transactionId: 'late-purchase' });
        return batch;
      },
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
    const paused = await stalled;
    assert.equal(paused.stage, 'refresh');
    assert.equal(paused.state, 'IN_PROGRESS');
    assert.equal(paused.remainingPayments, 1);
    assert.equal(paused.confirmedPayments, 1);
    assert.equal(paused.unverified, 1);
    assert.equal(paused.sliceFailed, true);
    assert.deepEqual(reads, [row.transactionId]);
    assert.equal((await scanner.runCycle(settings)).state, 'CLEAR');
    refresh.resolve([]);
    await tick(0);
    assert.deepEqual(reads, [row.transactionId, 'late-purchase', 'second']);

    // The retry allowance is per traversal. Two consecutive deadlines force discovery.
    const orphan = deferred<typeof row[]>();
    const later = deferred<typeof row[]>();
    let retryLookups = 0;
    const visited: string[] = [];
    const repeated = new ResidencyPublicPaymentWorker({
      scanResidencyTransactions: async () => {
        retryLookups++;
        if (retryLookups === 2) return orphan.promise;
        if (retryLookups === 3) return later.promise;
        return [row, { ...row, transactionId: 'other' }];
      },
      readResidencyPaymentCandidate: async (item: typeof row) => {
        visited.push(item.transactionId);
        return candidate;
      },
    } as never, {
      reconcilePublicPayment: async () => {
        if (visited.length === 1) mock.timers.setTime(Date.now() + 90_001);
        return { active: true, activated: false };
      },
    } as never);
    assert.equal((await repeated.runCycle(settings)).state, 'IN_PROGRESS');
    for (const expected of ['IN_PROGRESS', 'INCOMPLETE_SCAN']) {
      const cycle = repeated.runCycle(settings);
      await tick(0);
      await tick(80_001);
      assert.equal((await cycle).state, expected);
      assert.deepEqual(visited, [row.transactionId]);
    }
    orphan.resolve([]);
    later.resolve([]);
    await tick(0);
    const recovered = await repeated.runCycle(settings);
    assert.equal(recovered.state, 'ALERT');
    assert.equal(recovered.competingClients, 1);
    assert.equal(recovered.unverified, 0);
    assert.deepEqual(visited, [row.transactionId, row.transactionId, 'other']);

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
