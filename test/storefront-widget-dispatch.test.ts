import { strict as assert } from 'node:assert';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { storefrontDispatchDelay, VivaAdminService } from '../src/integrations/viva/viva-admin.service';
import { products } from '../src/subscriptions/checkout-policy';

test('skip only the minute boundary, with a bounded delay for a single send', () => {
  for (const [ms, delay] of [[0, 1000], [1, 999], [999, 1], [1000, 0], [59749, 0], [59750, 1250], [59999, 1001]])
    assert.equal(storefrontDispatchDelay(60_000 + ms), delay);
});

test('one dispatch, no sensitive log data or retries on an unknown result', async t => {
  const service = new VivaAdminService();
  const id = randomUUID();
  const logs: string[] = [];
  t.mock.method((service as any).logger, 'warn', (value: string) => logs.push(value));
  const now = 60_674;
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now });
  let status = 201, calls = 0;
  let result: unknown = { id };
  t.mock.method(globalThis, 'fetch', async (url: string, opts: RequestInit) => {
    calls++;
    assert.equal(opts.method, 'POST');
    assert.equal(opts.redirect, 'error');
    assert.ok(opts.signal && !opts.signal.aborted);
    assert.equal(Date.now(), 61_000);
    return { status, url, json: async () => {
      if (result === null) throw new Error('private');
      return result;
    } };
  });
  const send = () => service.createStorefrontWidget('private', 'private', products.ra, 'private');
  const first = send();
  t.mock.timers.tick(325);
  assert.equal(calls, 0);
  t.mock.timers.tick(1);
  assert.deepEqual(await first, { id });
  assert.equal(calls, 1);
  result = { id, transactionId: randomUUID(), paymentUrl: 'private' };
  assert.equal(await send(), null);
  result = null;
  await assert.rejects(send(), /STOREFRONT_WIDGET_INVALID_RESPONSE/);
  status = 400;
  assert.equal(await send(), null);
  status = 503;
  await assert.rejects(send(), /STOREFRONT_WIDGET_UNAVAILABLE/);
  assert.equal(calls, 5);
  assert.deepEqual(logs, [
    'STOREFRONT_WIDGET_UNCONFIRMED invalid_id http=201 delayed=false',
    'STOREFRONT_WIDGET_UNCONFIRMED invalid_json http=201 delayed=false',
    'STOREFRONT_WIDGET_UNCONFIRMED http=400 delayed=false',
    'STOREFRONT_WIDGET_UNCONFIRMED http=503 delayed=false',
  ]);
});
