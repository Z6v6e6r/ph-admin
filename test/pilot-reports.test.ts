import * as assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { Role } from '../src/common/rbac/role.enum';
import { PilotReportsService, ReportPort, ReportScope } from '../src/pilot-reports/report-service';
import { ReportError } from '../src/pilot-reports/report';

const id = (n: number) => '00000000-0000-4000-8000-' + String(n).padStart(12, '0');
const tenantId = id(2), stationId = id(3), sellerId = id(5), orderId = id(8);
const day = '2030-01-15', asOf = day + 'T20:00:00+03:00';
const read = 'game_sales.reports.read', download = 'game_sales.reports.export', shift = 'game_sales.shift.read';
function scope(permissions = [read, download, shift]): ReportScope {
  return { tenantId, stationId, sellerId, day, user: { id: id(90), roles: [Role.STATION_ADMIN],
    authSource: 'token', storedRightsConfirmed: true, permissions, stationIds: [stationId], connectorRoutes: [],
    permissionStationScopes: Object.fromEntries(permissions.map(p => [p, [stationId]])) } };
}
const zeros = { salesMinor: 0, capturedMinor: 0, advanceMinor: 0, cancelledMinor: 0, providedMinor: 0,
  refundedMinor: 0, payoutMinor: 0, feeMinor: 0, debtMinor: 0 };
const entry = (n: number, kind: string, amountMinor: number, occurredAt = day + 'T12:02:00+03:00') =>
  ({ entryId: id(n), kind, occurredAt, amountMinor });

// L01 #835 profile and paid fixture. The rental is tomorrow, its sale and advance are today.
function fixture() {
  const first = { stationId, sellerId, orderId, orderVersion: 3, startsAt: '2030-01-16T18:00:00+03:00',
    endsAt: '2030-01-16T19:30:00+03:00', paymentStatus: 'captured', bookingStatus: 'confirmed',
    receiptStatus: 'issued', serviceStatus: 'not_provided', refundStatus: 'none', debtMinor: 0,
    attendanceStatus: null as string | null, expectedPayoutDay: day, status: 'matched', reasons: [] as string[],
    entries: [entry(30, 'sale', 800000), entry(31, 'capture', 800000), entry(32, 'advance', 800000),
      entry(33, 'payout', 784000, asOf), entry(34, 'fee', 16000, asOf)],
    totals: { ...zeros, salesMinor: 800000, capturedMinor: 800000, advanceMinor: 800000, payoutMinor: 784000, feeMinor: 16000 } };
  const report = { version: 1, tenantId, stationId, sellerId, day, currency: 'RUB', timeZone: 'Europe/Moscow',
    ageSeconds: 0, asOf, complete: true, status: 'matched', missingSources: [] as string[], rows: [first],
    totals: { ...first.totals } };
  const events: Parameters<NonNullable<ReportPort['auditExport']>>[0][] = [];
  const state = { active: true, now: Date.parse(asOf) };
  const port: ReportPort = {
    current: target => state.active && target.tenantId === tenantId && target.sellerId === sellerId &&
      target.actorId === id(90) && target.stationId === stationId && target.day === day,
    read: async () => structuredClone(report),
    auditExport: async event => { events.push(event); return true; }
  };
  const service = new PilotReportsService(port, () => state.now);
  return { service, port, first, report, events, state };
}
const error = (code: string) => (e: unknown) => e instanceof ReportError && e.code === code;

test('SC-27 counts events on their own day and preserves separate advance, service, refund, payout and debt', async () => {
  const { service, first, report } = fixture();
  first.expectedPayoutDay = '2030-01-16';
  first.entries.splice(3);
  first.totals.feeMinor = first.totals.payoutMinor = 0;
  first.status = report.status = 'open';
  first.reasons = ['PAYOUT_PENDING'];
  report.rows.push({ ...first, orderId: id(10), startsAt: day + 'T09:00:00+03:00', endsAt: day + 'T10:00:00+03:00',
    bookingStatus: 'completed', serviceStatus: 'provided', attendanceStatus: 'absent', expectedPayoutDay: day,
    entries: [entry(35, 'service', 500000), entry(36, 'payout', 490000), entry(37, 'fee', 10000)],
    totals: { ...zeros, providedMinor: 500000, payoutMinor: 490000, feeMinor: 10000 }, status: 'matched', reasons: [] },
  { ...first, orderId: id(11), startsAt: '2030-01-14T09:00:00+03:00', endsAt: '2030-01-14T10:00:00+03:00',
    refundStatus: 'refunded', serviceStatus: 'cancelled', bookingStatus: 'cancelled',
    entries: [entry(38, 'refund', 125000), entry(39, 'cancellation', 125000)],
    totals: { ...zeros, refundedMinor: 125000, cancelledMinor: 125000 }, status: 'matched', reasons: [] },
  { ...first, orderId: id(12), paymentStatus: 'not_started', debtMinor: 30000, reasons: ['DEBT_OPEN'],
    entries: [entry(40, 'sale', 30000, '2030-01-14T21:00:00Z')], totals: { ...zeros, salesMinor: 30000, debtMinor: 30000 } });
  report.totals = { salesMinor: 830000, capturedMinor: 800000, advanceMinor: 800000, providedMinor: 500000,
    refundedMinor: 125000, cancelledMinor: 125000, payoutMinor: 490000, feeMinor: 10000, debtMinor: 30000 };
  const view = await service.read(scope());
  assert.deepEqual(view.totals, report.totals);
  assert.equal(view.rows[1].attendanceStatus, 'absent');
  assert.equal(view.status, 'open');
  assert.equal(view.canExport, false);
  assert.deepEqual(await service.order(scope(), orderId), { stationId, sellerId, orderId, day, serviceDay: '2030-01-16' });
  await assert.rejects(service.order(scope(), id(99)), error('REPORT_FORBIDDEN'));
});

test('no green or export for missing statement, incomplete order, unknown status, stale or empty snapshot', async () => {
  for (const patch of [{ missingSources: ['bank'] }, { complete: false }, { ageSeconds: 901 },
    { rows: [], totals: zeros }, { status: 'incomplete' }]) {
    const { service, report, events } = fixture();
    const review = (await service.read(scope())).review!;
    Object.assign(report, patch);
    const view = await service.read(scope());
    assert.notEqual(view.status, 'matched');
    assert.equal(view.canExport, false);
    await assert.rejects(service.exportRegister(scope(), review, id(91)), error('REPORT_RECHECK'));
    assert.equal(events.length, 0);
  }
  for (const patch of [{ paymentStatus: 'registration_unknown' }, { receiptStatus: 'unknown' },
    { reasons: ['REFUND_UNVERIFIED'] }, { status: 'incomplete' }, { serviceStatus: 'unknown' }]) {
    const { service, first } = fixture();
    Object.assign(first, patch);
    assert.notEqual((await service.read(scope())).status, 'matched');
  }
  const { service, report, first } = fixture();
  report.missingSources = ['bank'];
  Object.assign(report.totals, { payoutMinor: null, feeMinor: null });
  Object.assign(first.totals, { payoutMinor: null, feeMinor: null });
  const view = await service.read(scope());
  assert.equal(view.totals.payoutMinor, null);
  assert.equal(view.status, 'incomplete');
});

test('mismatched sellers, stations, grants and identity changes never authorize reads or exports', async () => {
  const { service, first, report, events, state, port } = fixture();
  const review = (await service.read(scope())).review!;
  for (const row of [first, report]) {
    for (const key of ['stationId', 'sellerId'] as const) {
      const before = row[key];
      row[key] = id(99);
      await assert.rejects(service.order(scope(), orderId), error('REPORT_FORBIDDEN'));
      await assert.rejects(service.exportRegister(scope(), review, id(91)), error('REPORT_FORBIDDEN'));
      row[key] = before;
    }
  }
  for (const patch of [{ roles: [] }, { roles: [Role.CLIENT] }, { storedRightsConfirmed: false },
    { permissions: ['*'] }, { stationIds: [id(99)] }, { permissionStationScopes: { [read]: null } },
    { authSource: 'headers' as const }]) {
    await assert.rejects(service.read({ ...scope(), user: { ...scope().user, ...patch } }), error('REPORT_FORBIDDEN'));
  }
  const onlyRead = scope([read]);
  assert.equal((await service.read(onlyRead)).canExport, false);
  await assert.rejects(service.exportRegister(onlyRead, review, id(91)), error('REPORT_FORBIDDEN'));
  await assert.rejects(service.order(onlyRead, orderId), error('REPORT_FORBIDDEN'));
  port.read = async () => { state.active = false; return report; };
  await assert.rejects(service.exportRegister(scope(), review, id(91)), error('REPORT_FORBIDDEN'));
  assert.equal(events.length, 0);
});

test('fails closed on malformed, duplicated or cross-day evidence, technical blocks and bad arithmetic', async () => {
  for (const change of [
    ({ report }: ReturnType<typeof fixture>) => report.rows.push(report.rows[0]),
    ({ first }) => first.entries.push(first.entries[0]),
    ({ first }) => first.entries[1].kind = 'technical_block',
    ({ first }) => first.entries[1].amountMinor = 1.5,
    ({ first }) => first.entries[1].occurredAt = '2030-01-14T20:59:59Z',
    ({ first }) => first.entries[1].occurredAt = '2030-02-31T12:00:00Z',
    ({ report }) => report.totals.salesMinor++,
    ({ report }) => Object.assign(report, { nextCursor: id(98) }),
    ({ first }) => first.totals.capturedMinor++,
    ({ first }) => first.reasons.push('PRIVATE_TEXT'),
    ({ report }) => report.currency = 'USD'
  ] as ((f: ReturnType<typeof fixture>) => unknown)[]) {
    const data = fixture();
    change(data);
    await assert.rejects(data.service.read(scope()), error('REPORT_INCOMPLETE'));
  }
});

test('accounting simulator verifies the detached audit, balances the ledger and refuses double posting', async () => {
  const { service, first, events, report } = fixture();
  Object.assign(first, { payer: 'hidden', merchant: 'hidden', bankReference: 'hidden' });
  Object.assign(first.entries[0], { privateField: 'hidden' });
  const view = await service.read(scope());
  assert.equal(view.status, 'matched');
  const initial = await service.exportRegister(scope(), view.review!, id(91));
  first.entries.reverse();
  const repeat = await service.exportRegister(scope(), view.review!, id(92));
  assert.deepEqual(repeat, initial);
  assert.doesNotMatch(JSON.stringify([view, initial]), /hidden|actorId|tenantId|payer|merchant|bankReference|privateField/);
  const ledger = new Map<string, string>();
  const post = ({ register, digest }: typeof initial) => {
    if (digest !== createHash('sha256').update(JSON.stringify(register)).digest('hex') ||
      !events.some(e => e.batchId === register.batchId && e.digest === digest && e.tenantId === tenantId &&
        e.stationId === register.stationId && e.sellerId === register.sellerId && e.day === register.day)) return 'untrusted';
    const prior = ledger.get(register.batchId);
    if (prior) return prior === digest ? 'duplicate' : 'review';
    assert.equal(register.totals.capturedMinor, register.totals.payoutMinor! + register.totals.feeMinor!);
    ledger.set(register.batchId, digest);
    return 'posted';
  };
  assert.equal(post(initial), 'posted');
  assert.equal(post(repeat), 'duplicate');
  const tampered = structuredClone(initial);
  tampered.register.entries[0].amountMinor++;
  tampered.digest = createHash('sha256').update(JSON.stringify(tampered.register)).digest('hex');
  assert.equal(post(tampered), 'untrusted');
  first.orderVersion++;
  await assert.rejects(service.exportRegister(scope(), view.review!, id(93)), error('REPORT_RECHECK'));
  const revised = await service.exportRegister(scope(), (await service.read(scope())).review!, id(94));
  assert.equal(post(revised), 'review');
  assert.equal(ledger.size, 1);
  assert.equal(events.length, 3);
  assert.equal(report.rows.length, 1);
});

test('an unconfirmed audit, revoked grant or expired snapshot cannot release a file', async () => {
  const { service, port, state } = fixture();
  const view = await service.read(scope());
  const submit = () => service.exportRegister(scope(), view.review!, id(91));
  port.auditExport = async () => { throw Error('private'); };
  await assert.rejects(submit(), error('REPORT_UNAVAILABLE'));
  port.auditExport = async () => false;
  await assert.rejects(submit(), error('REPORT_UNAVAILABLE'));
  port.auditExport = async () => { state.active = false; return true; };
  await assert.rejects(submit(), error('REPORT_FORBIDDEN'));
  state.active = true;
  port.auditExport = async () => { state.now += 901000; return true; };
  await assert.rejects(submit(), error('REPORT_UNAVAILABLE'));
  delete port.auditExport;
  assert.equal((await service.read(scope())).canExport, false);
});
