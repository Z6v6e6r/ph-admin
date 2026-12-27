import * as assert from 'node:assert/strict';
import { mock } from 'node:test';
import { ResidencyPublicPaymentWorker } from '../src/subscriptions/residency-public-payment.worker';

export async function verifyScanScheduler() {
  const fixtures = {
    SUBSCRIPTIONS_RESIDENCY_PUBLIC_SCAN_MODE: 'activate',
    SUBSCRIPTIONS_RESIDENCY_PUBLIC_EXPECTED_STUDIOS: '1',
    SUBSCRIPTIONS_RESIDENCY_PUBLIC_ALERT_GRACE_MINUTES: '10',
    SUBSCRIPTIONS_RESIDENCY_SYNC_STUDIO_ID: 'fixture',
    SUBSCRIPTIONS_RESIDENCY_ADMISSION_CONTROL_FILE: ''
  };
  const saved = new Map(Object.keys(fixtures).map(k => [k, process.env[k]]));
  const events: Array<{type: string; state: string; stage?: string}> = [];
  const record = (line: string) => {
    assert.doesNotMatch(line, /sensitive|fixture-private/);
    events.push(JSON.parse(line));
  };
  const tick = async (ms: number) => {
    mock.timers.tick(ms);
    await new Promise<void>(resolve => setImmediate(resolve));
  };
  Object.assign(process.env, fixtures);
  mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1_800_000_000_000 });
  try {
    let calls = 0;
    const rejected = new ResidencyPublicPaymentWorker({} as never, {} as never);
    Object.assign(rejected, {
      logger: { log: record, warn: record, error: record },
      runCycle: async () => {
        if (++calls === 1) throw Error('sensitive');
        return {state: 'IN_PROGRESS', sliceFailed: false};
      }
    });
    rejected.onModuleInit();
    rejected.onModuleInit();
    await tick(0);
    assert.equal(events[events.length - 1]?.state, 'FAILED');
    await tick(29_999);
    assert.equal(calls, 1);
    await tick(1);
    await tick(5000);
    assert.equal(calls, 3);
    rejected.onModuleDestroy();
    await tick(300_000);
    assert.equal(calls, 3);

    for (const stage of ['discovery', 'candidate', 'binding', 'monitor']) {
      const monitor = stage === 'monitor';
      process.env.SUBSCRIPTIONS_RESIDENCY_PUBLIC_SCAN_MODE = monitor ? 'monitor' : 'activate';
      events.length = 0;
      let scans = 0, writes = 0;
      let release!: () => void;
      const wait = new Promise<void>(resolve => { release = resolve; });
      const worker = new ResidencyPublicPaymentWorker({
        async scanResidencyTransactions() {
          ++scans;
          if (stage === 'discovery' && scans === 1) await wait;
          return scans === 1 ? [{ clientId:'fixture-private', transactionId:'fixture-private' }] : [];
        },
        async readResidencyPaymentCandidate() {
          if (stage === 'candidate') await wait;
          return {eligible:true, paidAt:Date.now(), until:Date.now()+1000, clientSubscriptionId:'fixture-private'};
        }
      } as never, {
        async reconcilePublicPayment(_input: unknown, activate: boolean) {
          assert.equal(activate, !monitor);
          if (activate) writes++;
          await wait;
          return { active: true, activated: false };
        }
      } as never);
      Object.assign(worker, {logger:{ log: record, warn: record, error: record }});
      worker.onModuleInit();
      await tick(0);
      await tick(stage === 'candidate' || monitor ? 32_000 : 180_000);
      assert.ok(events.some(e => e.stage === (monitor ? 'binding' : stage) &&
        e.state === (stage === 'binding' ? 'STALLED' : 'READ_TIMEOUT')));
      if (stage === 'binding') {
        await tick(36 * 60_000);
        assert.equal(scans, 1);
        assert.equal(writes, 1);
        assert.ok(!events.some(e => e.type === 'residency_public_viva'));
        release();
        await tick(0);
        assert.equal(events[events.length - 1]?.state, 'LATE_COMPLETION');
      }
      await tick(monitor ? 120_000 : 30_000);
      assert.equal(scans, 2);
      assert.equal(events[events.length - 1]?.state, 'CLEAR');
      worker.onModuleDestroy();
      release();
      await tick(300_000);
      assert.equal(scans, 2);
      assert.equal(writes, stage === 'binding' ? 1 : 0);
    }
    console.log('Residency scheduler recovery, deadline, single writer and shutdown PASS');
  } finally {
    mock.timers.reset();
    for (const [k,v] of saved) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

if (require.main === module) verifyScanScheduler().catch(e => { console.error(e); process.exitCode = 1; });
