import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';

const read = file => readFileSync(new URL('../' + file, import.meta.url), 'utf8');
const source = read('client-sdk/phab-customers.js');
const panel = read('client-sdk/phab-admin-panel.js');
const window = {};
// Keep pure protocol helpers private in the served SDK.
runInNewContext(source.replace('Object.freeze({ enabled, sourceId, mount })',
  'Object.freeze({ enabled, sourceId, mount, send, record, changeCommand, candidates, denied })'), { window });
const sdk = window.PHABCustomers;
const id = n => '00000000-0000-4000-8000-' + String(n).padStart(12, '0');
const item = { id: id(1), name: 'Тест', state: 'REVIEW', userId: null, version: 3, provider: 'LUNDA' };
const comparison = { state: 'REVIEW', user_id: null, version: 3, provider: 'LUNDA',
  candidates: [{ candidate_id: id(2), participant: 'PLAYER' }, { candidate_id: id(2), participant: 'PAYER' }] };

test('console requires a station, stays separate from the preview and trusts only a scoped source ID', () => {
  for (const station of ['', ' ', null, undefined, 'a?b', 'https://test.invalid', '../a', 's'.repeat(81)]) {
    assert.equal(sdk.mount(null, { station, actions: ['search'] }), null);
  }
  for (const actions of [undefined, 'search', ['*'], ['compare', 'card']]) {
    assert.equal(sdk.mount(null, { station: 'north', actions }), null);
  }
  assert.equal(sdk.enabled('station_1-east', ['search']), true);
  assert.equal(sdk.mount(null, { station: 'north', actions: ['search'], initialId: id(1) }), null);
  assert.match(panel, /customerActions: \[\]/);
  assert.match(panel, /actions: cfg.customerActions/);
  assert.equal(sdk.sourceId([id(1)]), null);
  assert.equal(sdk.sourceId(id(1)), id(1));
  assert.equal(sdk.mount(null, { station: 'north', actions: ['search', 'card'], initialId: 'legacy-client' }), null);
  assert.match(panel, /customerStation: ''/);
  assert.match(panel, /cfg.customerPreview !== true && window.PHABCustomers/);
  assert.match(panel, /selected.stationId !== cfg.customerStation/);
  assert.match(panel, /dom.customerConsole.sourceId\(selected.customerSourceId\)/);
  assert.match(panel, /customers.destroy\(\)/);
  assert.match(read('scripts/copy-client-sdk.mjs'), /'phab-customers.js'/);
  assert.doesNotMatch(source, /localStorage|sessionStorage|document\.cookie|console\.\w|location\.search/);
  assert.deepEqual(source.match(/\.innerHTML\s*=.*/g), ['.innerHTML = layout;']);
});

test('same-origin, no redirect, no query-string payload or credential forwarding', async () => {
  const cmd = { action: 'search', query: 'слово' };
  const signal = new AbortController().signal;
  const response = { items: [], total: 0, next: null };
  const result = await sdk.send(async (url, opts) => {
    assert.equal(url, '/api/admin/customers/Lyubertsy/command');
    assert.equal(opts.method, 'POST');
    assert.equal(opts.mode, 'same-origin');
    assert.equal(opts.credentials, 'same-origin');
    assert.equal(opts.referrerPolicy, 'strict-origin');
    assert.equal(opts.cache, 'no-store');
    assert.equal(opts.redirect, 'error');
    assert.equal(opts.signal, signal);
    assert.deepEqual({ ...opts.headers }, { 'Content-Type': 'application/json', 'X-Customer-Request': '1' });
    assert.deepEqual(JSON.parse(opts.body), cmd);
    return { ok: true, status: 200, json: async () => ({ ok: true, data: response }) };
  }, 'Lyubertsy', cmd, signal);
  assert.equal(result, response);
});

test('contact is masked again and a disputed or revoked link cannot disclose a profile', () => {
  assert.equal(sdk.record({ ...item, contact: 'synthetic-0041' }).contact, 'Телефон •• 41');
  for (const state of ['GUEST', 'REVIEW', 'REVOKED']) {
    assert.throws(() => sdk.record({ ...item, state, userId: id(2) }));
  }
  for (const patch of [{ version: 0 }, { provider: '__proto__' }, { state: 'LINKED' }, { id: [id(1)] }]) {
    assert.throws(() => sdk.record({ ...item, ...patch }));
  }
});

test('candidate belongs to this comparison, stale version or a missing proof blocks the operation', () => {
  assert.equal(sdk.candidates(comparison.candidates).size, 1);
  const confirm = (data, proof = id(4), candidate = id(2)) => sdk.changeCommand(item, data, proof, candidate, id(5));
  assert.throws(() => confirm(comparison, ''));
  assert.throws(() => confirm(comparison, id(4), id(99)));
  for (const patch of [{ version: 2 }, { state: 'LINKED' }, { provider: 'VIVA' }, { user_id: id(2) }]) {
    assert.throws(() => confirm({ ...comparison, ...patch }));
  }
  const cmd = confirm(comparison);
  assert.deepEqual({ ...cmd }, { action: 'confirm', id: item.id, version: 3, reason: 'SOURCE_VERIFIED',
    proof: id(4), candidate: id(2), commandKey: id(5) });
  assert.ok(Object.isFrozen(cmd));
});

test('a lost response permits only an explicit retry of the same serialized command and key', async () => {
  const current = { ...item, state: 'LINKED', userId: id(2) };
  const command = sdk.changeCommand(current, { ...comparison, state: 'LINKED', user_id: id(2) }, id(4), null, id(5));
  assert.equal(command.reason, 'WRONG_PERSON');
  assert.equal(command.action, 'revoke');
  assert.equal('candidate' in command, false);
  const attempts = [];
  const fetcher = async (_url, options) => {
    attempts.push(options.body);
    assert.equal(options.headers['Idempotency-Key'], command.commandKey);
    if (attempts.length === 1) throw new Error('test transport unavailable');
    return { ok: true, json: async () => ({ ok: true, data: { version: 4 } }) };
  };
  await assert.rejects(sdk.send(fetcher, 'north', command));
  assert.equal(attempts.length, 1);
  assert.equal((await sdk.send(fetcher, 'north', command)).version, 4);
  assert.equal(attempts[0], attempts[1]);
});

test('forbidden responses close access and errors do not render untrusted server messages', async () => {
  const cmd = { action: 'card', id: item.id };
  for (const status of [401, 403]) {
    await assert.rejects(sdk.send(async () => ({ status }), 'north', cmd), reason => reason === sdk.denied);
  }
  for (const response of [{ ok: false, status: 503 }, { ok: true, json: async () => ({ ok: false, error: 'private' }) }]) {
    await assert.rejects(sdk.send(async () => response, 'north', cmd), /CUSTOMER_RESPONSE_INVALID/);
  }
});
