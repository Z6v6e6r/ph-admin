import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';

const panel = readFileSync(new URL('../client-sdk/phab-admin-panel.js', import.meta.url), 'utf8');
const start = panel.indexOf('  function mountGameSalesPilot(');
const end = panel.indexOf('  function panelInstance(', start);
assert.ok(start > 0 && end > start);

class Element {
  children = [];
  listeners = {};
  style = {};
  constructor(tag) { this.tag = tag; }
  append(...children) { this.children.push(...children); }
  appendChild(child) { this.append(child); }
  replaceChildren(...children) { this.children = children; }
  addEventListener(name, fn) { this.listeners[name] = fn; }
  setAttribute(name, value) { this[name] = value; }
  remove() { this.removed = true; }
  showModal() { this.open = true; }
  close() { this.listeners.close(); }
  nodes() { return [this, ...this.children.flatMap(n => n.nodes?.() || [])]; }
}

function setup() {
  const toolbar = new Element('nav');
  const document = { body: new Element('body'), createElement: tag => new Element(tag) };
  const sent = [];
  const listeners = new Map(), channels = [];
  const window = {
    addEventListener(name, fn) { listeners.set(name, fn); },
    removeEventListener(name, fn) { if (listeners.get(name) === fn) listeners.delete(name); },
    BroadcastChannel: class {
      constructor(name) { this.name = name; channels.push(this); }
      close() { this.closed = true; }
    },
    crypto: { randomUUID: () => 'synthetic-request' },
    async fetch(path, options) {
      sent.push({ path, options });
      const result = pending.shift();
      return { ok: result.status === 200, status: result.status,
        headers: { get: () => result.version || '1' }, json: async () => result.body };
    }
  };
  const pending = [];
  const mount = runInNewContext(panel.slice(start, end) + '; mountGameSalesPilot',
    { document, window, AbortSignal, AbortController });
  const config = { version: 1, stationId: 'station', context: 'a'.repeat(64), stationName: 'Пилот',
    day: '2030-01-15', timeZone: 'Europe/Moscow' };
  return { mount: override => mount(toolbar, override && { ...config, ...override }),
    document, toolbar, window, pending, sent, config, listeners, channels };
}

test('older host and absent capabilities leave the existing toolbar untouched', () => {
  const { mount, toolbar, sent } = setup();
  assert.equal(mount(undefined), null);
  assert.equal(mount({ version: 2, finance: true }), null);
  assert.equal(mount({}), null);
  assert.equal(toolbar.children.length, 0);
  assert.equal(sent.length, 0);
});

test('C08 links a report to the selected service day and opens just its case without sending a command', async () => {
  const { mount, window, toolbar, document, sent, pending, config } = setup();
  let report, desk, queue;
  const view = { load() {}, destroy() {} };
  window.PHABPilotReports = { create(_, api) { report = api; return view; } };
  window.PHABPilotDesk = { create(_, api) { desk = api; return view; } };
  window.PHABPilotFinance = { create(_, api) { queue = api; return view; } };
  const dispose = mount({ desk: true, reports: true, finance: true, sellerId: 'seller' });
  const nodes = () => document.body.nodes();
  toolbar.children[0].listeners.click();
  assert.equal(desk.submit, undefined);
  nodes().find(el => el.textContent === 'Сверка').listeners.click();
  assert.equal(report.exportRegister, undefined);
  const link = { stationId: config.stationId, day: config.day, sellerId: 'seller',
    orderId: 'order-1', serviceDay: '2030-01-16' };
  pending.push({ status: 200, body: link });
  report.openOrder(await report.order(link.orderId));
  const subject = { stationId: config.stationId, day: link.serviceDay };
  const order = { orderId: link.orderId, version: 3 };
  pending.push({ status: 200, body: { ...subject, orders: [order, { orderId: 'other' }] } },
    { status: 200, body: { ...subject, ...order, payment: { amountMinor: 120000, paymentStatus: 'captured' } } });
  const list = await desk.list();
  assert.deepEqual(list.orders, [order]);
  assert.ok(nodes().some(el => el.textContent?.includes('Оплачено')));
  assert.ok(nodes().some(el => el.textContent?.includes('16.01.2030')));
  await assert.rejects(report.read());
  const task = { ...subject, orderId: link.orderId, differenceId: 'case-1', destination: 'finance' };
  pending.push({ status: 200, body: task }, { status: 200, body: { ...subject, cases: [] } });
  desk.openCase(await desk.handoff(link.orderId, task.differenceId));
  await queue.list();
  await assert.rejects(desk.order(link.orderId));
  assert.deepEqual(sent.map(s => JSON.parse(s.options.body).op), ['order', 'list', 'order', 'handoff', 'case']);
  assert.deepEqual(JSON.parse(sent.at(-1).options.body), {
    op: 'case', day: link.serviceDay, orderId: link.orderId, differenceId: task.differenceId, destination: 'finance'
  });
  assert.ok(sent.every(s => s.options.mode === 'same-origin' && s.options.cache === 'no-store'));
  dispose();
});

test('C08 locks the pilot on a mismatched server version or response station and preserves other toolbar actions', async () => {
  for (const foreign of [true, false]) {
    const { mount, window, toolbar, document, pending, config } = setup();
    toolbar.append({ textContent: 'Расписание' });
    let adapter;
    window.PHABPilotDesk = { create(_, api) { adapter = api; return { load() {}, destroy() {} }; } };
    const dispose = mount({ desk: true });
    toolbar.children[1].listeners.click();
    pending.push({ status: 200, version: foreign ? '1' : '2', body: {
      day: config.day, stationId: foreign ? 'other' : config.stationId, orders: [] } });
    await assert.rejects(adapter.list());
    assert.equal(toolbar.children[1].disabled, true);
    assert.equal(toolbar.children[0].textContent, 'Расписание');
    assert.ok(document.body.nodes().some(n => n.textContent?.includes('Доступ закрыт')));
    dispose();
  }
});

test('finance uses only same-origin session, clears all modules on lost rights and rejects stale calls', async () => {
  const { mount, window, toolbar, sent, pending, config, document } = setup();
  let api, destroyed = 0;
  window.PHABPilotFinance = {
    create(root, adapter) {
      api = adapter;
      return { load() {}, destroy() { destroyed++; } };
    }
  };
  const dispose = mount({ finance: true });
  const trigger = toolbar.children[0];
  trigger.listeners.click();
  pending.push({ status: 200, body: { cases: [] } });
  await api.list();
  assert.equal(sent[0].path, '/api/pilot/game-sales/finance');
  assert.equal(sent[0].options.mode, 'same-origin');
  assert.equal(sent[0].options.credentials, 'same-origin');
  assert.equal(sent[0].options.headers['X-Game-Sales-Context'], config.context);
  assert.equal(sent[0].options.headers.Authorization, undefined);
  pending.push({ status: 403 });
  await assert.rejects(api.submit({ action: 'approve' }, 'pilot-key'), { status: 403 });
  assert.equal(sent[1].options.headers['Idempotency-Key'], 'pilot-key');
  assert.equal(destroyed, 1);
  assert.equal(trigger.disabled, true);
  assert.ok(document.body.nodes().some(n => n.textContent?.includes('Доступ закрыт')));
  await assert.rejects(api.list());
  assert.equal(sent.length, 2);
  dispose();
});

test('session replacement and pagehide clear the visible queue and invalidate late responses', async () => {
  for (const reason of ['changed', 'logout', 'pagehide']) {
    const { mount, window, toolbar, channels, listeners, document } = setup();
    let adapter, release, signal, destroyed = 0;
    window.PHABPilotFinance = {
      create(root, api) {
        adapter = api;
        const row = new Element('article');
        row.textContent = 'previous shift';
        root.append(row);
        return { load() {}, destroy() { destroyed++; } };
      }
    };
    window.fetch = (_, options) => {
      signal = options.signal;
      return new Promise(resolve => { release = resolve; });
    };
    const dispose = mount({ finance: true });
    const trigger = toolbar.children[0];
    trigger.listeners.click();
    const late = adapter.list();
    assert.equal(channels[0].name, 'phab-admin-session');
    channels[0].onmessage({ data: 'unrelated' });
    assert.ok(document.body.nodes().some(n => n.textContent === 'previous shift'));
    if (reason === 'pagehide') listeners.get('pagehide')();
    else channels[0].onmessage({ data: reason });
    assert.equal(destroyed, 1);
    assert.equal(trigger.disabled, true);
    assert.equal(signal.aborted, true);
    assert.equal(channels[0].closed, true);
    assert.equal(listeners.size, 0);
    trigger.listeners.click();
    assert.ok(!document.body.nodes().some(n => n.textContent === 'previous shift'));
    release({ ok: true, headers: { get: () => '1' }, json: async () => ({ cases: [] }) });
    await assert.rejects(late);
    await assert.rejects(adapter.submit({ action: 'approve' }, 'test'));
    dispose();
    assert.equal(destroyed, 1);
  }
});

test('seller displays no direct route settings, needs explicit consent and keeps the original retry key', async () => {
  const { mount, toolbar, pending, sent, document } = setup();
  pending.push({ status: 200, body: {
    review: 'review', expectedRevision: 7, profileVersion: 3, serviceVersion: 5,
    environment: 'test', state: 'published', effectiveFrom: '2030-01-01T00:00:00Z',
    effectiveUntil: '2030-02-01T00:00:00Z', fiscalRouteId: 'private-route'
  } });
  const dispose = mount({ seller: true });
  toolbar.children[0].listeners.click();
  await new Promise(resolve => setImmediate(resolve));
  const controls = document.body.nodes();
  assert.ok(controls.every(n => !n.textContent?.includes('private-route')));
  const send = controls.find(n => n.textContent === 'Опубликовать версию');
  const checkbox = controls.find(n => n.type === 'checkbox');
  assert.equal(send.disabled, true);
  await send.listeners.click();
  assert.equal(sent.length, 1);
  checkbox.checked = true;
  checkbox.listeners.change();
  pending.push({ status: 503 }, { status: 200, body: { revision: 8, acknowledged: true } });
  await send.listeners.click();
  await send.listeners.click();
  assert.equal(sent.length, 3);
  assert.deepEqual(JSON.parse(sent[1].options.body), { review: 'review', expectedRevision: 7 });
  assert.equal(sent[1].options.headers['Idempotency-Key'], sent[2].options.headers['Idempotency-Key']);
  assert.ok(controls.some(n => n.textContent?.includes('ЛК2 подтвердил')));
  dispose();
});

test('D08 pilot navigation forwards one exact invitation and locks on a foreign response', async () => {
  const { mount, window, toolbar, document, sent, pending, config } = setup();
  let workspace;
  window.PHABPilotRoster = {
    workspace(_, api, day, recovery) { workspace = { api, day, recovery }; return { load() {}, destroy() {} }; }
  };
  const dispose = mount({ roster: true, rosterInvite: true });
  const nodes = () => document.body.nodes();
  toolbar.children[0].listeners.click();
  assert.ok(nodes().some(el => el.textContent === 'Открытые игры'));
  assert.equal(workspace.day, config.day);
  assert.equal(sent.length, 0);
  const target = { stationId: config.stationId, day: config.day, gameId: 'game-1' };
  const command = { expectedVersion: 4, applicationId: 'app-1', seat: 4 };
  pending.push({ status: 200, body: target }, { status: 409 }, { status: 200, body: { ...target, gameId: 'foreign' } });
  await workspace.api.card(target.gameId);
  await assert.rejects(workspace.api.invite(target.gameId, command, 'same-key'), e => e.code === 'ROSTER_CONFLICT');
  assert.equal(sent[1].options.headers['Idempotency-Key'], 'same-key');
  assert.deepEqual(JSON.parse(sent[1].options.body), { day: target.day, gameId: target.gameId, op: 'invite', command });
  assert.ok(sent.every(r => r.path === '/api/pilot/game-sales/roster' && r.options.mode === 'same-origin'));
  await assert.rejects(workspace.api.card(target.gameId));
  assert.equal(toolbar.children[0].disabled, true);
  dispose();
});

test('D10 selects the day from shift navigation, rejects a stale or revoked roster list', async () => {
  const { mount, window, toolbar, document, sent, pending, config } = setup();
  let host;
  const empty = { load() {}, destroy() {} };
  window.PHABPilotDesk = { create() { return empty; } };
  window.PHABPilotRoster = {
    schedule(_, api, day) { host = { api, day }; return empty; },
    workspace() { assert.fail('Manual entry must not be used'); }
  };
  const dispose = mount({ desk: true, roster: true, rosterList: true });
  toolbar.children[0].listeners.click();
  const nodes = () => document.body.nodes();
  const date = nodes().find(el => el.type === 'date');
  const day = '2030-01-16';
  date.value = day;
  date.listeners.change();
  nodes().find(el => el.textContent === 'Открытые игры').listeners.click();
  assert.equal(host.day, day);
  assert.equal(host.api.invite, undefined);
  const page = { day, stationId: config.stationId, complete: true, items: [] };
  pending.push({ status: 200, body: page });
  assert.deepEqual(await host.api.list(), page);
  assert.deepEqual(JSON.parse(sent[0].options.body), { day, op: 'list' });
  assert.equal(sent[0].path, '/api/pilot/game-sales/roster');
  const old = host.api;
  date.value = config.day;
  date.listeners.change();
  await assert.rejects(old.list());
  pending.push({ status: 200, body: page });
  await assert.rejects(host.api.list());
  assert.equal(toolbar.children[0].disabled, true);
  await assert.rejects(host.api.list());
  assert.equal(sent.length, 2);
  dispose();
});
