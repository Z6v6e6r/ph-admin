import { strict as assert } from 'node:assert';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { MongoClient } from 'mongodb';
import { CheckoutRecovery } from '../src/subscriptions/checkout-recovery';
import { products } from '../src/subscriptions/checkout-policy';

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
    Object.assign(svc, { db: () => local, queue: () => queue, logger: { warn: (s: string) => alerts.push(s), log() {} } });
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

test('watch and dispute claims exclude one another, recover crashes and protect a newer receipt', async () => {
  const uri = process.env.RESIDENCY_TEST_MONGO_URI;
  if (!uri || !/^mongodb:\/\/127\.0\.0\.1:\d+\//.test(uri)) throw Error('Explicit loopback replica set required');
  const db = new MongoClient(uri);
  const local = db.db('test_watch_' + randomUUID().replace(/-/g, ''));
  const queue = local.collection<{ _id: string; [key: string]: any }>('lk_checkout_review_v1');
  const user = randomUUID(), tx = randomUUID(), sub = randomUUID(), product = products.residency;
  const old = { ...process.env };
  const events: string[] = [];
  let entered!: () => void, release!: () => void, grants = 0, reads = 0, watchers = 0;
  const active = new Promise<void>(resolve => { entered = resolve; });
  const held = new Promise<void>(resolve => { release = resolve; });
  const offer = 'residency', at = new Date();
  const open = { offer, at, next: new Date(0), state: 'paid-review', started: at, open: true };
  const build = () => {
    const svc = new CheckoutRecovery({
      async readWatchedResidencyPayment(id: string) {
        watchers++;
        return { clientId: user, candidate: { paidAt: Date.now() - 1500, eligible: true, clientSubscriptionId: sub },
          receiptPaid: true };
      },
      async checkoutEvidence(id: string) {
        reads++;
        if (id !== tx) throw Error('provider timeout');
        return { transaction: {
          id, status: 'PAID', client: { id: user, phone: ['7', '900', '000', '00', '00'].join('') },
          paymentMethod: 'WIDGET', toPay: 79000, sum: 79000, discount: 0, deposit: 0,
          products: [{ id: product, type: 'SUBSCRIPTION', count: 1, cost: 79000, discount: 0 }],
          paymentDate: new Date(Date.now() - 5000).toISOString(), createDate: new Date(Date.now() - 10000).toISOString(),
          transactionFormat: 'SUBSCRIPTION', paymentLegs: [{ amountKopecks: 79000, source: 'CARD_ONLINE' }],
          possibleDoublePayment: false, transactionRefunds: [], cardPaymentInfo: { status: 'CONFIRMED' }
        }, rights: [{ subscriptionId: sub, transactionId: id, productId: product, cost: 79000, status: 'NEW' }] };
      }
    } as never, { appendAudit: async () => {} } as never, {
      async reconcilePublicPayment(dto: any, activate: boolean, immediate: boolean) {
        assert.ok(activate && immediate);
        assert.equal(dto.providerClientId, user);
        grants++;
        entered();
        await held;
        return { active: true };
      }
    } as never);
    Object.assign(svc, { db: () => local, logger: { warn: (s: string) => events.push(s), log() {} } });
    return svc;
  };
  const a = build(), b = build();
  try {
    process.env.SUBSCRIPTION_CHECKOUT_RECOVERY = 'true';
    process.env.SUBSCRIPTIONS_RESIDENCY_PUBLIC_SCAN_MODE = 'activate';
    await queue.insertOne({ _id: tx, ...open });
    const first = a['reviewResidencyId']();
    await Promise.race([active, first.then(() => { throw Error('claim failed'); })]);
    await b.recheckOwnedPayment(user, tx);
    await b['checkRecent'](tx);
    await b['reviewDueResidency']();
    assert.equal(watchers, 0);
    assert.equal(reads, 1);
    assert.equal(grants, 1);
    const inFlight = (await queue.findOne({ _id: tx }))!;
    assert.equal(inFlight.residencyWatch, undefined);
    assert.ok(inFlight.residencyReviewUntil instanceof Date);
    assert.equal(inFlight.state, 'paid-review');
    // Simulate a successor after lease loss. The old claimant cannot close its dispute.
    await queue.updateOne({ _id: tx }, { $set: { next: new Date(0), residencyReviewUntil: new Date(0) } });
    await b['watchResidency'](user, tx, 'lookup');
    release();
    assert.equal(await first, false);
    assert.ok((await queue.findOne({ _id: tx }))?.residencyWatch);
    await a['reviewDueResidency']();
    assert.equal(reads, 1);
    await b['checkRecent'](tx);
    const paid = (await queue.findOne({ _id: tx }))!;
    assert.deepEqual([paid.state, paid.open, paid.residencyWatch, paid.residencyReviewUntil],
      ['paid', false, undefined, undefined]);
    await a['reviewDueResidency']();
    assert.equal(reads, 1, 'closed receipt was re-read');
    assert.equal(watchers, 1);
    const disputed = randomUUID();
    await queue.insertOne({ ...open, _id: disputed, residencyReviewUntil: new Date(0) });
    await Promise.all([a['reviewDueResidency'](), b['reviewDueResidency']()]);
    const failed = (await queue.findOne({ _id: disputed }))!;
    assert.deepEqual([failed.state, failed.open, failed.residencyReviewUntil], ['paid-review', true, undefined]);
    assert.ok(failed.next > at);
    assert.equal(reads, 2);
    assert.ok(events.includes('RESIDENCY_REVIEW_READ_INCOMPLETE'));
    assert.equal(grants, 2);
    const closed = randomUUID();
    await queue.insertOne({ ...open, _id: closed, closedAt: at });
    await a['watchResidency'](user, closed, 'created');
    await a['checkRecent'](closed);
    assert.equal(grants, 2, 'closed receipt must veto issuance');
    assert.equal((await queue.findOne({ _id: closed }))?.open, true);
  } finally {
    release();
    await Promise.all([a.onModuleDestroy(), b.onModuleDestroy()]);
    for (const k of ['SUBSCRIPTION_CHECKOUT_RECOVERY', 'SUBSCRIPTIONS_RESIDENCY_PUBLIC_SCAN_MODE']) {
      if (old[k] === undefined) delete process.env[k]; else process.env[k] = old[k];
    }
    await local.dropDatabase();
    await db.close();
  }
});
