import * as assert from 'node:assert/strict';
import { generateKeyPairSync, generateKeySync, randomUUID, verify } from 'node:crypto';
import { createLundaPageReader, inspectLyubertsyBlock, lyubertsyEligibility } from '../src/customers/lunda-import';

async function main() {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const account = randomUUID(), station = randomUUID(), tenant = randomUUID(), court = randomUUID();
  const slot = { begin: '2026-01-08T11:30:00', duration: 60, courtUid: 'partner-court' };
  const brief = { uid: 'partner-booking', updatedAt: '2026-01-03T08:01:00Z', placeholder: false, status: 'PAID' };
  const body = { ...brief, customer: { name: 'SYNTHETIC_GUEST', phone: 'synthetic-only' }, slots: [slot], currency: 'RUB',
    payedSum: 3200, payments: [{ amount: 3400 }, { amount: -200 }] };
  const after = '2026-01-03T08:02:00Z';
  const page = { items: [brief, { ...brief, uid: 'block', placeholder: true, status: 'NOT_PAID' }], hasNext: false, nextCursor: after };
  const calls: string[] = [];
  let details: unknown = body;
  let list: unknown = page;
  const config: Parameters<typeof createLundaPageReader>[0] = {
    tenant, station, account, courts: new Map([[slot.courtUid, court]]), signingKey: privateKey,
    pseudonymKey: generateKeySync('hmac', { length: 256 }), stillCurrent: async () => true,
    read: async (path, query, signal) => {
      assert.equal(signal.aborted, false);
      calls.push(path);
      if (path === '/v1/bookings/load') {
        assert.deepEqual(query, { uid: brief.uid });
        return { result: details };
      }
      return { result: list };
    }
  };
  const read = async (options: Partial<typeof config> = {}) => {
    const packet = await createLundaPageReader({ ...config, ...options })({ cursor: null });
    assert.ok(!packet.idle);
    assert.ok(verify(null, Buffer.from(packet.payload), publicKey, Buffer.from(packet.signature, 'base64url')));
    for (const hidden of [brief.uid, slot.courtUid, body.customer.name, body.customer.phone]) assert.ok(!packet.payload.includes(hidden));
    assert.equal(packet.placeholders, 1);
    return JSON.parse(packet.payload);
  };
  const initial = await read();
  assert.deepEqual(calls, ['/v1/bookings/changes', '/v1/bookings/load']);
  assert.equal(initial.orders.length, 1);
  assert.equal(initial.orders[0].slots[0].start, '2026-01-08T08:30:00.000Z');
  assert.equal(initial.orders[0].guest, null);
  assert.equal(initial.orders[0].netMinor, null);
  assert.equal(initial.page, (await read()).page);
  assert.notEqual(initial.orders[0].booking, (await read({ account: randomUUID() })).orders[0].booking);
  const known = await read({ amountUnit: 'RUB' });
  assert.equal(known.orders[0].netMinor, 320000);
  assert.equal(known.orders[0].refundedMinor, null);
  const verified = { amountUnit: 'RUB' as const, signedLedgerVerified: true };
  const ledger = await read(verified);
  assert.equal(ledger.orders[0].refundedMinor, 20000);
  assert.equal(ledger.orders[0].paidMinor, 340000);
  details = { ...body, currency: 'USD' };
  assert.equal((await read(verified)).orders[0].netMinor, null);
  details = { ...body, payedSum: 0 };
  assert.equal((await read(verified)).orders[0].netMinor, null);
  for (const invalid of [{ ...body, uid: 'other' }, { ...body, updatedAt: after }, { ...body, slots: [] },
    { ...body, slots: [{ ...slot, courtUid: 'other' }] }, { ...body, placeholder: true },
    { ...body, slots: [{ ...slot, begin: '2026-02-31T12:00' }] }]) {
    details = invalid;
    await assert.rejects(read(), /PAGE_REVIEW/);
  }
  details = body;
  await assert.rejects(read({ stillCurrent: async () => false }), /UNAVAILABLE/);
  await assert.rejects(read({ read: async () => { throw new Error('synthetic-private'); } }), /LUNDA_READ_UNAVAILABLE/);
  await assert.rejects(createLundaPageReader(config)({ cursor: after }), /PAGE_REVIEW/);
  list = { items: [], nextCursor: after, hasNext: false };
  assert.equal((await createLundaPageReader(config)({ cursor: after })).idle, true);
  list = { ...page, hasNext: true, items: [] };
  await assert.rejects(read(), /PAGE_REVIEW/);
  list = page;
  const snapshot = await createLundaPageReader(config)({ dateFrom: '2026-01-08T00:00', dateTo: '2026-01-09T00:00', offset: 0 });
  assert.ok(!snapshot.idle);
  assert.equal(snapshot.offset, 2);
  assert.equal(JSON.parse(snapshot.payload).position, null);
  const expected = { ...slot, uid: 'OWN', externalId: 'REQUEST' };
  const block = { uid: 'OWN', externalId: 'REQUEST', customer: null, cancellation: null, forSplitGame: false, payedSum: 0,
    payments: [], extraServices: [], slots: [slot], status: 'NOT_PAID', placeholder: true };
  assert.equal(inspectLyubertsyBlock(block, expected), 'MATCHED');
  assert.equal(inspectLyubertsyBlock({ ...block, status: 'CANCELLED' }, expected), 'CANCELLED');
  for (const bad of [null, { status: 404 }, { ...block, uid: 'other' }, { ...block, externalId: 'other' },
    { ...block, forSplitGame: true }, { ...block, status: 'PAID' }, { ...block, customer: undefined },
    { ...block, payments: undefined }, { ...block, slots: [{ ...slot, duration: 30 }] }])
    assert.equal(inspectLyubertsyBlock(bad, expected), 'REVIEW');
  const isolated = { useVivaVisit: false, sharedPool: false, isolatedPoolVerified: true, block: 'MATCHED' as const, expires: 10 };
  assert.equal(lyubertsyEligibility({ ...isolated, useVivaVisit: true }, 1), 'RESERVE_UNPROVEN');
  assert.equal(lyubertsyEligibility({ ...isolated, sharedPool: true }, 1), 'POOL_UNPROVEN');
  assert.equal(lyubertsyEligibility(isolated, 10), 'BLOCK_UNPROVEN');
  assert.equal(lyubertsyEligibility(isolated, 1), 'OWNER_CHECK_REQUIRED');
  console.log('PASS Lunda page, signature, redaction, replay, timezone, payments, cursor gaps, ownership and Viva guard');
}
void main();
