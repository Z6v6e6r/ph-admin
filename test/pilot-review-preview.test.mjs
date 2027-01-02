import { strict as assert } from 'node:assert';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';

const script = readFileSync(new URL('./fixtures/pilot-review.preview.js', import.meta.url), 'utf8');
const day = '2030-01-15', context = 'a'.repeat(64);
const profile = { ref: 'a00000000001', reasons: ['ambiguous_profile'], contact: 'private' };
const sale = { ref: 'b00000000002', reasons: ['PAYOUT_MISMATCH', 'RECEIPT_OVERDUE'], orderId: 'private' };
function mount(options = {}) {
  const values = {
    sales: { section: 'sales', context, day, status: 'open', ttlMs: 30000, items: [sale] },
    profiles: { section: 'profiles', context, day, status: 'open', items: [profile] }
  };
  const handlers = {}, timers = new Map(), calls = [];
  let tick = 0, now = 0;
  const events = {
    addEventListener(name, fn) { handlers[name] = fn; },
    removeEventListener(name) { delete handlers[name]; }
  };
  const document = { ...events, createElement: tag => ({
    tag, children: [], textContent: '', setAttribute(name, val) { this[name] = val; },
    append(...children) { this.children.push(...children); },
    replaceChildren(...children) { this.children = children; },
    addEventListener(name, fn) { this[name] = fn; }
  }) };
  const window = {
    ...events, location: options.location || { href: 'about:blank' },
    setTimeout(fn, duration) { timers.set(++tick, { fn, duration }); return tick; },
    clearTimeout(id) { timers.delete(id); }
  };
  window.top = options.embedded ? {} : window;
  const root = document.createElement('main');
  const all = node => node.hidden || node.tag === 'style' ? [] : [node, ...node.children.flatMap(all)];
  runInNewContext(script, { document, window, Date: class extends Date { static now() { return now; } } });
  const api = { read: section => { calls.push(section); return values[section]; }, ...options.actions };
  const control = window.PHABPilotReview.create(root, api, { day, environment: 'test', ...options.scope });
  return { ...control, api, values, calls, document, handlers, timers, tick: ms => { now += ms; },
    text: () => all(root).map(n => n.textContent).join(' '),
    buttons: () => all(root).filter(n => n.tag === 'button') };
}

test('operator sees independent issues, refreshes the list and gets no identity or mutation controls', async () => {
  const ui = mount();
  const loading = ui.load();
  assert.match(ui.text(), /Проверяем данные/);
  await loading;
  assert.deepEqual(ui.calls, ['profiles', 'sales']);
  assert.match(ui.text(), /У одного контакта несколько активных профилей/);
  assert.match(ui.text(), /Выплата не совпала с выпиской.*Истёк срок выдачи чека/);
  assert.doesNotMatch(ui.text(), /private|orderId|actorId|contact|PAYOUT|a{64}/);
  assert.deepEqual(ui.buttons().map(b => b.textContent), ['Обновить задачи']);
  Object.assign(ui.values.profiles, { status: 'empty', items: [] });
  Object.assign(ui.values.sales, { status: 'matched', items: [] });
  await ui.buttons()[0].click();
  assert.match(ui.text(), /Нет задач по профилям.*Расхождений нет/);
  assert.doesNotMatch(ui.text(), /B00000000002/);
});

test('missing permissions, bad responses, source outage and incomplete evidence never report success', async () => {
  const ui = mount();
  ui.values.profiles = { section: 'profiles', status: 'forbidden', items: [] };
  for (const [patch, message] of [
    [{ status: 'unavailable', items: [] }, /Источник недоступен/],
    [{ status: 'incomplete', items: [] }, /Сверка не завершена/],
    [{ status: 'stale', items: [] }, /Данные устарели/],
    [{ day: '2030-01-16' }, /Не удалось проверить/],
    [{ status: 'matched' }, /Не удалось проверить/],
    [{ items: [{ ...sale, ref: 'private' }] }, /Не удалось проверить/],
    [{ items: [{ ...sale, reasons: ['private'] }] }, /Не удалось проверить/],
    [{ items: [sale, sale] }, /Не удалось проверить/]
  ]) {
    const original = ui.values.sales;
    ui.values.sales = { ...original, ...patch };
    await ui.load();
    assert.match(ui.text(), /Нет доступа/);
    assert.match(ui.text(), message);
    assert.doesNotMatch(ui.text(), /private|Расхождений нет|B00000000002/);
    ui.values.sales = original;
  }
  ui.api.read = () => { throw Error('private'); };
  await ui.load();
  assert.match(ui.text(), /Источник недоступен/);
  assert.doesNotMatch(ui.text(), /private|расхождений нет/i);
});

test('mixed session results clear both sections and expiry replaces only the stale sales panel', async () => {
  const ui = mount();
  ui.values.sales.context = 'b'.repeat(64);
  await ui.load();
  assert.doesNotMatch(ui.text(), /B00000000002|A00000000001/);
  ui.values.sales.context = context;
  await ui.load();
  const timer = Array.from(ui.timers.values()).find(t => t.duration === 30000);
  timer.fn();
  assert.match(ui.text(), /A00000000001.*Данные устарели/);
  assert.doesNotMatch(ui.text(), /B00000000002/);
  const old = ui.api.read;
  ui.api.read = section => { ui.tick(16000); return old(section); };
  await ui.load();
  assert.match(ui.text(), /Данные устарели/);
  assert.doesNotMatch(ui.text(), /B00000000002/);
});

test('refresh, visibility change and teardown invalidate pending responses and timeouts', async () => {
  const ui = mount();
  const old = ui.api.read;
  const waiting = [];
  ui.api.read = section => new Promise(resolve => waiting.push(() => resolve(old(section))));
  const pending = ui.load();
  await Promise.resolve();
  ui.api.read = section => ({ section, status: 'forbidden', items: [] });
  await ui.load();
  waiting.forEach(done => done());
  await pending;
  assert.doesNotMatch(ui.text(), /B00000000002|A00000000001/);
  ui.api.read = old;
  await ui.load();
  ui.document.hidden = true;
  ui.handlers.visibilitychange();
  assert.doesNotMatch(ui.text(), /B00000000002|A00000000001/);
  ui.document.hidden = false;
  ui.api.read = () => new Promise(() => {});
  const timed = ui.load();
  for (const timer of ui.timers.values()) timer.fn();
  await timed;
  assert.match(ui.text(), /Источник недоступен/);
  const last = ui.load();
  ui.destroy();
  await last;
  assert.equal(ui.text().trim(), '');
  assert.equal(ui.timers.size, 0);
  assert.deepEqual(ui.handlers, {});
});

test('only an explicit local, top-level test preview can open and pagination never rereads the source', async () => {
  for (const options of [{ location: { protocol: 'https:', hostname: 'example.org' } }, { embedded: true },
    { scope: { environment: 'production' } }, { scope: { day: '2030-02-31' } }]) {
    assert.throws(() => mount(options), /PILOT_PREVIEW_FORBIDDEN/);
  }
  const ui = mount();
  ui.values.profiles.items = Array.from({ length: 9 }, (_, i) =>
    ({ ...profile, ref: i.toString(16).padStart(12, '0') }));
  await ui.load();
  assert.doesNotMatch(ui.text(), /000000000008/);
  ui.buttons().find(b => b.textContent === 'Показать ещё').click();
  assert.match(ui.text(), /000000000008/);
  assert.deepEqual(ui.calls, ['profiles', 'sales']);
});

test('test handoff stays open and masked, blocks a second send after response loss and reads the receipt', async () => {
  const calls = [];
  const ui = mount({ actions: {
    handoff: async (...args) => { calls.push(args); throw Error('private'); },
    receipt: async (...args) => { calls.push(args); return { status: 'accepted', receipt: 'a'.repeat(12), contact: 'private' }; }
  } });
  ui.values.profiles.items = [{ ...profile, proof: 'c'.repeat(64) }];
  await ui.load();
  const send = ui.buttons().find(b => b.textContent === 'Передать на разбор');
  const receipt = ui.buttons().find(b => b.textContent === 'Проверить журнал');
  await Promise.all([send.click(), send.click()]);
  assert.equal(calls.length, 1);
  assert.equal(send.disabled, true);
  assert.match(ui.text(), /Передача не подтверждена/);
  await receipt.click();
  assert.deepEqual(calls, Array(2).fill(['profiles', profile.ref, 'c'.repeat(64)]));
  assert.match(ui.text(), /Передача подтверждена.*Квитанция A{12}/);
  assert.match(ui.text(), /У одного контакта несколько активных профилей/);
  assert.doesNotMatch(ui.text(), /private|c{64}|закрыта/);
});

test('rejected handoff wipes the affected panel, foreign tokens and late acknowledgements stay hidden', async () => {
  const ui = mount({ actions: { handoff: () => ({ status: 'forbidden' }), receipt: () => null } });
  ui.values.sales.items = [{ ...sale, proof: 'f'.repeat(64) }];
  await ui.load();
  await ui.buttons().find(b => b.textContent === 'Передать на разбор').click();
  assert.match(ui.text(), /Нет доступа/);
  assert.doesNotMatch(ui.text(), /B00000000002/);
  ui.values.sales.items = [{ ...sale, proof: 'private' }];
  await ui.load();
  assert.doesNotMatch(ui.text(), /B00000000002|private|Передать на разбор/);
  ui.values.sales.items = [{ ...sale, proof: 'b'.repeat(64) }];
  ui.api.handoff = async () => ({ status: 'accepted', receipt: 'private' });
  await ui.load();
  const action = ui.buttons().find(b => b.textContent === 'Передать на разбор').click();
  ui.destroy();
  await action;
  assert.equal(ui.text().trim(), '');
});

function decisions(section = 'profiles') {
  const calls = [];
  const state = { stored: { status: 'missing' } };
  const expected = [section, section === 'profiles' ? profile.ref : sale.ref, 'f'.repeat(64)];
  const action = method => async (...args) => {
    calls.push([method, args]);
    if (method === 'handoff') {
      state.stored = { status: 'pending', canRequest: true, receipt: 'a'.repeat(12) };
      return { status: 'accepted', receipt: state.stored.receipt };
    }
    if (method === 'requestReview') {
      state.stored = { status: section === 'sales' ? 'rejected' : 'resolved', receipt: 'b'.repeat(12), internal: 'private' };
    }
    return state.stored;
  };
  const actions = Object.fromEntries(['handoff', 'receipt', 'decision', 'requestReview'].map(m => [m, action(m)]));
  const ui = mount({ actions });
  ui.values[section].items = [{ ...ui.values[section].items[0], proof: expected[2] }];
  const button = label => ui.buttons().find(b => b.textContent === label);
  const refresh = async () => { await ui.load(); await new Promise(resolve => setImmediate(resolve)); };
  return { ui, calls, state, expected, button, refresh };
}
const send = 'Передать на разбор', ask = 'Запросить проверку', read = 'Прочитать решение';

for (const section of ['profiles', 'sales']) {
  test('explicit decision UI restores ' + section + ' by read only and never submits a verdict', async () => {
    const { ui, calls, expected, button, refresh } = decisions(section);
    await refresh();
    assert.ok(button(send));
    assert.ok(!button(ask));
    await Promise.all([button(send).click(), button(send).click()]);
    assert.match(ui.text(), /Передача подтверждена.*Решения в журнале пока нет/);
    assert.ok(!button(send));
    await button(read).click();
    assert.ok(button(ask));
    await Promise.all([button(ask).click(), button(ask).click()]);
    const final = section === 'sales' ? /отклонил обращение/ : /отметил «Решено»/;
    assert.match(ui.text(), final);
    assert.ok(!button(ask));
    await refresh();
    assert.match(ui.text(), final);
    assert.ok(!button(send) && !button(ask));
    await button(read).click();
    assert.deepEqual(calls.map(c => c[0]), ['decision', 'handoff', 'decision', 'decision', 'requestReview',
      'decision', 'decision']);
    for (const [, args] of calls) assert.deepEqual(args, expected);
    assert.doesNotMatch(ui.text(), /private|f{64}|internal|orderId|закрыта/);
  });
}

test('unknown outcome permits journal reads only, a read-only grant hides the independent request', async () => {
  const { ui, button, refresh, state } = decisions();
  state.stored = { status: 'pending', canRequest: false, receipt: 'a'.repeat(12) };
  await refresh();
  assert.ok(!button(ask) && !button(send) && button(read));
  state.stored.canRequest = true;
  await button(read).click();
  ui.api.requestReview = () => { throw Error('private'); };
  await button(ask).click();
  assert.match(ui.text(), /Результат не подтверждён/);
  assert.ok(!button(ask) && !button(send));
  for (const item of [{ status: 'missing' }, { status: 'resolved', receipt: 'private' },
    { status: 'pending', canRequest: true }, { status: 'unknown' }]) {
    state.stored = item;
    await button(read).click();
    assert.ok(!button(ask) && !button(send));
    assert.doesNotMatch(ui.text(), /Решено|private/);
  }
  state.stored = { status: 'forbidden' };
  await button(read).click();
  assert.match(ui.text(), /Нет доступа/);
  assert.doesNotMatch(ui.text(), /A00000000001/);
  assert.ok(!button(read));
});

test('expiry and teardown invalidate old buttons and independent responses, without a delayed request', async () => {
  const { ui, button, refresh, state, calls } = decisions('sales');
  state.stored = { status: 'pending', canRequest: true, receipt: 'a'.repeat(12) };
  await refresh();
  const old = button(ask);
  Array.from(ui.timers.values()).find(timer => timer.duration === 30000).fn();
  await old.click();
  assert.deepEqual(calls.map(c => c[0]), ['decision']);
  assert.match(ui.text(), /Данные устарели/);
  await refresh();
  let resolve;
  ui.api.requestReview = () => new Promise(done => { resolve = done; });
  const result = button(ask).click();
  await Promise.resolve();
  ui.destroy();
  resolve({ status: 'resolved', receipt: 'a'.repeat(12) });
  await result;
  assert.equal(ui.text().trim(), '');
});

test('row denial clears its number and controls only, session revocation then clears both panels', async () => {
  const { ui, refresh } = decisions();
  const second = { ...profile, ref: 'a00000000002', proof: 'd'.repeat(64) };
  ui.values.profiles.items.push(second);
  let mode = 'read', count = 0;
  ui.api.decision = async (_, ref) => {
    count++;
    if (mode === 'session') return { status: 'session_revoked' };
    if (mode === 'mixed' && ref === profile.ref) return { status: 'row_forbidden' };
    return { status: 'resolved', receipt: ref === profile.ref ? 'e'.repeat(12) : 'b'.repeat(12) };
  };
  await refresh();
  const old = ui.buttons().find(b => b.textContent === read);
  assert.match(ui.text(), /Требуют проверки · 2.*E{12}.*B{12}/);
  mode = 'mixed';
  await old.click();
  assert.doesNotMatch(ui.text(), /E{12}|A00000000001|Требуют проверки · 2/);
  assert.match(ui.text(), /Задача недоступна.*A00000000002.*B{12}.*B00000000002/);
  assert.equal(ui.buttons().filter(b => b.textContent === read).length, 1);
  await old.click();
  assert.equal(count, 3);
  mode = 'session';
  await ui.buttons().find(b => b.textContent === read).click();
  assert.doesNotMatch(ui.text(), /B{12}|A00000000002|B00000000002/);
  assert.equal(ui.text().match(/Нет доступа/g).length, 2);
  assert.deepEqual(ui.buttons().map(b => b.textContent), ['Обновить задачи']);
});

test('one revoked session response invalidates even a successful simultaneous section read', async () => {
  const { ui, refresh, calls } = decisions();
  ui.values.sales = { section: 'sales', status: 'session_revoked', items: [] };
  await refresh();
  assert.equal(ui.text().match(/Нет доступа/g).length, 2);
  assert.doesNotMatch(ui.text(), /A00000000001|B00000000002/);
  assert.deepEqual(calls, []);
});

test('revoking just the request privilege leaves a journal-only read path', async () => {
  const { ui, refresh, state, button } = decisions();
  state.stored = { status: 'pending', canRequest: true, receipt: 'a'.repeat(12) };
  await refresh();
  ui.api.requestReview = () => {
    state.stored.canRequest = false;
    return { status: 'request_forbidden' };
  };
  await button(ask).click();
  assert.ok(button(read) && !button(ask));
  assert.match(ui.text(), /A00000000001.*Квитанция A{12}/);
});
