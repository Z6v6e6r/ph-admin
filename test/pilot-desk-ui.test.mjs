import { test } from 'node:test';
import { strict as assert } from 'node:assert';
import { readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { runInNewContext } from 'node:vm';

const script = readFileSync(new URL('../client-sdk/phab-pilot-desk.js', import.meta.url), 'utf8');
const item = {
  orderId: 'order-000024', courtId: 'court-000023', stationId: 'station', day: '2025-01-16', version: 3,
  startsAt: '2025-01-16T18:00:00+03:00', endsAt: '2025-01-16T19:30:00+03:00',
  bookingStatus: 'confirmed', attendanceStatus: 'not_marked', serviceStatus: 'not_provided',
  history: [], corrections: [], differences: [], canMark: true, canComplete: true
};
const list = () => ({ stationId: item.stationId, day: item.day, orders: [item] });
function mount(adapter) {
  function createElement(tag) {
    return { tag, style: {}, children: [], textContent: '', disabled: false,
      setAttribute(name, value) { this[name] = value; },
      addEventListener(name, fn) { this[name] = fn; },
      append(...nodes) { this.children.push(...nodes); },
      replaceChildren(...nodes) { this.children = nodes; }
    };
  }
  const root = createElement('main');
  const window = {};
  runInNewContext(script, { window, document: { createElement }, crypto: { randomUUID } });
  const control = window.PHABPilotDesk.create(root, { list, order: () => item, ...adapter });
  const flatten = el => [el, ...el.children.flatMap(flatten)];
  const text = () => flatten(root).map(el => el.textContent).join(' ');
  const button = label => flatten(root).find(el => el.tag === 'button' && el.textContent.startsWith(label));
  return { ...control, text, button };
}

test('expired access, empty shifts and missing audit history do not offer writes', async () => {
  const failed = mount({ list: async () => { throw Error('private'); } });
  await failed.load();
  assert.match(failed.text(), /Не удалось проверить доступ/);
  assert.doesNotMatch(failed.text(), /private|000024/);
  const empty = mount({ list: () => ({ ...list(), orders: [] }) });
  await empty.load();
  assert.match(empty.text(), /Заказов нет/);
  const ui = mount({ order: () => ({ ...item, history: null, canMark: false, canComplete: false }), submit: assert.fail });
  await ui.load();
  await ui.button('Открыть заказ').click();
  assert.match(ui.text(), /Только просмотр/);
  assert.equal(ui.button('Отметить'), undefined);
  assert.equal(ui.button('Подтвердить'), undefined);
});

test('retry after timeout keeps the key and changes attendance independently', async () => {
  const calls = [];
  const ui = mount({
    order: () => calls.length < 2 ? item : { ...item, version: 4, canMark: false, attendanceStatus: 'absent' },
    async submit(body, key) {
      calls.push({ body, key });
      if (calls.length === 1) throw Error('uncertain');
      return { replayed: true, reviewCredit: false };
    }
  });
  await ui.load();
  await ui.button('Открыть заказ').click();
  await ui.button('Отметить неявку').click();
  assert.equal(ui.button('Обновить смену').disabled, true);
  assert.equal(ui.button('Подтвердить'), undefined);
  await ui.button('Повторить с тем же ключом').click();
  assert.deepEqual(calls[0], calls[1]);
  assert.deepEqual({ ...calls[1].body }, { action: 'absent', orderId: item.orderId, expectedVersion: 3 });
  assert.match(ui.text(), /Неявка ·|Неявка гостя/);
  assert.ok(ui.button('Подтвердить оказание'));
  assert.equal(ui.button('Отметить'), undefined);
});

test('correction uses only the supplied evidence; stale read blocks a second command', async () => {
  const correction = { explanation: 'attendance_error', evidenceId: 'proof', attendanceStatus: 'absent', serviceStatus: 'provided' };
  const ui = mount({
    order: () => ({ ...item, serviceStatus: 'provided', attendanceStatus: 'present', canMark: false, canComplete: false,
      corrections: [correction] }),
    submit(body) {
      assert.deepEqual({ ...body }, { orderId: item.orderId, action: 'correct', expectedVersion: 3, correctionEvidenceId: 'proof' });
      return { replayed: false, reviewCredit: true };
    }
  });
  await ui.load();
  await ui.button('Открыть заказ').click();
  await ui.button('Исправить по основанию').click();
  assert.match(ui.text(), /Дождитесь актуальной версии/);
  assert.equal(ui.button('Исправить'), undefined);
});

test('corrected history prompts credit review; case navigation cannot switch stations', async () => {
  let opened = false;
  const ui = mount({
    order: () => ({ ...item, canMark: false, canComplete: false, history: [
      { version: 4, recordedAt: item.endsAt, own: false, source: 'desk', explanation: 'attendance_error',
        attendanceStatus: 'absent', serviceStatus: 'provided' }],
      differences: [{ reason: 'UNKNOWN_ATTEMPT', assigneeRole: 'finance', differenceId: 'd', dueAt: item.endsAt }] }),
    handoff: () => ({ day: item.day, stationId: 'other', orderId: item.orderId, differenceId: 'd', destination: 'finance' }),
    openCase: () => { opened = true; }
  });
  await ui.load();
  await ui.button('Открыть заказ').click();
  assert.match(ui.text(), /Проверьте зачёт аванса/);
  assert.match(ui.text(), /Ошибка отметки явки/);
  await ui.button('Открыть задачу').click();
  assert.match(ui.text(), /Не удалось проверить доступ/);
  assert.equal(opened, false);
});

test('an order response arriving after unmount never exposes the previous station', async () => {
  let resolve;
  const ui = mount({ order: () => new Promise(r => { resolve = r; }) });
  await ui.load();
  const open = ui.button('Открыть заказ').click();
  ui.destroy();
  resolve(item);
  await open;
  assert.equal(ui.text(), '');
});
