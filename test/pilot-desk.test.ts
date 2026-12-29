import * as assert from 'node:assert/strict';
import { test } from 'node:test';
import { Role } from '../src/common/rbac/role.enum';
import { DeskDispatch, DeskPort, PilotDeskService } from '../src/pilot-desk/desk-service';
import { DeskError, DeskHistory, DeskScope, DeskSnapshot } from '../src/pilot-desk/shift';

const id = (n: number) => '00000000-0000-4000-8000-' + String(n).padStart(12, '0');
const tenantId = id(1), stationId = id(2), orderId = id(3), bookingId = id(4), participantId = id(5);
const day = '2025-01-16', asOf = '2025-01-16T20:00:00+03:00', actorId = id(6);
const read = 'game_sales.shift.read', write = 'game_sales.attendance.write';
const command = { orderId, expectedVersion: 3, action: 'present' };
const evidenceId = id(10);

function scope(actor = actorId): DeskScope {
  return { tenantId, stationId, day, correctionStationIds: [stationId], user: {
    id: actor, roles: [Role.STATION_ADMIN], authSource: 'token', storedRightsConfirmed: true,
    permissions: [read, write], stationIds: [stationId], connectorRoutes: [],
    permissionStationScopes: { [read]: [stationId], [write]: [stationId] }
  } };
}

const subject = { tenantId, stationId, orderId, bookingId, participantId };
const first = { version: 4, actorId, attendanceStatus: 'present', serviceStatus: 'not_provided',
  recordedAt: asOf, source: 'desk' } as const;
const error = (code: string) => (e: unknown) => e instanceof DeskError && e.code === code;

function setup() {
  const calls: DeskDispatch[] = [];
  const receipts = new Map<string, { fingerprint: string }>();
  const history: DeskHistory = {
    ...subject, orderVersion: 3, asOf, validUntil: '2099-01-01T10:00:00Z', records: [], corrections: []
  };
  const order: DeskSnapshot['orders'][number] = {
    orderId, bookingId, stationId, courtId: id(8), version: 3, startsAt: day + 'T18:00:00+03:00',
    endsAt: day + 'T19:30:00+03:00', saleScope: 'NEW_SALE_PREBLOCKED',
    paymentStatus: 'captured', serviceStatus: 'not_provided', bookingStatus: 'confirmed', refundStatus: 'none'
  };
  const shift: DeskSnapshot = {
    tenantId, stationId, actorId, day, asOf, nextCursor: null,
    orders: [order], differences: [], historyByOrder: new Map([[orderId, history]])
  };
  const port: DeskPort = {
    async load(target) { return structuredClone({ ...shift, actorId: target.actorId }); },
    async lookup(target, key) { return receipts.get(target.actorId + key) ?? null; },
    async record(dispatch) {
      calls.push(dispatch);
      const b = dispatch.body;
      if (b.expectedVersion !== order.version) throw { status: 409 };
      const version = ++order.version;
      order.serviceStatus = b.serviceStatus;
      history.orderVersion = version;
      history.records = [...history.records, { actorId: dispatch.actorId, recordedAt: asOf, source: 'desk',
        version, serviceStatus: b.serviceStatus, attendanceStatus: b.attendanceStatus,
        ...(b.reason === 'correction' ? { explanation: history.corrections[0].explanation,
          correctionEvidenceId: b.correctionEvidenceId } : {}) }];
      history.corrections = [];
      receipts.set(dispatch.actorId + dispatch.idempotencyKey, { fingerprint: dispatch.fingerprint });
      return { bookingId, version, attendanceStatus: b.attendanceStatus, serviceStatus: b.serviceStatus };
    }
  };
  const desk = new PilotDeskService(port);
  const submit = (body: unknown, key = id(81), actor = scope()) => desk.submit(actor, body, key, id(82));
  return { calls, shift, order, history, desk, port, submit };
}

test('reads only one complete shift and keeps customer, grant and payment data out of the desk view', async () => {
  const { desk, shift, order } = setup();
  Object.assign(order, { privateField: 'not-for-ui' });
  const result = await desk.list(scope());
  assert.equal(result.orders[0].orderId, orderId);
  assert.doesNotMatch(JSON.stringify(result), /not-for-ui|participantId|actorId|paymentStatus/);
  await assert.rejects(desk.order(scope(), id(99)), error('DESK_FORBIDDEN'));
  for (const change of [{ stationId: id(9) }, { tenantId: id(9) }, { day: '2025-01-17' },
    { nextCursor: id(9) }, { orders: [order, order] }, { orders: [{ ...order, stationId: id(9) }] },
    { asOf: '2025-02-31T12:00:00Z' }, { orders: [{ ...order, startsAt: '2025-01-16T23:00:00Z' }] }]) {
    const other = new PilotDeskService({ load: async () => ({ ...shift, ...change }) });
    await assert.rejects(other.list(scope()), error('DESK_INCOMPLETE'));
  }
});

test('rejects anonymous, wildcard, missing staff roles, unconfirmed grants and other stations', async () => {
  const { desk, calls } = setup();
  for (const patch of [{ authSource: 'headers' as const }, { id: 'anonymous' }, { roles: [] },
    { roles: [Role.CLIENT] }, { storedRightsConfirmed: false }, { permissions: ['*'] },
    { stationIds: [id(9)] }, { permissionStationScopes: { [read]: null } }]) {
    await assert.rejects(desk.list({ ...scope(), user: { ...scope().user, ...patch } }), error('DESK_FORBIDDEN'));
  }
  const viewer = scope();
  viewer.user.permissions = [read];
  assert.equal((await desk.order(viewer, orderId)).canMark, false);
  await assert.rejects(desk.submit(viewer, command, id(90), id(91)), error('DESK_FORBIDDEN'));
  assert.equal(calls.length, 0);
});

test('missing owner projections, receipts or history cannot enable an attendance command', async () => {
  const { port, shift, submit, desk, calls, history } = setup();
  const readOnly = new PilotDeskService({ load: port.load });
  assert.equal((await readOnly.order(scope(), orderId)).canComplete, false);
  await assert.rejects(readOnly.submit(scope(), command, id(90), id(91)), error('DESK_INCOMPLETE'));
  history.validUntil = '2025-01-16T21:00:00+03:00';
  await assert.rejects(submit(command), error('DESK_CONFLICT'));
  shift.historyByOrder = undefined;
  assert.equal((await desk.order(scope(), orderId)).history, null);
  await assert.rejects(submit(command), error('DESK_INCOMPLETE'));
  assert.equal(calls.length, 0);
});

test('two administrators race at the owner; one attendance, one conflict, no automatic service completion', async () => {
  const { history, submit, calls } = setup();
  const outcomes = await Promise.allSettled([submit(command), submit(command, id(83), scope(id(7)))]);
  assert.equal(outcomes.filter(o => o.status === 'fulfilled').length, 1);
  assert.ok(outcomes.some(o => o.status === 'rejected' && error('DESK_CONFLICT')(o.reason)));
  assert.equal(history.records.length, 1);
  assert.equal(calls.length, 2);
  assert.equal(calls[0].operationId, 'recordGameSaleAttendance');
  assert.deepEqual(calls[0].body, { expectedVersion: 3, reason: 'initial',
    attendanceStatus: 'present', serviceStatus: 'not_provided' });
});

test('one whole-court service and an absent guest remain independent in either order', async () => {
  for (const firstAction of ['absent', 'complete']) {
    const { desk, submit, calls, order } = setup();
    await submit({ ...command, action: firstAction });
    const firstView = await desk.order(scope(), orderId);
    assert.equal(firstView.canMark, firstAction === 'complete');
    assert.equal(firstView.canComplete, firstAction === 'absent');
    await submit({ orderId, expectedVersion: 4, action: firstAction === 'complete' ? 'absent' : 'complete' }, id(95));
    assert.deepEqual(calls[1].body, { expectedVersion: 4, attendanceStatus: 'absent', serviceStatus: 'provided', reason: 'initial' });
    assert.equal(order.serviceStatus, 'provided');
    assert.equal(order.bookingStatus, 'confirmed');
    assert.equal(order.refundStatus, 'none');
    await assert.rejects(submit({ orderId, expectedVersion: 5, action: 'complete' }, id(96)), error('DESK_CONFLICT'));
    assert.equal(calls.length, 2);
  }
});

test('correction requires an independent grant and the authenticated reason; service is preserved', async () => {
  const { history, submit, desk, calls } = setup();
  await submit(command);
  await submit({ orderId, expectedVersion: 4, action: 'complete' }, id(85));
  const correction = { orderId, expectedVersion: 5, action: 'correct', correctionEvidenceId: evidenceId };
  history.corrections = [{ ...subject, orderVersion: 5, actorId, evidenceId,
    attendanceStatus: 'absent', serviceStatus: 'provided', explanation: 'attendance_error' }];
  await assert.rejects(submit(correction, id(88), { ...scope(), correctionStationIds: [] }), error('DESK_FORBIDDEN'));
  await assert.rejects(submit({ ...correction, correctionEvidenceId: id(19) }, id(89)), error('DESK_FORBIDDEN'));
  await assert.rejects(submit({ ...correction, serviceStatus: 'not_provided' }, id(90)), error('DESK_INVALID'));
  assert.deepEqual(await submit(correction, id(93)), { replayed: false, reviewCredit: true });
  const row = await desk.order(scope(), orderId);
  assert.equal(row.history?.length, 3);
  assert.equal(row.history?.[2].explanation, 'attendance_error');
  assert.equal(row.serviceStatus, 'provided');
  assert.deepEqual(calls[2].body, { expectedVersion: 5, reason: 'correction', correctionEvidenceId: evidenceId,
    attendanceStatus: 'absent', serviceStatus: 'provided' });
});

test('a late correction cannot legitimize an early service completion, even after the slot ends', async () => {
  const { desk, history, order, shift, submit, calls } = setup();
  history.orderVersion = order.version = 5;
  history.records = [
    { ...first, attendanceStatus: 'not_marked', serviceStatus: 'provided', recordedAt: day + 'T16:29:59.999Z' },
    { ...first, version: 5, attendanceStatus: 'not_marked', explanation: 'service_error', correctionEvidenceId: id(17) }
  ];
  history.corrections = [{ ...subject, orderVersion: 5, actorId, evidenceId,
    attendanceStatus: 'not_marked', serviceStatus: 'provided', explanation: 'service_error' }];
  const correction = { orderId, expectedVersion: 5, action: 'correct', correctionEvidenceId: evidenceId };
  await assert.rejects(desk.order(scope(), orderId), error('DESK_INCOMPLETE'));
  await assert.rejects(submit(correction), error('DESK_INCOMPLETE'));
  order.endsAt = day + 'T19:30:00.000001+03:00';
  history.records = [{ ...history.records[0], recordedAt: day + 'T16:30:00Z' }, history.records[1]];
  await assert.rejects(submit(correction), error('DESK_INCOMPLETE'));
  history.records = [{ ...history.records[0], recordedAt: day + 'T16:30:00.0000010Z' },
    { ...history.records[1], recordedAt: day + 'T16:30:00Z' }];
  await assert.rejects(submit(correction), error('DESK_INCOMPLETE'));
  shift.asOf = history.asOf = day + 'T16:30:00Z';
  history.records = [history.records[0], { ...history.records[1], recordedAt: order.endsAt }];
  await assert.rejects(submit(correction), error('DESK_INCOMPLETE'));
  assert.equal(calls.length, 0);

  shift.asOf = history.asOf = order.endsAt;
  assert.deepEqual(await submit(correction), { replayed: false, reviewCredit: true });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].body.serviceStatus, 'provided');
});

test('attendance and its correction remain available before the service ends', async () => {
  const { order, desk, submit, history, calls } = setup();
  order.endsAt = day + 'T21:00:00+03:00';
  await submit(command);
  history.corrections = [{ ...subject, orderVersion: 4, actorId, evidenceId,
    attendanceStatus: 'absent', serviceStatus: 'not_provided', explanation: 'attendance_error' }];
  assert.equal((await desk.order(scope(), orderId)).canComplete, false);
  await submit({ orderId, expectedVersion: 4, action: 'correct', correctionEvidenceId: evidenceId }, id(83));
  assert.equal(calls[1].body.attendanceStatus, 'absent');
  assert.equal(calls[1].body.serviceStatus, 'not_provided');
});

test('cross-order, actor or version evidence and changing two facts at once fail closed', async () => {
  const { history, desk, order, submit, calls } = setup();
  history.records = [first];
  history.orderVersion = order.version = 4;
  for (const patch of [{ orderId: id(11) }, { participantId: id(12) }, { orderVersion: 7 }, { actorId: id(99) },
    { serviceStatus: 'provided' as const }, { bookingId: id(99) }, { stationId: id(99) }]) {
    history.corrections = [{ ...subject, orderVersion: 4, actorId, evidenceId, explanation: 'attendance_error',
      attendanceStatus: 'absent', serviceStatus: 'not_provided', ...patch }];
    await assert.rejects(desk.order(scope(), orderId), error('DESK_INCOMPLETE'));
  }
  history.corrections = [];
  await assert.rejects(submit({ ...command, expectedVersion: 4, action: 'absent' }), error('DESK_CONFLICT'));
  assert.equal(calls.length, 0);
});

test('uncertain response is recovered via the exact owner receipt without a second write', async () => {
  const { port, submit, calls } = setup();
  const record = port.record!;
  port.record = async dispatch => { await record(dispatch); throw new Error('private data'); };
  await assert.rejects(submit(command), error('DESK_UNKNOWN'));
  assert.deepEqual(await submit(command), { replayed: true, reviewCredit: false });
  await assert.rejects(submit({ ...command, action: 'absent' }), error('IDEMPOTENCY_KEY_REUSED'));
  await assert.rejects(submit(command, id(88)), error('DESK_CONFLICT'));
  assert.equal(calls.length, 1);
});

test('a disputed order stays frozen; navigation resolves the current station and exact case only', async () => {
  const { submit, shift, desk, calls } = setup();
  shift.differences = [{ differenceId: id(92), orderId, reason: 'UNKNOWN_ATTEMPT',
    assigneeRole: 'finance', blockNewSale: true, dueAt: asOf }];
  await assert.rejects(submit(command), error('DESK_CONFLICT'));
  assert.equal(calls.length, 0);
  assert.deepEqual(await desk.handoff(scope(), orderId, id(92)), { stationId, day, orderId,
    differenceId: id(92), destination: 'finance' });
  await assert.rejects(desk.handoff(scope(), id(90), id(92)), error('DESK_FORBIDDEN'));
  await assert.rejects(desk.handoff(scope(), orderId, id(98)), error('DESK_FORBIDDEN'));
  shift.differences = [];
  await assert.rejects(desk.handoff(scope(), orderId, id(92)), error('DESK_FORBIDDEN'));
});

test('invalid request fields, speculative closure, unpaid orders and unexpected receipts are denied', async () => {
  const { submit, port, order, calls } = setup();
  for (const body of [{ ...command, stationId }, { ...command, participantId }, { ...command, reason: 'initial' },
    { ...command, action: 'correct' }, { ...command, expectedVersion: 0 }, { ...command, action: 'refund' }]) {
    await assert.rejects(submit(body), error('DESK_INVALID'));
  }
  await assert.rejects(submit(command, ''), error('DESK_INVALID'));
  order.paymentStatus = 'unknown';
  await assert.rejects(submit(command), error('DESK_CONFLICT'));
  order.paymentStatus = 'captured';
  order.endsAt = day + 'T22:30:00+03:00';
  await assert.rejects(submit({ ...command, action: 'complete' }), error('DESK_CONFLICT'));
  assert.equal(calls.length, 0);
  port.record = async () => ({ bookingId: id(19), version: 4, attendanceStatus: 'present', serviceStatus: 'not_provided' });
  await assert.rejects(submit(command), error('DESK_UNKNOWN'));
});
