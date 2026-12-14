import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { randomUUID } from 'node:crypto';
import { evaluate, products, Lookup, validBody } from '../src/subscriptions/checkout-policy';
import { CheckoutController, CheckoutRecovery } from '../src/subscriptions/checkout-recovery';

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
      ...(mode === 'confirmed' ? { checkoutReset: { state: 'PROVIDER_EXPIRED_UNPAID', transactionId: tx } } : {}),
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
      };
      if (mode === 'failed-link') sale.status = 'FAILED';
      const svc = new CheckoutRecovery(
        { checkoutEvidence: async () => ({ transaction: f.transaction, rights: [] }) } as never,
        {} as never
      );
      Object.assign(svc, {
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
