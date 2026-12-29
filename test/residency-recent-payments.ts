import 'reflect-metadata';
import * as assert from 'node:assert/strict';
import { mock } from 'node:test';
import { CheckoutRecovery } from '../src/subscriptions/checkout-recovery';
import { ResidencyPublicPaymentWorker } from '../src/subscriptions/residency-public-payment.worker';

const advance = async (ms: number) => {
  mock.timers.tick(ms);
  await new Promise<void>(resolve => setImmediate(resolve));
};

async function checkScheduler(scenario: string) {
  const start = Date.now();
  mock.timers.enable({ apis: ['Date', 'setTimeout'], now: start });
  const logs: any[] = [];
  let full = 0, grants = 0, policy: string | null = 'v2', ready = true, scope: string[] = [];
  const ref = { transactionId: 'old', clientId: 'owner', listed: { paidAt: start - 500, until: start + 86400000 } };
  const viva = {
    async scanResidencyTransactions() {
      full++;
      if (scenario === 'failed' && full === 1) throw Error('unavailable');
      if (scenario === 'unapproved-expired') return [ref, { ...ref, transactionId: 'other', listed: undefined }];
      return [ref];
    },
    async readResidencyPaymentCandidate() {
      return { eligible: false, paidAt: start - 86400000, until: start + 86400000,
        clientSubscriptionId: 'expired', expiredDigest: 'proof' };
    }
  };
  const owner = {
    expiredPaymentEvidence: async () => ({ purchase: 'unapproved', proof: 'proof', until: 'test' }),
    settledPublicPayments: async (refs: typeof ref[]) => new Map(refs.map(r => [r.transactionId, 'receipt'])),
    reconcilePublicPayment: async () => { grants++; throw Error('audit must not issue from a list'); }
  };
  const checkout = {
    residencyWatchReady: () => ready && scenario !== 'disabled',
    residencyDisputes: async () => new Set()
  };
  const control = require('../src/subscriptions/residency-admission-control');
  const key = mock.method(control, 'continuousResidencyScanKey', async () => policy);
  const review = mock.method(control, 'residencyPaymentRechecks', async () => scope);
  const gifts = mock.method(control, 'freeResidencyScope', async () => null);
  const worker = new ResidencyPublicPaymentWorker(viva as any, owner as any, checkout as any);
  const log = (line: string) => logs.push(JSON.parse(line));
  Object.assign(worker, { logger: { log, warn: log, error: log } });
  try {
    worker.onModuleInit();
    await advance(0);
    assert.equal(full, 1);
    if (scenario === 'stop') policy = null;
    if (scenario === 'watch-stale') ready = false;
    if (scenario === 'scope-change') scope = ['reopened'];
    if (scenario === 'clock-back') mock.timers.setTime(start - 600_000);
    if (scenario === 'shutdown') { worker.onModuleDestroy(); await advance(200_000); assert.equal(full, 1); return; }
    await advance(scenario === 'clock-back' ? 630_000 : 30_000);
    if (scenario === 'quiet' || scenario === 'clock-back') {
      for (let i = 0; i < 3; i++) await advance(30_000);
      await advance(29_999);
      assert.equal(full, 1);
      assert.equal(logs.length, 1, 'no partial heartbeat or studio poll');
      await advance(1);
    }
    assert.equal(full, 2, scenario);
    if (scenario === 'unapproved-expired') assert.equal(logs[0].expiredCandidates, 1);
    assert.equal(grants, 0);
    assert.equal(logs.filter(l => l.type === 'residency_public_viva').length, 2);
    assert.ok(!JSON.stringify(logs).includes('owner'));
  } finally {
    worker.onModuleDestroy();
    key.mock.restore(); review.mock.restore(); gifts.mock.restore();
    mock.timers.reset();
  }
}

export async function testRecentResidencyPayments() {
  const env = {
    SUBSCRIPTION_CHECKOUT_RECOVERY: 'true', SUBSCRIPTIONS_RESIDENCY_PUBLIC_SCAN_MODE: 'activate',
    SUBSCRIPTIONS_RESIDENCY_SYNC_ENABLED: 'true', SUBSCRIPTIONS_RESIDENCY_SYNC_STUDIO_ID: 'studio-0',
    SUBSCRIPTIONS_RESIDENCY_PUBLIC_EXPECTED_STUDIOS: '28', SUBSCRIPTIONS_RESIDENCY_PUBLIC_ALERT_GRACE_MINUTES: '5'
  };
  const before = Object.fromEntries(Object.keys(env).map(key => [key, process.env[key]]));
  Object.assign(process.env, env);
  try {
    const checkout: any = new CheckoutRecovery({} as never, {} as never);
    Object.assign(checkout, { residency: {}, recentTimer: {}, lastWatchRestore: Date.now() });
    assert.equal(checkout.residencyWatchReady(), false);
    checkout.lastReviewPoll = Date.now();
    assert.equal(checkout.residencyWatchReady(), true);
    checkout.lastWatchRestore = Date.now() - 61_000;
    assert.equal(checkout.residencyWatchReady(), false);
    checkout.lastWatchRestore = Date.now();
    checkout.stopping = true;
    assert.equal(checkout.residencyWatchReady(), false);
    for (const scenario of ['quiet', 'failed', 'disabled', 'stop', 'scope-change',
      'watch-stale', 'unapproved-expired', 'clock-back', 'shutdown']) await checkScheduler(scenario);
    console.log('Residency background schedule, local vetoes, recovery and no partial heartbeat PASS');
  } finally {
    for (const k of Object.keys(env)) {
      if (before[k] === undefined) delete process.env[k]; else process.env[k] = before[k];
    }
  }
}

if (require.main === module) testRecentResidencyPayments().catch(e => { console.error(e); process.exitCode = 1; });
