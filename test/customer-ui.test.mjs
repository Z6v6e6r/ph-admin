import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';

const read = file => readFileSync(new URL('../' + file, import.meta.url), 'utf8');
const source = read('client-sdk/phab-customers.js');
const panel = read('client-sdk/phab-admin-panel.js');
const window = {};
// Keep pure protocol helpers private in the served SDK.
runInNewContext(source.replace('Object.freeze({ enabled, sourceId, mount, objectRef, parseFactLink })',
  'Object.freeze({ enabled, sourceId, mount, send, record, changeCommand, candidates, denied, objectRef, parseFactLink, directoryFilters, groupEvents, currency, pilotExpired })'), { window });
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

test('an operator without dialogs opens the pilot directly and gets no hidden chat fallback', () => {
  const routing = panel.slice(panel.indexOf('function switchTab(nextTab, customerOrigin)'),
    panel.indexOf('state.activeTab = nextTab;')) + 'return nextTab; }';
  for (const [dialogs, pilot, first, expected] of [
    [false,true,'customers','customers'],[false,false,null,'none'],
    [false,false,'schedule','schedule'],[true,true,'messages','messages']
  ]) {
    const ctx = { customers:null, cfg:{ customerPilot:pilot }, canAccessDialogs:()=>dialogs,
      dom:{ customerConsole:pilot, tabCustomers:pilot, mobileTabSelect:{options:first?[{value:first}]:[]} } };
    for (const name of ['Games','Tournaments','Schedule','SettingsRoot','Marketing','Communities','Laboratory','PlayerRatings'])
      ctx['canAccess'+name] = () => first === name.toLowerCase();
    ctx.canOpenSubscriptionsTab = () => false;
    runInNewContext(routing,ctx);
    assert.equal(ctx.switchTab('messages'),expected);
  }
});

test('standing superadmin pilot stays active without an expiry and every other mode still expires', () => {
  const now = Date.now();
  assert.equal(sdk.pilotExpired({ mode: 'READ', standing: true }), false);
  assert.equal(sdk.pilotExpired({ mode: 'READ', until: now + 60000 }), false);
  assert.equal(sdk.pilotExpired({ mode: 'READ' }), true);
  assert.equal(sdk.pilotExpired({ mode: 'READ', until: now - 1 }), true);
  assert.equal(sdk.pilotExpired({ mode: 'STOP', standing: true }), true);
  assert.equal(sdk.pilotExpired({ mode: 'SUPPORT', standing: true }), true);
  assert.equal(sdk.pilotExpired(undefined), true);
  assert.match(source, /if \(pilot\?\.standing === true\) return;/);
});

test('level navigation requires station permission and clears the previously selected player', () => {
  const block = panel.slice(panel.indexOf('function canOpenCustomerLevels()'), panel.indexOf('function dialogCustomerId()'));
  let abort = 0, focus = 0, search = 0;
  const state = { selectedPlayerRatingKey: 'old', selectedPlayerRating: { id: 'old' } };
  const dom = { playerRatingsSearchInput: { value: 'old', focus() { focus++; } } };
  let scoped = ['other'];
  const context = { state, dom, cfg: { customerStation: 'local' }, canAccessPlayerRatings: () => true,
    playerRatingPermissionScope: () => scoped, playerRatingsSearchTimer: null,
    playerRatingsSearchAbort: { abort() { abort++; } }, closePlayerRatingEdit() {}, switchTab() {},
    searchPlayerRatings: async () => { assert.equal(dom.playerRatingsSearchInput.value, ''); search++; },
    handleError: assert.fail };
  runInNewContext(block + ';openCustomerLevels()', context);
  assert.equal(abort, 0);
  scoped = ['local'];
  runInNewContext('openCustomerLevels()', context);
  assert.equal(abort, 1);
  assert.equal(state.selectedPlayerRatingKey, null);
  assert.equal(state.selectedPlayerRating, null);
  assert.equal(focus, 1);
  assert.equal(search, 1);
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

test('object and event links use restricted references and never encode staff or permissions', () => {
  const valid = '#cup-event=' + id(1) + '.' + id(2);
  assert.deepEqual({ ...sdk.parseFactLink(valid) }, { id: id(1), eventId: id(2) });
  for (const value of [valid + '.extra', valid + '?scope=all', '#cup-event=invalid', null]) {
    assert.equal(sdk.parseFactLink(value), null);
  }
  for (const value of [undefined, [id(1)], 'https://service.test?q=private', '#fragment', 'a'.repeat(97)]) {
    assert.equal(sdk.objectRef(value), null);
  }
  for (const value of ['B-22', 'Z-601', id(2)]) assert.equal(sdk.objectRef(value), value);
  assert.match(panel, /dom.customerConsole.parseFactLink\(window.location.hash\)/);
  assert.match(panel, /customerJump\(actions, payment/);
  assert.match(panel, /customerJump\(actions, booking/);
  assert.match(panel, /customerJump\(participantsList, model/);
  assert.match(panel, /customerJump\(row, event/);
  assert.match(panel, /subscriptions:instances:read/);
});

test('filter state excludes search, ID, station and contact values', () => {
  const filters = { activity: 'ACTIVE', kind: 'LINKED', channel: 'IOS', entitlement: 'START', level: 'C+', provider: 'VIVA' };
  const privateFields = { query: 'private', station: 'another', contact: 'private', id: id(3) };
  assert.deepEqual({ ...sdk.directoryFilters({ ...privateFields, ...filters }) }, filters);
  assert.deepEqual({ ...sdk.directoryFilters({ kind: '__proto__', level: 'all', entitlement: 'name@example.invalid' }) }, {});
  assert.notEqual(sdk.currency(null), sdk.currency(0));
  assert.equal(sdk.currency(null), 'Неизвестно');
});

test('group by operation only, never infer a shared operation from redacted rows', () => {
  const fact = { id: id(1), objectId: id(2), operationId: id(3), objectVersion: 1,
    objectType: 'BOOKING', eventType: 'DECISION', code: 'BOOKED' };
  const steps = [fact, { ...fact, id: id(4), eventType: 'SHOWN' },
    { ...fact, id: id(5), operationId: null }, { ...fact, id: id(6), operationId: null }];
  assert.deepEqual(Array.from(sdk.groupEvents(steps), group => group.length), [2, 1, 1]);
  assert.throws(() => sdk.groupEvents([{ ...fact, code: 'private' }]));
  assert.throws(() => sdk.groupEvents([{ ...fact, operationId: 'private' }]));
  for (const action of ['diagnostics', 'overview', 'facts', 'incidents', 'events']) {
    assert.ok(source.includes("actions.has('" + action + "')"));
  }
  assert.ok(source.includes("run({ action: 'diagnostics' },"));
});

test('denial after a customer jump clears cached messages and drafts only for the active thread', () => {
  const block = panel.slice(panel.indexOf('function clearCustomerThreadCache('), panel.indexOf('async function customerDialogs('));
  const cache = () => ({ 'B|first': 'visible', 'B|next': 'page', 'BB|first': 'another' });
  for (const status of [401, 403]) {
    const state = { allDialogs: [{ dialogId: 'A' }, { dialogId: 'B' }], selectedThreadId: 'B',
      messagesCacheByThreadId: cache(), messagesCacheAtByThreadId: cache(), messagesFetchPromisesByThreadId: cache() };
    const dom = { input: { value: 'draft' } };
    let attachments = true;
    const context = { state, dom, customerThread: { dialogId: 'B' }, customerDialogEpoch: 0,
      resetPendingMessageAttachments() { attachments = false; },
      applyDialogs(rows) { assert.deepEqual(rows.map(r => r.dialogId), ['A']); },
      applyMessages(rows) { assert.equal(rows.length, 0); }, renderDialogHeader() {} };
    runInNewContext(block, context);
    assert.equal(context.closeDeniedCustomerThread('A', { status }), false);
    assert.equal(context.closeDeniedCustomerThread('B', { status: 503 }), false);
    assert.equal(dom.input.value, 'draft');
    assert.equal(context.closeDeniedCustomerThread('B', { status }), true);
    assert.equal(dom.input.value, '');
    assert.equal(state.selectedThreadId, null);
    assert.equal(attachments, false);
    for (const remaining of [state.messagesCacheByThreadId, state.messagesCacheAtByThreadId, state.messagesFetchPromisesByThreadId])
      assert.deepEqual(remaining, { 'BB|first': 'another' });
  }
});

function dialogScan(page) {
  const block = panel.slice(panel.indexOf('function sameCustomerBinding('), panel.indexOf('function dialogCustomerId('));
  const ctx = {
    cfg: { apiBaseUrl: '/api', customerStation: 'north', userId: 'current' },
    api: { getLegacyDialogs: page }, state: { activeTab: 'customers', allDialogs: [] },
    URL, window: { location: new URL('http://localhost/') }, dom: { customerConsole: sdk },
    canAccessDialogs: () => true, shouldHideDialog: () => false, normalizeLegacyDialog: row => row
  };
  runInNewContext(block, ctx);
  return (selected = null, active = () => true) => ctx.customerDialogs(id(1), selected, active);
}
const thread = { threadId: 'linked', customerSourceId: id(1), stationId: 'north', clientId: 'profile',
  connector: 'LK_WEB_MESSENGER', isResolved: true, resolvedByUserId: 'current', operationId: id(6) };
const pageOfOthers = offset => Array.from({ length: 100 }, (_, i) =>
  ({ ...thread, threadId: 'other-' + (i + offset), customerSourceId: id(2) }));

test('station dialog scan passes 100, keeps minimal fields and never assumes an operation or discloses a staff ID', async () => {
  const offsets = [];
  const scan = dialogScan(async ({ stationId, offset, limit }) => {
    assert.equal(stationId, 'north');
    assert.equal(limit, 100);
    offsets.push(offset);
    return offset ? [thread, { ...thread, threadId: 'closed', resolvedByUserId: 'private-id' }] : pageOfOthers(0);
  });
  const result = await scan();
  assert.deepEqual(offsets, [0, 100]);
  assert.equal(result.length, 2);
  assert.equal(result.partial, false);
  assert.equal(result[0].resolvedBy, 'Вы');
  assert.equal(result[1].resolvedBy, null);
  assert.equal(result[0].operationId, null);
  assert.ok(!JSON.stringify(result).includes('private-id'));
});

test('overlap, conflicting bindings, repeated pages, a bounded scan and errors are distinguished', async () => {
  const first = [thread, ...pageOfOthers(0).slice(1)];
  for (const change of [{ clientId: 'other' }, { connector: 'TG_BOT' }, { customerSourceId: id(2) },
    { customerSourceId: undefined }, { currentStationId: 'south' }, { stationId: 'south' }]) {
    const scan = dialogScan(async ({ offset }) => offset ? [{ ...thread, ...change }, thread] : first);
    const list = await scan();
    assert.equal(list.length, 0);
    assert.equal(list.partial, true);
    await assert.rejects(scan({ thread: thread.threadId, client: thread.clientId, connector: thread.connector }));
  }
  let pages = 0;
  const repeated = await dialogScan(async () => { pages++; return first; })();
  assert.equal(repeated.partial, true);
  assert.equal(repeated.length, 1);
  assert.equal(pages, 2);
  const bounded = await dialogScan(async ({ offset }) => { assert.ok(offset < 500); return pageOfOthers(offset); })();
  assert.equal(bounded.partial, true);
  assert.equal(bounded.length, 0);
  for (const status of [401, 403, 503]) {
    const scan = dialogScan(async ({ offset }) => {
      if (!offset) return first;
      throw Object.assign(new Error('interrupted'), { status });
    });
    if (status === 503) assert.equal((await scan()).partial, true);
    else await assert.rejects(scan(), /interrupted/);
    await assert.rejects(scan({ thread: thread.threadId }), /interrupted/);
  }
});

test('a late scan cannot open a rebound recipient or continue after leaving the card', async () => {
  let calls = 0;
  const scan = dialogScan(async ({ offset }) => {
    calls++;
    if (offset) return [];
    return calls === 1 ? [thread, ...pageOfOthers(0).slice(1)] : [{ ...thread, clientId: 'changed' }];
  });
  await assert.rejects(scan({ thread: thread.threadId, client: thread.clientId, connector: thread.connector }));
  assert.equal(calls, 3);
  calls = 0;
  await assert.rejects(scan(null, () => !calls));
  assert.equal(calls, 1);
});
