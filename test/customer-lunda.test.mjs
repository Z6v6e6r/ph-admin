import test from 'node:test';
import assert from 'node:assert/strict';
import { lundaFixture, sampleSlot, sampleOrder } from '../scripts/lib/customer-lunda.mjs';

const request = (f, id = 'LOCAL-1', slot = sampleSlot(), visit = false) => f.request({ id, slot, visit });
const observe = (f, body) => f.receive(f.seal('LUNDA', body));
const sync = (f, items, from = 0, to = 1, complete = true) =>
  f.sync(f.seal('LUNDA_SYNC', { items, from, to, complete }));
const refusal = (f, key, definitive = true) => f.refuse(f.seal('LUNDA_REFUSAL', { key, definitive }));
const active = (intent, fields = {}) => ({ kind: 'BLOCK', owner: 'PADLHUB', id: 'BLOCK-1',
  key: intent.command, slot: intent.desired, version: 1, status: 'ACTIVE', ...fields });
const capture = { id: 'P-1', booking: 'LOCAL-1', type: 'CAPTURE', original: null, minor: 380000,
  at: '2027-01-03T09:00:00.000Z', currency: 'RUB' };
const payment = (f, fact = capture) => f.payment(f.seal('PADLHUB', fact));
const later = { ...sampleSlot(), start: sampleSlot().end, end: '2027-01-03T13:00:00.000Z' };
const shifted = { ...sampleSlot(), start: '2027-01-03T11:30:00.000Z', end: later.end };
const row = (f, id = 'LOCAL-1') => f.snapshot().bookings.get(id);

test('CL-06.1. Подлинность на границе модели, известный клуб и корт, корректный UTC и ID', () => {
  const f = lundaFixture();
  const order = sampleOrder();
  for (const envelope of [{ ...order, verified: true }, f.seal('VIVA', order),
    lundaFixture().seal('LUNDA', order), structuredClone(f.seal('LUNDA', order))]) {
    assert.throws(() => f.receive(envelope), /UNTRUSTED_SOURCE/);
  }
  for (const bad of [{ id: '' }, { owner: 'PADLHUB' }, { key: 'CREATE-1' }, { version: 0 },
    { slot: { ...order.slot, club: 'CLUB-T' } }, { slot: sampleSlot('C9') },
    { slot: { ...order.slot, start: order.slot.end } }, { slot: { ...order.slot, start: '11:00' } }]) {
    assert.throws(() => observe(f, { ...order, ...bad }));
  }
  assert.equal(f.snapshot().orders.size, 0);
});

test('T02. Повтор, перенос и старая копия дают один заказ и одного гостя без обратного блока', () => {
  const f = lundaFixture(), original = sampleOrder();
  const moved = { ...original, version: 2, slot: { ...later, court: 'C2' } };
  assert.equal(observe(f, original), 'CREATED');
  assert.equal(observe(f, original), 'DUPLICATE');
  assert.equal(observe(f, moved), 'UPDATED');
  assert.equal(observe(f, original), 'STALE');
  assert.throws(() => observe(f, { ...original, version: 2 }), /CONFLICTING_VERSION/);
  const s = f.snapshot();
  assert.equal(s.orders.size, 1);
  assert.equal(s.orders.get(original.id).slot.start, later.start);
  assert.equal(s.guests.size, 1);
  assert.equal(s.bookings.size + s.commands.length + s.payments.size + s.visits.size, 0);
});

test('Сверка восполняет пропуски. Курсор продвигается вместе со страницей. Старое событие не отменяет отмену', () => {
  const f = lundaFixture(), original = sampleOrder();
  const cancelled = { ...original, status: 'CANCELLED', version: 3 };
  assert.throws(() => sync(f, [original, { ...original, id: '' }]));
  assert.equal(f.snapshot().cursor, 0);
  assert.equal(f.snapshot().orders.size, 0);
  assert.deepEqual(sync(f, [original], 0, 1, false), ['CREATED']);
  assert.deepEqual(sync(f, [cancelled], 1, 2), ['UPDATED']);
  assert.equal(observe(f, { ...original, version: 2 }), 'STALE');
  sync(f, [], 2, 3);
  assert.equal(f.snapshot().orders.get(original.id).status, 'CANCELLED');
  assert.throws(() => sync(f, [], 4, 5), /CURSOR_GAP/);
  assert.equal(f.snapshot().cursor, 3);
  assert.equal(f.snapshot().complete, false);
});

test('CL-06.2. Устойчивый гость сети, временные роли и один видимый заказ после проверки. Телефон не участвует', () => {
  const f = lundaFixture(), first = sampleOrder();
  const person = { role: 'PAYER', stableId: 'PERSON-9', phone: 'SAME' };
  const roles = [{ role: 'PAYER', stableId: null, phone: 'SAME' }, { role: 'PLAYER', stableId: null, phone: 'SAME' }];
  observe(f, { ...first, people: [person] });
  observe(f, { ...first, id: 'EXT-2', slot: { ...first.slot, club: 'CLUB-T', court: 'C3' }, people: [person] });
  observe(f, { ...first, id: 'EXT-3', people: roles, slot: { ...later, court: 'C2' } });
  assert.equal(f.snapshot().guests.size, 3);
  assert.deepEqual(f.history('PERSON/PERSON-9'), ['EXT-1', 'EXT-2']);
  const link = (guest, verified, customer = 'PH-1') => f.link(f.seal('IDENTITY', { guest, verified, customer }));
  assert.throws(() => link('TEMP/EXT-3/PAYER', false), /PROOF_REQUIRED/);
  for (const guest of ['TEMP/EXT-3/PAYER', 'TEMP/EXT-3/PLAYER']) {
    link(guest, true);
    link(guest, true);
    assert.deepEqual(f.history(guest), []);
  }
  assert.throws(() => link('TEMP/EXT-3/PLAYER', true, 'PH-2'), /IDENTITY_CONFLICT/);
  assert.deepEqual(f.history('PH-1'), ['EXT-3']);
  assert.ok([...f.snapshot().guests.values()].every(g => !g.login && !('phone' in g)));
});

test('CL-06.3. Общий пул требует и атомарности, и решения, и полной сверки', () => {
  for (const settings of [{}, { approveShared: true }, { atomicBlock: true }]) {
    const f = lundaFixture(settings);
    assert.throws(() => request(f, 'LOCAL', sampleSlot('C2')), /POOL_SEPARATED/);
  }
  const f = lundaFixture({ atomicBlock: true, approveShared: true });
  assert.throws(() => request(f), /SYNC_REQUIRED/);
  sync(f, [sampleOrder()], 0, 1, false);
  assert.throws(() => request(f), /SYNC_REQUIRED/);
  sync(f, [], 1, 2);
  assert.throws(() => request(f, 'LOCAL', sampleSlot('C2')), /OVERLAP/);
  request(f);
  f.syncGap();
  assert.throws(() => request(f, 'OTHER', later), /SYNC_REQUIRED/);
});

test('Один атомарный переход на заявку, резерв и блок. При конкуренции выигрывает только один интервал', async () => {
  for (const order of [[sampleSlot(), shifted], [shifted, sampleSlot()]]) {
    const f = lundaFixture({ networkReserve: true });
    f.failNextCommit();
    assert.throws(() => request(f, 'LOCAL-1', order[0], true), /COMMIT_FAILED/);
    const before = f.snapshot();
    assert.equal(before.bookings.size + before.commands.length + before.visits.size, 0);
    const result = await Promise.allSettled(order.map(async (slot, i) => request(f, 'LOCAL-' + (i + 1), slot)));
    assert.equal(result.filter(r => r.status === 'fulfilled').length, 1);
    assert.equal(f.snapshot().commands.length, 1);
    assert.equal(f.snapshot().payments.size, 0);
    assert.throws(() => request(f, 'LOCAL-1', order[1]), /KEY_CONFLICT/);
  }
  const f = lundaFixture();
  request(f);
  request(f, 'NEIGHBOUR', later);
  assert.equal(f.snapshot().bookings.size, 2);
});

test('T07. Потеря ответа не открывает продажу. Поиск по ключу находит ровно один собственный блок', () => {
  const f = lundaFixture(), pending = request(f), block = active(pending);
  f.timeout(pending.id, pending.command);
  assert.equal(request(f).status, 'UNKNOWN');
  assert.throws(() => refusal(f, pending.command, false), /RECONCILE_FIRST/);
  assert.throws(() => request(f, 'SECOND', shifted), /OVERLAP/);
  assert.throws(() => observe(f, { ...block, slot: later }), /MISMATCH/);
  assert.throws(() => observe(f, { ...block, key: 'FORGED' }), /UNVERIFIED_BLOCK/);
  assert.deepEqual(sync(f, [block]), ['READY']);
  assert.equal(observe(f, block), 'DUPLICATE');
  assert.equal(row(f).block, block.id);
  const s = f.snapshot();
  assert.equal(s.blocks.size, 1);
  assert.equal(s.commands.length, 1);
  assert.equal(s.orders.size + s.guests.size, 0);
  assert.equal(payment(f), 'CONFIRMED');
});

test('Отклонение, перенос с двойной защитой, адресная отмена и запрет снятия чужого блока', () => {
  const f = lundaFixture({ atomicMove: true });
  const denied = request(f, 'DENIED');
  assert.equal(refusal(f, denied.command), 'CLOSED');
  const booking = request(f);
  observe(f, active(booking));
  const foreign = { ...active(booking), id: 'FOREIGN-1', owner: 'FOREIGN', slot: sampleSlot('C2') };
  observe(f, foreign);
  assert.throws(() => f.cancel(booking.id, foreign.id), /FOREIGN_BLOCK/);
  assert.throws(() => observe(f, { ...active(booking), id: foreign.id, version: 2 }), /FOREIGN_BLOCK/);
  const move = f.move(booking.id, later);
  assert.throws(() => request(f, 'OTHER'), /OVERLAP/);
  assert.throws(() => request(f, 'OTHER', later), /OVERLAP/);
  assert.equal(refusal(f, move.command), 'READY');
  assert.equal(row(f).slot.start, sampleSlot().start);
  const accepted = f.move(booking.id, later);
  observe(f, active(accepted, { version: 2 }));
  assert.equal(row(f).slot.start, later.start);
  request(f, 'OTHER');
  const cancel = f.cancel(booking.id, 'BLOCK-1');
  f.timeout(booking.id, cancel.command);
  assert.throws(() => request(f, 'NEW', later), /OVERLAP/);
  observe(f, active(cancel, { status: 'CANCELLED', version: 3 }));
  assert.equal(observe(f, active(accepted, { version: 2 })), 'STALE');
  assert.equal(row(f).status, 'CLOSED');
  request(f, 'NEW', later);
  assert.equal(f.snapshot().blocks.get(foreign.id).status, 'ACTIVE');
});

test('Срок сам по себе не освобождает корт. Поздняя оплата остаётся в сверке без выдачи услуги', () => {
  const f = lundaFixture(), pending = request(f);
  observe(f, active(pending));
  assert.throws(() => f.move(pending.id, later), /MOVE_UNPROVEN/);
  f.advance(pending.deadline);
  assert.equal(row(f).status, 'VERIFY_EXPIRY');
  assert.throws(() => request(f, 'NEW'), /OVERLAP/);
  observe(f, active(pending, { status: 'EXPIRED', version: 2 }));
  request(f, 'NEW');
  assert.equal(payment(f, { ...capture, at: pending.deadline }), 'REVIEW');
  assert.equal(row(f).status, 'CLOSED');
  assert.equal(row(f, 'NEW').status, 'PENDING');
  assert.ok(f.snapshot().reviews.has(pending.id));
  assert.equal(f.snapshot().commands.length, 2);
});

test('CL-06.4. Последний визит доступен одной заявке. Неопределённый ответ удерживает резерв', () => {
  const noReserve = lundaFixture();
  assert.throws(() => request(noReserve, 'A', sampleSlot(), true), /RESERVE_UNPROVEN/);
  assert.equal(noReserve.snapshot().bookings.size, 0);
  const f = lundaFixture({ networkReserve: true });
  const a = request(f, 'A', sampleSlot(), true);
  f.timeout(a.id, a.command);
  assert.throws(() => request(f, 'B', later, true), /LAST_VISIT_BUSY/);
  assert.throws(() => f.useVisit(a.id), /NOT_READY/);
  refusal(f, a.command);
  const b = request(f, 'B', later, true);
  observe(f, active(b));
  f.useVisit(b.id);
  assert.throws(() => f.useVisit(b.id), /NOT_READY/);
  assert.throws(() => request(f, 'A2', sampleSlot(), true), /LAST_VISIT_BUSY/);
  assert.equal(f.snapshot().visits.get(b.id), 'CONSUMED');
  assert.equal(f.snapshot().payments.size, 0);
});

test('Общий резерв последнего визита защищает от одновременного использования на двух станциях', async () => {
  const f = lundaFixture({ networkReserve: true, atomicBlock: true, approveShared: true });
  sync(f, []);
  const second = { ...sampleSlot(), club: 'CLUB-T', court: 'C3' };
  const attempts = await Promise.allSettled([sampleSlot(), second].map(async (s, i) =>
    request(f, 'BOOK-' + i, s, true)));
  assert.equal(attempts[0].status, 'fulfilled');
  assert.match(attempts[1].reason.message, /LAST_VISIT_BUSY/);
  assert.equal(f.snapshot().visits.size, 1);
  assert.equal(f.snapshot().commands.length, 1);
});

test('В Люберцах Viva ограничена входом, действующими абонементами и отдельным техническим блоком', () => {
  for (const vivaTimeBlock of [true, false]) {
    const f = lundaFixture({ vivaTimeBlock });
    assert.equal(f.vivaAllowed('AUTHENTICATE'), true);
    assert.equal(f.vivaAllowed('ACTIVE_SUBSCRIPTIONS'), true);
    assert.equal(f.vivaAllowed('BLOCK_TIME'), vivaTimeBlock);
    for (const command of ['CREATE_BOOKING', 'CREATE_SESSION', 'ENROLL', 'CHARGE', 'REISSUE']) {
      assert.equal(f.vivaAllowed(command), false);
    }
    observe(f, sampleOrder());
    assert.deepEqual(f.snapshot().commands, []);
  }
});

test('CL-06.5. Раздельные деньги, частичный возврат Лунды, исправление и доля заказов без суммы', () => {
  const f = lundaFixture();
  const booking = request(f);
  observe(f, active(booking));
  payment(f);
  assert.equal(payment(f), 'DUPLICATE');
  assert.throws(() => payment(f, { ...capture, id: 'P-2' }), /SECOND_CAPTURE/);
  const first = { ...sampleOrder(), id: booking.id };
  observe(f, first);
  const returned = { ...first, version: 2,
    money: { ...first.money, refunded: 20000, status: 'PARTIAL_REFUND' } };
  observe(f, returned);
  observe(f, returned);
  observe(f, { ...first, id: 'MISSING', slot: { ...later, court: 'C2' },
    money: { ...first.money, paid: null, status: 'UNKNOWN' } });
  assert.deepEqual(f.totals().LUNDA,
    { orders: 2, missing: 1, missingShare: 0.5, currency: 'RUB', knownNet: 300000, net: null });
  assert.equal(f.totals().PADLHUB.net, 380000);
  assert.throws(() => f.payment(f.seal('LUNDA', capture)), /UNTRUSTED_SOURCE/);
  assert.throws(() => observe(f, { ...returned, version: 3, money: { ...returned.money, refunded: 400000 } }), /EXCESS_REFUND/);
  assert.throws(() => observe(f, { ...first, money: { ...first.money, currency: 'USD' } }), /INVALID_FACT/);
  payment(f, { ...capture, type: 'REFUND', id: 'R-1', original: 'P-1', minor: 80000 });
  assert.equal(f.totals().PADLHUB.net, 300000);
  assert.equal(f.totals().LUNDA.knownNet, 300000);
  assert.equal(f.snapshot().commands.length, 1);
  assert.equal(f.snapshot().orders.get(booking.id).money.source, 'LUNDA_SNAPSHOT');
});

test('Расхождение каналов останавливает подтверждение и требует сверки', () => {
  const f = lundaFixture();
  const booking = request(f);
  observe(f, active(booking));
  observe(f, { ...sampleOrder(), slot: sampleSlot() });
  assert.equal(payment(f), 'REVIEW');
  assert.notEqual(row(f).status, 'CONFIRMED');
  assert.equal(f.snapshot().orders.size, 1);
  assert.equal(f.snapshot().commands.length, 1);
});
