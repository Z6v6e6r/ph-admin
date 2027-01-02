import { test } from 'node:test';
import { strict as assert } from 'node:assert';
import { readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { runInNewContext } from 'node:vm';

const script = readFileSync(new URL('../client-sdk/phab-pilot-roster.js', import.meta.url), 'utf8');
const when = t => '2030-01-16T' + t + ':00+03:00';
const gameId = 'game-000123';
const offer = { expectedVersion: 5, applicationId: 'private-queued-ref', seat: 4 };
const row = {
  gameId, bookingId: 'booking-000034', courtId: 'label-000003', startsAt: when('18:00'),
  status: 'recruiting', rosterVersion: 5, queueLength: 1, reconcile: false, offer,
  asOf: when('15:00'), recruitmentClosesAt: when('16:00'), topUpExpiresAt: when('16:15'),
  seats: [1,2,3,4].map(seat => ({ seat, state: seat === 4 ? 'available' : 'paid', replacement: seat === 4 }))
};

function mount(adapter = {}) {
  function createElement(tag) {
    return { tag, style: {}, children: [], textContent: '', disabled: false,
      setAttribute(name, value) { this[name] = value; },
      focus() { document.activeElement = this; },
      addEventListener(name, fn) { this[name] = fn; },
      append(...nodes) { this.children.push(...nodes); },
      replaceChildren(...nodes) { this.children = nodes; }
    };
  }
  const document = { createElement };
  const main = createElement('main');
  const window = {};
  let tick;
  let now = 0;
  runInNewContext(script, {
    window, document, crypto: { randomUUID },
    Date: class extends Date { static now() { return now; } },
    setInterval(fn) { tick = fn; return 1; }, clearInterval() { tick = null; }
  });
  const control = window.PHABPilotRoster.create(main, {
    card: async () => structuredClone(row), invite: async () => ({ rosterVersion: 6 }), ...adapter
  });
  const all = element => [element, ...element.children.flatMap(all)];
  return { ...control, find: tag => all(main).find(n => n.tag === tag),
    schedule: (...args) => window.PHABPilotRoster.schedule(main, ...args),
    workspace: (...args) => window.PHABPilotRoster.workspace(main, ...args), text: () => all(main).map(n => n.textContent).join(' '),
    button: label => all(main).find(n => n.tag === 'button' && n.textContent.startsWith(label)),
    advance(ms) { now += ms; tick?.(); } };
}

test('a single protected court and four seats, no refund or release controls', async () => {
  const ui = mount();
  await ui.load(gameId);
  assert.match(ui.text(), /Корт 000003 · Бронь 000034/);
  assert.match(ui.text(), /В очереди 1/);
  assert.match(ui.text(), /Замена после выхода/);
  assert.match(ui.text(), /16:15/);
  assert.match(ui.text(), /добровольно/);
  assert.equal(ui.text().match(/Место [1234]/g).length, 4);
  assert.doesNotMatch(ui.text(), /private-queued-ref/);
  for (const action of ['Отменить','Снять','Вернуть','Оплатить']) assert.equal(ui.button(action), undefined);
  assert.ok(ui.button('Пригласить первого'));
});

test('read-only, cancelled, pending, covered and converted states do not expose commands', async () => {
  for (const patch of [{ offer: null }, { status: 'cancelled' }, { reconcile: true },
    { status: 'topup' }, { status: 'converted' }, { status: 'confirmed' }, { status: 'reconciling' },
    { seats: row.seats.map(s => s.seat === 4 ? { seat: 4, state: 'covered' } : s) }]) {
    const ui = mount({ card: () => ({ ...row, ...patch }) });
    await ui.load(gameId);
    assert.equal(ui.button('Пригласить'), undefined);
    assert.match(ui.text(), /Только просмотр/);
  }
});

test('countdown disables stale actions without submitting when the hold or recruitment expires', async () => {
  let calls = 0;
  const ui = mount({ card: () => ({ ...row, seats: row.seats.map(s =>
    s.seat === 2 ? { seat: 2, state: 'held', expiresAt: when('15:05') } : s) }), invite: () => calls++ });
  await ui.load(gameId);
  assert.match(ui.text(), /5 мин 00 с/);
  ui.advance(300000);
  assert.match(ui.text(), /Срок истёк/);
  assert.equal(ui.button('Пригласить').disabled, true);
  await ui.button('Пригласить').click();
  ui.advance(3300000);
  assert.equal(calls, 0);
});

test('one unknown invitation is retried with exactly the original game, version and key', async () => {
  const calls = [];
  const ui = mount({ card: () => calls.length < 2 ? row : { ...row, offer: null, rosterVersion: 6 },
    async invite(...args) {
      calls.push(args);
      if (calls.length === 1) throw Error('private');
      return { replayed: true, rosterVersion: 6 };
    }
  });
  await ui.load(gameId);
  const old = ui.button('Пригласить');
  await old.click();
  assert.equal(ui.button('Обновить').disabled, true);
  await ui.load('game-000998');
  await old.click();
  assert.equal(calls.length, 1);
  assert.doesNotMatch(ui.text(), /private/);
  await ui.button('Повторить с тем же ключом').click();
  assert.deepEqual(calls[0], calls[1]);
  assert.equal(calls[0][0], gameId);
  assert.deepEqual({ ...calls[0][1] }, offer);
  assert.match(ui.text(), /Состав №6/);
  assert.equal(ui.button('Пригласить'), undefined);
});

test('denial and rejection require a fresh authorized card, stale readback is not actionable', async () => {
  for (const code of ['ROSTER_FORBIDDEN','ROSTER_CONFLICT','IDEMPOTENCY_KEY_REUSED']) {
    const ui = mount({ invite: async () => { throw { code }; } });
    await ui.load(gameId);
    await ui.button('Пригласить').click();
    assert.equal(ui.button('Повторить'), undefined);
    assert.equal(ui.button('Пригласить'), undefined);
    assert.equal(ui.button('Обновить').disabled, false);
  }
  const stale = mount();
  await stale.load(gameId);
  await stale.button('Пригласить').click();
  assert.equal(stale.button('Пригласить'), undefined);
  assert.match(stale.text(), /актуальную версию/);
});

test('loading clears the previous card and late replies after logout never repaint', async () => {
  let resolve;
  const ui = mount({ card: id => id === gameId ? row : new Promise(done => { resolve = done; }) });
  await ui.load(gameId);
  const loading = ui.load('game-000456');
  assert.match(ui.text(), /Получаем состав/);
  assert.doesNotMatch(ui.text(), /000123/);
  ui.destroy();
  resolve({ ...row, gameId: 'game-000456' });
  await loading;
  assert.equal(ui.text(), '');
});

test('empty, mismatched and unavailable snapshots fail without leaking details', async () => {
  for (const card of [() => null, () => ({ ...row, gameId: 'other' }), () => { throw Error('private'); }]) {
    const ui = mount({ card });
    await ui.load(gameId);
    assert.equal(ui.button('Пригласить'), undefined);
    assert.doesNotMatch(ui.text(), /private|000123/);
    assert.ok(ui.button('Обновить'));
  }
});

test('D08 keeps one outstanding invitation across workspace changes and never posts on mount', async () => {
  const calls = [];
  const recovery = {};
  const id = '00000000-0000-4000-8000-000000000033';
  const day = '2030-01-16';
  const host = {
    async card(gameId) {
      return { ...row, gameId, rosterVersion: calls.length > 1 ? 6 : 5, offer: calls.length > 1 ? null : offer };
    },
    async invite(...args) {
      calls.push(args);
      if (calls.length === 1) throw Error();
      return { replayed: true, rosterVersion: 6 };
    }
  };
  const ui = mount();
  const open = date => {
    const view = ui.workspace(host, date, recovery);
    view.load();
    return view;
  };
  const first = open(day);
  ui.find('input').value = 'a private value';
  await ui.find('form').submit({ preventDefault() {} });
  assert.match(ui.text(), /Укажите UUID/);
  ui.find('input').value = id;
  await ui.find('form').submit({ preventDefault() {} });
  assert.match(ui.text(), /Покрыто 3 из 4/);
  await ui.button('Пригласить').click();
  assert.equal(ui.find('input').disabled, true);
  assert.equal(recovery.command.key, calls[0][2]);
  first.destroy();
  const wrongDay = open('2030-01-17');
  assert.match(ui.text(), /16.01.2030/);
  assert.equal(ui.button('Повторить'), undefined);
  wrongDay.destroy();
  const again = open(day);
  assert.equal(calls.length, 1);
  await ui.button('Повторить').click();
  assert.deepEqual(calls[0], calls[1]);
  assert.match(ui.text(), /Состав №6/);
  assert.equal(recovery.command, null);
  assert.equal(ui.find('input').disabled, false);
  assert.equal(ui.button('Пригласить'), undefined);
  again.destroy();
});

test('D08 a newer roster cannot be replaced by an older reply after reopening a tab', async () => {
  const ui = mount();
  const recovery = {};
  let sequence = 5;
  for (const n of [5,4]) {
    const view = ui.workspace({ card: async gameId => ({ ...row, gameId, rosterVersion: sequence-- }),
      invite: async () => { throw Error('unexpected invitation'); } }, '2030-01-16', recovery);
    view.load();
    ui.find('input').value = '00000000-0000-4000-8000-000000000033';
    await ui.find('form').submit({ preventDefault() {} });
    if (n === 5) assert.ok(ui.button('Пригласить'));
    else {
      assert.equal(ui.button('Пригласить'), undefined);
      assert.match(ui.text(), /актуальную версию/);
    }
    view.destroy();
  }
});

const day = '2030-01-16';
const entry = { gameId: '00000000-0000-4000-8000-000000000022',
  courtId: '00000000-0000-4000-8000-000000000003', startsAt: row.startsAt, rosterVersion: 5 };
const page = { day, complete: true, items: [entry] };
const card = { ...row, ...entry };
test('D10 lists a day, opens a roster without a manual ID and drops old controls on back', async () => {
  const ui = mount();
  let selected = 0;
  const view = ui.schedule({ list: async () => page, card: async id => {
    assert.equal(id, entry.gameId);
    selected++;
    return card;
  } }, day, {});
  await view.load();
  assert.equal(ui.find('input'), undefined);
  const old = ui.button('18:00 МСК · Корт');
  assert.ok(old);
  await old.click();
  assert.match(ui.text(), /Покрыто 3 из 4/);
  assert.equal(ui.button('Пригласить'), undefined);
  await ui.button('К расписанию').click();
  assert.doesNotMatch(ui.text(), /Покрыто/);
  await old.click();
  assert.equal(selected, 1);
  view.destroy();
});

test('D10 incomplete, stale or foreign lists do not offer a manual bypass, an empty list is explicit', async () => {
  const ui = mount();
  const recovery = {};
  let data = page;
  const view = ui.schedule({ list: async () => data }, day, recovery);
  await view.load();
  for (const patch of [{ complete: false }, { day: '2030-01-17' }, { items: [entry, entry] },
    { items: [{ ...entry, gameId: 'viva_123' }] }, { items: [{ ...entry, rosterVersion: 4 }] },
    { items: [{ ...entry, startsAt: '2030-01-16T21:00:00Z' }] }]) {
    data = { ...page, ...patch };
    await ui.button('Обновить расписание').click();
    assert.match(ui.text(), /Не удалось проверить расписание/);
    assert.equal(ui.find('input'), undefined);
    assert.equal(ui.button('18:00'), undefined);
  }
  data = { ...page, items: [] };
  await view.load();
  assert.match(ui.text(), /открытых игр нет/);
  view.destroy();
});

test('D10 a late list or card callback cannot paint over the selected day', async () => {
  const ui = mount();
  for (const waitForCard of [false, true]) {
    let finish;
    const pending = new Promise(resolve => { finish = resolve; });
    const first = ui.schedule({ list: async () => waitForCard ? page : pending, card: async () => pending }, day, {});
    let stale = first.load();
    if (waitForCard) {
      await stale;
      stale = ui.button('18:00').click();
    }
    first.destroy();
    const next = ui.schedule({ list: async () => ({ day: '2030-01-17', complete: true, items: [] }) },
      '2030-01-17', {});
    await next.load();
    finish(waitForCard ? card : page);
    await stale;
    assert.match(ui.text(), /открытых игр нет/);
    assert.doesNotMatch(ui.text(), /Корт|Покрыто/);
    next.destroy();
  }
});

test('D10 prevents a stale slot/card mismatch and allows only the same invitation after day change', async () => {
  const ui = mount(), recovery = {}, calls = [];
  let details = { ...card, courtId: entry.gameId };
  const host = { list: async () => page, card: async () => details,
    async invite(...args) {
      calls.push(args);
      if (calls.length === 1) throw Error();
      details = { ...card, rosterVersion: 6, offer: null };
      return { replayed: true, rosterVersion: 6 };
    }
  };
  const first = ui.schedule(host, day, recovery);
  await first.load();
  await ui.button('18:00').click();
  assert.equal(ui.button('Пригласить'), undefined);
  details = card;
  await ui.button('Обновить состав').click();
  await ui.button('Пригласить').click();
  assert.equal(ui.button('К расписанию').disabled, true);
  first.destroy();
  let backTo;
  const other = ui.schedule({ ...host, returnToDay: d => { backTo = d; } }, '2030-01-17', recovery);
  await other.load();
  assert.equal(ui.button('Повторить'), undefined);
  await ui.button('Вернуться к приглашению').click();
  assert.equal(backTo, day);
  other.destroy();
  const back = ui.schedule(host, day, recovery);
  await back.load();
  assert.equal(calls.length, 1);
  await ui.button('Повторить').click();
  assert.deepEqual(calls[0], calls[1]);
  assert.match(ui.text(), /Состав №6/);
  assert.equal(recovery.command, null);
  back.destroy();
});

test('D10 schedule shows trusted labels and confirms the previous invitation by a single card read', async () => {
  const ui = mount();
  const courtName = 'Панорамный корт №3';
  const restored = { ...card, courtName, inviteReceipt: 'confirmed', offer: null };
  let reads = 0;
  let writes = 0;
  const view = ui.schedule({
    list: async () => ({ ...page, items: [{ ...entry, courtName }] }),
    card: async () => { reads++; return restored; },
    invite: async () => { writes++; }
  }, day, {});
  await view.load();
  const select = ui.button('18:00 МСК · Панорамный корт №3');
  assert.ok(select);
  await select.click();
  assert.match(ui.text(), /Панорамный корт №3 · Бронь/);
  assert.match(ui.text(), /Приглашение подтверждено по журналу ЛК2/);
  assert.doesNotMatch(ui.text(), /Корт 000003/);
  assert.equal(reads, 1);
  assert.equal(writes, 0);
});

test('D10 journal uncertainty suppresses invitations, changed names and malformed results fail closed', async () => {
  const courtName = 'Корт №3';
  const named = { ...entry, courtName };
  for (const patch of [{ inviteReceipt: 'unresolved' }, { courtName: 'Корт №2' }, { inviteReceipt: 'bad' }]) {
    const ui = mount();
    const view = ui.schedule({
      list: async () => ({ ...page, items: [named] }),
      card: async () => ({ ...card, courtName, ...patch }),
      invite: async () => assert.fail('must not dispatch')
    }, day, {});
    await view.load();
    await ui.button('18:00 МСК').click();
    assert.equal(ui.button('Пригласить'), undefined);
    assert.match(ui.text(), patch.inviteReceipt === 'unresolved' ? /Результат приглашения неизвестен/ : /Не удалось проверить/);
  }
  for (const name of ['', ' \n ', 'x'.repeat(65), '<img src=x>']) {
    const ui = mount();
    await ui.schedule({ list: async () => ({ ...page, items: [{ ...named, courtName: name }] }) }, day, {}).load();
    assert.equal(ui.button('18:00 МСК'), undefined);
    assert.match(ui.text(), /Не удалось проверить расписание/);
  }
});

const topUpSeats = paid => [1, 2, 3, 4].map(seat => ({ seat, state: seat <= paid ? 'paid' : 'covered' }));

test('technical coverage without a live incident is unconfirmed until the game is confirmed or converted', async () => {
  for (const paid of [2, 1]) {
    const card = { ...row, offer: null, seats: topUpSeats(paid), status: 'reconciling', reconcile: true };
    const ui = mount({ card: () => card });
    await ui.load(gameId);
    assert.equal(ui.text().match(/Оплата не подтверждена/g).length, 4 - paid);
    assert.match(ui.text(), new RegExp('Покрыто ' + paid + ' из 4 · На сверке 0 · Без подтверждения ' + (4 - paid)));
    assert.doesNotMatch(ui.text(), /Покрыто доплатой|Покрыто 4 из 4|Удержано до сверки|₽/);
    card.status = paid === 1 ? 'converted' : 'confirmed';
    card.reconcile = false;
    await ui.load(gameId);
    assert.match(ui.text(), /Покрыто 4 из 4 · На сверке 0/);
    assert.match(ui.text(), new RegExp('Покрыто доплатой ' + (4 - paid)));
    assert.doesNotMatch(ui.text(), /Удержано до сверки/);
  }
});

test('reviewing a late top-up and checking an uncertain amount are read-only and distinct', async () => {
  for (const paid of [2, 1]) for (const reason of ['LATE_CAPTURE', 'UNKNOWN_ATTEMPT']) {
    const ui = mount({ card: () => ({ ...row, status: 'reconciling', reconcile: true, offer: null,
      seats: topUpSeats(paid), topUpReview: { reason, amountMinor: 5001 } }) });
    await ui.load(gameId);
    assert.match(ui.text(), /50,01\s₽/);
    assert.equal(ui.text().match(/Удержано до сверки/g).length, 4 - paid);
    assert.match(ui.text(), new RegExp('Покрыто ' + paid + ' из 4 · На сверке ' + (4 - paid)));
    assert.doesNotMatch(ui.text(), /Покрыто доплатой|Покрыто 4 из 4|На сверке 0/);
    assert.match(ui.text(), /Не запрашивайте оплату повторно/);
    assert.match(ui.text(), /возврат доли/);
    assert.match(ui.text(), /Только просмотр/);
    assert.doesNotMatch(ui.text(), /добровольно доплатить/);
    if (reason === 'LATE_CAPTURE') {
      assert.match(ui.text(), /Доплата поступила, но места не подтверждены/);
      assert.doesNotMatch(ui.text(), /Сумма заказа/);
    } else {
      assert.match(ui.text(), /Сумма заказа/);
      assert.match(ui.text(), /Списание не подтверждено/);
      assert.doesNotMatch(ui.text(), /Доплата поступила/);
    }
    for (const action of ['Пригласить', 'Вернуть', 'Оплатить']) assert.equal(ui.button(action), undefined);
  }
});

test('review details clear after a new observation, and invalid amounts or a conflicting card fail closed', async () => {
  const review = { reason: 'LATE_CAPTURE', amountMinor: 5000 };
  const card = { ...row, seats: topUpSeats(2), offer: null, status: 'reconciling', reconcile: true, topUpReview: review };
  let current = card;
  const ui = mount({ card: () => current });
  await ui.load(gameId);
  assert.match(ui.text(), /50,00\s₽/);
  current = { ...card, topUpReview: undefined };
  await ui.load(gameId);
  assert.doesNotMatch(ui.text(), /₽|Доплата поступила/);
  assert.match(ui.text(), /Сначала нужна сверка/);
  for (const invalid of [{ status: 'recruiting' }, { seats: row.seats }, { offer }, { reconcile: false }, { topUpReview: null },
    ...[{ amountMinor: 0 }, { amountMinor: 501.9 }, { amountMinor: 10000001 }, { reason: 'private' },
        { orderId: 'private' }].map(patch => ({ topUpReview: { ...review, ...patch } }))]) {
    current = { ...card, ...invalid };
    await ui.load(gameId);
    assert.match(ui.text(), /Не удалось/);
    assert.doesNotMatch(ui.text(), /₽|private/);
    assert.equal(ui.button('Пригласить'), undefined);
  }
});

test('closing a top-up review never converts technical seat holds to funded seats on cancellation', async () => {
  for (const paid of [1, 2]) {
    const card = { ...row, status: 'reconciling', reconcile: true, offer: null, seats: topUpSeats(paid),
      topUpReview: { reason: 'LATE_CAPTURE', amountMinor: (4 - paid) * 200000 } };
    const ui = mount({ card: () => card });
    await ui.load(gameId);
    assert.match(ui.text(), /Доплата поступила/);
    delete card.topUpReview;
    for (const status of ['reconciling', 'cancelled']) {
      card.status = status;
      card.reconcile = status === 'reconciling';
      await ui.load(gameId);
      if (status === 'reconciling') {
        assert.match(ui.text(), new RegExp('Покрыто ' + paid + ' из 4 · На сверке 0 · Без подтверждения ' + (4 - paid)));
      }
      assert.doesNotMatch(ui.text(), /₽|Мест на сверке доплаты|Удержано до сверки|Покрыто доплатой|Доплата поступила/);
      if (status === 'cancelled') {
        assert.match(ui.text(), /Игра отменена/);
        assert.doesNotMatch(ui.text(), /Оплатили|Покрыто|Оплачено|добровольно доплатить|Пока идёт сверка/);
      }
    }
  }
});

test('cancellation never presents seat bookkeeping as a current payment, refund or invitation', async () => {
  for (const original of ['pending', 'available', 'paid', 'invited']) {
    const card = { ...row, status: 'cancelled', offer: null, queueLength: 0,
      seats: topUpSeats(2).map(s => s.seat <= 2 ? { ...s, state: original,
        ...(original === 'invited' ? { expiresAt: when('15:55') } : {}) } : s) };
    const ui = mount({ card: () => card });
    await ui.load(gameId);
    assert.match(ui.text(), /Игра отменена/);
    assert.match(ui.text(), /Статус возврата уточните у финансовой смены/);
    assert.match(ui.text(), /Только просмотр/);
    assert.doesNotMatch(ui.text(), /Оплатили|Покрыто|Оплачено|Возврат подтверждён|Деньги возвращены|Доли по составу|До 15:55|очереди|доплатить|₽/);
    assert.equal(ui.button('Пригласить'), undefined);
    assert.equal(ui.find('article'), undefined);
  }
});

test('a late reply cannot restore an old top-up after cancellation or a shift change', async () => {
  const review = { ...row, status: 'reconciling', offer: null, reconcile: true, seats: topUpSeats(1),
    topUpReview: { reason: 'LATE_CAPTURE', amountMinor: 600000 } };
  const closed = { ...row, status: 'cancelled', offer: null, seats: topUpSeats(1), rosterVersion: 6 };
  let snapshot = review;
  const ui = mount({ card: () => snapshot });
  await ui.load(gameId);
  assert.match(ui.text(), /₽/);
  snapshot = closed;
  await ui.load(gameId);
  assert.match(ui.text(), /Игра отменена/);
  assert.doesNotMatch(ui.text(), /₽|Оплатили|Покрыто/);
  snapshot = review;
  await ui.load(gameId);
  assert.match(ui.text(), /Не удалось проверить/);
  assert.doesNotMatch(ui.text(), /₽|Доплата поступила/);
  let deliver;
  snapshot = new Promise(done => { deliver = done; });
  const result = ui.load(gameId);
  ui.destroy();
  deliver({ ...review, rosterVersion: 7 });
  await result;
  assert.equal(ui.text(), '');
});

test('refresh keeps its keyboard target, blocks double submission and announces cancellation', async () => {
  let calls = 0, release;
  const ui = mount({ card: () => ++calls === 1 ? row : new Promise(done => { release = done; }) });
  await ui.load(gameId);
  const refresh = ui.button('Обновить');
  const status = ui.find('div');
  assert.equal(status.role, 'status');
  refresh.focus();
  const reading = refresh.click();
  assert.equal(refresh.disabled, false);
  assert.equal(refresh['aria-disabled'], 'true');
  await refresh.click();
  assert.equal(calls, 2);
  release({ ...row, status: 'cancelled', offer: null, rosterVersion: 6 });
  await reading;
  assert.equal(refresh['aria-disabled'], 'false');
  assert.match(status.textContent, /Игра отменена · Состав №6/);
  assert.equal(ui.text().match(/Игра отменена/g).length, 1);
});
