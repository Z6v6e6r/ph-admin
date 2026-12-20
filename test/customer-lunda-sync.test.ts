import * as assert from 'node:assert/strict';
import { generateKeyPairSync, generateKeySync, randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { createLundaSync, LundaSyncConfig, LundaSyncReport } from '../src/customers/lunda-sync';

const first = '2026-03-01T04:05:06.000001Z';
const second = '2026-03-01T04:05:06.000002Z';
const period = { dateFrom: '2026-02-20T00:00', dateTo: '2026-03-22T00:00' };
const idle = { hasNext: false, items: [], nextCursor: first };
const booking = { uid: 'demo', updatedAt: first, placeholder: false, status: 'PAID',
  slots: [{ courtUid: 'demo-court', begin: '2026-03-12T10:30', duration: 90 }] };
function setup(overrides: Partial<LundaSyncConfig> = {}) {
  const calls: string[] = [];
  let cursor: string | null = null;
  const config: LundaSyncConfig = {
    tenant: randomUUID(), station: randomUUID(), account: randomUUID(), courts: new Map([['demo-court', randomUUID()]]),
    signingKey: generateKeyPairSync('ed25519').privateKey, pseudonymKey: generateKeySync('hmac', { length: 256 }),
    pollMs: 200, reconcileMs: 60000, timeoutMs: 500, stillCurrent: async () => true,
    readCursor: async () => cursor, window: () => period, report: () => {},
    read: async (path, query) => {
      calls.push(query.cursor ?? query.offset ?? 'initial');
      return idle;
    },
    receive: async payload => {
      const row = JSON.parse(payload);
      if (row.position) cursor = row.position.after;
      return { applied: row.orders.length, duplicate: 0, stale: 0, replayed: false };
    },
    ...overrides
  };
  return { calls, config, sync: createLundaSync(config) };
}

test('reads the committed cursor on both sides of the snapshot, coalesces manual scans', async () => {
  const { calls, sync } = setup();
  assert.equal(calls.length, 0);
  const a = sync.run();
  assert.equal(sync.run(), a);
  const result = await a;
  assert.equal(result.changes, 'COMPLETE');
  assert.equal(result.snapshot, 'COMPLETE');
  assert.deepEqual(calls, ['initial', '0', first]);
  assert.equal((await sync.run()).snapshot, 'SKIPPED');
  assert.deepEqual(calls, ['initial', '0', first, first]);
  await sync.stop();
  await assert.rejects(sync.run(), /STOPPED/);
});

test('offset includes placeholders; unfinished scans retain a fixed range until catch-up', async () => {
  const offsets: string[] = [];
  let windows = 0;
  let changed = false;
  const { sync } = setup({ maxPages: 1, window: () => { windows++; return period; },
    read: async (path, q) => {
      if (path === '/v1/bookings/changes') return changed ? { ...idle, nextCursor: second } : idle;
      if (path === '/v1/bookings/load') return booking;
      assert.equal(q.dateFrom, period.dateFrom);
      offsets.push(q.offset);
      if (q.offset === '0') return { items: [booking, { ...booking, uid: 'block', placeholder: true, status: 'NOT_PAID' }], hasNext: true };
      changed = true;
      return { items: [{ ...booking, uid: 'block2', placeholder: true, status: 'NOT_PAID' }], hasNext: false };
    }
  });
  const a = await sync.run();
  assert.deepEqual([a.snapshot, a.applied, a.placeholders], ['MORE', 1, 1]);
  const b = await sync.run();
  assert.deepEqual([b.snapshot, b.pages, windows], ['COMPLETE', 2, 1]);
  assert.deepEqual(offsets, ['0', '2']);
});

test('rejects repeated nonempty offset pages and never claims complete coverage', async () => {
  const { sync } = setup({ read: async path => path === '/v1/bookings/changes' ? idle :
    path === '/v1/bookings/load' ? booking : { hasNext: true, items: [booking] } });
  assert.equal((await sync.run()).snapshot, 'REVIEW');
});

test('snapshot rejects terminal repeats, shifted boundaries, placeholder loops and empty tails across runs', async () => {
  const block = { ...booking, uid: 'block', placeholder: true, status: 'NOT_PAID' };
  const b = { ...booking, uid: 'b' };
  for (const [head, tail] of [
    [[booking], [booking]], [[booking,b], [b,block]], [[block], [block]], [[block], []]
  ]) {
    const { sync } = setup({ maxPages: 1, read: async (path,q) => {
      if (path === '/v1/bookings/changes') return idle;
      if (path === '/v1/bookings/load') return q.uid === 'b' ? b : booking;
      return q.offset === '0' ? { items:head, hasNext:true } : { items:tail, hasNext:false };
    } });
    assert.equal((await sync.run()).snapshot, 'MORE');
    assert.equal((await sync.run()).snapshot, 'REVIEW');
    assert.equal((await sync.run()).snapshot, 'MORE');
  }
});

test('rejects repeated IDs in a page and paid placeholders without advancing the change cursor', async () => {
  const block = { ...booking, placeholder:true, status:'NOT_PAID' };
  for (const items of [[booking,booking],[block,booking],[{ ...block, status:'PAID' }],
    [{ ...block, payedSum:1 }],[{ ...block, status:'CANCELLED', payedSum:10 }]]) {
    let calls = 0;
    const { sync } = setup({ read:async path => path === '/v1/bookings/load' ? booking :
      { items,hasNext:false,nextCursor:second }, receive:async () => { calls++; throw Error(); } });
    const report = await sync.run();
    assert.deepEqual([report.changes,report.snapshot,calls],['REVIEW','SKIPPED',0]);
  }
});

test('ignores neither a missing receipt nor a cursor conflict; does not advance in memory', async () => {
  const replay = { applied: 0, duplicate: 0, stale: 0, replayed: true };
  for (const [receive, expected] of [
    [async () => { throw new Error('dropped-private'); }, 'RECEIPT_UNKNOWN'],
    [async () => { throw new Error('CUSTOMER_LUNDA_CURSOR_CONFLICT'); }, 'CURSOR_CONFLICT'],
    [async () => ({ ...replay, applied: 1 }), 'RECEIPT_UNKNOWN'],
    [async () => replay, 'CURSOR_CONFLICT']
  ] as const) {
    const { sync, calls } = setup({ receive });
    const report = await sync.run();
    assert.equal(report.changes, expected);
    assert.equal(report.snapshot, 'SKIPPED');
    assert.ok(!JSON.stringify(report).includes('private'));
    await sync.run();
    assert.deepEqual(calls, ['initial', 'initial']);
  }
});

test('revocation and invalid cursor fail closed even before the first read', async () => {
  const cases: Partial<LundaSyncConfig>[] = [
    { stillCurrent: async () => false },
    { stillCurrent: async () => { throw new Error('private'); } },
    { readCursor: async () => { throw new Error('CUSTOMER_LUNDA_CURSOR_DENIED'); } },
    { readCursor: async () => first.slice(0, -4) + 'Z' }
  ];
  for (const overrides of cases) {
    const { sync, calls } = setup(overrides);
    const result = await sync.run();
    assert.ok(['CURSOR_CONFLICT', 'DENIED'].includes(result.changes));
    assert.deepEqual(calls, []);
  }
});

test('an unavailable changes feed still permits an independently authorized full read', async () => {
  const { sync } = setup({ read: async path => {
    if (path === '/v1/bookings/changes') throw new Error('private');
    return path === '/v1/bookings/load' ? booking : { hasNext: false, items: [booking] };
  } });
  const result = await sync.run();
  assert.deepEqual([result.changes, result.snapshot, result.applied], ['READ_FAILED', 'COMPLETE', 1]);
});

test('hung ports time out; stopping aborts an in-flight read before delivery', async () => {
  const hung = () => new Promise<never>(() => {});
  for (const overrides of [{ read: hung }, { readCursor: hung }, { receive: hung }, { stillCurrent: hung }]) {
    const { sync } = setup({ ...overrides, timeoutMs: 15 });
    assert.equal((await sync.run()).changes, 'TIMEOUT');
  }
  let entered!: () => void;
  let signal!: AbortSignal;
  const ready = new Promise<void>(resolve => { entered = resolve; });
  let sent = 0;
  const { sync } = setup({ read: async (_path, _query, s) => { signal = s; entered(); return hung(); },
    receive: () => { sent++; return hung(); } });
  const work = sync.run();
  await ready;
  await sync.stop();
  assert.equal((await work).changes, 'STOPPED');
  assert.equal(signal.aborted, true);
  assert.equal(sent, 0);
});

test('repeating timer survives an observer failure and stops cleanly', { timeout: 2000 }, async () => {
  let finish!: () => void;
  const ready = new Promise<void>(resolve => { finish = resolve; });
  const reports: LundaSyncReport[] = [];
  const { sync } = setup({ pollMs: 10, reconcileMs: 1, report: result => {
    reports.push(result);
    if (reports.length === 1) throw new Error('observer down');
    finish();
  } });
  sync.start();
  sync.start();
  try { await ready; } finally { await sync.stop(); }
  await new Promise(resolve => setTimeout(resolve, 30));
  assert.deepEqual(reports.map(r => r.snapshot), ['COMPLETE', 'COMPLETE']);
});
