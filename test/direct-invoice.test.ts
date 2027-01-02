import { reconcileSaved, savedCheck } from '../src/subscriptions/saved-checkout';
import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { createHash, randomUUID } from 'node:crypto';
import {
  directIntent,
  directInvoice,
  InvoiceJournal,
  MissingResidencyChecks,
  unavailable,
} from '../src/subscriptions/direct-invoice';
import { CheckoutController, CheckoutRecovery } from '../src/subscriptions/checkout-recovery';
import { products } from '../src/subscriptions/checkout-policy';
import { VivaAdminService } from '../src/integrations/viva/viva-admin.service';

const origin = 'https://padlhub.ru';
const actor = { id: randomUUID(), phone: ['7', '900', '000', '00', '00'].join('') };
const bearer = 'Bearer ' + randomUUID();
const ref = () => 'zero-' + randomUUID();
function body(offer = 'residency', paymentRef = ref()) {
  return {
    version: 1,
    offer,
    amountMinor: 79000,
    paymentRef,
    action: 'create',
    returnUrl: origin + '/sub_hab?phCheckoutReturn=' + offer,
  };
}
function fixture() {
  let row: InvoiceJournal | undefined;
  const posts: string[] = [],
    id = randomUUID(),
    other = randomUUID();
  const flags = { lostClaim: false, lostPost: false, lostSave: false, closed: false };
  const journal: any = {
    findOne: async (q: any) => (row?._id === q._id ? structuredClone(row) : null),
    insertOne: async (r: InvoiceJournal, opt: any) => {
      assert.equal(opt.writeConcern.w, 'majority');
      if (row) throw Error('duplicate');
      row = structuredClone(r);
      if (flags.lostClaim) throw Error('lost claim ACK');
      return { acknowledged: true, insertedId: r._id };
    },
    updateOne: async (q: any, u: any, opt: any) => {
      assert.equal(opt.writeConcern.w, 'majority');
      if (!row || q._id !== row._id || q.revision !== row.revision)
        return { acknowledged: true, matchedCount: 0, modifiedCount: 0 };
      if (u.$push) {
        assert.deepEqual(q.attempts, row.attempts);
        row.attempts.push(structuredClone(u.$push.attempts));
      } else {
        const i = row.attempts.length - 1;
        assert.deepEqual(q['attempts.' + i], row.attempts[i]);
        row.attempts[i].transactionId = u.$set['attempts.' + i + '.transactionId'];
      }
      row.revision++;
      if (flags.lostSave) throw Error('lost save ACK');
      return { acknowledged: true, matchedCount: 1, modifiedCount: 1 };
    },
  };
  const viva: any = {
    storefrontQuote: async (_auth: string, _phone: string, productId: string) => ({
      productId,
      sum: 79000,
      amount: 79000,
      discount: 0,
      at: Date.now(),
    }),
    createStorefrontWidget: async (auth: string, phone: string, product: string) => {
      assert.equal(auth, bearer);
      assert.equal(phone, actor.phone);
      posts.push(product);
      if (flags.lostPost) throw Error('lost POST');
      return { id: posts.length === 1 ? id : other, paymentUrl: 'https://pay.vivacrm.ru/not-returned' };
    },
    checkoutEvidence: async (tx: string, _: number, owner: string) => {
      assert.equal(owner, actor.id);
      if (!flags.closed) throw Error('no proof');
      return {
        transaction: {
          id: tx,
          status: 'UNPAID',
          client: actor,
          paymentMethod: 'WIDGET',
          products: [{ id: products.residency, type: 'SUBSCRIPTION', count: 1, cost: 79000, discount: 0 }],
          sum: 79000,
          discount: 0,
          toPay: 79000,
          deposit: 0,
          transactionFormat: 'SUBSCRIPTION',
          paymentLegs: [{ amountKopecks: 79000, source: 'CARD_ONLINE' }],
          paymentDueDate: new Date(Date.now() - 60000).toISOString(),
          createDate: new Date(Date.now() - 3600000).toISOString(),
          cardPaymentInfo: {
            status: 'REJECTED',
            declineOutcome: 'EXPIRED',
            declineReason: 'OTHER',
            declineMessage: null,
            paymentUrl: 'https://pay.vivacrm.ru/test',
            paymentId: 'test',
          },
          possibleDoublePayment: false,
          receiptPending: false,
          processingStatus: null,
          transactionRefunds: [],
          purchasedServices: [],
          receipts: [],
          executedSurcharges: [],
          paidByOtherSaleBookingIds: [],
        },
        rights: [],
      };
    },
  };
  const run = async (b: ReturnType<typeof body>, user = actor, lookup = false) => {
    const input = directIntent(
      lookup ? { ...b, action: 'lookup', returnUrl: undefined } : b,
      b.paymentRef,
      origin
    );
    assert.ok(input);
    return directInvoice(journal, viva, user, bearer, input);
  };
  return { run, posts, id, other, flags, saved: () => row, journal, viva };
}
test('four allowlisted offers recover the exact customer invoice without storing or returning a URL or token', async () => {
  for (const name of ['ra', 'residency', 'friendship-two-hours', 'energy5'] as const) {
    const f = fixture(),
      b = body(name);
    const one = await f.run(b);
    assert.deepEqual(one, {
      version: 1,
      offer: name,
      paymentRef: b.paymentRef,
      amountMinor: 79000,
      productId: products[name],
      transactionId: f.id,
    });
    assert.deepEqual(await f.run(b, actor, true), one);
    assert.deepEqual(await f.run(b), one);
    assert.deepEqual(await f.run({ ...b, amountMinor: 1 }), unavailable);
    assert.deepEqual(await f.run(b, { ...actor, id: randomUUID() }, true), unavailable);
    assert.deepEqual(await f.run(body(name), actor, true), unavailable);
    assert.deepEqual(f.posts, [products[name]]);
    for (const secret of [actor.phone, actor.id, bearer, b.paymentRef, 'https:'])
      assert.ok(!JSON.stringify(f.saved()).includes(secret));
  }
});
test('concurrent first claims, closed-order replacement and old ref replay never repeat a charge', async () => {
  const f = fixture(),
    b = body();
  await Promise.allSettled([f.run(b), f.run(b), f.run(body())]);
  assert.equal(f.posts.length, 1);
  await assert.rejects(f.run(body()), /no proof/);
  f.flags.closed = true;
  const next = body();
  await Promise.all([f.run(next), f.run(body())]);
  assert.equal(f.posts.length, 2);
  assert.deepEqual(((await f.run(b)) as any).transactionId, f.id);
  assert.equal(((await f.run(next, actor, true)) as any).transactionId, f.other);
  assert.equal(f.posts.length, 2);
});
test('lost dispatch ACK, provider timeout and lost save ACK preserve custody', async () => {
  for (const mode of ['lostClaim', 'lostPost', 'lostSave'] as const) {
    const f = fixture(),
      b = body();
    f.flags[mode] = true;
    await assert.rejects(f.run(b), /lost/);
    const retry = await f.run(b, actor, true);
    if (mode === 'lostSave') assert.equal((retry as any).transactionId, f.id);
    else {
      assert.deepEqual(retry, unavailable);
      assert.deepEqual(await f.run(b), unavailable);
      assert.deepEqual(await f.run(body()), unavailable);
    }
    assert.equal(f.posts.length, mode === 'lostClaim' ? 0 : 1);
  }
});
test('owner-only products, amounts, origin, idempotency and return URL are fenced', () => {
  const b = body();
  for (const fields of [
    { offer: 'friendship' },
    { offer: 'ra-boost' },
    { action: 'lookup' },
    { version: 2 },
    { amountMinor: 0 },
    { clientId: actor.id },
    { transactionId: randomUUID() },
    { returnUrl: origin + '/sub_hab?phCheckoutReturn=ra' },
    { returnUrl: origin + '.example/sub_hab?phCheckoutReturn=residency' },
    { returnUrl: b.returnUrl + '&token=fixture' },
  ])
    assert.equal(directIntent({ ...b, ...fields }, b.paymentRef, origin), null);
  assert.equal(directIntent(b, ref(), origin), null);
  assert.equal(directIntent(b, b.paymentRef, origin + '.example'), null);
});
test('controller denies missing bearer and preserves exact account scope', async () => {
  const enabled = process.env.SUBSCRIPTION_STOREFRONT_WIDGET_CREATE;
  const prev = process.env.SUBSCRIPTION_CHECKOUT_RECOVERY;
  process.env.SUBSCRIPTION_CHECKOUT_RECOVERY = 'true';
  try {
    const f = fixture(),
      b = body(),
      svc: any = new CheckoutRecovery(f.viva, {} as any);
    svc.profile = async (token: string) => (token === bearer ? actor : { ...actor, id: randomUUID() });
    svc.db = () => ({
      collection: (k: string) => {
        assert.equal(k, 'lk_storefront_invoice_v1');
        return f.journal;
      },
    });
    const controller = new CheckoutController(svc);
    delete process.env.SUBSCRIPTION_STOREFRONT_WIDGET_CREATE;
    assert.equal(
      ((await controller.invoice(bearer, b.paymentRef, origin, b)) as any).code,
      'INVOICE_CREATION_DISABLED'
    );
    process.env.SUBSCRIPTION_STOREFRONT_WIDGET_CREATE = 'true';
    await assert.rejects(controller.invoice('', b.paymentRef, origin, b));
    await controller.invoice(bearer, b.paymentRef, origin, b);
    assert.deepEqual(
      await controller.invoice('Bearer ' + randomUUID(), b.paymentRef, origin, {
        ...b,
        action: 'lookup',
        returnUrl: undefined,
      }),
      unavailable
    );
    assert.equal(f.posts.length, 1);
  } finally {
    if (enabled == null) delete process.env.SUBSCRIPTION_STOREFRONT_WIDGET_CREATE;
    else process.env.SUBSCRIPTION_STOREFRONT_WIDGET_CREATE = enabled;
    if (prev == null) delete process.env.SUBSCRIPTION_CHECKOUT_RECOVERY;
    else process.env.SUBSCRIPTION_CHECKOUT_RECOVERY = prev;
  }
});
test('widget transport sends one end-user request and rejects redirects', async () => {
  const before = global.fetch,
    seen: string[] = [];
  try {
    global.fetch = async (url, opts) => {
      seen.push(String(url));
      assert.equal(opts?.redirect, 'error');
      assert.equal(opts?.method, 'POST');
      assert.equal((opts?.headers as any).Authorization, bearer);
      assert.equal(new Headers(opts?.headers).get('user-agent'), 'PadlHub-LK-Subscription-Checkout/1.0');
      const data = JSON.parse(String(opts?.body));
      assert.equal(data.paymentMethod, 'WIDGET');
      assert.equal(data.products[0].id, products.ra);
      assert.equal(data.clientPhone, '+' + actor.phone);
      throw Error('ambiguous');
    };
    await assert.rejects(
      new VivaAdminService().createStorefrontWidget(bearer, actor.phone, products.ra, body('ra').returnUrl),
      /ambiguous/
    );
    assert.equal(seen.length, 1);
    assert.ok(seen[0].endsWith('/end-user/api/v1/iSkq6G/transactions'));
  } finally {
    global.fetch = before;
  }
});
test('stale, inconsistent, wrong product, altered amount and unconfirmed coupon never reach a dispatch claim', async () => {
  for (const patch of [
    { at: Date.now() - 6000 },
    { sum: 100 },
    { productId: products.ra },
    { amount: 100 },
    { discount: 0 },
  ]) {
    const f = fixture(),
      b = { ...body(), promoCode: 'PROMO' };
    f.viva.storefrontQuote = async () => ({
      at: Date.now(),
      productId: products.residency,
      amount: b.amountMinor,
      sum: 80000,
      discount: 1000,
      ...patch,
    });
    assert.equal(((await f.run(b)) as any).code, 'INVOICE_QUOTE_UNVERIFIED');
    assert.equal(f.saved(), undefined);
    assert.equal(f.posts.length, 0);
  }
});
test('authoritative quote transport distinguishes catalogue and coupon preview and rejects conflicting amounts', async () => {
  const before = global.fetch;
  try {
    let calls = 0;
    global.fetch = async (url, opts) => {
      calls++;
      assert.equal(opts?.redirect, 'error');
      assert.equal((opts?.headers as any).Authorization, bearer);
      assert.equal(new Headers(opts?.headers).get('user-agent'), 'PadlHub-LK-Subscription-Checkout/1.0');
      const promo = opts?.method === 'POST';
      if (promo) {
        assert.equal(String(url).endsWith('/transactions/preview'), true);
        const b = JSON.parse(String(opts?.body));
        assert.equal(b.promoCode, 'TEST');
        assert.equal(b.products[0].id, products.ra);
      } else assert.ok(String(url).endsWith('/products/subscriptions/' + products.ra));
      return {
        url: String(url),
        status: 200,
        json: async () =>
          promo
            ? { sum: 100, discount: 20, toPay: 80, toPayMinor: calls === 3 ? 81 : 80 }
            : { id: products.ra, cost: 100, discountPrice: 90 },
      } as Response;
    };
    const viva = new VivaAdminService();
    assert.equal((await viva.storefrontQuote(bearer, actor.phone, products.ra))?.amount, 90);
    assert.equal((await viva.storefrontQuote(bearer, actor.phone, products.ra, 'TEST'))?.amount, 80);
    assert.equal(await viva.storefrontQuote(bearer, actor.phone, products.ra, 'TEST'), null);
    assert.equal(calls, 3);
  } finally {
    global.fetch = before;
  }
});
test('simultaneous commands share only exact requests, losing claims do not trip the provider circuit', async () => {
  const prior = process.env.SUBSCRIPTION_CHECKOUT_RECOVERY;
  const enabled = process.env.SUBSCRIPTION_STOREFRONT_WIDGET_CREATE;
  process.env.SUBSCRIPTION_CHECKOUT_RECOVERY = process.env.SUBSCRIPTION_STOREFRONT_WIDGET_CREATE = 'true';
  try {
    const f = fixture(),
      b = body(),
      svc: any = new CheckoutRecovery(f.viva, {} as any);
    svc.profile = async () => actor;
    svc.db = () => ({ collection: () => f.journal });
    let quotes = 0;
    const quote = f.viva.storefrontQuote;
    f.viva.storefrontQuote = (...args: unknown[]) => {
      quotes++;
      return quote(...args);
    };
    const run = (input: typeof b) => svc.invoice(bearer, input.paymentRef, origin, input);
    const [first, repeat, altered, ...losers] = await Promise.all(
      [b, b, { ...b, amountMinor: 1 }, body(), body(), body(), body()].map(run)
    );
    assert.equal(first.transactionId, f.id);
    assert.deepEqual(repeat, first);
    assert.equal(altered.code, 'INVOICE_QUOTE_UNVERIFIED');
    assert.equal(quotes, 6);
    for (const result of losers) assert.deepEqual(result, unavailable);
    assert.deepEqual(await run(b), first);
    assert.equal(f.posts.length, 1);
  } finally {
    if (enabled == null) delete process.env.SUBSCRIPTION_STOREFRONT_WIDGET_CREATE;
    else process.env.SUBSCRIPTION_STOREFRONT_WIDGET_CREATE = enabled;
    if (prior == null) delete process.env.SUBSCRIPTION_CHECKOUT_RECOVERY;
    else process.env.SUBSCRIPTION_CHECKOUT_RECOVERY = prior;
  }
});

test('widget profile identifies the service, keeps buyer authorization and fails closed on rejection', async () => {
  const before = global.fetch;
  const service = new CheckoutRecovery(new VivaAdminService(), {} as any);
  let status = 200, profile: object = actor;
  try {
    global.fetch = async (url, opts) => {
      assert.ok(String(url).endsWith('/iSkq6G/profile'));
      assert.equal(opts?.redirect, 'error');
      const h = new Headers(opts?.headers);
      assert.equal(h.get('authorization'), bearer);
      assert.equal(h.get('user-agent'), 'PadlHub-LK-Subscription-Checkout/1.0');
      return { status, url: String(url), json: async () => profile } as Response;
    };
    assert.deepEqual(await service['profile'](bearer), actor);
    profile = { ...actor, mobile: 'invalid' };
    await assert.rejects(service['profile'](bearer));
    for (status of [401, 403, 503]) await assert.rejects(service['profile'](bearer));
  } finally {
    global.fetch = before;
  }
});

const missing = (b = body()) => {
  const lookup = { ...b, action: 'lookup', verifyMissing: true, returnUrl: undefined };
  const input = directIntent(lookup, b.paymentRef, origin);
  assert.ok(input);
  return input;
};
test('only explicit positive Residency lookup can verify an unjournalled reference', async () => {
  const input = missing();
  for (const patch of [{ offer: 'ra' }, { action: 'create', returnUrl: body().returnUrl },
    { amountMinor: 0 }, { verifyMissing: 'true' }, { promoCode: 'TEST' }]) {
    assert.equal(directIntent({ ...input, ...patch }, input.paymentRef, origin), null);
  }
  const f = fixture();
  const viva = new VivaAdminService();
  const paths: string[] = [];
  const page = (content: unknown[]) => ({ content, number: 0, numberOfElements: content.length,
    totalElements: content.length, totalPages: 1, last: true });
  const history = [{ id: randomUUID(), client: actor, products: [{ id: products.ra }, { id: 42 }] }];
  let partial = false;
  (viva as any).residencyAdminReader = async () => async (path: string) => {
    paths.push(path);
    if (path.includes('/transactions?')) return { ...page(history), totalElements: partial ? 2 : 1 };
    return page([]);
  };
  let now = 0;
  const checks = new MissingResidencyChecks(() => now);
  const check = () => directInvoice(f.journal, viva, actor, bearer, input, checks);
  assert.equal((await check() as any).state, 'recheck');
  now += 1499000;
  assert.equal((await check() as any).retryAfterSeconds, 1);
  assert.equal(paths.length, 2);
  now += 1000;
  const result = await check() as any;
  assert.deepEqual(result, { version: 1, offer: 'residency', paymentRef: input.paymentRef, amountMinor: 79000,
    productId: products.residency, state: 'no-open-invoice', checkedAt: result.checkedAt });
  assert.ok(Date.parse(result.checkedAt) <= Date.now());
  assert.equal(paths.length, 4);
  assert.ok(paths.every(path => path.startsWith('/api/v1/clients/' + actor.id + '/')));
  now += 31000;
  partial = true;
  await assert.rejects(check());
  assert.equal(f.saved(), undefined);
});

test('no local reset on unpaid, paid without issuance, active rights, unknown history or a racing claim', async () => {
  for (const mode of ['active', 'paid', 'right', 'closed', 'race', 'lost', 'known', 'wrong-owner', 'bad-line']) {
    const f = fixture(), b = body(), input = missing(b);
    f.flags.closed = true;
    const { transaction } = await f.viva.checkoutEvidence(f.id, 0, actor.id);
    if (mode === 'active') transaction.cardPaymentInfo.status = 'PENDING';
    if (mode === 'paid') transaction.status = 'PAID';
    if (mode === 'wrong-owner') transaction.client = { ...actor, id: randomUUID() };
    if (mode === 'bad-line') transaction.products = [{}];
    let reads = 0;
    f.viva.residencyInvoiceHistory = async () => {
      reads++;
      if (mode === 'race') await f.run(b);
      return { transactions: new Map([[f.id, transaction]]), rights: new Map(mode === 'right'
        ? [[randomUUID(), { productId: products.residency, status: 'NEW', transactionId: f.id }]] : []) };
    };
    if (mode === 'lost') {
      f.flags.lostPost = true;
      await assert.rejects(f.run(b));
    }
    if (mode === 'known') await f.run(b);
    const result = await directInvoice(f.journal, f.viva, actor, bearer, input, new MissingResidencyChecks()).catch(() => unavailable) as any;
    if (mode === 'closed') assert.equal(result.state, 'recheck');
    else if (mode === 'known') assert.equal(result.transactionId, f.id);
    else assert.deepEqual(result, unavailable, mode);
    assert.equal(reads, ['lost', 'known'].includes(mode) ? 0 : 1);
    assert.equal(f.posts.length, ['lost', 'known', 'race'].includes(mode) ? 1 : 0);
  }
});

test('late invoice visibility, interrupted observations and per-buyer/global admission', async () => {
  let clock = 0;
  const checks = new MissingResidencyChecks(() => clock);
  const fresh = async () => true;
  const f = fixture(), input = missing();
  let visible = false;
  f.viva.residencyInvoiceHistory = async () => ({
    transactions: visible ? new Map([[f.id, { id: f.id, client: actor, status: 'WAITING',
      products: [{ id: products.residency }] }]]) : new Map(),
    rights: new Map(),
  });
  const run = () => directInvoice(f.journal, f.viva, actor, bearer, input, checks);
  assert.equal((await run() as any).state, 'recheck');
  clock = 1500000;
  visible = true;
  assert.deepEqual(await run(), unavailable);
  visible = false;
  clock += 31000;
  assert.equal((await run() as any).state, 'recheck');
  assert.equal(f.posts.length, 0);

  let finish!: (result: boolean) => void;
  const waiting = new Promise<boolean>(resolve => { finish = resolve; });
  const one = checks.verify('a', 'ref', () => waiting);
  assert.equal(await checks.verify('a', 'changed', fresh), null);
  const two = checks.verify('b', 'ref', () => waiting);
  assert.equal(await checks.verify('c', 'ref', fresh), null);
  finish(true);
  assert.deepEqual(await Promise.all([one, two]), [1500000, 1500000]);
  assert.equal(await checks.verify('a', 'changed', fresh), null);
  clock += 1500000;
  const restarted = new MissingResidencyChecks(() => clock);
  assert.equal(await restarted.verify('a', 'ref', fresh), 1500000);
  await assert.rejects(checks.verify('a', 'ref', async () => { throw Error('read failed'); }));
  clock += 31000;
  assert.equal(await checks.verify('a', 'ref', fresh), 1500000);
});

function reconcileFixture(offer: string, exact = false) {
  const f = fixture();
  f.flags.closed = true;
  const paymentRef = ref();
  const b = { action: 'reconcile', version: 1, offer, paymentRef, amountMinor: 79000,
    ...(exact ? { transactionId: f.id } : {}) };
  const input = savedCheck(b, paymentRef, origin);
  assert.ok(input);
  let clock = 0, calls = 0, row: any = null;
  const checks = new MissingResidencyChecks(() => clock);
  const db: any = { collection: (name: string) => {
    assert.equal(name, offer === 'ra-boost' ? 'lk_ra_boost_checkout_ops' : 'lk_storefront_invoice_v1');
    return { findOne: async (_query: unknown, opts: any) => {
      assert.equal(opts.readConcern.level, 'majority');
      return structuredClone(row);
    } };
  } };
  const history: any = { transactions: new Map(), rights: new Map() };
  f.viva.residencyInvoiceHistory = async (id: string) => {
    assert.equal(id, actor.id); calls++;
    return history;
  };
  return { ...f, input, db, history, advance: () => { clock += 1500000; }, reads: () => calls,
    set: (v: any) => { row = v; },
    check: () => reconcileSaved(db, f.viva, actor, input, checks) };
}

test('reconciliation is disjoint from create and cannot act for an arbitrary owner, SKU or quota', async () => {
  const { input, viva, db, posts } = reconcileFixture('ra-boost');
  assert.equal(directIntent(input, input.paymentRef, origin), null);
  for (const patch of [{ offer: 'friendship' }, { offer: 'friendship-year' }, { offer: 'trk-leto' },
    { offer: '__proto__' }, { version: 2 }, { paymentRef: ref() }, { transactionId: randomUUID() },
    { returnUrl: origin }, { action: 'create' }, { clientId: actor.id }, { amountMinor: 0 }, { promoCode: 'TEST' }])
    assert.equal(savedCheck({ ...input, ...patch }, input.paymentRef, origin), null);
  assert.equal(savedCheck(input, input.paymentRef, origin + '.example'), null);
  const prev = process.env.SUBSCRIPTION_CHECKOUT_RECOVERY;
  process.env.SUBSCRIPTION_CHECKOUT_RECOVERY = 'true';
  try {
    const service: any = new CheckoutRecovery(viva, {} as any);
    service.db = () => db;
    service.profile = async (auth: string) => { assert.equal(auth, bearer); return actor; };
    const controller = new CheckoutController(service);
    await assert.rejects(controller.invoice('', input.paymentRef, origin, input));
    const r = await controller.invoice(bearer, input.paymentRef, origin, input) as any;
    assert.equal(r.state, 'recheck');
    assert.equal(r.productId, products['ra-boost']);
    assert.equal(posts.length, 0);
  } finally {
    if (prev === undefined) delete process.env.SUBSCRIPTION_CHECKOUT_RECOVERY;
    else process.env.SUBSCRIPTION_CHECKOUT_RECOVERY = prev;
  }
});

test('missing invoice: two complete observations for each direct offer, no retry writes or payment links', async () => {
  for (const key of ['ra', 'residency', 'energy5', 'friendship-two-hours', 'ra-boost', 'orbit',
    'academy', 'atlanty', 'patriots', 'vsk', 'topocraty', 'academy-promo', 'ra-promo', 'friendship-promo']) {
    const f = reconcileFixture(key);
    const first = await f.check() as any;
    assert.equal(first.state, 'recheck');
    assert.equal(first.retryAfterSeconds, 1500);
    assert.deepEqual(await f.check(), first);
    assert.equal(f.reads(), 1);
    f.advance();
    const final = await f.check() as any;
    assert.equal(final.state, 'no-open-invoice');
    assert.equal(final.offer, key);
    assert.equal(final.paymentRef, f.input.paymentRef);
    assert.equal(final.paymentUrl, undefined);
    assert.equal(f.reads(), 2);
    assert.equal(f.posts.length, 0);
  }
});

test('RA Boost: require the actual server order in Viva and veto races, active cards, ambiguous dispatch or entitlement', async () => {
  for (const mode of ['closed','missing','active','wrong-sku','wrong-buyer','paid','issued','race','dispatch','different-order']) {
    const f = reconcileFixture('ra-boost');
    const order = { kind: 'RA_BOOST_RB05_V1', state: 'ORDER', orderId: f.id, claim: randomUUID() };
    f.set(order);
    const { transaction: tx } = await f.viva.checkoutEvidence(f.id, 0, actor.id);
    tx.products[0].id = products['ra-boost'];
    f.history.transactions.set(f.id, tx);
    assert.equal((await f.check()).state, 'recheck');
    f.advance();
    if (mode === 'missing') f.history.transactions.clear();
    if (mode === 'active') tx.cardPaymentInfo.status = 'NEW';
    if (mode === 'wrong-sku') tx.products[0].id = products.ra;
    if (mode === 'wrong-buyer') tx.client = { ...actor, id: f.other };
    if (mode === 'paid') tx.status = 'PAID';
    if (mode === 'issued') f.history.rights.set(f.id, { transactionId: f.id, productId: products['ra-boost'], status: 'ACTIVE' });
    if (mode === 'dispatch') f.set({ ...order, state: 'DISPATCHING' });
    if (mode === 'different-order') f.set({ ...order, orderId: f.other });
    if (mode === 'race') f.viva.residencyInvoiceHistory = async () => {
      f.set({ ...order, claim: randomUUID() });
      return f.history;
    };
    const result = await f.check().catch(() => unavailable);
    if (mode === 'closed') assert.equal(result.state, 'no-open-invoice');
    else assert.deepEqual(result, unavailable, mode);
    assert.equal(f.posts.length, 0);
  }
});

test('journal in progress or already bound never produces an absence proof', async () => {
  const f = reconcileFixture('ra');
  for (const revision of [1, 2]) {
    f.set({ revision, tenant_id: 'iSkq6G', offer: 'ra', attempts: [{
      ref: createHash('sha256').update(f.input.paymentRef).digest('hex'), transactionId: f.id,
    }] });
    assert.deepEqual(await f.check(), unavailable);
  }
  assert.equal(f.reads(), 0);
});

test('club receipts require the correct owner, product, amount, exact transaction and terminal provider state', async () => {
  const f = reconcileFixture('academy', true);
  const fact = await f.viva.checkoutEvidence(f.id, 0, actor.id);
  fact.transaction.products[0].id = '9eb8a7a4-c195-492a-95e4-3fb82899ac10';
  f.viva.checkoutEvidence = async () => fact;
  assert.deepEqual(await f.check(), unavailable);
  f.history.transactions.set(f.id, fact.transaction);
  const receipt = await f.check() as any;
  assert.equal(receipt.state, 'closed');
  const second = { ...fact.transaction, id: f.other, cardPaymentInfo: { ...fact.transaction.cardPaymentInfo, status: 'NEW' } };
  f.history.transactions.set(f.other, second);
  assert.deepEqual(await f.check(), unavailable);
  f.history.transactions.delete(f.other);
  assert.equal(receipt.transactionId, f.id);
  assert.equal(receipt.paymentUrl, undefined);
  for (const patch of [{ id: f.other }, { client: { ...actor, id: f.other } }, { products: [] },
    { toPay: 1 }, { status: 'PAID' }, { possibleDoublePayment: true }, { receiptPending: true }]) {
    f.viva.checkoutEvidence = async () => ({ ...fact, transaction: { ...fact.transaction, ...patch } });
    assert.deepEqual(await f.check(), unavailable);
  }
});

test('journal restores a missing ID only for the unique latest reference, never a payment decision', async () => {
  for (const mode of ['exact', 'no-amount', 'wrong-amount', 'duplicate', 'superseded', 'incomplete']) {
    const f = reconcileFixture('ra');
    const entry = { ref: createHash('sha256').update(f.input.paymentRef).digest('hex'),
      transactionId: f.id, amount: mode === 'wrong-amount' ? 100 : 79000 };
    if (mode === 'no-amount') delete f.input.amountMinor;
    const attempts = [entry];
    if (mode === 'duplicate') attempts.push(entry);
    if (mode === 'superseded') attempts.push({ ...entry, ref: 'a'.repeat(64), transactionId: f.other });
    f.set({ tenant_id: 'iSkq6G', offer: 'ra', revision: mode === 'incomplete' ? 1 : attempts.length * 2, attempts });
    const result = await f.check() as any;
    if (['exact','no-amount'].includes(mode)) {
      assert.equal(result.state, 'bound');
      assert.equal(result.transactionId, f.id);
      assert.equal(result.amountMinor, 79000);
      assert.equal(result.paymentUrl, undefined);
    } else assert.deepEqual(result, unavailable);
    assert.equal(f.reads(), 0);
    assert.equal(f.posts.length, 0);
  }
});

test('legacy catalog is restricted to the signed-in buyer history and never queries a supplied ID', async () => {
  const f = reconcileFixture('academy', true);
  const sku = randomUUID();
  const body = { ...f.input, offer: 'catalog', productId: sku };
  delete body.amountMinor;
  const input = savedCheck(body, body.paymentRef, origin);
  assert.ok(input);
  for (const productId of [undefined, 'wrong', products.ra, products['ra-boost']]) {
    assert.equal(savedCheck({ ...body, productId }, body.paymentRef, origin), null);
  }
  assert.equal(savedCheck({ ...body, offer: 'ra' }, body.paymentRef, origin), null);
  const { transaction } = await f.viva.checkoutEvidence(f.id, 0, actor.id);
  f.viva.checkoutEvidence = async () => { throw new Error('must not fetch foreign ID'); };
  const check = () => reconcileSaved(f.db, f.viva, actor, input, new MissingResidencyChecks());
  assert.deepEqual(await check(), unavailable);
  f.history.transactions.set(f.id, transaction);
  assert.deepEqual(await check(), unavailable);
  transaction.products[0].id = sku;
  assert.equal((await check()).state, 'closed');
  assert.equal(f.posts.length, 0);
});

test('direct cabinet with no transaction needs two complete observations even for the monthly SKU', async () => {
  const f = reconcileFixture('academy');
  const body = { ...f.input, offer: 'catalog', productId: products.friendship };
  delete body.amountMinor;
  const input = savedCheck(body, body.paymentRef, origin);
  assert.ok(input);
  let now = 0;
  const checks = new MissingResidencyChecks(() => now);
  const check = () => reconcileSaved(f.db, f.viva, actor, input, checks);
  assert.equal((await check()).state, 'recheck');
  now = 1499999;
  assert.equal((await check()).state, 'recheck');
  assert.equal(f.reads(), 1);
  now++;
  assert.equal((await check()).state, 'no-open-invoice');
  assert.equal(f.reads(), 2);
  assert.equal(f.posts.length, 0);
});
