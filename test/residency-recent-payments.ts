import * as assert from 'node:assert/strict';
import { mock } from 'node:test';
import { VivaAdminService } from '../src/integrations/viva/viva-admin.service';
import { ResidencyPublicPaymentWorker } from '../src/subscriptions/residency-public-payment.worker';
import { CheckoutRecovery } from '../src/subscriptions/checkout-recovery';
import { RESIDENCY_PRODUCT_ID } from '../src/subscriptions/residency-booking-policy';
import { newTournamentPurchase } from './residency-provider-sync.test';

const advance = async (ms: number) => {
  mock.timers.tick(ms);
  await new Promise<void>(resolve => setImmediate(resolve));
};

async function checkPages() {
  const service: any = new VivaAdminService();
  service.requireAccessToken = async () => 'synthetic';
  service.getResolvedSettings = async () => ({ config: { baseUrl: 'https://api.vivacrm.ru' } });
  const since = Date.now() - 60_000;
  const row = (n: number, when: number) => ({
    ...newTournamentPurchase().transaction, id: 'test-' + n, possibleDoublePayment: false, transactionRefunds: [],
    createDate: new Date(since - 86400000).toISOString(), paymentDate: new Date(when).toISOString()
  });
  const page = (content: any[], total = content.length) => ({ number: 0, numberOfElements: content.length,
    totalElements: total, totalPages: Math.ceil(total / 10), last: total <= 10, content });
  const old = Array.from({ length: 10 }, (_, n) => row(n, since - n - 1));
  let response = (_id: string): any => page(old, 474);
  let count = 0, requests = 0;
  const fetchBefore = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    const u = new URL(String(url)), q = u.searchParams;
    assert.equal(init?.method, 'GET');
    assert.equal(u.origin, 'https://api.vivacrm.ru');
    const studio = q.get('studioId');
    if (studio) {
      requests++;
      assert.equal(u.pathname, '/api/v1/transactions');
      assert.deepEqual(Object.fromEntries(q), { studioId: studio, productIds: RESIDENCY_PRODUCT_ID,
        status: 'PAID', sort: 'paymentDate,DESC', size: '10', page: '0' });
    } else assert.equal(u.pathname, '/api/v1/studios');
    const result = new Response(JSON.stringify(studio ? response(studio)
      : { ...page(Array.from({ length: count }, (_, n) => ({ id: 'studio-' + n }))), totalPages: 1, last: true }), { status: 200 });
    return Object.defineProperty(result, 'url', { value: u.href });
  };
  const read = async (studios = 1) => {
    count = studios;
    return service.recentResidencyPayments(count, 'studio-0', since, Date.now() + 30_000, new AbortController().signal);
  };
  try {
    assert.deepEqual(await read(28), { payments: [], since });
    assert.equal(requests, 28);
    // One older invoice paid late, including ties on the inclusive lower edge and a duplicate studio.
    const recent = [row(100, since + 1), row(101, since), row(102, since)];
    response = () => page([...recent, ...old.slice(0, 7)], 474);
    const payments = (await read(2)).payments;
    assert.deepEqual(payments.map((r: any) => r.transactionId), ['test-100', 'test-101', 'test-102']);
    assert.equal(payments[2].listed.paidAt, since);
    response = id => page([{ ...recent[0], client: { id: 'owner-' + id } }]);
    await assert.rejects(read(2));
    response = id => page([row(100, id === 'studio-0' ? since : since - 1)]);
    await assert.rejects(read(2));
    for (const invalid of [
      page(Array.from({ length: 10 }, (_, n) => row(n, since)), 11), // tie crosses page
      page([recent[1], recent[0]]), page([recent[0], recent[0]]), page([recent[0]], 24), page([{ ...old[0], products: [] }]),
      { ...page(old, 474), last: true }, { ...page(old), number: 1 },
      ...[{ paymentDate: null }, { paymentDate: '2026-01-01T00:00:00' }, { paymentDate: '2099-12-01T00:00:00Z' },
        { status: 'UNPAID' }, { products: [] }].map(patch => page([{ ...recent[0], ...patch }]))
    ]) {
      response = () => invalid;
      await assert.rejects(read());
    }
    const before = requests;
    response = () => { throw new DOMException('timeout', 'TimeoutError'); };
    await assert.rejects(read());
    assert.equal(requests - before, 1, 'no nested delta retry');
    await assert.rejects(service.recentResidencyPayments(1, 'studio-0', NaN, Date.now() + 3000, new AbortController().signal));
    assert.equal(requests - before, 1);
  } finally { globalThis.fetch = fetchBefore; }
}

async function checkScheduler(scenario: string) {
  const start = Date.now();
  mock.timers.enable({ apis: ['Date', 'setTimeout'], now: start });
  const logs: any[] = [];
  let full = 0, hints = 0, grants = 0, policy: string | null = 'v2', checked = false, disputed = false;
  const ref = { transactionId: 'old', clientId: 'owner', listed: { paidAt: start - 500, until: start + 86400000 } };
  const next = { ...ref, transactionId: 'new' };
  const viva = {
    async scanResidencyTransactions() {
      full++;
      if (scenario === 'failed' && full === 1) throw Error('unavailable');
      if (scenario === 'unapproved-expired') return [ref, { ...next, listed: undefined }];
      return [ref];
    },
    async readResidencyPaymentCandidate() {
      return { eligible: false, paidAt: start - 86400000, until: start + 86400000,
        clientSubscriptionId: 'expired', expiredDigest: 'proof' };
    },
    async recentResidencyPayments(_studios: number, _studioId: string, since: number, _until: number, signal: AbortSignal) {
      hints++;
      assert.equal(since, start - 60_000);
      if (scenario === 'clock-back') mock.timers.setTime(start - 600_000);
      if (scenario === 'stop-mid-poll') policy = null;
      if (scenario === 'stuck') return new Promise(() => {});
      if (scenario === 'shutdown') return new Promise((_res, reject) => signal.addEventListener('abort', () => reject(Error())));
      return { since, payments: scenario === 'quiet' ? [] : [next] };
    }
  };
  const owner = {
    expiredPaymentEvidence: async () => ({ purchase: 'unapproved', proof: 'proof', until: 'test' }),
    settledPublicPayments: async (refs: typeof ref[]) => {
      if (refs.includes(next)) checked = true;
      return new Map(refs.filter(r => !(scenario === 'missing' && r === next)).map(r => [r.transactionId, 'receipt']));
    },
    reconcilePublicPayment: async () => { grants++; throw Error('delta must not issue'); }
  };
  const checkout = {
    residencyWatchReady: () => scenario !== 'disabled',
    residencyDisputes: async (ids: string[]) => new Set((scenario === 'dispute' || disputed) && ids.includes('new') ? ['new'] : [])
  };
  const control = require('../src/subscriptions/residency-admission-control');
  const key = mock.method(control, 'continuousResidencyScanKey', async () => policy);
  const scope = mock.method(control, 'residencyPaymentRechecks', async () => {
    if (checked && scenario === 'late-dispute') disputed = true;
    return [];
  });
  const gifts = mock.method(control, 'freeResidencyScope', async () => null);
  const worker = new ResidencyPublicPaymentWorker(viva as any, owner as any, checkout as any);
  const log = (line: string) => logs.push(JSON.parse(line));
  Object.assign(worker, { logger: { log, warn: log, error: log } });
  try {
    worker.onModuleInit();
    await advance(0);
    assert.equal(full, 1);
    if (scenario === 'stop') policy = null;
    await advance(30_000);
    if (scenario === 'shutdown') { worker.onModuleDestroy(); await advance(200_000); assert.equal(full, 1); return; }
    if (scenario === 'stuck') { await advance(60_000); assert.equal(full, 2); }
    if (['quiet', 'covered'].includes(scenario)) {
      assert.equal(full, 1);
      assert.equal(logs.filter(l => l.type === 'residency_public_viva').length, 1);
      assert.equal(logs.at(-1).outcome, 'COVERED');
      await advance(119_999);
      assert.equal(full, 1);
      await advance(1);
    }
    assert.equal(full, 2, scenario);
    assert.equal(hints, ['disabled', 'failed', 'stop', 'unapproved-expired'].includes(scenario) ? 0 : 1);
    if (scenario === 'unapproved-expired') assert.equal(logs[0].expiredCandidates, 1);
    assert.equal(grants, 0);
    assert.equal(logs.filter(l => l.type === 'residency_public_viva').length, 2);
    assert.ok(!JSON.stringify(logs).includes('owner'));
  } finally {
    worker.onModuleDestroy();
    key.mock.restore(); scope.mock.restore(); gifts.mock.restore();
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
    const checkout = Object.create(CheckoutRecovery.prototype);
    Object.assign(checkout, { residency: {}, recentTimer: {}, lastWatchRestore: Date.now() - 61_000 });
    assert.equal(checkout.residencyWatchReady(), false);
    checkout.lastWatchRestore = Date.now();
    assert.equal(checkout.residencyWatchReady(), true);
    checkout.stopping = true;
    assert.equal(checkout.residencyWatchReady(), false);
    await checkPages();
    for (const scenario of ['quiet', 'covered', 'failed', 'disabled', 'stop', 'stop-mid-poll',
      'missing', 'dispute', 'late-dispute', 'unapproved-expired', 'clock-back', 'stuck', 'shutdown']) await checkScheduler(scenario);
    console.log('Residency paid-date prefix, late invoices, full fallback, deadline, shutdown and no delta grants PASS');
  } finally {
    for (const k of Object.keys(env)) {
      if (before[k] === undefined) delete process.env[k]; else process.env[k] = before[k];
    }
  }
}

if (require.main === module) testRecentResidencyPayments().catch(e => { console.error(e); process.exitCode = 1; });
