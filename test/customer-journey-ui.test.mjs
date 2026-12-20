import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';

const source = readFileSync(new URL('../client-sdk/phab-customers.js', import.meta.url), 'utf8');
const uuid = n => '00000000-0000-4000-8000-' + String(n).padStart(12, '0');
const at = n => new Date(Date.UTC(2026, 11, 20 + n, 8)).toISOString();
const card = { id: uuid(1), userId: uuid(2), name: 'Тест', state: 'LINKED', provider: 'VIVA', version: 1 };
const row = (ref, data, revision = 1) => ({
  id: uuid(3), ref, revision, occurredAt: at(0), checkedAt: at(1),
  operationId: uuid(4), origin: 'CUP', channel: 'LK2_WEB', data
});
const page = (item, extra = {}) => ({ items: item ? [item] : [], next: null, partial: false, ...extra });

// Small DOM double for exercising the shipped SDK. No private methods or test exports.
class Element {
  constructor(tag) {
    this.tag = tag;
    this.isConnected = true;
    this.children = [];
    this.handlers = {};
    this.classList = { add() {}, remove() {} };
  }
  append(...children) { this.children.push(...children); }
  appendChild(child) { this.append(child); }
  replaceChildren(...children) { this.children = children; }
  setAttribute(name, value) { this[name] = value; }
  addEventListener(name, fn) { this.handlers[name] = fn; }
  click() { this.handlers.click(); }
  focus() {}
  add() {}
  reset() {}
  remove() {}
  attachShadow() { return this.root = new Element('shadow'); }
  querySelectorAll(selector) { return selector === 'select' ? [new Element(), new Element()] : []; }
  querySelector(selector) { return this[selector] ??= new Element(selector); }
  get all() { return [this, ...this.children.flatMap(child => child.all)]; }
  get text() { return this.all.map(child => child.textContent).filter(Boolean).join(' ').replace(/\s+/gu, ' '); }
  find(title) { return this.all.find(child => child.tag === 'button' && child.textContent === title); }
}

const settle = () => new Promise(resolve => setImmediate(resolve));
async function start(actions, response, options = {}, clock = Date, BroadcastChannel) {
  const window = { addEventListener() {}, removeEventListener() {}, BroadcastChannel };
  runInNewContext(source, {
    window, document: { createElement: tag => new Element(tag) }, Option: Element,
    AbortController, setTimeout, clearTimeout, Date: clock
  });
  const commands = [];
  const host = new Element();
  const api = window.PHABCustomers.mount(host, {
    station: 'local', initialId: card.id, actions: ['search', 'card', ...actions],
    fetch: async (_url, init) => {
      const command = JSON.parse(init.body);
      commands.push(command);
      const data = await response(command);
      return [403,404,503].includes(data) ? { status: data } : { status: 200, ok: true, json: async () => ({ ok: true, data }) };
    }, ...options
  });
  const root = host.children[0].root;
  const article = root.article;
  const click = async name => {
    const button = article.find(name);
    assert.ok(button, name);
    button.click();
    await settle();
  };
  await settle();
  return { api, commands, article, click, grid: root['.grid'], bar: root['.bar'] };
}

const activity = row('B-401', { service: 'GROUP', session: 'G-1', court: 'C-2', capacity: 8,
  occupied: 7, state: 'CANCELLED', courtState: 'HELD', start: at(1), end: at(2), attendance: 'UNKNOWN', movedFrom: null });
const right = row('A-7', { product: 'START', version: 3, validFrom: at(-3), validUntil: at(20),
  total: 10, spent: 4, reserved: 2, restored: 0, free: 4, limit: 2, used: 2, frozen: false,
  bookings: [{ ref: 'B-401', revision: 1, start: at(1) }], hidden: 1,
  quote: { ref: 'Q-17', start: at(3), baseMinor: 380000, priceMinor: 380000, code: 'ACTIVE_SERVICES_LIMIT_REACHED' } });
const order = row('Z-590', { seller: 'PADLHUB', service: 'MISSING', beneficiary: 'OTHER', certificate: 'GC-4',
  lines: [{ ref: 'I-1', priceMinor: 1000000, discountMinor: 100000 }],
  receivedMinor: 900000, refundedMinor: 200000, netMinor: 700000, review: 'OPEN',
  flags: ['PAID_WITHOUT_SERVICE', 'RECEIPT_MISSING'], owner: 'FINANCE', operations: [
    { ref: 'R-01', operationId: uuid(8), attempt: 'TRY-1', type: 'REFUND', amountMinor: 200000,
      receipt: null, payment: 'P-01', at: at(0) }
  ] });

test('отдельный допуск раздела, место, корт и явка, переход в разрешённую операцию', async () => {
  const { click, article, commands } = await start(['activities', 'events'], cmd =>
    cmd.action === 'card' ? card : cmd.action === 'activities' ? page(activity) : { items: [], next: null });
  for (const name of ['Спорт', 'Абонементы', 'Финансы']) assert.equal(article.find(name), undefined);
  await click('Записи');
  assert.deepEqual(commands.at(-1), { action: 'activities', id: card.userId });
  assert.match(article.text, /Нет отметки.*Занято мест 7 из 8.*Корт C-2 Занят/);
  assert.match(article.text, /Корт остаётся за занятием/);
  await click('Открыть операцию');
  assert.deepEqual(commands.at(-1), { action: 'events', id: card.userId, filters: { operationId: activity.operationId } });
});

test('уровень, результат и доставка отделены, переход доступен только при наличии обработчика', async () => {
  const sport = row('L-42', { result: 'WIN', score: '6-4 6-2', before: 'C', after: 'C+',
    ratingBefore: null, ratingAfter: 1220, actor: 'COACH', basis: 'GAME', deliveredAt: null });
  let calls = 0;
  for (const options of [{}, { openLevels: () => { calls++; } }]) {
    const { click, article } = await start(['sport'], cmd => cmd.action === 'card' ? card : page(sport), options);
    await click('Спорт');
    assert.match(article.text, /Победа · 6-4 6-2.*C → C\+.*Доставка в ЛК Не подтверждена/);
    if (options.openLevels) await click('Перейти к уровням');
    else assert.equal(article.find('Перейти к уровням'), undefined);
  }
  assert.equal(calls, 1);
});

test('постраничная история расчёта не складывает редакции и не раскрывает чужие брони', async () => {
  const latest = row('A-7', { ...right.data, used: 1, hidden: 0, reserved: 1, free: 5,
    quote: { ...right.data.quote, ref: 'Q-18', priceMinor: 0, code: 'DISCOUNT_APPLIED' } }, 2);
  const { click, article, commands } = await start(['rights'], cmd => cmd.action === 'card' ? card :
    cmd.after ? page(right, { partial: true }) : page(latest, { next: 'older' }));
  await click('Абонементы');
  assert.equal(article.find('Открыть операцию'), undefined);
  assert.match(article.text, /Q-18 · Льгота применена.*Цена по расчёту 0 ₽.*Будущие записи 1 из 2/);
  await click('Показать ещё');
  assert.deepEqual(commands.at(-1), { action: 'rights', id: card.userId, after: 'older' });
  assert.match(article.text, /Редакция 2.*Q-18.*Редакция 1.*Q-17.*Свободно визитов 4.*Будущие записи 2 из 2/);
  assert.match(article.text, /История неполная.*вне доступной области · 1/);
  assert.doesNotMatch(article.text, /B-405/);
});

test('заказ не допускает денежных команд, суммы и продавцы остаются раздельными', async () => {
  const lunda = { ...order, id: uuid(11), ref: 'Z-601', origin: 'LUNDA',
    data: { ...order.data, seller: 'LUNDA', owner: 'LUNDA', receivedMinor: null, netMinor: null,
      operations: [], flags: ['PAYMENT_UNKNOWN'] } };
  const { click, article, commands } = await start(['finance'], cmd =>
    cmd.action === 'card' ? card : { items: [order, lunda], next: null, partial: true });
  await click('Финансы');
  assert.match(article.text, /PadlHub · Требуется сверка.*Оплата без услуги.*Нет чека.*Итог продавца 7 000 ₽/);
  assert.match(article.text, /Возврат R-01.*Исходный платёж P-01.*Лунда · Требуется сверка.*Итог продавца Неизвестно/);
  assert.equal(article.find('Открыть операцию'), undefined);
  assert.equal(commands.length, 2);
});

test('частичная сводка доступна без facts, не раскрывает неизвестные поля и не заменяет подробную сверку', async () => {
  const existing = [{ id: uuid(5), kind: 'PAYMENT', status: 'PAID', ref: 'Z-590', occurredAt: at(0), checkedAt: at(1),
    channel: 'IOS', origin: 'LK2', seller: 'PADLHUB', amountMinor: 900000, hiddenField: 'private' }];
  const { click, article, commands } = await start(['finance'], cmd =>
    cmd.action === 'card' ? card : page(null, { partial: true, existing }));
  await click('Финансы');
  assert.match(article.text, /Из сводки · без подробной сверки.*недоступна.*Z-590.*9 000 ₽/);
  assert.doesNotMatch(article.text, /private/);
  assert.equal(commands.some(c => c.action === 'facts'), false);
});

test('ошибка страницы сохраняет историю, повтор использует тот же курсор, отказ очищает карточку', async () => {
  let n = 0;
  const { click, commands, article, grid } = await start(['activities'], cmd => cmd.action === 'card' ? card :
    !cmd.after ? page(activity, { next: 'x' }) : ++n === 1 ? page(activity, { next: 'x' }) : 403);
  await click('Записи');
  await click('Показать ещё');
  assert.match(article.text, /B-401.*Не удалось получить данные/);
  await click('Повторить');
  assert.deepEqual(commands.at(-1), commands.at(-2));
  assert.doesNotMatch(article.text, /B-401/);
  assert.match(grid.text, /Нет доступа/);
});

test('сведения гостя, посторонние типы и неподходящие ссылки не открываются', async () => {
  const guest = await start(['activities'], () => ({ ...card, userId: null, state: 'GUEST' }));
  assert.equal(guest.article.find('Записи'), undefined);
  for (const response of [page({ ...activity, ref: 'raw/private' }),
    page(null, { existing: [{ ...order, kind: 'PAYMENT' }] }), page(activity, { next: 'x'.repeat(513) })]) {
    const { click, article } = await start(['activities'], cmd => cmd.action === 'card' ? card : response);
    await click('Записи');
    assert.match(article.text, /Не удалось получить данные/);
    assert.doesNotMatch(article.text, /raw|private|Z-590/);
  }
});

test('сверка журнала требует права на события и показывает отсутствующее решение', async () => {
  for (const events of [true, false]) {
    const { click, article, commands } = await start(events ? ['rights', 'events'] : ['rights'], cmd =>
      cmd.action === 'card' ? card : page({ ...right, data: { ...right.data, traced: false } }));
    await click('Абонементы');
    assert.equal(commands.at(-1).checkEvents, events || undefined);
    assert.equal(article.text.includes('Решение по расчёту отсутствует'), events);
  }
});

test('приватные разделы не следуют из одной карточки, данные запрашиваются отдельно', async () => {
  const hidden = await start([], () => card);
  for (const name of ['Заметки', 'Обращения', 'Задачи', 'Профиль']) assert.equal(hidden.article.find(name), undefined);
  const { click, article, commands } = await start(['notes', 'tasks', 'preferences'], cmd => cmd.action === 'card'
    ? card : { members: [], next: null, items: cmd.action === 'notes' ? [{
      item: uuid(8), category: 'PRICE', actor: 'SUPPORT', author: 'SUPPORT', visibility: 'TEAM',
      body: 'Проверить цену', reason: 'noteAdd', at: at(0), version: 1
    }] : [] });
  await click('Заметки');
  assert.match(article.text, /Проверить цену/);
  assert.equal(article.find('Изменить'), undefined);
  assert.deepEqual(commands.at(-1), { action: 'notes', id: card.userId, source: card.id });
  await click('Задачи');
  assert.doesNotMatch(article.text, /Проверить цену/);
  assert.match(article.text, /Записей пока нет/);
  await click('Профиль');
  assert.equal(article.find('Сохранить профиль'), undefined);
});

test('пилот закрывает истёкший экран до запроса и скрывает обращения в режиме чтения', async () => {
  const options = { dialogs: async () => [] };
  for (const pilot of [undefined, { mode: 'STOP', until: Date.now() + 60000 }, { mode: 'READ', until: Date.now() - 1 }]) {
    const view = await start(['directoryOnly'], () => card, { ...options, pilot });
    assert.equal(view.commands.length, 0);
    assert.match(view.grid.text, /Нет доступа/);
    view.api.destroy();
  }
  for (const mode of ['READ', 'SUPPORT']) {
    const view = await start(['directoryOnly'], () => card, { ...options, pilot: { mode, until: Date.now() + 60000 } });
    try {
      assert.equal(view.commands.length, 1);
      assert.equal(!!view.article.find('Обращения'), mode === 'SUPPORT');
      assert.equal(/Только чтение до .*МСК.*Записи, платежи и обращения/.test(view.article.text), mode === 'READ');
    } finally { view.api.destroy(); }
  }
});

test('отключение моста и недоступная политика закрывают пилот до перезагрузки', async () => {
  for (const status of [404, 503]) {
    let count = 0;
    const view = await start(['directoryOnly'], () => ++count === 1 ? card : status,
      { pilot: { mode: 'READ', until: Date.now() + 60000 } });
    try {
      assert.match(view.article.text, /Только чтение/);
      await view.api.open(card.id);
      assert.equal(view.article.text, '');
      assert.match(view.grid.text, /Данные скрыты/);
      await view.api.reload();
      assert.equal(count, 2);
    } finally { view.api.destroy(); }
  }
});

test('смена сессии ЦУП в соседней вкладке закрывает карточку и игнорирует запоздавший ответ', async () => {
  let channel, closed = 0, release;
  class MockChannel {
    constructor(name) { assert.equal(name, 'phab-admin-session'); channel = this; }
    close() { closed++; }
  }
  const view = await start(['directoryOnly'], () => new Promise(resolve => { release = resolve; }),
    { pilot: { mode: 'READ', until: Date.now() + 60000 } }, Date, MockChannel);
  try {
    assert.equal(view.commands.length,1);
    channel.onmessage({ data: 'changed' });
    release(card);
    await settle();
    assert.equal(view.article.text, '');
    assert.match(view.grid.text, /Нет доступа/);
    await view.api.reload();
    assert.equal(view.commands.length,1);
  } finally { view.api.destroy(); }
  assert.equal(closed,1);
});

test('поздний ответ по обращениям очищает карточку даже при остановленном таймере вкладки', async () => {
  let now = Date.now(), resolve, active;
  class Clock extends Date { static now() { return now; } }
  const view = await start(['directoryOnly', 'tasks', 'taskQueue'], () => card, {
    pilot: { mode: 'SUPPORT', until: now + 60000 },
    dialogs: (_id, _row, current) => { active = current; return new Promise(done => { resolve = done; }); }
  }, Clock);
  try {
    assert.ok(view.bar.find('Очередь команды'));
    await view.click('Обращения');
    now += 60000;
    resolve([{ connector: 'PRIVATE' }]);
    await settle();
    assert.equal(active(), false);
    assert.equal(view.bar.find('Очередь команды'), undefined);
    assert.equal(view.article.text, '');
    assert.match(view.grid.text, /Нет доступа/);
  } finally { view.api.destroy(); }
});

test('отзыв доступа к переписке очищает карточку и результаты', async () => {
  const { click, grid } = await start([], () => card, {
    dialogs: async () => { throw Object.assign(new Error(), { status: 403 }); }
  });
  await click('Обращения');
  assert.match(grid.text, /Нет доступа/);
});

test('временный гость Лунды видит заказы отдельно от финансов и технических блоков', async () => {
  const guest = { ...card, provider: 'LUNDA', userId: null, state: 'GUEST' };
  const rows = { items: [{ id: uuid(4), updated: at(1), temporary: true, cancelled: true,
    slots: [{ court: uuid(7), start: at(2), minutes: 60 }],
    money: { status: 'CANCELLED', netMinor: 12000, paidMinor: null, refundedMinor: null } }], total: 1, missing: 0, next: null };
  for (const money of [true, false]) {
    const { click, article, commands } = await start(money ? ['lunda', 'finance'] : ['lunda'], cmd => cmd.action === 'card' ? guest : rows);
    await click('Лунда');
    assert.equal(commands.at(-1).money, money || undefined);
    assert.equal(commands.at(-1).userId, null);
    assert.match(article.text, /Бронь отменена.*Гость по брони/);
    assert.equal(article.text.includes('120 ₽'), money);
    assert.equal(article.text.includes('Отмена не подтверждает возврат'), money);
    assert.equal(article.find('Финансы'), undefined);
  }
});
test('предложения владельца требуют отдельных прав и не передают контакт в браузер', async () => {
  const policy = ['offers','preferences','owner.CONTACT'];
  const hidden = await start(policy.slice(0, 2), () => card);
  assert.equal(hidden.article.find('Действия'), undefined);
  const { click, article, commands } = await start(policy, cmd => cmd.action === 'card' ? card : { items: [{
    plan: uuid(7), target: card.userId, version: 1, expires: at(1), request: null,
    effects: { type: 'CONTACT', channel: 'EMAIL', verified: true }
  }] });
  await click('Действия');
  assert.match(article.text, /Владение подтверждено Электронная почта/);
  assert.equal(article.find('Подтвердить заявку'), undefined);
  assert.deepEqual(commands.at(-1), { action: 'offers', kind: 'CONTACT', id: card.userId, source: card.id });
});

test('аналитика клиента требует финансового доступа и показывает неполноту без ложного нуля', async () => {
  const grant = ['analytics','events','activities','lunda'];
  const hidden = await start(grant, () => card);
  assert.equal(hidden.article.find('Аналитика клиента'), undefined);
  const rows = { from:'2026-01-01', until:'2026-02-01', visits:2, players:1, bookings:3, cancelled:1, noShow:0,
    frequency:2, technicalRate:null, lunda:{ count:2, guests:1, missing:1 }, entries:[], incomplete:['PAYMENT'],
    money:[{ seller:'PADLHUB', count:1, net:null, average:null, unknown:1 }] };
  const { click, article, commands } = await start([...grant,'finance'], cmd => cmd.action === 'card' ? card :
    { sites:1, current:rows, previous:null, cohorts:[], segments:[], history:[] });
  await click('Аналитика клиента');
  assert.deepEqual(commands.at(-1), { action:'analytics', client:card.userId, period:30, by:'VISIT', offset:0 });
  assert.match(article.text, /Неполные данные.*Платежи/);
  assert.match(article.text, /Неизвестно/);
  assert.match(article.text, /без суммы 1 \(50%\)/);
  assert.equal(article.find('Вся сеть'), undefined);
  assert.equal(article.find('Сегменты'), undefined);
});
test('история исполнителя доступна после истечения предложения', async () => {
  const { click, article } = await start(['offers','owner.CONTACT','preferences'], cmd => cmd.action === 'card' ? card :
    { items:[], history:[{ created:at(1), request:uuid(4), state:'APPLIED' }] });
  await click('Действия');
  assert.match(article.text, /Исполнена/);
  assert.equal(article.find('Подтвердить заявку'), undefined);
});
