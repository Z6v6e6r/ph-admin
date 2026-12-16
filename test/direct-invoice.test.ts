import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { randomUUID } from 'node:crypto';
import {
  directIntent,
  directInvoice,
  InvoiceJournal,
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
