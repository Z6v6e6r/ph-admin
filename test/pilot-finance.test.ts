import * as assert from 'node:assert/strict';
import { test } from 'node:test';
import { Role } from '../src/common/rbac/role.enum';
import { FinanceScope, FinanceSnapshot } from '../src/pilot-finance/finance-queue';
import { FinanceDispatch, PilotFinanceService } from '../src/pilot-finance/finance-service';

const id = (n: number) => '00000000-0000-4000-8000-' + String(n).padStart(12, '0');
const tenantId = id(2), stationId = id(3), orderId = id(8), differenceId = id(28), refundId = id(26);
const day = '2030-01-15', at = '2030-01-15T12:30:00+03:00';
const grants = ['shift.read', 'refund.read', 'refund.request', 'refund.decide', 'refund.record', 'refund.verify']
  .map(permission => 'game_sales.' + permission);

function actor(userId = 'synthetic-finance', permissions = grants): FinanceScope {
  return { tenantId, stationId, day, user: {
    id: userId, storedRightsConfirmed: true, authSource: 'token', roles: [Role.STATION_ADMIN],
    permissions, stationIds: [stationId], connectorRoutes: [],
    permissionStationScopes: Object.fromEntries(permissions.map(p => [p, [stationId]]))
  } };
}

function fixture(status: 'requested' | 'approved' | 'pending' | 'unknown' = 'requested') {
  const events = [
    { action: 'requested' as const, actorId: 'original-operator', version: 1, at },
    { action: 'approved' as const, actorId: 'approver', version: 2, at },
    { action: 'recorded' as const, actorId: 'recorder', version: 3, at, evidenceId: id(34) }
  ];
  const version = status === 'requested' ? 1 : status === 'approved' ? 2 : 3;
  const snapshot: FinanceSnapshot = {
    tenantId, stationId, day, asOf: at, nextCursor: null,
    orders: [{ orderId, stationId, version: 3, amountMinor: 800000, currency: 'RUB',
      paymentStatus: 'captured', saleScope: 'NEW_SALE_PREBLOCKED' }],
    differences: [{ orderId, differenceId, dueAt: at, blockNewSale: true,
      reason: 'CAPTURE_WITHOUT_CONFIRMED_SLOT', assigneeRole: 'finance' }],
    refundsByOrder: new Map([[orderId, { nextCursor: null,
      refunds: [{ orderId, refundId, amountMinor: 200000, currency: 'RUB', status, version }] }]]),
    historyByRefund: new Map([[refundId, events.slice(0, version)]])
  };
  const writes: FinanceDispatch[] = [];
  const controls = { loseReply: false, failLookup: false };
  const service = new PilotFinanceService({
    async load() { return snapshot; },
    async lookup(subject, key) {
      if (controls.failLookup) throw new Error('private-details');
      return writes.find(w => w.actorId === subject.actorId && w.tenantId === subject.tenantId &&
        w.idempotencyKey === key) ?? null;
    },
    async submit(envelope) {
      writes.push(envelope);
      if (controls.loseReply) throw new Error('private-details');
    }
  });
  const submit = (body: unknown, user = actor(), key = 'finance-key-1') =>
    service.submit(user, body, key, 'correlation-1');
  return { service, snapshot, controls, writes, submit };
}

const approve = { action: 'approve', differenceId, orderId, refundId, expectedVersion: 1 };
const verify = { ...approve, action: 'verify', expectedVersion: 3, evidenceId: id(35) };
const request = { action: 'request', orderId, differenceId, expectedVersion: 3,
  reason: 'cancellation', amountMinor: 600000 };

test('projection orders deadlines, preserves amounts and hides actor, evidence and customer data', async () => {
  const { snapshot, service } = fixture('pending');
  Object.assign(snapshot.orders[0], { email: 'private-details' });
  snapshot.differences.push(
    { ...snapshot.differences[0], reason: 'REFUND_UNVERIFIED', differenceId: id(29),
      dueAt: '2030-01-15T12:00:00+03:00' },
    { ...snapshot.differences[0], reason: 'RECEIPT_OVERDUE', differenceId: id(30),
      dueAt: '2030-01-15T13:00:00+03:00' });
  const queue = await service.list(actor());
  assert.deepEqual(queue.cases.map(c => c.overdue), [true, true, false]);
  assert.equal(queue.cases[0].reason, 'REFUND_UNVERIFIED');
  assert.equal(queue.cases[0].amountMinor, 800000);
  assert.equal(queue.cases[0].refunds[0].amountMinor, 200000);
  assert.equal(queue.cases[0].requestLimitMinor, 600000);
  assert.deepEqual(queue.cases[0].refunds[0].history?.map(h => h.action), ['requested', 'approved', 'recorded']);
  assert.doesNotMatch(JSON.stringify(queue), /original-operator|private-details|recorder|actorId|evidenceId/);
});

test('one refund belongs to exactly one order across the whole snapshot', async () => {
  const { snapshot, service, submit, writes } = fixture();
  const otherOrder = id(71);
  const page = snapshot.refundsByOrder.get(orderId)!;
  snapshot.orders.push({ ...snapshot.orders[0], orderId: otherOrder });
  snapshot.refundsByOrder = new Map([
    [orderId, page],
    [otherOrder, { nextCursor: null, refunds: [{ ...page.refunds[0], orderId: otherOrder }] }]
  ]);
  // Even an order with no difference cannot share an audit trail.
  await assert.rejects(service.list(actor()), /INCOMPLETE/);
  snapshot.differences.push({ ...snapshot.differences[0], orderId: otherOrder, differenceId: id(72) });
  await assert.rejects(service.list(actor()), /INCOMPLETE/);
  await assert.rejects(submit(approve), /INCOMPLETE/);
  assert.equal(writes.length, 0);
});

test('multiple reasons for one order may share its single refund, duplicate rows cannot', async () => {
  const { snapshot, service, submit, writes } = fixture();
  snapshot.differences.push({ ...snapshot.differences[0], reason: 'REFUND_UNVERIFIED', differenceId: id(73) });
  const queue = await service.list(actor());
  assert.deepEqual(queue.cases.map(item => item.refunds[0].refundId), [refundId, refundId]);
  const page = snapshot.refundsByOrder.get(orderId)!;
  page.refunds.push({ ...page.refunds[0] });
  await assert.rejects(submit(approve), /INCOMPLETE/);
  assert.equal(writes.length, 0);
});

test('rejects calendar rollover and invalid clock times in snapshot, deadlines and history', async () => {
  for (const invalid of ['2030-02-31T12:00:00Z', '2030-02-29T00:00:00+03:00',
    '2030-01-15T24:00:00Z', '2030-01-15T12:00:00+24:00', '2030-01-15T12:60:00+03:00']) {
    const { snapshot, service, submit, writes } = fixture();
    snapshot.asOf = invalid;
    await assert.rejects(service.list(actor()), /INCOMPLETE/);
    snapshot.asOf = at;
    snapshot.differences[0].dueAt = invalid;
    await assert.rejects(submit(approve), /INCOMPLETE/);
    snapshot.differences[0].dueAt = '2032-02-29T00:15:00.001+03:00';
    snapshot.historyByRefund.get(refundId)![0].at = invalid;
    assert.equal((await service.list(actor())).cases[0].refunds[0].history, null);
    await assert.rejects(submit(approve), /SEPARATION_REQUIRED/);
    assert.equal(writes.length, 0);
  }
});

test('exact grants, current session, tenant and station are required on reads and writes', async () => {
  const { service, submit, writes, snapshot } = fixture();
  for (const change of [
    { authSource: 'headers' as const }, { storedRightsConfirmed: undefined }, { storedRightsConfirmed: false },
    { stationIds: [id(77)] }, { permissionStationScopes: {} }, { permissions: ['*'] }
  ]) {
    const scope = actor();
    Object.assign(scope.user, change);
    await assert.rejects(service.list(scope), /FORBIDDEN/);
    await assert.rejects(submit(approve, scope), /FORBIDDEN/);
  }
  await assert.rejects(service.list({ ...actor(), tenantId: id(78) }), /INCOMPLETE/);
  snapshot.orders[0].stationId = id(77);
  await assert.rejects(submit(approve), /INCOMPLETE/);
  assert.equal(writes.length, 0);
});

test('reader cannot decide and requester can neither approve nor reject', async () => {
  const { submit, service, writes } = fixture();
  const reader = actor('read-only', grants.slice(0, 2));
  assert.deepEqual((await service.list(reader)).cases[0].refunds[0].actions, []);
  await assert.rejects(submit(approve, reader), /FORBIDDEN/);
  for (const action of ['approve', 'reject']) {
    await assert.rejects(submit({ ...approve, action }, actor('original-operator')), /SEPARATION_REQUIRED/);
  }
  await submit(approve);
  assert.deepEqual(writes[0].command, { operationId: 'decideGameSaleRefund', refundId,
    body: { expectedVersion: 1, decision: 'approve' } });
});

test('verify requires a different actor and independent evidence, record cannot self-confirm', async () => {
  const original = fixture('approved');
  await original.submit({ ...verify, action: 'record', expectedVersion: 2 });
  assert.equal(original.writes[0].command.operationId, 'recordGameSaleRefundEvidence');
  const { submit, writes } = fixture('pending');
  await assert.rejects(submit(verify, actor('recorder')), /SEPARATION_REQUIRED/);
  await assert.rejects(submit({ ...verify, evidenceId: id(34) }), /SEPARATION_REQUIRED/);
  await submit(verify);
  assert.deepEqual(writes[0].command, { operationId: 'verifyGameSaleRefund', refundId,
    body: { expectedVersion: 3, evidenceId: id(35) } });
});

test('no commands from missing history, unknown payment, incomplete pages or inconsistent totals', async () => {
  const { snapshot, submit, service, writes } = fixture();
  snapshot.historyByRefund = new Map();
  assert.equal((await service.list(actor())).cases[0].requestLimitMinor, 0);
  await assert.rejects(submit(approve), /SEPARATION_REQUIRED/);
  await assert.rejects(submit(request), /REFUND_LIMIT/);
  snapshot.refundsByOrder.get(orderId)!.nextCursor = id(99);
  await assert.rejects(service.list(actor()), /INCOMPLETE/);
  snapshot.refundsByOrder.get(orderId)!.nextCursor = null;
  snapshot.refundsByOrder.get(orderId)!.refunds[0].amountMinor = 800001;
  await assert.rejects(service.list(actor()), /INCOMPLETE/);
  assert.equal(writes.length, 0);
  const uncertain = fixture();
  uncertain.snapshot.orders[0].paymentStatus = 'unknown';
  await assert.rejects(uncertain.submit(request), /REFUND_LIMIT/);
  const disputed = fixture('unknown');
  await assert.rejects(disputed.submit(verify), /SEPARATION_REQUIRED/);
});

test('validate revision, refund/order binding, refund balance and allowed fields before dispatch', async () => {
  const { submit, writes } = fixture();
  await assert.rejects(submit({ ...approve, expectedVersion: 2 }), /VERSION_CONFLICT/);
  await assert.rejects(submit({ ...approve, orderId: id(42) }), /VERSION_CONFLICT/);
  await assert.rejects(submit({ ...approve, refundId: id(42) }), /VERSION_CONFLICT/);
  await assert.rejects(submit({ ...request, amountMinor: 600001 }), /REFUND_LIMIT/);
  await assert.rejects(submit({ ...request, amountMinor: -1 }), /COMMAND_INVALID/);
  await assert.rejects(submit({ ...request, stationId }), /COMMAND_INVALID/);
  await assert.rejects(submit({ ...request, actorId: 'administrator' }), /COMMAND_INVALID/);
  await submit(request);
  assert.deepEqual(writes.map(w => w.command), [{ operationId: 'requestGameSaleRefund', orderId,
    body: { expectedVersion: 3, amountMinor: 600000, currency: 'RUB', reason: 'cancellation' } }]);
});

test('lost reply uses the original receipt before revision checks and never bypasses revoked rights', async () => {
  const { submit, snapshot, controls, writes } = fixture();
  controls.loseReply = true;
  await assert.rejects(submit(approve), /SALE_FINANCE_RECONCILE/);
  snapshot.differences = [];
  controls.failLookup = true;
  await assert.rejects(submit(approve), /SALE_FINANCE_RECONCILE/);
  controls.failLookup = false;
  assert.deepEqual(await submit(approve), { replayed: true });
  await assert.rejects(submit({ ...approve, action: 'reject' }), /IDEMPOTENCY_KEY_REUSED/);
  await assert.rejects(submit(approve, actor('synthetic-finance', grants.slice(0, 2))), /FORBIDDEN/);
  assert.equal(writes.length, 1);
});
