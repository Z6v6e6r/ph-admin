import { strict as assert } from 'node:assert';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { MongoClient } from 'mongodb';
import { CheckoutRecovery } from '../src/subscriptions/checkout-recovery';

test('durable watches survive restart, claim once, recover lost responses and isolate slow payments', async () => {
  const uri = process.env.RESIDENCY_TEST_MONGO_URI;
  if (!uri || !/^mongodb:\/\/127\.0\.0\.1:\d+\//.test(uri)) throw Error('Explicit loopback replica set required');
  const db = new MongoClient(uri);
  const local = db.db('test_watch_' + randomUUID().replace(/-/g, ''));
  const queue = local.collection<{ _id: string; residencyWatch?: any }>('lk_checkout_review_v1');
  const actor = randomUUID(), tx = randomUUID(), sub = randomUUID();
  const old = { ...process.env };
  const alerts: string[] = [];
  let checks = 0, binds = 0, ready = false;
  const buyer = async (id: string, match: (client: string) => boolean) => {
    checks++;
    assert.ok(!match(randomUUID()) && match(actor));
    return { clientId: actor, candidate: { eligible: ready, paidAt: Date.now() - 65000,
      clientSubscriptionId: ready ? sub : null } };
  };
  const service = (read = buyer) => {
    const svc = new CheckoutRecovery({ readWatchedResidencyPayment: read } as never, {} as never, {
      reconcilePublicPayment: async (dto: unknown, activate: boolean, immediate: boolean) => {
        assert.deepEqual(dto, { providerClientId: actor, providerTransactionId: tx, clientSubscriptionId: sub });
        assert.ok(activate && immediate);
        if (++binds === 1) throw Error('lost acknowledgement');
        return { active: true };
      }
    } as never);
    Object.assign(svc, { queue: () => queue, logger: { warn: (s: string) => alerts.push(s), log() {} } });
    return svc;
  };
  const makeDue = (id = tx) => queue.updateOne({ _id: id }, { $set: { 'residencyWatch.due': new Date(0) } });
  try {
    process.env.SUBSCRIPTION_CHECKOUT_RECOVERY = 'true';
    process.env.SUBSCRIPTIONS_RESIDENCY_PUBLIC_SCAN_MODE = 'activate';
    const before = service();
    await before['watchResidency'](actor, tx, 'created');
    await before['watchResidency'](actor, tx, 'status');
    await before.onModuleDestroy();
    assert.equal(await queue.countDocuments(), 1);
    assert.equal((await queue.findOne({ _id: tx }))?.residencyWatch.attempt, 0);
    const a = service(), b = service();
    await makeDue();
    await a['restoreRecent']();
    assert.equal(a['wakeups'].get(tx), 0);
    await Promise.all([a['checkRecent'](tx), b['checkRecent'](tx)]);
    assert.equal(checks, 1);
    assert.equal(binds, 0);
    ready = true;
    await makeDue();
    await a['checkRecent'](tx);
    assert.equal((await queue.findOne({ _id: tx }))?.residencyWatch.attempt, 2);
    await makeDue();
    await b['checkRecent'](tx);
    assert.equal(binds, 2);
    assert.equal((await queue.findOne({ _id: tx }))?.residencyWatch, undefined);
    assert.equal(alerts.filter(s => s === 'RESIDENCY_PAID_UNBOUND_60S').length, 1);
    const slow = randomUUID();
    await a['watchResidency'](actor, slow, 'created');
    await makeDue(slow);
    let release!: () => void, entered!: () => void;
    const pending = new Promise<void>(resolve => { release = resolve; });
    const waiting = new Promise<void>(resolve => { entered = resolve; });
    const stalled = service(async (id, match) => { entered(); await pending; return buyer(id, match); });
    ready = false;
    const running = stalled['checkRecent'](slow);
    await waiting;
    await a.recheckOwnedPayment(actor, tx);
    await b['checkRecent'](tx);
    assert.equal((await queue.findOne({ _id: tx }))?.residencyWatch.attempt, 1);
    await makeDue(slow); // claimant died, lease elapsed
    await b['checkRecent'](slow);
    const newer = await queue.findOne({ _id: slow });
    release();
    await running;
    assert.deepEqual(await queue.findOne({ _id: slow }), newer);
    await makeDue(slow);
    await queue.updateOne({ _id: slow }, { $set: { 'residencyWatch.until': new Date(0) } });
    const full = service();
    for (let i = 0; i < 64; i++) full['remember'](String(i), Date.now() + 30000 + i);
    await full.recheckOwnedPayment(actor, slow);
    assert.ok(full['wakeups'].has(slow));
    assert.equal(full['wakeups'].size, 64);
    assert.equal((await queue.findOne({ _id: slow }))?.residencyWatch.attempt, 0);
    await full['checkRecent'](slow);
    assert.equal((await queue.findOne({ _id: slow }))?.residencyWatch.attempt, 1);
    await makeDue(slow);
    await queue.updateOne({ _id: slow }, { $set: { 'residencyWatch.until': new Date(0) } });
    await a['checkRecent'](slow);
    assert.equal((await queue.findOne({ _id: slow }))?.residencyWatch, undefined);
  } finally {
    for (const k of ['SUBSCRIPTION_CHECKOUT_RECOVERY', 'SUBSCRIPTIONS_RESIDENCY_PUBLIC_SCAN_MODE']) {
      if (old[k] === undefined) delete process.env[k]; else process.env[k] = old[k];
    }
    await local.dropDatabase();
    await db.close();
  }
});
