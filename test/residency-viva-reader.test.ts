import 'reflect-metadata';
import { testRecentResidencyPayments } from './residency-recent-payments';
import { mock } from 'node:test';
import { ResidencyPublicPaymentWorker } from '../src/subscriptions/residency-public-payment.worker';
import * as assert from 'node:assert/strict';
import { VivaAdminService } from '../src/integrations/viva/viva-admin.service';
import { RESIDENCY_PRODUCT_ID } from '../src/subscriptions/residency-booking-policy';
import { actor, newTournamentPurchase, providerFixture } from './residency-provider-sync.test';

async function advance(ms: number) {
  mock.timers.tick(ms);
  await new Promise<void>(resolve => setImmediate(resolve));
}

async function main() {
  await testRecentResidencyPayments();
  const oldFetch = globalThis.fetch, oldFlag = process.env.SUBSCRIPTIONS_RESIDENCY_SYNC_ENABLED;
  const oldQuoteFlag = process.env.SUBSCRIPTIONS_RESIDENCY_QUOTE_CONTEXT_ENABLED;
  process.env.SUBSCRIPTIONS_RESIDENCY_SYNC_ENABLED = 'true';
  const service: any = new VivaAdminService();
  service.requireAccessToken = async () => 'synthetic-admin-token';
  service.getResolvedSettings = async () => ({ config: { baseUrl: 'https://api.vivacrm.ru' } });
  const input = { clientId: actor.providerClientId, clientSubscriptionId: 'subscription:residency-test', studioId: 'studio:test' };
  const product = { id: RESIDENCY_PRODUCT_ID, productType: 'SUBSCRIPTION', validityDays: 30, hasStudioLimitation: false, availableStudios: [] };
  let cases = 0;
  const page = (rows: any[], number = 0, total = rows.length, pages = rows.length ? 1 : 0) =>
    ({ content: rows, number, numberOfElements: rows.length, totalElements: total, totalPages: pages, last: number + 1 >= pages });
  async function run(transform: (path: string, body: any) => any = (_p, b) => b,
    options: { redirect?: boolean; status?: number; quote?: boolean } = {}) {
    const calls: string[] = [];
    globalThis.fetch = (async (url: any, init: any) => {
      const parsed = new URL(String(url)); calls.push(parsed.pathname);
      assert.equal(parsed.origin, 'https://api.vivacrm.ru'); assert.equal(init.method, 'GET'); assert.equal(init.redirect, 'error');
      assert.equal(init.headers.Authorization, 'Bearer synthetic-admin-token'); assert.ok(init.signal);
      let body: any;
      if (parsed.pathname.startsWith('/api/v1/products/subscriptions/')) body = { ...product };
      else if (parsed.pathname === `/api/v1/clients/${encodeURIComponent(input.clientId)}/subscriptions`) body = page([providerFixture().subscription]);
      else if (parsed.pathname === `/api/v1/transactions/${encodeURIComponent('transaction:residency-test')}`) body = providerFixture().transaction;
      else assert.fail('Unexpected provider route: ' + parsed.pathname);
      body = transform(parsed.pathname + parsed.search, body);
      const response = new Response(typeof body === 'string' ? body : JSON.stringify(body), { status: options.status || 200 });
      Object.defineProperty(response, 'url', { value: options.redirect ? 'https://evil.example/' : String(url) });
      return response;
    }) as any;
    const result = options.quote ? await service.readResidencyQuoteEvidence(input) : await service.readResidencySubscriptionEvidence(input);
    return { result, calls };
  }
  try {
    for (const sync of [false, true]) {
      for (const quote of [false, true]) {
        process.env.SUBSCRIPTIONS_RESIDENCY_SYNC_ENABLED = String(sync);
        process.env.SUBSCRIPTIONS_RESIDENCY_QUOTE_CONTEXT_ENABLED = String(quote);
        let authCalls = 0;
        service.requireAccessToken = async () => { authCalls++; return 'synthetic-admin-token'; };
        for (const isQuote of [false, true]) {
          const before = authCalls;
          const read = run(undefined, { quote: isQuote });
          if (isQuote ? quote : sync) {
            assert.equal((await read).calls.length, 3);
            assert.equal(authCalls, before + 1);
          } else {
            const code = isQuote ? 'RESIDENCY_QUOTE_CONTEXT_DISABLED' : 'RESIDENCY_SYNC_PROVIDER_UNAVAILABLE';
            await assert.rejects(read, error => (error as any).getResponse()?.code === code);
            assert.equal(authCalls, before);
          }
          cases++;
        }
        if (!sync) {
          const before = authCalls;
          await assert.rejects(service.scanResidencyTransactions(1, input.studioId, Date.now() + 5000),
            error => (error as any).getResponse()?.code === 'RESIDENCY_SYNC_PROVIDER_UNAVAILABLE');
          assert.equal(authCalls, before);
          cases++;
        }
      }
    }
    // Both worker GET paths must forward cancellation to fetch and suppress retries.
    for (const list of [true, false]) {
      const cancel = new AbortController();
      let requests = 0;
      globalThis.fetch = async (_url, init) => {
        requests++;
        assert.equal(init?.method, 'GET');
        const signal = init?.signal!;
        return new Promise<Response>((_, reject) => {
          signal.addEventListener('abort', () => reject(signal.reason), { once: true });
          cancel.abort();
          assert.ok(signal.aborted);
        });
      };
      const operation = list
        ? service.scanResidencyTransactions(1, input.studioId, Date.now() + 5000, cancel.signal)
        : service.readResidencyPaymentCandidate({ clientId: 'fixture', transactionId: 'fixture' },
            Date.now() + 5000, false, cancel.signal);
      await assert.rejects(operation, (error: Error) => error.name === 'AbortError');
      assert.equal(requests, 1);
      cases++;
    }
    // A slow studio must not idle the other slot or reorder the worker's candidates.
    for (const conflict of [false, true]) {
      const studios = [input.studioId, 'studio:two', 'studio:three', 'studio:four'].map(id => ({ id }));
      let release!: () => void;
      const gate = new Promise<void>(resolve => { release = resolve; });
      const started: string[] = [];
      let active = 0, peak = 0;
      globalThis.fetch = (async (url: string, init: RequestInit) => {
        assert.equal(init.method, 'GET');
        const id = new URL(url).searchParams.get('studioId');
        if (id) {
          started.push(id);
          peak = Math.max(peak, ++active);
          if (id === input.studioId) await gate;
          active--;
        }
        const body = id ? [{ id: conflict ? 'shared' : 'tx-' + id, clientId: id, status: 'PAID',
          products: [{ id: RESIDENCY_PRODUCT_ID }] }] : studios;
        const response = new Response(JSON.stringify(page(body)));
        Object.defineProperty(response, 'url', { value: url });
        return response;
      }) as any;
      const discovery = service.scanResidencyTransactions(studios.length, input.studioId, Date.now() + 5000);
      await new Promise<void>(resolve => setImmediate(resolve));
      const concurrent = started.slice();
      release();
      if (conflict) {
        await assert.rejects(discovery, error =>
          (error as any).getResponse()?.code === 'RESIDENCY_SYNC_TRANSACTION_LIST_DRIFT');
        assert.equal(started.length, 3);
      } else {
        assert.deepEqual(await discovery, studios.map(({ id }) => ({ transactionId: 'tx-' + id, clientId: id })));
        assert.deepEqual(concurrent, studios.map(({ id }) => id));
      }
      assert.deepEqual([peak, active], [2, 0]);
      cases++;
    }
    // The old pair barrier spends 14 * 4.4s per refresh on these skewed lists.
    // Exercise the real paginator and worker together; all GETs and bindings are synthetic.
    {
      const studios = Array.from({ length: 28 }, (_, i) => ({ id: 'studio:' + i }));
      const cohort = Array.from({ length: 459 }, (_, i) => ({ id: 'tx:' + i, status: 'PAID',
        clientId: 'owner:' + i, products: [{ id: RESIDENCY_PRODUCT_ID }] }));
      const order: string[] = [];
      const reads = new Set<string>();
      globalThis.fetch = (async (url: string, init: RequestInit) => {
        assert.equal(init.method, 'GET');
        const id = new URL(url).searchParams.get('studioId');
        const index = studios.findIndex(s => s.id === id);
        if (id) {
          assert.ok(index >= 0);
          await new Promise(resolve => setTimeout(resolve, index % 2 ? 400 : 4400));
        }
        const body = id ? cohort.filter((_, n) => n % studios.length === index) : studios;
        const response = new Response(JSON.stringify(page(body)));
        Object.defineProperty(response, 'url', { value: url });
        return response;
      }) as any;
      const worker = new ResidencyPublicPaymentWorker({
        scanResidencyTransactions: service.scanResidencyTransactions.bind(service),
        readResidencyPaymentCandidate: async ({ transactionId }: { transactionId: string }) => {
          assert.ok(!reads.has(transactionId));
          reads.add(transactionId);
          mock.timers.setTime(Date.now() + 200);
          return { eligible: true, clientSubscriptionId: 'sub:' + transactionId,
            paidAt: Date.now() - 600000, until: Date.now() + 86400000 };
        },
      } as never, {
        reconcilePublicPayment: async ({ providerTransactionId }: { providerTransactionId: string }) => {
          order.push(providerTransactionId);
          mock.timers.setTime(Date.now() + 300);
          return { active: true, activated: false };
        }
      } as never);
      mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() });
      try {
        for (let cycle = 0; cycle < 2; cycle++) {
          const start = Date.now();
          reads.clear();
          order.length = 0;
          if (cycle) await advance(30000);
          for (;;) {
            let finished = false;
            const result = worker.runCycle({ studios: studios.length, studioId: studios[0].id,
              graceMinutes: 5, activate: true }).finally(() => { finished = true; });
            while (!finished && Date.now() - start < 480000) await advance(200);
            assert.ok(finished, 'missing full report within the eight-minute window');
            const scan = await result;
            if (scan.state === 'IN_PROGRESS') { await advance(5000); continue; }
            assert.equal(scan.state, 'CLEAR');
            assert.deepEqual([scan.confirmedPayments, scan.activeRights, scan.activated, scan.unverified],
              [cohort.length, cohort.length, 0, 0]);
            assert.deepEqual(order, studios.flatMap((_, i) =>
              cohort.filter((_, n) => n % studios.length === i).map(t => t.id)));
            assert.ok(Date.now() - start < 480000);
            break;
          }
        }
        cases++;
      } finally { mock.timers.reset(); }
    }
    // A cold sweep over 459 receipts must only open the new and disputed purchases.
    {
      const studios = Array.from({ length: 28 }, (_, i) => ({ id: 'studio:' + i }));
      const base = newTournamentPurchase().transaction;
      const instant = new Date(Date.now() - 600000).toISOString();
      const cohort = Array.from({ length: 459 }, (_, i) => ({ ...base, id: 'tx:' + i, possibleDoublePayment: false, transactionRefunds: [],
        createDate: instant, paymentDate: instant, client: { id: 'owner:' + i } }));
      globalThis.fetch = (async (url: string, init: RequestInit) => {
        assert.equal(init.method, 'GET');
        const id = new URL(url).searchParams.get('studioId');
        const index = studios.findIndex(s => s.id === id);
        const body = id ? cohort.filter((_, n) => n % studios.length === index) : studios;
        const response = new Response(JSON.stringify(page(body)));
        Object.defineProperty(response, 'url', { value: url });
        return response;
      }) as any;
      const settings = { studios: studios.length, studioId: studios[0].id, graceMinutes: 5, activate: true };
      const opened: string[] = [];
      const disputes = new Set(['tx:457']);
      let reopen = false, batch = 0, queueError = false;
      const worker = new ResidencyPublicPaymentWorker({
        scanResidencyTransactions: service.scanResidencyTransactions.bind(service),
        readResidencyPaymentCandidate: async ({ transactionId }: { transactionId: string }) => {
          opened.push(transactionId);
          return { eligible: true, clientSubscriptionId: 'sub:' + transactionId,
            paidAt: Date.parse(instant), until: Date.now() + 86400000 };
        }
      } as never, {
        settledPublicPayments: async (refs: { transactionId: string }[]) => {
          // A dispute arrives during the final local read, after the last detail was checked.
          if (reopen && ++batch === 2) disputes.add('tx:3');
          return new Map(refs.filter(r => r.transactionId !== 'tx:458').map(r => [r.transactionId, 'stable']));
        },
        reconcilePublicPayment: async () => ({ active: true, activated: false })
      } as never, { residencyDisputes: async () => {
        if (queueError) throw Error('unavailable');
        return new Set(disputes);
      } } as never);
      const first = await worker.runCycle(settings);
      assert.deepEqual(opened.sort(), ['tx:457', 'tx:458']);
      assert.deepEqual([first.state, first.confirmedPayments, first.activeRights, first.settledPayments,
        first.activated, first.unverified], ['CLEAR', 459, 459, 457, 0, 0]);
      cohort[0].transactionRefunds = [{ status: 'PENDING' }];
      cohort[1].possibleDoublePayment = true;
      cohort[2].cardPaymentInfo = { status: 'NEW' };
      opened.length = 0;
      reopen = true;
      assert.equal((await worker.runCycle(settings)).state, 'INCOMPLETE_SCAN');
      assert.deepEqual(opened.sort(), ['tx:0', 'tx:1', 'tx:2', 'tx:457', 'tx:458']);
      opened.length = 0;
      assert.equal((await worker.runCycle(settings)).settledPayments, 453);
      assert.ok(opened.includes('tx:3'));
      opened.length = 0;
      queueError = true;
      assert.equal((await worker.runCycle(settings)).state, 'INCOMPLETE_SCAN');
      assert.equal(opened.length, 0);
      assert.equal((await worker.runCycle({ ...settings, activate: false })).settledPayments, 0);
      assert.equal(opened.length, 459);
      cases++;
    }
    // Both streams drain after a failure, without starting more studios.
    for (const reject of [true, false]) {
      let active = 0, max = 0, requests = 0;
      const studios = [input.studioId, 'studio:two', 'studio:three'].map(id => ({ id }));
      globalThis.fetch = (async (url: string, init: RequestInit) => {
        assert.equal(init.method, 'GET');
        const list = url.includes('/transactions?');
        if (list) {
          requests++;
          max = Math.max(max, ++active);
          await new Promise(resolve => setTimeout(resolve, 5));
          active--;
        }
        const response = new Response(JSON.stringify(page(list ? [] : studios)),
          { status: reject && new URL(url).searchParams.get('studioId') === input.studioId ? 403 : 200 });
        Object.defineProperty(response, 'url', { value: url });
        return response;
      }) as any;
      const discovery = service.scanResidencyTransactions(3, input.studioId, Date.now() + 30000);
      if (reject) await assert.rejects(discovery);
      else assert.deepEqual(await discovery, []);
      assert.deepEqual([active, max, requests], [0, 2, reject ? 2 : 3]);
      cases++;
    }
    globalThis.fetch = (async (url: string) => {
      const studio = new URL(url).searchParams.get('studioId');
      if (studio === input.studioId) throw new DOMException('timeout', 'TimeoutError');
      const response = new Response(JSON.stringify(page([{ id: input.studioId }, { id: 'studio:second' }])),
        { status: studio ? 403 : 200 });
      Object.defineProperty(response, 'url', { value: url });
      return response;
    }) as any;
    await assert.rejects(service.scanResidencyTransactions(2, input.studioId, Date.now() + 5000),
      error => (error as any).getResponse()?.code === 'RESIDENCY_SYNC_PROVIDER_UNAVAILABLE');
    cases++;
    for (const failure of ['timeout', 'gateway', 'permanent', 'malformed', 'repeated']) {
      const paths: string[] = [];
      globalThis.fetch = (async (url: string, init: RequestInit) => {
        assert.equal(init.method, 'GET');
        paths.push(url);
        const studios = url.includes('/studios?');
        const fail = !studios && (paths.length === 2 || failure === 'repeated');
        if (fail && failure === 'timeout') throw new DOMException('timeout', 'TimeoutError');
        const response = new Response(JSON.stringify(studios ? page([{ id: input.studioId }])
          : fail && failure === 'malformed' ? { ...page([]), last: false } : page([])),
        { status: fail && failure !== 'malformed' ? failure === 'permanent' ? 403 : 503 : 200 });
        Object.defineProperty(response, 'url', { value: url });
        return response;
      }) as any;
      const scan = service.scanResidencyTransactions(1, input.studioId, Date.now() + 5000);
      if (['timeout', 'gateway'].includes(failure)) assert.deepEqual(await scan, []);
      else await assert.rejects(scan);
      assert.equal(paths.length, ['malformed', 'permanent'].includes(failure) ? 2 : 3);
      if (paths.length === 3) assert.equal(paths[1], paths[2]);
      cases++;
    }
    let result = await run(); assert.equal(result.calls.length, 3); assert.equal(result.result.subscription.subscriptionId, input.clientSubscriptionId);
    assert.ok(result.result.productEvidenceRef.startsWith('evidence:residency-product:')); cases++;
    result = await run((p, b) => {
      if (!p.includes('/clients/')) return b;
      if (p.endsWith('page=0')) return page([{ subscriptionId: 'subscription:other' }], 0, 2, 2);
      return page([providerFixture().subscription], 1, 2, 2);
    }); assert.equal(result.calls.length, 4); cases++;
    for (const transform of [
      (p: string, b: any) => p.includes('/clients/') ? page([]) : b,
      (p: string, b: any) => p.includes('/clients/') ? { ...b, number: 1 } : b,
      (p: string, b: any) => p.includes('/clients/') ? { ...b, totalElements: 2 } : b,
      (p: string, b: any) => p.includes('/clients/') ? { ...b, numberOfElements: 2 } : b,
      (p: string, b: any) => p.includes('/clients/') ? page([providerFixture().subscription, providerFixture().subscription]) : b,
      (p: string, b: any) => p.includes('/clients/') ? { ...b, last: false } : b,
      (p: string, b: any) => p.includes('/clients/') ? { ...b, content: [{ subscriptionId: input.clientSubscriptionId, id: 'subscription:conflict' }] } : b,
      (p: string, b: any) => p.includes('/products/') ? { ...b, id: 'product:foreign' } : b,
      (p: string, b: any) => p.includes('/products/') ? { ...b, validityDays: 31 } : b,
      (p: string, b: any) => p.includes('/products/') ? { ...b, hasStudioLimitation: true } : b,
      (p: string, b: any) => p.includes('/products/') ? 'x'.repeat(1048577) : b,
      (p: string, b: any) => p.includes('/transactions/') ? 'invalid-json-private-body' : b
    ]) { await assert.rejects(run(transform)); cases++; }
    await assert.rejects(run(undefined, { redirect: true })); cases++;
    await assert.rejects(run(undefined, { status: 503 })); cases++;
    process.env.SUBSCRIPTIONS_RESIDENCY_SYNC_ENABLED = 'false'; await assert.rejects(service.readResidencySubscriptionEvidence(input)); cases++;
    process.env.SUBSCRIPTIONS_RESIDENCY_QUOTE_CONTEXT_ENABLED = 'false';
    await assert.rejects(run(undefined, { quote: true })); cases++;
    process.env.SUBSCRIPTIONS_RESIDENCY_QUOTE_CONTEXT_ENABLED = 'true';
    result = await run((p, b) => p.includes('/clients/') ? page([
      { subscriptionId: 'subscription:ra-fixture', transactionId: 'transaction:ra-fixture' }, providerFixture().subscription
    ]) : b, { quote: true });
    assert.equal(result.result.subscription.subscriptionId, input.clientSubscriptionId);
    assert.equal(result.calls.length, 3);
    cases++;
    process.env.SUBSCRIPTIONS_RESIDENCY_SYNC_ENABLED = 'true';
    for (const phase of ['fetch', 'body', 'cancel']) {
      let signal: AbortSignal | undefined;
      const stall = () => new Promise<never>(() => {});
      globalThis.fetch = (async (url: string, init: RequestInit) => {
        signal = init.signal!;
        if (phase === 'fetch') return stall();
        return { url, redirected: false, status: phase === 'cancel' ? 503 : 200,
          body: { cancel: stall, getReader: () => ({ read: stall, releaseLock() {} }) } };
      }) as any;
      const started = Date.now();
      const warnings: string[] = [];
      const warn = service.logger.warn;
      service.logger.warn = (line: string) => warnings.push(line);
      try {
        await assert.rejects(service.scanResidencyTransactions(1, input.studioId, started + 80),
          (e: any) => e.getResponse()?.code === 'RESIDENCY_SYNC_SCAN_TRANSIENT');
      } finally { service.logger.warn = warn; }
      assert.equal(warnings.length, 1);
      const event = JSON.parse(warnings[0]);
      assert.equal(event.reason, 'TIMEOUT');
      assert.equal(typeof event.headersMs, phase === 'fetch' ? 'undefined' : 'number');
      assert.ok(Object.keys(event).every(k => ['type', 'resource', 'reason', 'headersMs', 'elapsedMs'].includes(k)));
      assert.ok(signal?.aborted && Date.now() - started < 1500);
      cases++;
    }
    service.getResolvedSettings = async () => ({ config: { baseUrl: 'https://evil.example' } });
    await assert.rejects(service.readResidencySubscriptionEvidence(input)); cases++;
    for (const phase of ['requireAccessToken', 'getResolvedSettings']) {
      service.requireAccessToken = async () => 'synthetic-admin-token';
      service.getResolvedSettings = async () => ({ config: { baseUrl: 'https://api.vivacrm.ru' } });
      service[phase] = () => new Promise(() => {});
      let calls = 0;
      globalThis.fetch = (async () => { calls++; throw Error('no request after expired setup'); }) as any;
      const started = Date.now();
      await assert.rejects(service.readResidencySubscriptionEvidence({ ...input, deadline: started + 25 }));
      assert.ok(Date.now() - started < 500, phase + ' must be bounded before provider HTTP');
      assert.equal(calls, 0); cases++;
    }
    console.log(`residency Viva GET-only reader/pagination/transport: ${cases} cases PASS`);
  } finally {
    globalThis.fetch = oldFetch;
    if (oldFlag === undefined) delete process.env.SUBSCRIPTIONS_RESIDENCY_SYNC_ENABLED; else process.env.SUBSCRIPTIONS_RESIDENCY_SYNC_ENABLED = oldFlag;
    if (oldQuoteFlag === undefined) delete process.env.SUBSCRIPTIONS_RESIDENCY_QUOTE_CONTEXT_ENABLED;
    else process.env.SUBSCRIPTIONS_RESIDENCY_QUOTE_CONTEXT_ENABLED = oldQuoteFlag;
  }
}
main().catch(e => { console.error(e); process.exitCode = 1; });
