import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';

const source = readFileSync(new URL('../client-sdk/phab-pilot-finance.js', import.meta.url), 'utf8');

class Element {
  children = [];
  listeners = {};
  textContent = '';
  constructor(tag) { this.tag = tag; }
  append(...nodes) { this.children.push(...nodes); }
  replaceChildren(...nodes) { this.children = nodes; }
  setAttribute(key, value) { this[key] = value; }
  addEventListener(name, fn) { this.listeners[name] = fn; }
  all() { return [this, ...this.children.flatMap(n => n.all())]; }
  text() { return this.all().map(n => n.textContent).join(' '); }
}

const station = { id: 'station-a', day: '2030-01-15', timeZone: 'Europe/Moscow' };
const asOf = '2030-01-15T12:30:00+03:00';
const row = {
  differenceId: 'difference', orderId: 'order', reason: 'REFUND_UNVERIFIED', amountMinor: 800000,
  assigneeRole: 'finance', overdue: true, dueAt: asOf, nextStep: 'Проверить банк', requestLimitMinor: 0,
  refunds: [{ status: 'pending', history: [{ action: 'recorded', at: asOf }], actions: [],
    refundId: 'refund', amountMinor: 200000, version: 3 }]
};
const view = { stationId: station.id, day: station.day, asOf, cases: [row] };

function mount(api) {
  const root = new Element('main');
  const window = { crypto: { randomUUID: () => 'synthetic-key' } };
  runInNewContext(source, { window, document: { createElement: tag => new Element(tag) } });
  return { root, screen: window.PHABPilotFinance.create(root, api, station) };
}

test('station view clears on lost rights and hides commands not granted by server', async () => {
  const api = { list: async () => view };
  const { root, screen } = mount(api);
  await screen.load();
  assert.match(root.text(), /Срок истёк/);
  assert.match(root.text(), /Операция зафиксирована/);
  assert.equal(root.all().filter(n => n.tag === 'form').length, 0);
  api.list = async () => { throw { status: 403, message: 'internal data' }; };
  await screen.load();
  assert.match(root.text(), /Нет доступа/);
  assert.doesNotMatch(root.text(), /Операция зафиксирована|internal data/);
});

test('reject mismatched day and discard late updates after a station change', async () => {
  const api = { list: async () => ({ ...view, day: '2030-01-16' }) };
  const { root, screen } = mount(api);
  await screen.load();
  assert.match(root.text(), /Не удалось/);
  assert.doesNotMatch(root.text(), /Операция зафиксирована/);
  let resolve;
  api.list = () => new Promise(complete => { resolve = complete; });
  const result = screen.load();
  assert.match(root.text(), /Загружаем/);
  screen.destroy();
  resolve(view);
  await result;
  assert.equal(root.children.length, 0);
});

test('double submit stays single and an uncertain response reuses the same command and key', async () => {
  const sent = [];
  const refund = { ...row.refunds[0], actions: ['verify'] };
  const { root, screen } = mount({
    list: async () => ({ ...view, cases: sent.length ? [] : [{ ...row, refunds: [refund] }] }),
    submit: async (body, key) => {
      sent.push({ body, key });
      if (sent.length === 1) throw new Error('internal data');
    }
  });
  await screen.load();
  const field = root.all().find(n => n.tag === 'input');
  field.value = '00000000-0000-4000-8000-000000000033';
  const form = root.all().find(n => n.tag === 'form');
  form.listeners.submit({ preventDefault() {} });
  form.listeners.submit({ preventDefault() {} });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(sent.length, 1);
  assert.doesNotMatch(root.text(), /internal data/);
  await root.all().find(n => n.textContent === 'Проверить операцию').listeners.click();
  assert.equal(sent.length, 2);
  assert.deepEqual(sent[0], sent[1]);
  assert.equal(sent[1].body.expectedVersion, refund.version);
  assert.match(root.text(), /Спорных операций нет/);
});
