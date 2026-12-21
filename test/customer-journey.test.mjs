import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  exampleJourney, groupState, levelDecision, quoteHistory, reconcileOrders
} from '../scripts/lib/customer-journey.mjs';

test('T05. Q-17 остаётся 2/2 при четырёх свободных визитах, Q-18 получает льготу', () => {
  const { contract, observations } = exampleJourney();
  const [before] = quoteHistory(contract, observations.slice(0, 3));
  const [first, second] = quoteHistory(contract, observations);
  assert.deepEqual(first, before);
  assert.deepEqual(first.future, ['B-401', 'B-405']);
  assert.deepEqual([first.id, first.free, first.used, first.limit, first.priceMinor, first.code],
    ['Q-17', 4, 2, 2, 380000, 'ACTIVE_SERVICES_LIMIT_REACHED']);
  assert.deepEqual(second.future, ['B-401']);
  assert.deepEqual([second.id, second.free, second.used, second.limit, second.priceMinor, second.code],
    ['Q-18', 5, 1, 2, 0, 'DISCOUNT_APPLIED']);
  observations[0].id = 'B-999';
  contract.version++;
  assert.equal(first.version, 3);
  assert.equal(first.reserves[0], 'B-401');
  assert.throws(() => first.future.pop(), TypeError);
});

test('Ожидание отмены сохраняет оба лимита. Резерв списывается из баланса ровно один раз', () => {
  const { contract, observations } = exampleJourney();
  observations[3].kind = 'CANCEL_PENDING';
  Object.assign(observations[4], { balanceMode: 'BEFORE_RESERVES', balance: 6 });
  const [first, second] = quoteHistory(contract, observations);
  assert.equal(first.free, second.free);
  assert.deepEqual(first.future, second.future);
  observations[4].balance = 4;
  assert.throws(() => quoteHistory(contract, observations), /BALANCE_MISMATCH/);
});

test('Неизвестный баланс не даёт разрешения на оплату. Лимит относится к своему пулу', () => {
  const { contract, observations } = exampleJourney();
  observations[1].pool = 'OTHER';
  observations[2].balance = 5;
  Object.assign(observations[4], { balanceMode: 'UNKNOWN', balance: null });
  const [first, second] = quoteHistory(contract, observations);
  assert.deepEqual(first.future, ['B-401']);
  assert.equal(first.priceMinor, 0);
  assert.deepEqual([second.code, second.free, second.priceMinor], ['SOURCE_UNKNOWN', null, null]);
});

test('Запись и явка независимы. Отмена одного из восьми мест сохраняет корт за группой', () => {
  const session = { id: 'GROUP-3', capacity: 8, court: 'C-2' };
  const full = Array.from({ length: 8 }, (_, i) => ({ kind: 'JOIN', participant: 'P-' + i }));
  assert.equal(groupState(session, full).visits, 0);
  assert.throws(() => groupState(session, [...full, full[0]]), /PLACE_UNAVAILABLE/);
  const updated = [...full, { kind: 'CANCEL', participant: 'P-3' }];
  assert.deepEqual(groupState(session, updated), {
    session: 'GROUP-3', court: 'C-2', courtState: 'HELD', available: 1, participants: 7, visits: 0, unknown: 7
  });
  const restored = [...updated, { kind: 'NO_SHOW', participant: 'P-4' }, { kind: 'RESTORED', participant: 'P-4' }];
  assert.equal(groupState(session, restored).visits, 1);
  assert.throws(() => groupState(session, [...updated, { kind: 'ATTENDED', participant: 'P-3' }]));
});

test('Позднее отображение уровня сохраняет дату решения, без контактов или частного чата', () => {
  const decision = { id: 'L-42', actor: 'STAFF-8', basis: 'RESULT-1', before: 'C', after: 'C+',
    decidedAt: '2026-12-10T09:00:00.000Z', deliveredAt: null, contact: 'ignored', message: 'ignored' };
  const first = levelDecision(decision);
  const next = levelDecision({ ...decision, deliveredAt: '2026-12-12T10:00:00.000Z' });
  assert.equal(first.delivery, 'PENDING');
  assert.equal(next.delivery, 'DELIVERED');
  assert.equal(next.decidedAt, first.decidedAt);
  assert.equal(next.correctionModule, 'LEVEL');
  assert.doesNotMatch(JSON.stringify(next), /ignored/);
});

const order = { id: 'Z-590', account: 'AC-1', seller: 'PADLHUB', item: 'I-1', currency: 'RUB',
  priceMinor: 1000000, discountMinor: 100000, payer: 'PH-1', participant: 'PH-2',
  service: 'ISSUED', channel: 'LK2_WEB', certificate: null };
const payment = { id: 'P-01', account: order.account, seller: order.seller, orderId: order.id,
  kind: 'CAPTURE', amountMinor: 900000, paymentId: null, attempt: 'A-1', receipt: 'C-1', currency: 'RUB' };
const refund = { ...payment, id: 'R-01', paymentId: payment.id, kind: 'REFUND', amountMinor: 200000, receipt: 'C-2' };

test('T06. Два уведомления о платеже и о возврате дают два факта и итог 7 000 ₽', () => {
  const result = reconcileOrders([order], [refund, payment, payment, refund]);
  assert.deepEqual(result, reconcileOrders([order], [payment, refund]));
  assert.equal(result.orders[0].operations.length, 2);
  assert.equal(result.orders[0].review, null);
  assert.notEqual(result.orders[0].payer, result.orders[0].participant);
  assert.deepEqual(result.totals.PADLHUB, { currency: 'RUB', received: 900000, refunded: 200000, net: 700000, unknown: 0 });
});

test('Одинаковые номера у двух продавцов. Отдельные итоги 10 800 ₽ и 3 200 ₽', () => {
  const second = { ...order, id: 'Z-601', priceMinor: 380000, discountMinor: 0 };
  const other = { ...order, seller: 'LUNDA', channel: 'LUNDA', priceMinor: 320000, discountMinor: 0 };
  const report = reconcileOrders([order, second, other], [
    payment, { ...payment, orderId: second.id, amountMinor: 380000, id: 'P-02' },
    { ...payment, seller: 'LUNDA', amountMinor: 320000 }, refund, refund
  ]);
  assert.equal(report.totals.PADLHUB.received, 1280000);
  assert.equal(report.totals.PADLHUB.net, 1080000);
  assert.equal(report.totals.LUNDA.net, 320000);
  assert.equal(report.totals.LUNDA.refunded, 0);
  assert.throws(() => reconcileOrders([order, other], [payment, { ...refund, seller: 'LUNDA' }]), /UNBOUND_REFUND/);
});

test('Расхождения по одной операции и возврат сверх оплаты требуют сверки', () => {
  assert.throws(() => reconcileOrders([order], [payment, { ...payment, amountMinor: 1 }]), /CONFLICTING_DELIVERY/);
  assert.throws(() => reconcileOrders([order], [payment, refund, { ...refund, id: 'R-02', amountMinor: 800000 }]), /EXCESS_REFUND/);
  assert.throws(() => reconcileOrders([order], [{ ...payment, currency: 'USD' }]), /INVALID_OBSERVATION/);
});

test('Оплата без услуги, чека и с неверной суммой исключает повторное списание и выдачу', () => {
  const [row] = reconcileOrders([{ ...order, service: 'MISSING' }], [{ ...payment, receipt: null, amountMinor: 910000 }]).orders;
  assert.deepEqual(row.flags, ['RECEIPT_MISSING', 'AMOUNT_MISMATCH', 'PAID_WITHOUT_SERVICE']);
  assert.deepEqual(row.review, { owner: 'PADLHUB', operationIds: ['P-01'], chargeAllowed: false, issueAllowed: false });
  assert.deepEqual(reconcileOrders([order], [payment]).orders[0].flags, []);
  assert.throws(() => row.flags.pop(), TypeError);
});

test('Пропуски не превращаются в нулевую выручку. Зависшее право показано отдельно', () => {
  const result = reconcileOrders([{ ...order, service: 'PENDING' }], [{ ...payment, amountMinor: null }]);
  assert.equal(result.totals.PADLHUB.net, null);
  assert.equal(result.totals.PADLHUB.unknown, 1);
  assert.deepEqual(result.orders[0].flags, ['AMOUNT_UNKNOWN', 'ENTITLEMENT_PENDING']);
});
