import { monthlyCheckout } from '../src/subscriptions/monthly-checkout';
import { createHash } from 'node:crypto';

import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { randomUUID } from 'node:crypto';
import { evaluate, products, Lookup, validBody } from '../src/subscriptions/checkout-policy';
import { legacyRelease } from '../src/subscriptions/legacy-checkout';
import { CheckoutController, CheckoutRecovery } from '../src/subscriptions/checkout-recovery';
import { VivaAdminService } from '../src/integrations/viva/viva-admin.service';

const now = Date.now(),
  tx = randomUUID(),
  customer = randomUUID(),
  amount = 79000;
const actor = { id: customer, phone: ['7', '900', '000', '00', '00'].join('') };
const url = 'https://pay.vivacrm.ru/synthetic';
function fixture(key: keyof typeof products = 'ra') {
  const input: Lookup = { offer: key, version: 1, transactionId: tx, resume: false, amountMinor: amount };
  const transaction: Record<string, any> = {
    id: tx,
    status: 'UNPAID',
    client: { id: customer, phone: actor.phone },
    paymentMethod: 'WIDGET',
    products: [{ id: products[key], type: 'SUBSCRIPTION', count: 1, cost: amount + 100, discount: 100 }],
    sum: amount + 100,
    discount: 100,
    toPay: amount,
    deposit: 0,
    transactionFormat: 'SUBSCRIPTION',
    paymentLegs: [{ amountKopecks: amount, source: 'CARD_ONLINE' }],
    paymentDueDate: new Date(now - 10 * 60000).toISOString(),
    createDate: new Date(now - 30 * 60000).toISOString(),
    cardPaymentInfo: {
      status: 'REJECTED',
      declineOutcome: 'EXPIRED',
      declineReason: 'OTHER',
      declineMessage: null,
      paymentUrl: url,
      paymentId: 'example',
    },
    possibleDoublePayment: false,
    receiptPending: false,
    processingStatus: null,
    transactionRefunds: [],
    purchasedServices: [],
    receipts: [],
    executedSurcharges: [],
    paidByOtherSaleBookingIds: [],
  };
  return { input, transaction, actor, rights: [] as Record<string, unknown>[], now };
}
test('exact expired card only, all six products including discounted prices', () => {
  for (const key of Object.keys(products) as (keyof typeof products)[]) {
    const f = fixture(key);
    assert.equal(evaluate(f)?.state, 'closed');
    for (const field of [
      { id: randomUUID() },
      { clientId: randomUUID() },
      { sum: 1 },
      { refundSum: 1 },
      { paid: true },
      { processingStatus: 'BUSY' },
      { possibleDoublePayment: true },
      { acquiringAuthCode: 'yes' },
      { receiptPending: true },
      { currency: 'USD' },
      { paymentLegs: [] },
      { toPay: 1 },
      { transactionRefunds: [{}] },
      { paymentDate: 'yesterday' },
      { status: 'REFUND' },
    ])
      assert.equal(evaluate({ ...f, transaction: { ...f.transaction, ...field } }), null);
    assert.equal(evaluate({ ...f, rights: [{}] }), null);
    assert.equal(evaluate({ ...f, actor: { ...actor, id: randomUUID() } }), null);
    assert.equal(evaluate({ ...f, actor: { ...actor, phone: 'different' } }), null);
  }
});
test('legacy SMS requires exact sale, archived NEW remains open for review', () => {
  const f = fixture();
  const paymentRef = 'ra-summer-' + String(now - 30 * 60000) + '-abc123';
  f.input = { offer: 'ra', version: 1, resume: false, paymentRef };
  f.transaction.paymentMethod = 'SMS';
  const sale = {
    paymentRef,
    counterKey: 'ra',
    productId: products.ra,
    transactionId: tx,
    clientPhone: actor.phone,
    clientId: customer,
    toPayMinor: amount,
    status: 'PAYMENT_PENDING',
    paymentUrl: url,
    expiresAt: f.transaction.paymentDueDate,
  };
  assert.equal(evaluate(f), null);
  assert.equal(evaluate({ ...f, sale })?.state, 'closed');
  for (const bad of [
    { counterKey: 'energy5' },
    { clientId: randomUUID() },
    { paymentUrl: null },
    { transactionId: randomUUID() },
    { clientPhone: null },
    { inventoryLedgerSchemaVersion: 3 },
    { monthlyCustody: {} },
    { paymentRef: 'other' },
    { status: 'PAID' },
  ])
    assert.equal(evaluate({ ...f, sale: { ...sale, ...bad } }), null);
  f.transaction.cardPaymentInfo = { paymentId: 'example', paymentUrl: url, status: 'NEW' };
  assert.equal(evaluate({ ...f, sale })?.state, 'review');
  f.transaction.paymentDueDate = new Date(now + 30000).toISOString();
  sale.expiresAt = f.transaction.paymentDueDate;
  assert.equal(evaluate({ ...f, sale })?.paymentUrl, undefined);
  f.input.resume = true;
  assert.equal(evaluate({ ...f, sale })?.paymentUrl, url);
});
test('paid and missing issuance are distinct', () => {
  const f = fixture();
  Object.assign(f.transaction, {
    status: 'PAID',
    paymentDate: new Date(now - 1000).toISOString(),
    cardPaymentInfo: { status: 'CONFIRMED' },
  });
  assert.equal(evaluate(f)?.state, 'paid-review');
  f.rights.push({ status: 'NEW', productId: products.ra, transactionId: tx, cost: amount });
  assert.equal(evaluate(f)?.state, 'paid');
  for (const conflict of [{ transactionUuid: randomUUID() }, { transaction: { uuid: randomUUID() } },
    { client: { uuid: randomUUID() } }, { refundStatus: 'PARTIAL' }, { cancelled: true }]) {
    assert.equal(evaluate({ ...f, rights: [{ ...f.rights[0], ...conflict }] })?.state, 'paid-review');
  }
  f.rights.push({ ...f.rights[0] });
  assert.equal(evaluate(f)?.state, 'paid-review');
});
test('input, admin scope, disabled service and absent session fail closed', async () => {
  const { input } = fixture();
  for (const bad of [
    { offer: 'constructor' },
    { transactionId: undefined },
    { paymentRef: 'friendship-summer-1767777777777-demo' },
    { version: 2 },
    { url },
    { action: 'cancel' },
    { amountMinor: -1 },
    { transactionId: { $ne: null } },
  ])
    assert(!validBody({ ...input, ...bad }));
  const api = new CheckoutRecovery({} as never, {} as never);
  const c = new CheckoutController(api);
  assert.throws(() => c.problems({ authSource: 'headers' } as never));
  assert.throws(() => c.problems({ authSource: 'token', stationIds: ['one'] } as never));
  const before = process.env.SUBSCRIPTION_CHECKOUT_RECOVERY;
  try {
    delete process.env.SUBSCRIPTION_CHECKOUT_RECOVERY;
    await assert.rejects(api.status('', input), /Service Unavailable/);
    process.env.SUBSCRIPTION_CHECKOUT_RECOVERY = 'true';
    await assert.rejects(api.status('', input), /Unauthorized/);
  } finally {
    if (before === undefined) delete process.env.SUBSCRIPTION_CHECKOUT_RECOVERY;
    else process.env.SUBSCRIPTION_CHECKOUT_RECOVERY = before;
  }
});

test('monthly release needs a receipt even on timeout or local link archival', async () => {
  for (const mode of ['timeout', 'archived', 'confirmed']) {
    const data = fixture('friendship');
    const sale = {
      paymentPolling: { status: 'FAILED' },
      counterKey: 'friendship',
      productId: products.friendship,
      status: mode === 'confirmed' ? 'FAILED' : 'PAYMENT_PENDING',
      paymentUrl: null,
      ...(mode === 'confirmed'
        ? { checkoutReset: { state: 'PROVIDER_EXPIRED_UNPAID', transactionId: tx } }
        : {}),
    };
    let saved: Record<string, unknown> = {};
    const service = new CheckoutRecovery(
      { checkoutEvidence: async () => data } as never,
      { appendAudit: async () => {} } as never
    );
    Object.assign(service, {
      db: () => ({
        collection: () => ({
          find: () => ({
            limit: () => ({
              toArray: async () => {
                if (mode === 'timeout') throw Error('unavailable');
                return [sale];
              },
            }),
          }),
        }),
      }),
      queue: () => ({
        updateOne: async (_: unknown, update: { $set: Record<string, unknown> }) => {
          saved = update.$set;
          return { modifiedCount: 1 };
        },
      }),
    });
    await service['inspect']({
      _id: tx,
      offer: 'friendship',
      at: new Date(),
      started: new Date(),
      next: new Date(),
      open: true,
      state: 'pending',
    });
    assert.equal(saved.open, mode !== 'confirmed');
    assert.equal(saved.state, mode === 'timeout' ? 'unknown' : mode === 'archived' ? 'hold' : 'closed');
  }
});

test('authenticated legacy resolution rechecks the exact row, denies duplicates and changed rows', async () => {
  const before = process.env.SUBSCRIPTION_CHECKOUT_RECOVERY;
  process.env.SUBSCRIPTION_CHECKOUT_RECOVERY = 'true';
  try {
    for (const mode of ['exact', 'owner', 'duplicate', 'changed', 'no-ack', 'failed-link']) {
      const f = fixture(['no-ack', 'failed-link'].includes(mode) ? 'friendship' : 'ra');
      const ref = f.input.offer + '-summer-' + String(now - 30 * 60000) + '-abc123';
      const sale = {
        _id: 'local',
        transactionId: tx,
        counterKey: f.input.offer,
        productId: products[f.input.offer],
        paymentRef: ref,
        clientId: customer,
        clientPhone: actor.phone,
        paymentUrl: url,
        status: 'PAYMENT_PENDING',
        paymentPolling: { status: 'FAILED' },
        expiresAt: f.transaction.paymentDueDate,
        toPayMinor: amount,
        discountMinor: 100,
        providerProductCostMinor: amount + 100,
      };
      if (mode === 'failed-link') sale.status = 'FAILED';
      const svc = new CheckoutRecovery(
        { checkoutEvidence: async () => ({ transaction: f.transaction, rights: [] }) } as never,
        {} as never
      );
      Object.assign(svc, {
        enqueue: async () => {},
        profile: async () => (mode === 'owner' ? { ...actor, id: randomUUID() } : actor),
        db: () => ({
          collection: () => ({
            find: () => ({
              limit: () => ({ toArray: async () => (mode === 'duplicate' ? [sale, sale] : [sale]) }),
            }),
            findOne: async () => (mode === 'changed' ? null : sale),
          }),
        }),
      });
      assert.equal(
        await svc.status('Bearer ' + 'x'.repeat(32), {
          version: 1,
          offer: 'friendship',
          resume: false,
          transactionId: tx,
        }),
        null
      );
      const result = await svc.status('Bearer ' + 'x'.repeat(32), {
        version: 1,
        offer: f.input.offer,
        paymentRef: ref,
        resume: false,
      });
      if (mode === 'exact') {
        assert.equal(result?.state, 'closed');
        assert.equal(result?.paymentUrl, undefined);
        assert(!JSON.stringify(result).includes(actor.phone));
      } else assert.equal(result, null);
    }
  } finally {
    if (before === undefined) delete process.env.SUBSCRIPTION_CHECKOUT_RECOVERY;
    else process.env.SUBSCRIPTION_CHECKOUT_RECOVERY = before;
  }
});

function archived(offer: keyof typeof products = 'friendship') {
  const f = fixture(offer);
  f.transaction.paymentMethod = 'SMS';
  const date = new Date(now - 300000).toISOString();
  const sale: Record<string, any> = {
    _id: 'legacy',
    counterKey: offer.replace('-two-hours', '_two_hours').replace('-boost', '_boost'),
    paymentRef:
      offer.replace('-two-hours', '_two_hours').replace('-boost', '_boost') +
      '-summer-' +
      String(now - 1800000) +
      '-abc123',
    clientPhone: actor.phone,
    clientId: null,
    productId: products[offer],
    transactionId: tx,
    toPayMinor: amount,
    amountMinor: amount,
    providerProductCostMinor: amount + 100,
    discountMinor: 100,
    expiresAt: f.transaction.paymentDueDate,
    saleType: 'summer_campaign',
    productType: 'SUBSCRIPTION',
    inventoryId: 'ab_leto_20260910_epoch_friendship',
    batchSize: 0,
    paymentUrl: url,
    status: 'PAYMENT_PENDING',
    paymentPolling: {
      status: 'FAILED',
      archivedAt: date,
      lastAttemptAt: date,
      reason: 'PAYMENT_LINK_EXPIRED',
      nextCheckAt: new Date(now + 600000).toISOString(),
    },
  };
  let saved = structuredClone(sale),
    writes = 0,
    reads = 0;
  let second = structuredClone(f);
  const api = {
    find: (filter: any) => {
      assert(filter.$or.some((r: any) => r.paymentRef === sale.paymentRef));
      assert(filter.$or.some((r: any) => r.transactionId === tx));
      assert(filter.$or.some((r: any) => r._id === 'storefront-viva-close:' + tx));
      return { limit: () => ({ toArray: async () => [structuredClone(saved)] }) };
    },
    updateOne: async (filter: any, patch: any, opts: any) => {
      assert.deepEqual(filter, { _id: sale._id, $expr: { $eq: ['$$ROOT', { $literal: sale }] } });
      assert.equal(opts.upsert, false);
      assert.deepEqual(opts.writeConcern, { w: 'majority', j: true });
      assert.deepEqual(Object.keys(patch.$set).sort(), [
        'checkoutReset',
        'paymentUrl',
        'status',
        'storefrontClosure',
        'updatedAt',
      ]);
      saved = { ...saved, ...patch.$set };
      writes++;
      return { acknowledged: true, matchedCount: 1, modifiedCount: 1, upsertedCount: 0 };
    },
  };
  const viva = {
    checkoutEvidence: async (id: string, _deadline: number, owner: string) => {
      assert.equal(id, tx);
      assert.equal(owner, customer);
      reads++;
      return second;
    },
  };
  return {
    api,
    viva,
    sale,
    f,
    second,
    counts: () => [writes, reads],
    saved: () => saved,
    run: (row = sale) => legacyRelease(api as never, viva as never, row, offer, f, Date.now() + 14000),
  };
}
test('a Viva UUID link on either read prevents release of an archived invoice', async () => {
  for (const link of [{ transactionUuid: tx }, { transaction: { uuid: tx } },
    { transactionId: randomUUID(), transactionUuid: tx }, { purchaseTransactionId: tx }]) {
    const a = archived();
    const reader = Object.create(VivaAdminService.prototype);
    reader.residencyAdminReader = async () => async () => a.f.transaction;
    reader.residencyOwnedSubscriptions = async () => new Map([['issued', link]]);
    const evidence = await reader.checkoutEvidence(tx, Date.now() + 14000, customer);
    assert.equal(evidence.rights.length, 1);
    for (const first of [evidence, a.f]) {
      assert.equal(await legacyRelease(a.api as never, reader, a.sale, 'friendship', first, Date.now() + 14000), null);
      assert.equal(a.counts()[0], 0);
    }
  }
});
test('conflicting invoice identity, cancellation or refund evidence never releases a sale', async () => {
  for (const patch of [{ refundStatus: 'FULL' }, { refundStatus: 'PARTIAL' }, { refundStatus: 'unknown' },
    { cancellationDate: 'present' }, { canceled: true }, { refundedAt: 'present' }]) {
    for (const target of ['transaction', 'product', 'sale', 'second']) {
      const a = archived();
      Object.assign(target === 'transaction' ? a.f.transaction : target === 'product' ? a.f.transaction.products[0]
        : target === 'sale' ? a.sale : a.second.transaction, patch);
      assert.equal(await a.run(), null);
      assert.equal(a.counts()[0], 0);
    }
  }
  const a = archived();
  a.f.transaction.transactionUuid = randomUUID();
  assert.equal(await a.run(), null);
  assert.equal(a.counts()[0], 0);
});
test('legacy sale replay is bound to an exact Viva expiry, unique sale and original card', async () => {
  for (const offer of Object.keys(products) as (keyof typeof products)[]) {
    const a = archived(offer);
    const released = await a.run();
    assert(released);
    if (offer !== 'friendship') {
      assert.deepEqual(a.counts(), [0, 0]);
      continue;
    }
    assert.equal(released.paymentUrl, null);
    assert.equal(released.status, 'FAILED');
    assert.equal(released.checkoutReset.paymentRef, a.sale.paymentRef);
    assert.equal(released.storefrontClosure.version, 2);
    assert.equal(released.checkoutReset.expireAcknowledged, false);
    assert.deepEqual(await a.run(a.saved()), released);
    assert.deepEqual(a.counts(), [1, 1]);
    a.saved().storefrontClosure.amountMinor++;
    assert.equal(await a.run(a.saved()), null);
  }
});
test('refuse late payment, changed invoice, missing or inconsistent evidence, pending and managed sales', async () => {
  for (const patch of [
    { status: 'PAID' },
    { paid: true },
    { refundSum: 1 },
    { processingStatus: 'BUSY' },
    { possibleDoublePayment: true },
    { paymentMethod: 'CARD' },
    { transactionRefunds: [{}] },
    { acquiringAuthCode: 'x' },
    { paymentDate: 'now' },
    { status: 'WAITING' },
  ]) {
    const a = archived();
    Object.assign(a.second.transaction, patch);
    assert.equal(await a.run(), null);
    assert.deepEqual(a.counts(), [0, 1]);
  }
  for (const where of [
    'first',
    'second',
    'rights',
    'card',
    'dup',
    'race',
    'overlap',
    'custody',
    'coupon',
    'other-owner',
    'inventory',
    'fresh-poll',
    'unknown',
  ]) {
    const a = archived();
    if (where === 'first') a.f.transaction.cardPaymentInfo.status = 'NEW';
    if (where === 'second') a.second.transaction.cardPaymentInfo.status = 'NEW';
    if (where === 'rights') a.second.rights.push({ transactionId: tx });
    if (where === 'card') a.second.transaction.cardPaymentInfo.paymentId = 'different';
    if (where === 'dup') a.api.find = () => ({ limit: () => ({ toArray: async () => [a.sale, a.sale] }) });
    if (where === 'race')
      a.api.updateOne = async () => ({
        acknowledged: true,
        matchedCount: 0,
        modifiedCount: 0,
        upsertedCount: 0,
      });
    if (where === 'overlap') a.saved().status = 'PAID';
    if (where === 'custody') a.sale.monthlyCustody = {};
    if (where === 'coupon') delete a.sale.discountMinor;
    if (where === 'other-owner') a.sale.clientId = randomUUID();
    if (where === 'inventory') a.sale.inventoryId = 'other';
    if (where === 'fresh-poll') a.sale.paymentPolling.lastAttemptAt = new Date().toISOString();
    if (where === 'unknown') a.f.transaction.processingStatus = undefined;
    Object.assign(a.saved(), where === 'overlap' ? {} : a.sale);
    assert.equal(await a.run(), null, where);
    assert.equal(a.counts()[0], 0);
  }
});
test('ambiguous writes require exact receipt on replay and never cause a second release', async () => {
  const a = archived(),
    write = a.api.updateOne;
  a.api.updateOne = async (...args: Parameters<typeof write>) => {
    await write(...args);
    throw Error('timeout');
  };
  await assert.rejects(a.run(), /timeout/);
  assert.equal(await a.run(), null);
  assert(await a.run(a.saved()));
  assert.equal(a.counts()[0], 1);
  a.f.transaction.cardPaymentInfo.status = 'NEW';
  assert.equal(await a.run(a.saved()), null);
});
test('paid after a foreground receipt is escalated even before the first closed sweep', async () => {
  const data = fixture('friendship');
  Object.assign(data.transaction, {
    status: 'PAID',
    paymentDate: new Date(now - 1000).toISOString(),
    cardPaymentInfo: { status: 'CONFIRMED' },
  });
  data.rights.push({ status: 'NEW', productId: products.friendship, transactionId: tx, cost: amount });
  const events: string[] = [];
  const svc = new CheckoutRecovery(
    { checkoutEvidence: async () => data } as never,
    { appendAudit: async () => events.push('audit') } as never
  );
  Object.assign(svc, {
    db: () => ({ collection: () => ({ findOne: async () => ({ _id: 'receipt' }) }) }),
    queue: () => ({
      updateOne: async (_: unknown, u: any) => {
        events.push(u.$set.state);
        return { modifiedCount: 1 };
      },
    }),
  });
  await svc['inspect']({
    _id: tx,
    offer: 'friendship',
    at: new Date(),
    started: new Date(),
    next: new Date(),
    open: true,
    state: 'pending',
  });
  assert.deepEqual(events, ['paid-review', 'audit']);
});
test('legacy handoff requeues only closed entries and leaves paid outcomes alone', async () => {
  const writes: any[] = [];
  const svc = new CheckoutRecovery({} as never, {} as never);
  Object.assign(svc, {
    queue: () => ({
      updateOne: async (...a: any[]) => {
        writes.push(a);
        return { modifiedCount: 0 };
      },
    }),
  });
  await svc['enqueue'](tx, 'friendship', true);
  assert.equal(writes.length, 2);
  assert.deepEqual(writes[1][0], { _id: tx, offer: 'friendship', open: false, state: 'closed' });
  assert.equal(writes[1][1].$set.open, true);
  assert.equal(writes[1][1].$set.started, undefined);
});
test('legacy operator v1 is read-only and requires exact payment hashes', async () => {
  const a = archived();
  assert(await a.run());
  const row = a.saved();
  delete row.storefrontClosure;
  row.checkoutReset.operationId = randomUUID();
  assert(await a.run(row));
  row.checkoutReset.paymentIdSha256 = '0'.repeat(64);
  assert.equal(await a.run(row), null);
  assert.equal(a.counts()[0], 1);
});

test('monthly custody rechecks owner, identity, live card and revision before exposing a link or release', async () => {
  const tenant = 'iSkq6G',
    inventory = 'ab_leto_20260910_epoch_friendship';
  const owner = 'monthly-friendship:' + tenant + ':' + inventory;
  const ref = 'zero-' + randomUUID();
  const f = fixture('friendship');
  const input = { ...f.input, paymentRef: ref };
  const r = {
    paymentRef: ref,
    clientId: customer,
    clientPhone: actor.phone,
    productId: products.friendship,
    tenant_id: tenant,
    inventoryId: inventory,
    counterKey: 'friendship',
    providerPayload: { paymentMethod: 'SMS' },
    amountMinor: amount,
    providerProductCostMinor: amount + 100,
    discountMinor: 100,
  };
  const t = f.transaction;
  t.paymentMethod = 'SMS';
  const op: any = {
    request: r,
    state: 'PROVIDER_UNKNOWN',
    generation: 1,
    transactionId: tx,
    attemptedAt: t.createDate,
    paymentUrl: null,
    expiresAt: null,
    subscriptionId: null,
    paidAt: null,
  };
  const sale: any = {
    ...r,
    _id: owner + ':' + ref,
    monthlyCustody: { ledgerId: owner, version: 1, tenantId: tenant, revision: 4 },
    status: 'PAYMENT_PENDING',
    paymentUrl: null,
    expiresAt: null,
    paidAt: null,
    clientSubscriptionId: null,
    transactionId: tx,
    paymentPolling: { status: 'FAILED' },
  };
  const ledger = { revision: 4, operations: [op] };
  let identity = true,
    stable = true;
  const observation = {
    statusCode: 201,
    amountMinor: amount,
    transactionId: tx,
    paymentUrl: null,
    expiresAt: null,
  };
  const group: any = {
    findOne: async (q: any) => {
      if (q.identityKind) return identity && q.paymentRefOwner === ref && q.identityValue === tx ? {} : null;
      if (q['response.transactionId']) return { response: observation };
      if (q.revision !== undefined) return stable && q.revision === ledger.revision ? ledger : null;
      return q._id === owner && q.tenant_id === tenant ? ledger : null;
    },
  };
  const run = (resume = false) => monthlyCheckout(group, sale, { ...input, resume }, actor, f);
  sale.toPayMinor = amount + 1;
  assert.equal(await run(), null);
  delete sale.toPayMinor;
  const closed = await run();
  assert.equal(closed?.state, 'closed');
  assert.equal(closed?.reservationReleased, false);
  const expired = structuredClone(t);
  t.status = 'WAITING';
  t.paymentDueDate = new Date(now + 600000).toISOString();
  t.cardPaymentInfo = { status: 'NEW', paymentId: 'example', paymentUrl: url };
  assert.equal((await run())?.paymentUrl, undefined);
  assert.equal((await run(true))?.paymentUrl, url);
  const previous = process.env.SUBSCRIPTION_CHECKOUT_RECOVERY;
  process.env.SUBSCRIPTION_CHECKOUT_RECOVERY = 'true';
  try {
    const svc = new CheckoutRecovery(
      { checkoutEvidence: async () => ({ transaction: t, rights: [] }) } as never,
      {} as never
    );
    Object.assign(svc, {
      profile: async (token: string) => (token.endsWith('owner') ? actor : { ...actor, id: randomUUID() }),
      enqueue: async () => {},
      db: () => ({
        collection: () => ({
          find: () => ({ limit: () => ({ toArray: async () => [sale] }) }),
          findOne: (q: any) => (q.$expr ? sale : group.findOne(q)),
        }),
      }),
    });
    const ctrl = new CheckoutController(svc);
    const auth = 'Bearer ' + randomUUID();
    assert.equal(((await ctrl.status(auth + 'owner', input)) as any).paymentUrl, undefined);
    assert.equal(((await ctrl.status(auth + 'owner', { ...input, resume: true })) as any).paymentUrl, url);
    const byReference = { ...input, transactionId: undefined, resume: true };
    const recovered = (await ctrl.status(auth + 'owner', byReference)) as any;
    assert.equal(recovered.transactionId, tx);
    assert.equal(recovered.paymentUrl, url);
    assert.equal(recovered.monthlyOwner, true);
    assert.equal(recovered.reservationReleased, false);
    assert.deepEqual(await ctrl.status(auth + 'owner', { ...input, transactionId: randomUUID(), resume: true }), {
      state: 'unavailable',
    });
    assert.deepEqual(await ctrl.status(auth + 'different', { ...input, resume: true }), {
      state: 'unavailable',
    });
  } finally {
    if (previous === undefined) delete process.env.SUBSCRIPTION_CHECKOUT_RECOVERY;
    else process.env.SUBSCRIPTION_CHECKOUT_RECOVERY = previous;
  }
  identity = false;
  assert.equal(await run(true), null);
  identity = true;
  stable = false;
  assert.equal(await run(true), null);
  stable = true;
  ledger.operations.push(op);
  assert.equal(await run(true), null);
  ledger.operations.pop();
  for (const [obj, field] of [
    [op.request, 'clientId'],
    [sale, 'tenant_id'],
    [op, 'transactionId'],
    [op.request, 'discountMinor'],
    [observation, 'amountMinor'],
    [sale, 'inventoryId'],
  ] as const) {
    const row: any = obj,
      before = row[field];
    row[field] = 'drift';
    assert.equal(await run(true), null);
    row[field] = before;
  }
  Object.assign(t, expired);
  const digest = (s: string) => createHash('sha256').update(s).digest('hex');
  op.state = 'CLOSED_UNPAID';
  op.expiresAt = sale.expiresAt = t.paymentDueDate;
  op.paymentUrl = url;
  sale.status = 'FAILED';
  assert.equal(await run(), null);
  op.checkoutReset = {
    version: 1,
    paymentRef: ref,
    transactionId: tx,
    operationId: tx,
    state: 'PROVIDER_EXPIRED_UNPAID',
    closureKind: 'PROVIDER_CARD_EXPIRED_UNPAID',
    expireAcknowledged: false,
    terminalCardStatus: 'REJECTED',
    declineOutcome: 'EXPIRED',
    paymentIdSha256: digest('example'),
    paymentUrlSha256: digest(url),
    verifiedAt: new Date(now).toISOString(),
  };
  assert.equal((await run())?.reservationReleased, true);
  op.checkoutReset.paymentIdSha256 = digest('other');
  assert.equal(await run(), null);
});

test('paid Residency is ready only after the exact worker confirms the right, with queue recovery on uncertainty', async () => {
  const prior = process.env.SUBSCRIPTION_CHECKOUT_RECOVERY;
  const mode = process.env.SUBSCRIPTIONS_RESIDENCY_PUBLIC_SCAN_MODE;
  try {
    process.env.SUBSCRIPTION_CHECKOUT_RECOVERY = 'true';
    process.env.SUBSCRIPTIONS_RESIDENCY_PUBLIC_SCAN_MODE = 'activate';
    const f = fixture('residency');
    const subscriptionId = randomUUID();
    Object.assign(f.transaction, { status: 'PAID', paymentDate: new Date(now - 1000).toISOString(),
      cardPaymentInfo: { status: 'CONFIRMED' } });
    f.rights.push({ subscriptionId, status: 'NEW', productId: products.residency, transactionId: tx, cost: amount });
    let calls = 0, queued = 0;
    const svc = new CheckoutRecovery({ checkoutEvidence: async () => f } as never, {} as never, {
      reconcilePublicPayment: async (dto: unknown, activate: boolean) => {
        calls++;
        assert.deepEqual(dto, { providerClientId: customer, providerTransactionId: tx, clientSubscriptionId: subscriptionId });
        assert.equal(activate, calls <= 3);
        if (!activate) return { active: false };
        if (calls === 1) throw Error('lost response');
        return { active: calls > 2 };
      }
    } as never);
    Object.assign(svc, { profile: async () => actor, enqueue: async () => { queued++; } });
    const check = () => svc.status('Bearer ' + 'x'.repeat(32), f.input);
    assert.equal((await check())?.state, 'paid-review');
    assert.equal((await check())?.state, 'paid-review');
    assert.equal((await check())?.state, 'paid');
    assert.equal(queued, 2);
    process.env.SUBSCRIPTIONS_RESIDENCY_PUBLIC_SCAN_MODE = 'monitor';
    assert.equal((await check())?.state, 'paid-review');
    f.rights.push({ ...f.rights[0] });
    assert.equal((await check())?.state, 'paid-review');
    f.transaction.refundSum = 1;
    assert.equal(await check(), null);
    assert.equal(calls, 4);
  } finally {
    if (prior === undefined) delete process.env.SUBSCRIPTION_CHECKOUT_RECOVERY;
    else process.env.SUBSCRIPTION_CHECKOUT_RECOVERY = prior;
    if (mode === undefined) delete process.env.SUBSCRIPTIONS_RESIDENCY_PUBLIC_SCAN_MODE;
    else process.env.SUBSCRIPTIONS_RESIDENCY_PUBLIC_SCAN_MODE = mode;
  }
});

test('verified bank redirect starts a bounded check even without a browser return', async () => {
  const prior = process.env.SUBSCRIPTION_CHECKOUT_RECOVERY;
  const mode = process.env.SUBSCRIPTIONS_RESIDENCY_PUBLIC_SCAN_MODE;
  const f = fixture('residency');
  f.transaction.paymentDueDate = new Date(Date.now() + 600000).toISOString();
  Object.assign(f.transaction.cardPaymentInfo, { status: 'NEW', declineReason: null, declineOutcome: null });
  const id = randomUUID();
  let checks = 0, binds = 0;
  const svc = new CheckoutRecovery({ checkoutEvidence: async () => f,
    readResidencyPaymentCandidate: async (reference: unknown) => {
      assert.deepEqual(reference, { clientId: customer, transactionId: tx });
      if (++checks === 1) return null;
      return { eligible: true, clientSubscriptionId: id };
    } } as never, {} as never, {
    reconcilePublicPayment: async (dto: unknown, activate: boolean, immediate: boolean) => {
      assert.deepEqual(dto, { providerClientId: customer, providerTransactionId: tx, clientSubscriptionId: id });
      assert.ok(activate && immediate);
      binds++;
      return { active: true };
    }
  } as never);
  Object.assign(svc, { profile: async () => actor, enqueue: async () => {} });
  try {
    process.env.SUBSCRIPTION_CHECKOUT_RECOVERY = 'true';
    process.env.SUBSCRIPTIONS_RESIDENCY_PUBLIC_SCAN_MODE = 'activate';
    const check = () => svc.status('Bearer ' + 'x'.repeat(32), f.input);
    assert.equal((await check())?.state, 'active');
    assert.equal(svc['recentResidency'].size, 0);
    f.input.resume = true;
    for (let i = 0; i < 2; i++) assert.equal((await check())?.paymentUrl, url);
    assert.equal(svc['recentResidency'].size, 1);
    await svc['checkRecent']();
    assert.equal(binds, 0);
    await svc['checkRecent']();
    await svc['checkRecent']();
    assert.equal(checks, 2);
    assert.equal(binds, 1);
    assert.equal(svc['recentResidency'].size, 0);
  } finally {
    await svc.onModuleDestroy();
    if (prior === undefined) delete process.env.SUBSCRIPTION_CHECKOUT_RECOVERY;
    else process.env.SUBSCRIPTION_CHECKOUT_RECOVERY = prior;
    if (mode === undefined) delete process.env.SUBSCRIPTIONS_RESIDENCY_PUBLIC_SCAN_MODE;
    else process.env.SUBSCRIPTIONS_RESIDENCY_PUBLIC_SCAN_MODE = mode;
  }
});
