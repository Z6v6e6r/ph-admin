import { test } from 'node:test';
import assert from 'node:assert/strict';
import { replayCustomerEvents } from '../scripts/lib/customer-event-replay.mjs';

const id = n => '00000000-0000-4000-8000-' + String(n).padStart(12, '0');
const time = n => new Date(Date.UTC(2026, 11, 20, 10, 0, n)).toISOString();
const scope = { tenantId: id(1), stationId: 'Lyubertsy', customerId: id(2), role: 'REQUESTER' };
const operation = {
  tenantId: scope.tenantId, stationId: scope.stationId, customerId: scope.customerId,
  actorId: id(3), operationId: id(4)
};
const fact = (n, changes = {}) => ({
  ...operation, schemaVersion: 1, source: 'CUP', channel: 'LK2_WEB', appVersion: '1.2.0',
  eventId: id(100 + n), sourceEventId: id(200 + n), requestId: id(300 + n),
  subjects: [{ customerId: scope.customerId, role: 'REQUESTER' }],
  objectId: id(5), objectType: 'QUOTE', objectVersion: 1, eventType: 'ATTEMPT', code: 'STARTED',
  occurredAt: time(n), receivedAt: time(n + 1), ...changes
});
const decision = fact(3, { requestId: id(302), eventType: 'DECISION', code: 'ACTIVE_SERVICES_LIMIT_REACHED' });
const authenticated = { ...operation, sessionId: id(6), requestId: decision.requestId };
const grant = {
  ...authenticated, receiptId: id(7), shownEventId: id(9), decisionEventId: decision.eventId,
  locale: 'ru-RU', issuedAt: time(4), expiresAt: time(20)
};
const receipt = {
  signal: { receiptId: grant.receiptId, templateCode: decision.code, locale: grant.locale },
  authenticated, receivedAt: time(5)
};
const input = (facts, receipts = [], grants = []) => ({ facts, receipts, grants });
const replay = (facts, view = scope) => replayCustomerEvents(input(facts), view);

test('T04: два запроса, один результат, нет подтверждённого показа при потере ответа', () => {
  const events = [fact(1), fact(2), decision];
  const result = replayCustomerEvents(input(events, [], [grant]), scope);
  assert.deepEqual(result.operations, [{
    operationId: operation.operationId, attempts: 2, result: decision.code,
    shown: 0, unresolved: false, technicalIncident: false
  }]);
  assert.equal(result.timeline.length, 3);
  assert.deepEqual(replay([{ ...decision, receivedAt: time(30) }, ...events.reverse()]), result);
});

test('показ подтверждает только разрешённый шаблон указанной операции, без выдачи сессии', () => {
  const result = replayCustomerEvents(input([decision], [receipt, receipt], [grant]), scope);
  assert.equal(result.operations[0].shown, 1);
  assert.equal(result.timeline[0].eventType, 'SHOWN');
  assert.equal(result.timeline[0].locale, 'ru-RU');
  for (const hidden of [grant.receiptId, authenticated.sessionId, operation.actorId, scope.customerId]) {
    assert(!JSON.stringify(result).includes(hidden));
  }
});

test('смена сессии, аккаунта, станции или операции исключает привязку отложенного показа', () => {
  const run = (r, g = grant) => replayCustomerEvents(input([decision], [r], [g]), scope);
  for (const key of Object.keys(authenticated)) {
    const changed = { ...authenticated, [key]: key === 'stationId' ? 'Other' : id(80) };
    assert.throws(() => run({ ...receipt, authenticated: changed }), /UNBOUND_DISPLAY/);
    if (key !== 'sessionId') {
      assert.throws(() => run({ ...receipt, authenticated: changed }, { ...grant, ...changed }), /UNBOUND_DISPLAY/);
    }
  }
  assert.throws(() => run(receipt, { ...grant, decisionEventId: id(77) }), /UNBOUND_DISPLAY/);
  assert.throws(() => run({ ...receipt, receivedAt: grant.expiresAt }), /EXPIRED_DISPLAY/);
  assert.throws(() => run({ ...receipt, receivedAt: time(3) }), /EXPIRED_DISPLAY/);
  for (const patch of [{ locale: 'en-US' }, { templateCode: 'DISCOUNT_APPLIED' }, { receiptId: id(66) },
    { actorId: operation.actorId }, { text: 'forbidden' }]) {
    assert.throws(() => run({ ...receipt, signal: { ...receipt.signal, ...patch } }));
  }
});

test('повтор, изменение ключа и несовместимый результат не подменяют сохранённое решение', () => {
  assert.throws(() => replay([decision, { ...decision, eventId: id(88) }]), /EVENT_CONFLICT/);
  assert.throws(() => replay([decision, { ...decision, sourceEventId: id(88) }]), /EVENT_CONFLICT/);
  assert.throws(() => replay([decision, fact(4, { actorId: id(88) })]), /OPERATION_CONFLICT/);
  assert.throws(() => replay([decision, fact(4, { eventType: 'DECISION', code: 'DISCOUNT_APPLIED' })]),
    /DECISION_CONFLICT/);
});

test('время получения и порядок доставки не откатывают версию, одинаковое время сортируется по ID', () => {
  const current = fact(4, { eventType: 'DECISION', objectVersion: 2, code: 'DISCOUNT_APPLIED' });
  const late = { ...decision, occurredAt: current.occurredAt, receivedAt: time(50) };
  const expected = replay([late, current]);
  assert.deepEqual(replay([current, late]), expected);
  assert.deepEqual(expected.timeline.map(row => row.eventId), [current.eventId, late.eventId]);
  assert.equal(expected.operations[0].result, current.code);
});

test('три повторных сбоя учитываются одним инцидентом, неизвестный исход требует сверки', () => {
  const failed = [1, 2, 3, 4].map(n => fact(n, { eventType: 'FAILURE', code: 'TECHNICAL' }));
  const pending = replay(failed);
  assert.equal(pending.operations.filter(o => o.technicalIncident).length, 1);
  assert.equal(pending.operations[0].unresolved, true);
  const completed = replay([...failed, fact(6, { eventType: 'DECISION', code: 'DISCOUNT_APPLIED' })]);
  assert.equal(completed.operations[0].unresolved, false);
  assert.equal(completed.operations[0].technicalIncident, true);
  const unknown = replay([fact(4, { eventType: 'FAILURE', code: 'OUTCOME_UNKNOWN' })]);
  assert.equal(unknown.operations[0].result, null);
  assert.equal(unknown.operations[0].technicalIncident, false);
});

test('плательщик и игрок видят только свои факты, идентификаторы чужих попыток скрыты', () => {
  const payer = { ...scope, customerId: id(60), role: 'PAYER' };
  const player = { ...scope, customerId: id(61), role: 'PLAYER' };
  const subjects = [scope, player, payer].map(({ customerId, role }) => ({ customerId, role }));
  const events = [
    fact(1, { subjects, objectType: 'PAYMENT' }),
    fact(2, { subjects, objectType: 'PAYMENT', eventType: 'DECISION', code: 'PAID' }),
    fact(3, { subjects, operationId: id(90), objectType: 'BOOKING', objectId: id(91),
      eventType: 'DECISION', code: 'BOOKED' })
  ];
  for (const [view, expected] of [[payer, 'PAID'], [player, 'BOOKED']]) {
    const result = replay(events, view);
    assert.deepEqual(result.timeline.map(e => e.code), [expected]);
    assert(!('operations' in result));
    assert(!('requestId' in result.timeline[0]));
  }
  for (const patch of [{ role: 'PLAYER' }, { tenantId: id(77) }, { stationId: 'Other' }, { customerId: id(99) }]) {
    assert.equal(replay(events, { ...payer, ...patch }).timeline.length, 0);
  }
});

test('закрытый набор полей, типов и кодов, исключение не отражает входные значения', () => {
  for (const patch of [{ schemaVersion: 2 }, { source: 'client' }, { eventType: 'SHOWN' }, { code: 'PAID' },
    { objectType: '__proto__' }, { objectVersion: 0 }, { appVersion: 'url?private' },
    { receivedAt: '2026-02-31T12:00:00.000Z' }, { occurredAt: time(22) }, { stationId: 5 },
    { subjects: [{ customerId: scope.customerId, role: 'REQUESTER', name: 'private' }] },
    { clientPayload: 'private' }, { role: 'PAYER' }, { secret: 'private' }]) {
    assert.throws(() => replay([fact(1, patch)]), { message: 'INVALID_CUSTOMER_EVENT' });
  }
  for (const key of Object.keys(decision).filter(k => k.endsWith('Id'))) {
    assert.throws(() => replay([fact(1, { [key]: '' })]), /INVALID_CUSTOMER_EVENT/);
  }
});

test('поздняя доставка помечена, повторная выдача с тем же ID не увеличивает охват', () => {
  const events = [decision, fact(1, { receivedAt: time(10) })];
  const result = replay(events);
  assert.deepEqual(result.timeline.map(e => e.late), [false, true]);
  assert.throws(() => replayCustomerEvents(input(events, [], [grant, grant]), scope), /GRANT_CONFLICT/);
  assert.throws(() => replayCustomerEvents(input(events, [], [{ ...grant, receiptId: decision.eventId }]), scope),
    /GRANT_CONFLICT/);
  const spoofed = Object.assign([...decision.subjects], { privateField: 'private' });
  assert.throws(() => replay([{ ...decision, subjects: spoofed }]), /INVALID_CUSTOMER_EVENT/);
});

test('отказы клиента, тарифа и банка не считаются техническими инцидентами', () => {
  for (const [objectType, code] of [['PAYMENT', 'BANK_DECLINED'], ['BOOKING', 'INVALID_INPUT'],
    ['BOOKING', 'SLOT_TAKEN'], ['QUOTE', 'ACTIVE_SERVICES_LIMIT_REACHED']]) {
    const [summary] = replay([{ ...decision, objectType, code }]).operations;
    assert.equal(summary.technicalIncident, false);
    assert.equal(summary.unresolved, false);
    assert.equal(summary.result, code);
  }
});
