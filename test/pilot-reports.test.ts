import * as assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test, type TestContext } from 'node:test';
import { copyFileSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openTestReviewJournal, prepareTestReviewJournal, type TestReviewAuthority } from '../src/pilot-admin/review-journal';
import { reviewerFixture } from './fixtures/pilot-review.reviewer';
import { openReviewTestHost } from './fixtures/pilot-review.host';
import { Role } from '../src/common/rbac/role.enum';
import { PilotReportsService, ReportPort, ReportScope } from '../src/pilot-reports/report-service';
import { ReportError } from '../src/pilot-reports/report';
import type { PilotReviewPort } from '../src/pilot-reports/review';
import { bindReviewWorkplace, type ReviewDecision, type ReviewHandoff, type ReviewJournal } from '../src/pilot-admin/review-workplace';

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

const roster = 'game_sales.roster.read';
function pilotFixture() {
  const base = fixture();
  const task = { taskId: id(50), state: 'open', reason: 'ambiguous_profile', contactId: 'private' };
  const page = { tenantId, stationId, actorId: id(90), complete: true, items: [task], extra: 'private' };
  const verification = { status: 'verified', customerOrders: 1, technicalBlocks: 1, salesFromTechnicalBlocks: 0 };
  const pilot: PilotReviewPort = {
    tenantId, stationId, actorId: id(90), environment: 'test',
    listProfiles: async () => page,
    readVerified: async () => ({ actorId: id(90), report: base.report, verification })
  };
  const reader = new PilotReportsService(base.port, () => base.state.now, pilot);
  return { ...base, pilot, task, page, reader, verification };
}

test('SC-27 verified pilot never counts a presumed block or falls back to ordinary C07 on failure', async () => {
  const { reader, pilot, port, verification, report, events, service } = pilotFixture();
  const legacy = (await service.read(scope())).review!;
  let fallback = 0;
  port.read = async () => { fallback++; return report; };
  const valid = await reader.read(scope());
  assert.equal(valid.status, 'matched');
  assert.equal(valid.totals.salesMinor, 800000);
  assert.equal(valid.canExport, false);
  assert.equal(valid.review, null);
  await assert.rejects(reader.exportRegister(scope(), legacy, id(91)), error('REPORT_FORBIDDEN'));
  const original = { ...verification };
  for (const patch of [{ status: 'incomplete' }, { technicalBlocks: 0 }, { salesFromTechnicalBlocks: 1 },
    { customerOrders: 2 }, { customerOrders: null }, { technicalBlocks: '1' }]) {
    Object.assign(verification, original, patch);
    const view = await reader.read(scope());
    assert.equal(view.status, 'incomplete');
    assert.equal(view.canExport, false);
    assert.equal(view.review, null);
    assert.deepEqual(view.rows, []);
    assert.ok(Object.values(view.totals).every(amount => amount === null));
    assert.deepEqual(await reader.saleTasks(scope()), {
      status: 'incomplete', items: [{ orderId: null, state: 'open', reasons: ['incomplete'] }]
    });
  }
  pilot.readVerified = async () => { throw Error('private owner error'); };
  await assert.rejects(reader.read(scope()), error('REPORT_UNAVAILABLE'));
  await assert.rejects(reader.saleTasks(scope()), error('REPORT_UNAVAILABLE'));
  delete pilot.readVerified;
  await assert.rejects(reader.read(scope()), error('REPORT_UNAVAILABLE'));
  assert.equal(fallback, 0);
  assert.deepEqual(events, []);
});

test('SC-27 simultaneous sales on different courts remain separate, ambiguous evidence cannot confirm them', async () => {
  const { report, first, service, reader, verification, pilot } = pilotFixture();
  const second = structuredClone(first);
  second.orderId = id(15);
  second.entries.forEach((entry, i) => entry.entryId = id(60 + i));
  report.rows.push(second);
  for (const key of Object.keys(report.totals) as (keyof typeof report.totals)[]) report.totals[key] *= 2;
  // A normal L16 report has no court IDs. The date alone cannot identify a collision.
  assert.equal((await service.read(scope())).status, 'matched');
  assert.equal((await reader.read(scope())).totals.salesMinor, null);
  verification.customerOrders = verification.technicalBlocks = 2;
  assert.equal((await reader.read(scope())).totals.salesMinor, 1600000);
  // Same court, same time: the owner rejects the collision before producing a report.
  pilot.readVerified = async () => { throw Error('GAME_SALES_UNAVAILABLE'); };
  await assert.rejects(reader.read(scope()), error('REPORT_UNAVAILABLE'));
  // An extra sale fact on one order is detectable even without a court identity.
  first.entries.push(entry(80, 'sale', 800000));
  first.totals.salesMinor += 800000;
  report.totals.salesMinor += 800000;
  await assert.rejects(service.read(scope()), error('REPORT_INCOMPLETE'));
});

test('SC-27 a verified block cannot disclose stale or incomplete sales, links or per-order tasks', async () => {
  for (const patch of [{ elapsed: 900001 }, { ageSeconds: 901 }, { complete: false },
    { missingSources: ['bank'] }, { status: 'incomplete' }]) {
    const { reader, state, report, first } = pilotFixture();
    first.reasons = ['PAYOUT_MISMATCH'];
    state.now = Date.parse(asOf) + 900000;
    const valid = await reader.read(scope());
    assert.equal(valid.status, 'open');
    assert.equal(valid.rows.length, 1);
    assert.equal(valid.totals.salesMinor, 800000);
    assert.equal((await reader.order(scope(), orderId)).orderId, orderId);
    if (patch.elapsed !== undefined) state.now = Date.parse(asOf) + patch.elapsed;
    else Object.assign(report, patch);
    const view = await reader.read(scope());
    assert.equal(view.status, 'incomplete');
    assert.deepEqual(view.rows, []);
    assert.ok(Object.values(view.totals).every(amount => amount === null));
    await assert.rejects(reader.order(scope(), orderId), error('REPORT_FORBIDDEN'));
    assert.deepEqual(await reader.saleTasks(scope()), {
      status: 'incomplete', items: [{ orderId: null, state: 'open', reasons: ['incomplete'] }]
    });
  }
});

test('SC-27 sales report needs the current mapped actor in its own envelope', async () => {
  const { reader, pilot, report, verification } = pilotFixture();
  const taskView = await reader.saleTasks(scope());
  assert.deepEqual(taskView, { status: 'matched', items: [] });
  assert.doesNotMatch(JSON.stringify(await reader.read(scope())), /actorId/);
  for (const context of [{ actorId: id(91) }, {}]) {
    pilot.readVerified = async () => ({ ...context, report, verification });
    await assert.rejects(reader.read(scope()), error('REPORT_FORBIDDEN'));
    await assert.rejects(reader.order(scope(), orderId), error('REPORT_FORBIDDEN'));
    await assert.rejects(reader.saleTasks(scope()), error('REPORT_FORBIDDEN'));
  }
});

test('SC-27 valid block counts never upgrade disputed, incomplete or malformed L16 evidence', async () => {
  const { reader, report, first, events } = pilotFixture();
  Object.assign(first, { payer: 'private', bankReference: 'private' });
  first.reasons = ['PAYOUT_MISMATCH'];
  assert.deepEqual(await reader.saleTasks(scope([read, shift])), {
    status: 'open', items: [{ orderId, state: 'open', reasons: ['PAYOUT_MISMATCH'] }]
  });
  first.reasons = [];
  report.totals.salesMinor++;
  await assert.rejects(reader.saleTasks(scope()), error('REPORT_INCOMPLETE'));
  report.totals.salesMinor--;
  report.sellerId = id(97);
  await assert.rejects(reader.saleTasks(scope()), error('REPORT_FORBIDDEN'));
  assert.deepEqual(events, []);
});

test('SC-01 lists only anonymous open profile tasks for the current operator and station', async () => {
  const { reader, page, task, pilot, state, events } = pilotFixture();
  const who = scope([roster]);
  assert.deepEqual(await reader.profileTasks(who), {
    items: [{ taskId: task.taskId, state: 'open', reason: 'ambiguous_profile' }]
  });
  for (const patch of [{ tenantId: id(99) }, { stationId: id(99) }, { actorId: id(99) }]) {
    pilot.listProfiles = async () => ({ ...page, ...patch });
    await assert.rejects(reader.profileTasks(who), error('REPORT_FORBIDDEN'));
  }
  for (const patch of [{ complete: false }, { nextCursor: id(9) }, { items: [task, task] },
    { items: [{ ...task, taskId: 'private' }] }, { items: [{ ...task, reason: 'private' }] },
    { items: [{ ...task, state: 'closed' }] },
    { items: Array.from({ length: 101 }, (_, i) => ({ ...task, taskId: id(100 + i) })) }]) {
    pilot.listProfiles = async () => ({ ...page, ...patch });
    await assert.rejects(reader.profileTasks(who), error('REPORT_INCOMPLETE'));
  }
  pilot.listProfiles = async () => { throw Error('private'); };
  await assert.rejects(reader.profileTasks(who), error('REPORT_UNAVAILABLE'));
  pilot.listProfiles = async () => { state.active = false; return page; };
  await assert.rejects(reader.profileTasks(who), error('REPORT_FORBIDDEN'));
  assert.deepEqual(events, []);
});

test('SC-01 and SC-27 require separate scoped grants, current mapped identity and a test-only source', async () => {
  const { reader, service, pilot, page, state, report, verification } = pilotFixture();
  let calls = 0;
  pilot.listProfiles = async () => { calls++; return page; };
  pilot.readVerified = async () => { calls++; return { actorId: id(90), report, verification }; };
  const who = scope([roster, read, shift]);
  await assert.rejects(service.profileTasks(who), error('REPORT_FORBIDDEN'));
  await assert.rejects(service.saleTasks(who), error('REPORT_FORBIDDEN'));
  await assert.rejects(reader.profileTasks(scope()), error('REPORT_FORBIDDEN'));
  for (const grants of [[read], [shift], [roster], ['*']]) {
    await assert.rejects(reader.saleTasks(scope(grants)), error('REPORT_FORBIDDEN'));
  }
  const otherStation = scope([roster, read, shift]);
  otherStation.user.permissionStationScopes = { [roster]: [id(9)], [shift]: [id(9)], [read]: [stationId] };
  await assert.rejects(reader.profileTasks(otherStation), error('REPORT_FORBIDDEN'));
  await assert.rejects(reader.saleTasks(otherStation), error('REPORT_FORBIDDEN'));
  const original = { ...pilot };
  for (const patch of [{ environment: 'production' }, { actorId: id(91) }, { stationId: id(99) }, { tenantId: id(99) }]) {
    Object.assign(pilot, original, patch);
    await assert.rejects(reader.profileTasks(who), error('REPORT_FORBIDDEN'));
    await assert.rejects(reader.saleTasks(who), error('REPORT_FORBIDDEN'));
  }
  assert.equal(calls, 0);
  Object.assign(pilot, original);
  pilot.readVerified = async () => { state.active = false; return { actorId: id(90), report, verification }; };
  await assert.rejects(reader.saleTasks(who), error('REPORT_FORBIDDEN'));
});

test('local shift view projects scoped review numbers and reason codes without identity or payment details', async () => {
  const { reader, first, page, task, events } = pilotFixture();
  const who = scope([roster, read, shift]);
  first.reasons = ['PAYOUT_MISMATCH', 'UNKNOWN_ATTEMPT'];
  const profiles = await reader.previewTasks(who, 'profiles');
  const sales = await reader.previewTasks(who, 'sales');
  assert.equal(profiles.status, 'open');
  assert.equal(sales.status, 'open');
  assert.ok('context' in profiles && 'context' in sales && profiles.context === sales.context);
  assert.ok('ttlMs' in sales && sales.ttlMs === 900001);
  assert.match(profiles.items[0].ref!, /^[a-f0-9]{12}$/);
  assert.deepEqual(profiles.items[0].reasons, ['ambiguous_profile']);
  assert.deepEqual(sales.items[0].reasons, ['PAYOUT_MISMATCH', 'UNKNOWN_ATTEMPT']);
  assert.notEqual(profiles.items[0].ref, sales.items[0].ref);
  assert.deepEqual(await reader.previewTasks(who, 'sales'), sales);
  const serialized = JSON.stringify([profiles, sales]);
  assert.doesNotMatch(serialized, /contactId|private|orderId|taskId|tenantId|actorId|Minor|export|sellerId/);
  for (const id of [task.taskId, first.orderId, tenantId, sellerId, who.user.id]) assert.ok(!serialized.includes(id));
  page.items = [];
  first.reasons = [];
  assert.equal((await reader.previewTasks(who, 'profiles')).status, 'empty');
  assert.equal((await reader.previewTasks(who, 'sales')).status, 'matched');
  assert.deepEqual(events, []);
});

test('local shift view rejects role, identity or source changes and never accepts a client operation', async () => {
  const { reader, pilot, page, state, report, verification, service, events } = pilotFixture();
  const who = scope([roster, read, shift]);
  await assert.rejects(reader.previewTasks(who, 'export' as 'sales'), error('REPORT_INVALID'));
  for (const section of ['profiles', 'sales'] as const) {
    assert.deepEqual(await service.previewTasks(who, section), { section, status: 'forbidden', items: [] });
    assert.deepEqual(await reader.previewTasks(scope([section === 'sales' ? roster : read]), section),
      { section, status: 'forbidden', items: [] });
  }
  pilot.listProfiles = async () => ({ ...page, actorId: id(73) });
  assert.equal((await reader.previewTasks(who, 'profiles')).status, 'forbidden');
  pilot.listProfiles = async () => ({ ...page, complete: false });
  assert.equal((await reader.previewTasks(who, 'profiles')).status, 'invalid');
  pilot.listProfiles = async () => { state.active = false; return page; };
  assert.deepEqual(await reader.previewTasks(who, 'profiles'), { section: 'profiles', status: 'forbidden', items: [] });
  state.active = true;
  pilot.readVerified = async () => { throw Error('private owner error'); };
  assert.deepEqual(await reader.previewTasks(who, 'sales'), { section: 'sales', status: 'unavailable', items: [] });
  pilot.readVerified = async () => {
    state.active = false;
    return { actorId: id(90), report, verification };
  };
  assert.deepEqual(await reader.previewTasks(who, 'sales'), { section: 'sales', status: 'forbidden', items: [] });
  assert.deepEqual(events, []);
});

test('local shift view distinguishes stale evidence from missing protection without returning order tasks', async () => {
  const { reader, first, state, verification } = pilotFixture();
  first.reasons = ['RECEIPT_OVERDUE'];
  state.now += 900000;
  const fresh = await reader.previewTasks(scope(), 'sales');
  assert.ok('ttlMs' in fresh && fresh.ttlMs === 1 && fresh.status === 'open');
  state.now++;
  const stale = await reader.previewTasks(scope(), 'sales');
  assert.equal(stale.status, 'stale');
  assert.deepEqual(stale.items, []);
  state.now = Date.parse(asOf);
  verification.technicalBlocks = 0;
  const incomplete = await reader.previewTasks(scope(), 'sales');
  assert.equal(incomplete.status, 'incomplete');
  assert.deepEqual(incomplete.items, []);
});

function reviewWorkplaceFixture() {
  const base = pilotFixture();
  const who = scope([roster, read, shift]);
  const gate = { current: true, permit: true, dropReply: false, hideLookup: false };
  const host = { contractVersion: 1 as const, environment: 'test' as const, sellerId, reports: base.port,
    current: () => gate.current };
  const audit = new Map<string, ReviewHandoff & { state: 'accepted'; receiptId: string; acceptedAt: string }>();
  const calls = { accept: 0, lookup: 0 };
  const journal: ReviewJournal = {
    environment: 'test',
    authorized: target => gate.permit && target.actorId === id(90) && target.stationId === stationId,
    async lookup(command) {
      calls.lookup++;
      if (gate.hideLookup) throw Error('private');
      return audit.get(command.key) ?? null;
    },
    async acceptOnce(command, verify) {
      calls.accept++;
      await verify();
      if (!audit.has(command.key)) audit.set(command.key, { ...command, state: 'accepted',
        receiptId: id(300 + audit.size), acceptedAt: new Date(base.state.now).toISOString() });
      if (gate.dropReply) throw Error('lost response');
    }
  };
  const bind = () => bindReviewWorkplace(host, who, base.pilot, journal, () => base.state.now);
  const api = bind();
  async function selected(section: 'profiles' | 'sales') {
    const view = await api.read(section);
    assert.equal(view.status, 'open');
    const { ref, proof } = view.items[0];
    assert.ok(ref && proof);
    return [section, ref, proof] as const;
  }
  return { ...base, gate, who, host, journal, audit, api, bind, selected, calls };
}

test('test workplace accepts one audited transfer per revision, never resolves or exposes original IDs', async () => {
  const { api, audit, selected, bind, calls, events, task, first } = reviewWorkplaceFixture();
  for (const section of ['profiles', 'sales'] as const) {
    first.reasons = ['PAYOUT_MISMATCH'];
    const args = await selected(section);
    assert.deepEqual(await api.receipt(...args), { status: 'missing' });
    const [one, two] = await Promise.all([api.handoff(...args), api.handoff(...args)]);
    assert.equal(one.status, 'accepted');
    assert.deepEqual(one, two);
    const writes = calls.accept;
    assert.deepEqual(await bind().receipt(...args), one);
    assert.deepEqual(await bind().handoff(...args), one);
    assert.equal(calls.accept, writes);
    const view = await api.read(section);
    assert.equal(view.status, 'open');
    assert.equal(view.items.length, 1);
    const client = JSON.stringify([view, one]);
    assert.doesNotMatch(client, /taskId|orderId|actorId|receiptId|payer|private|contactId|Minor/);
    for (const hidden of [task.taskId, orderId, id(90), id(300), id(301)]) assert.ok(!client.includes(hidden));
  }
  assert.equal(audit.size, 2);
  assert.deepEqual([...audit.values()].map(row => [row.actorId, row.section, row.stationId]),
    [[id(90), 'profiles', stationId], [id(90), 'sales', stationId]]);
  assert.doesNotMatch(JSON.stringify([...audit.values()]), /contactId|private|orderId|taskId|Minor/);
  assert.deepEqual(events, []);
});

test('lost response uses only the bound journal, missing or unverifiable receipts never claim acceptance', async () => {
  const data = reviewWorkplaceFixture();
  const { gate, api, calls, audit } = data;
  const args = await data.selected('profiles');
  gate.hideLookup = true;
  assert.deepEqual(await api.handoff(...args), { status: 'unknown' });
  assert.equal(calls.accept, 0);
  gate.hideLookup = false;
  gate.dropReply = true;
  assert.equal((await api.handoff(...args)).status, 'accepted');
  const [record] = audit.values();
  assert.ok(record);
  const lookup = data.journal.lookup;
  for (const patch of [{ actorId: id(99) }, { stationId: id(99) }, { proof: 'a'.repeat(64) },
    { state: 'closed' }, { receiptId: 'private' }, { acceptedAt: '2099-01-01T00:00:00.000Z' }]) {
    data.journal.lookup = async () => ({ ...record, ...patch });
    assert.deepEqual(await data.bind().handoff(...args), { status: 'unknown' });
  }
  data.journal.lookup = lookup;
  data.page.items = [];
  assert.equal((await api.receipt(...args)).status, 'accepted');
  assert.equal((await api.handoff(...args)).status, 'recheck');
  assert.equal(calls.accept, 1);
  assert.equal(audit.size, 1);
});

test('unconfirmed commit stays unknown across rebind until receipt readback without another mutation', async () => {
  const data = reviewWorkplaceFixture();
  const args = await data.selected('profiles');
  const accept = data.journal.acceptOnce;
  data.journal.acceptOnce = async (command, verify) => {
    await accept(command, verify);
    data.gate.hideLookup = true;
    throw Error('lost response');
  };
  assert.deepEqual(await data.bind().handoff(...args), { status: 'unknown' });
  assert.deepEqual(await data.bind().receipt(...args), { status: 'unknown' });
  data.gate.hideLookup = false;
  assert.equal((await data.bind().receipt(...args)).status, 'accepted');
  assert.equal(data.calls.accept, 1);
  assert.equal(data.audit.size, 1);
});

test('test workplace refuses forged, stale or disappeared tasks and a change during the journal wait', async () => {
  const data = reviewWorkplaceFixture();
  data.first.reasons = ['PAYOUT_MISMATCH'];
  const sale = await data.selected('sales');
  const profile = await data.selected('profiles');
  assert.equal((await data.api.handoff('profiles', profile[1], sale[2])).status, 'recheck');
  assert.equal((await data.api.handoff('sales', 'bad', sale[2])).status, 'forbidden');
  data.first.orderVersion++;
  assert.equal((await data.api.handoff(...sale)).status, 'recheck');
  const revision = await data.selected('sales');
  data.state.now += 900001;
  assert.equal((await data.api.handoff(...revision)).status, 'recheck');
  data.journal.lookup = async () => { data.page.items = []; return null; };
  assert.equal((await data.bind().handoff(...profile)).status, 'recheck');
  assert.equal(data.calls.accept, 0);
  assert.equal(data.audit.size, 0);
});

test('journal permission never follows from read access and all checks repeat around external waits', async () => {
  const data = reviewWorkplaceFixture();
  const args = await data.selected('profiles');
  data.gate.permit = false;
  assert.ok(!('proof' in (await data.api.read('profiles')).items[0]));
  assert.equal((await data.api.handoff(...args)).status, 'forbidden');
  assert.equal((await data.api.receipt(...args)).status, 'forbidden');
  data.gate.permit = true;
  data.who.user.permissions = [read, shift];
  assert.equal((await data.api.handoff(...args)).status, 'forbidden');
  data.who.user.permissions = [roster];
  data.journal.lookup = async () => { data.gate.current = false; return null; };
  assert.equal((await data.bind().handoff(...args)).status, 'forbidden');
  data.gate.current = true;
  data.journal.lookup = async () => null;
  const accept = data.journal.acceptOnce;
  data.journal.acceptOnce = async (command, verify) => {
    data.gate.permit = false;
    await accept(command, verify);
  };
  assert.equal((await data.bind().handoff(...args)).status, 'forbidden');
  assert.equal(data.audit.size, 0);
  Object.assign(data.host, { environment: 'production' });
  assert.throws(data.bind, error('REPORT_FORBIDDEN'));
});

function persistent(t: TestContext) {
  const data = reviewWorkplaceFixture();
  const directory = mkdtempSync(join(realpathSync(tmpdir()), 'cup-review-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const location = prepareTestReviewJournal(directory);
  const control = { permitted: true, reads: 0, pending: false, change: {} as Partial<ReviewDecision> };
  const expected = new Date(data.state.now).toISOString();
  const owner: TestReviewAuthority = {
    environment: 'test',
    authorized: data.journal.authorized,
    decisionsAllowed: () => control.permitted
  };
  const { reviewer, scope: reviewScope } = reviewerFixture(data.who, id(222), async prior => {
    control.reads++;
    if (control.pending) return null;
    return { key: prior.key, receiptId: prior.receiptId, decisionId: id(450), reviewerId: id(222),
      decidedAt: expected, outcome: 'resolved', ...control.change };
  }, data.state.now);
  const clock = () => data.state.now;
  const open = () => {
    const journal = openTestReviewJournal(location, owner, clock, reviewer);
    t.after(() => journal.close());
    return journal;
  };
  const bind = (journal: ReviewJournal = open()) => bindReviewWorkplace(data.host, data.who, data.pilot, journal, clock);
  const options = { enableDecisions: true as const, location, ...location.initial, authority: owner, reviewer,
    workplace: data.host, scope: data.who, pilot: data.pilot, clock };
  return { ...data, owner, reviewer, reviewScope, control, open, bind, options };
}

for (const section of ['sales', 'profiles'] as const) {
  test('durable ' + section + ' receipt stays separate from a verified independent outcome', async t => {
    const data = persistent(t);
    const { control, bind, selected, first, gate } = data;
    first.reasons = ['PAYOUT_MISMATCH'];
    const args = await selected(section);
    const one = bind(), two = bind();
    assert.equal((await one.confirmDecision(...args)).status, 'missing');
    const [sent, duplicate] = await Promise.all([one.handoff(...args), two.handoff(...args)]);
    assert.equal(sent.status, 'accepted');
    assert.deepEqual(duplicate, sent);
    assert.deepEqual(await two.decision(...args), { status: 'pending' });
    assert.equal(control.reads, 0);
    control.permitted = false;
    assert.equal((await one.confirmDecision(...args)).status, 'forbidden');
    assert.equal(control.reads, 0);
    assert.deepEqual(await two.receipt(...args), sent);
    control.permitted = true;
    control.pending = true;
    assert.equal((await one.confirmDecision(...args)).status, 'pending');
    control.pending = false;
    control.change = { outcome: section === 'sales' ? 'rejected' : 'resolved' };
    const [a, b] = await Promise.all([one.confirmDecision(...args), two.confirmDecision(...args)]);
    assert.equal(a.status, control.change.outcome);
    assert.match('receipt' in a ? a.receipt : '', /^[a-f0-9]{12}$/);
    assert.deepEqual(a, b);
    assert.doesNotMatch(JSON.stringify(a), /actorId|receiptId|decisionId|key|proof|Minor/);
    const count = control.reads;
    assert.deepEqual(await bind().decision(...args), a);
    assert.deepEqual(await bind().confirmDecision(...args), a);
    assert.equal(control.reads, count);
    assert.deepEqual(await bind().receipt(...args), sent);
    assert.equal((await one.read(section)).status, 'open'); // journal never changes the source
    gate.current = false;
    assert.equal((await two.decision(...args)).status, 'forbidden');
    gate.current = true;
    control.permitted = false;
    assert.equal((await one.decision(...args)).status, 'forbidden');
    assert.deepEqual(data.events, []);
  });
}

test('wrong revision, reviewer, proof, receipt, timestamps and owner failure never resolve a case', async t => {
  const { bind, reviewer, control, selected, state } = persistent(t);
  const args = await selected('profiles');
  const api = bind();
  await api.handoff(...args);
  for (const change of [{ receiptId: id(405) }, { reviewerId: id(90) }, { reviewerId: 'private' },
    { decisionId: 'invalid' }, { key: 'f'.repeat(64) }, { decidedAt: new Date(state.now - 1).toISOString() },
    { decidedAt: new Date(state.now + 1).toISOString() }, { outcome: 'anything' as 'resolved' }]) {
    control.change = change;
    assert.equal((await api.confirmDecision(...args)).status, 'unknown');
    assert.equal((await bind().decision(...args)).status, 'pending');
  }
  assert.equal((await api.decision('sales', args[1], args[2])).status, 'missing');
  assert.equal((await api.decision(args[0], args[1], '0'.repeat(64))).status, 'missing');
  reviewer.lookup = async () => { throw Error('private'); };
  assert.deepEqual(await bind().confirmDecision(...args), { status: 'unknown' });
  assert.equal((await bind().decision(...args)).status, 'pending');
});

test('revocation while verifying the decision blocks durable insertion and replay', async t => {
  const { reviewer, bind, control, selected } = persistent(t);
  const args = await selected('profiles');
  const read = reviewer.lookup;
  reviewer.lookup = async receipt => { const result = await read(receipt); control.permitted = false; return result; };
  const api = bind();
  await api.handoff(...args);
  assert.deepEqual(await api.confirmDecision(...args), { status: 'forbidden' });
  control.permitted = true;
  assert.equal((await bind().decision(...args)).status, 'pending');
});

test('reopening after lost acknowledgements needs no repeat handoff or decision import', async t => {
  const { bind, selected, open, control } = persistent(t);
  const args = await selected('profiles');
  const sqlite = open();
  let unreadable = false;
  const host = bind({ ...sqlite,
    async acceptOnce(...input) { await sqlite.acceptOnce(...input); unreadable = true; throw Error('lost'); },
    async lookup(command) { if (unreadable) throw Error('read outage'); return sqlite.lookup(command); },
    async decision(...input) { await sqlite.decision!(...input); throw Error('lost'); }
  });
  assert.deepEqual(await host.handoff(...args), { status: 'unknown' });
  assert.equal((await bind().receipt(...args)).status, 'accepted');
  unreadable = false;
  assert.deepEqual(await host.confirmDecision(...args), { status: 'unknown' });
  assert.equal((await bind().decision(...args)).status, 'resolved');
  assert.equal(control.reads, 1);
});

test('one independent decision cannot be attached to a second sales revision', async t => {
  const { first, selected, bind } = persistent(t);
  first.reasons = ['PAYOUT_MISMATCH'];
  const api = bind();
  const old = await selected('sales');
  await api.handoff(...old);
  assert.equal((await api.confirmDecision(...old)).status, 'resolved');
  first.orderVersion++;
  const changed = await selected('sales');
  assert.equal((await api.handoff(...changed)).status, 'accepted');
  assert.equal((await api.confirmDecision(...changed)).status, 'unknown');
  assert.equal((await bind().decision(...changed)).status, 'pending');
  assert.equal((await bind().decision(...old)).status, 'resolved');
});

test('decision read and import require separate authority even on a previously confirmed case', async t => {
  const { bind, owner, selected, control } = persistent(t);
  const permissions = { read: true, import: false };
  owner.decisionsAllowed = (_, confirm) => confirm ? permissions.import : permissions.read;
  const args = await selected('profiles'), api = bind();
  await api.handoff(...args);
  assert.equal((await api.decision(...args)).status, 'pending');
  assert.equal((await api.confirmDecision(...args)).status, 'forbidden');
  assert.equal(control.reads, 0);
  permissions.import = true;
  assert.equal((await api.confirmDecision(...args)).status, 'resolved');
  permissions.read = false;
  assert.equal((await api.confirmDecision(...args)).status, 'forbidden');
  assert.equal((await api.decision(...args)).status, 'forbidden');
  assert.equal(control.reads, 1);
});

test('a timed-out owner with a late confirmation never mutates the journal', async t => {
  const { reviewer, selected, bind } = persistent(t);
  const good = reviewer.lookup;
  let finish!: () => void;
  reviewer.lookup = async receipt => {
    await new Promise<void>(resolve => { finish = resolve; });
    return good(receipt);
  };
  const args = await selected('profiles'), api = bind();
  await api.handoff(...args);
  assert.deepEqual(await api.confirmDecision(...args), { status: 'unknown' });
  finish();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(await bind().decision(...args), { status: 'pending' });
});

test('decision permission is checked before any lookup and again after the last asynchronous read', async t => {
  const { bind, open, selected, control } = persistent(t);
  const sqlite = open(), args = await selected('profiles');
  let lookups = 0;
  const api = bind({ ...sqlite,
    async lookup(command) { lookups++; return sqlite.lookup(command); },
    async decision(...input) {
      const row = await sqlite.decision!(...input);
      control.permitted = false;
      return row;
    }
  });
  control.permitted = false;
  assert.equal((await api.decision(...args)).status, 'forbidden');
  assert.equal((await api.confirmDecision(...args)).status, 'forbidden');
  assert.equal(lookups, 0);
  control.permitted = true;
  await api.handoff(...args);
  assert.equal((await api.confirmDecision(...args)).status, 'forbidden');
  control.permitted = true;
  assert.equal((await bind().decision(...args)).status, 'resolved');
  assert.equal((await api.decision(...args)).status, 'forbidden');
});

for (const section of ['profiles', 'sales'] as const) {
  test('explicit decision host restores ' + section + ' without sending or importing again', async t => {
    const { options, selected, control, first, owner } = persistent(t);
    first.reasons = ['PAYOUT_MISMATCH'];
    const args = await selected(section);
    const permissions = { request: false, read: true };
    owner.decisionsAllowed = (_, confirm) => confirm ? permissions.request : permissions.read;
    const host = openReviewTestHost(options);
    t.after(host.close);
    assert.deepEqual(Object.keys(host.api), ['read', 'handoff', 'receipt', 'decision', 'requestReview']);
    const view = await host.api.read(section);
    assert.ok('items' in view && view.items[0]?.proof === args[2]);
    assert.deepEqual(await host.api.decision(...args), { status: 'missing' });
    const ack = await host.api.handoff(...args);
    assert.ok(ack.status === 'accepted');
    assert.deepEqual(await host.api.decision(...args), { status: 'pending', canRequest: false, receipt: ack.receipt });
    assert.equal((await host.api.requestReview(...args)).status, 'request_forbidden');
    permissions.request = true;
    assert.deepEqual(await host.api.decision(...args), { status: 'pending', canRequest: true, receipt: ack.receipt });
    assert.equal(control.reads, 0);
    control.change = { outcome: section === 'sales' ? 'rejected' : 'resolved' };
    const decision = await host.api.requestReview(...args);
    assert.equal(decision.status, control.change.outcome);
    assert.equal(control.reads, 1);
    const latest = host.exportCheckpoint();
    host.close();
    assert.throws(host.exportCheckpoint);
    assert.equal((await host.api.read(section)).status, 'session_revoked');
    assert.equal((await host.api.requestReview(...args)).status, 'session_revoked');
    permissions.request = false;
    assert.throws(() => openReviewTestHost(options));
    const next = openReviewTestHost({ ...options, ...latest });
    t.after(next.close);
    assert.deepEqual(await next.api.decision(...args), decision);
    assert.deepEqual(await next.api.receipt(...args), ack);
    permissions.read = false;
    assert.deepEqual(await next.api.decision(...args), { status: 'row_forbidden' });
    assert.equal(control.reads, 1);
  });
}

test('host rejects extra fields and changed source revision on both sides of the owner read', async t => {
  const { options, reviewer, selected, first, control, bind } = persistent(t);
  assert.throws(() => openReviewTestHost({ ...options, enableDecisions: false as true }));
  assert.throws(() => openReviewTestHost({ ...options, workplace: { ...options.workplace, environment: 'live' as 'test' } }));
  first.reasons = ['PAYOUT_MISMATCH'];
  const args = await selected('sales');
  const read = reviewer.lookup;
  reviewer.lookup = async receipt => {
    const row = await read(receipt);
    first.orderVersion++;
    return row;
  };
  const host = openReviewTestHost(options);
  t.after(host.close);
  const api = host.api;
  await api.handoff(...args);
  assert.equal((await Reflect.apply(api.requestReview, null, [...args, { outcome: 'resolved' }])).status, 'forbidden');
  assert.equal((await Reflect.apply(api.requestReview, null, ['invalid', args[1], args[2]])).status, 'forbidden');
  assert.equal(control.reads, 0);
  assert.deepEqual(await api.requestReview(...args), { status: 'recheck' });
  assert.equal(control.reads, 1);
  assert.deepEqual(await api.requestReview(...args), { status: 'recheck' });
  assert.equal(control.reads, 1);
  assert.deepEqual(await bind().decision(...args), { status: 'pending' });
});

test('closing the test host while the independent read is in flight blocks the late import', async t => {
  const { options, reviewer, selected, bind } = persistent(t);
  const args = await selected('profiles');
  const read = reviewer.lookup;
  reviewer.lookup = async receipt => {
    const decision = await read(receipt);
    host.close();
    return decision;
  };
  const host = openReviewTestHost(options);
  t.after(host.close);
  await host.api.handoff(...args);
  assert.deepEqual(await host.api.requestReview(...args), { status: 'session_revoked' });
  assert.deepEqual(await bind().decision(...args), { status: 'pending' });
});

test('cold start requires the trusted latest checkpoint, including when a stale copy has the right journal ID', async t => {
  const { options, selected, control, first } = persistent(t);
  const old = mkdtempSync(join(realpathSync(tmpdir()), 'cup-stale-'));
  t.after(() => rmSync(old, { recursive: true, force: true }));
  const db = (dir: string) => join(dir, 'cup-review.sqlite');
  const source = db(options.location.directory);
  const candidate = db(old);
  const restore = { ...options, location: { ...options.location, directory: old } };
  const host = openReviewTestHost(options);
  t.after(host.close);
  first.reasons = ['PAYOUT_MISMATCH'];
  const profile = await selected('profiles'), sale = await selected('sales');
  await host.api.handoff(...profile);
  await host.api.handoff(...sale);
  const decision = host.api.requestReview(...profile);
  assert.throws(host.exportCheckpoint);
  assert.equal((await decision).status, 'resolved');
  const early = host.exportCheckpoint();
  copyFileSync(source, candidate);
  control.change = { decisionId: id(451), outcome: 'rejected' };
  const response = await host.api.requestReview(...sale);
  assert.equal(response.status, 'rejected');
  const latest = host.exportCheckpoint();
  host.close();
  assert.equal(early.checkpoint.decisions, 1);
  assert.equal(latest.checkpoint.decisions, 2);
  assert.equal(early.checkpoint.handoffs, 2);
  assert.equal(latest.checkpoint.handoffs, 2);
  const original = readFileSync(candidate);
  assert.throws(() => openReviewTestHost({ ...restore, ...latest }));
  assert.throws(() => openReviewTestHost({ ...restore, ...latest, checkpoint: early.checkpoint }));
  assert.deepEqual(readFileSync(candidate), original);
  copyFileSync(source, candidate);
  const accepted = { ...restore, ...latest };
  for (const bad of [{ checkpoint: undefined }, { trustedDigest: undefined }, { trustedDigest: 'a'.repeat(64) },
    { checkpoint: { ...latest.checkpoint, decisions: 3 } }, { checkpoint: { ...latest.checkpoint, journalId: id(999) } }]) {
    assert.throws(() => openReviewTestHost({ ...accepted, ...bad } as typeof accepted));
  }
  const recovered = openReviewTestHost(accepted);
  t.after(recovered.close);
  assert.deepEqual(await recovered.api.decision(...sale), response);
  assert.deepEqual(recovered.exportCheckpoint(), latest);
  recovered.close();
  const valid = readFileSync(candidate);
  const changed = Buffer.from(valid);
  const offset = changed.indexOf(id(451));
  assert.ok(offset > 0);
  changed.write(id(452), offset);
  writeFileSync(candidate, changed);
  assert.throws(() => openReviewTestHost(accepted));
  valid[0] ^= 255;
  writeFileSync(candidate, valid);
  assert.throws(() => openReviewTestHost(accepted));
  assert.deepEqual(readFileSync(candidate), valid);
  assert.equal(control.reads, 2);
});

test('one denied task is removed before serialization, including after a queued operation, without hiding its peers', async t => {
  const { options, owner, task, page, gate, control } = persistent(t);
  page.items.push({ ...task, taskId: id(52) });
  let blocked = '';
  owner.decisionsAllowed = cmd => cmd.ref !== blocked;
  const host = openReviewTestHost(options);
  t.after(host.close);
  const original = await host.api.read('profiles');
  assert.ok('items' in original && original.items.length === 2);
  const [one, two] = original.items;
  assert.ok(one.ref && one.proof && two.ref && two.proof);
  const privateArgs = ['profiles', one.ref, one.proof] as const;
  const visibleArgs = ['profiles', two.ref, two.proof] as const;
  await host.api.handoff(...privateArgs);
  await host.api.requestReview(...privateArgs);
  const sent = await host.api.handoff(...visibleArgs);
  blocked = one.ref;
  const view = await host.api.read('profiles');
  assert.ok('items' in view);
  assert.deepEqual(view.items, [two]);
  assert.ok(!JSON.stringify(view).includes(one.proof));
  for (const operation of [host.api.receipt, host.api.decision, host.api.handoff, host.api.requestReview]) {
    assert.deepEqual(await operation(...privateArgs), { status: 'row_forbidden' });
  }
  assert.deepEqual(await host.api.receipt(...visibleArgs), sent);
  assert.equal(control.reads, 1);
  gate.current = false;
  assert.deepEqual(await host.api.decision(...visibleArgs), { status: 'session_revoked' });
  assert.equal((await host.api.read('profiles')).status, 'session_revoked');
  assert.equal((await host.api.read('sales')).status, 'session_revoked');
});

test('losing access to one row during an owner read prevents import while the other task remains visible', async t => {
  const { options, reviewer, owner, task, page, bind } = persistent(t);
  page.items.push({ ...task, taskId: id(52) });
  let blocked = '';
  owner.decisionsAllowed = cmd => cmd.ref !== blocked;
  const prior = reviewer.lookup;
  reviewer.lookup = async receipt => { blocked = one.ref!; return prior(receipt); };
  const host = openReviewTestHost(options);
  t.after(host.close);
  const result = await host.api.read('profiles');
  assert.ok('items' in result && result.items.length === 2);
  const [one, two] = result.items;
  assert.ok(one.ref && one.proof);
  const args = ['profiles', one.ref, one.proof] as const;
  assert.equal((await host.api.handoff(...args)).status, 'accepted');
  assert.deepEqual(await host.api.requestReview(...args), { status: 'row_forbidden' });
  const view = await host.api.read('profiles');
  assert.ok('items' in view);
  assert.deepEqual(view.items, [two]);
  blocked = '';
  assert.deepEqual(await bind().decision(...args), { status: 'pending' });
});

test('global identity, station and token revocation differ from an independent section grant', async t => {
  const { options, who, pilot, selected } = persistent(t);
  const apiHost = openReviewTestHost(options);
  t.after(apiHost.close);
  const args = await selected('profiles');
  const grants = who.user.permissions;
  who.user.permissions = [roster];
  assert.equal((await apiHost.api.read('sales')).status, 'forbidden');
  assert.equal((await apiHost.api.read('profiles')).status, 'open');
  who.user.permissions = grants;
  for (const [subject, change] of [
    [who.user, { storedRightsConfirmed: false }], [who.user, { authSource: 'header' }],
    [who.user, { roles: [] }], [who.user, { stationIds: [id(910)] }], [who.user, { id: id(905) }],
    [who, { sellerId: id(911) }], [pilot, { actorId: id(912) }], [pilot, { environment: 'live' }]
  ] as const) {
    const original = { ...subject };
    Object.assign(subject, change);
    assert.deepEqual(await apiHost.api.decision(...args), { status: 'session_revoked' });
    assert.equal((await apiHost.api.read('profiles')).status, 'session_revoked');
    assert.equal((await apiHost.api.read('sales')).status, 'session_revoked');
    Object.assign(subject, original);
  }
  assert.equal((await apiHost.api.read('profiles')).status, 'open');
});

test('loss of confirmed rights during reviewer lookup invalidates both panels without recording a decision', async t => {
  const { options, who, reviewer, selected, bind } = persistent(t);
  const original = reviewer.lookup;
  reviewer.lookup = async receipt => {
    const value = await original(receipt);
    who.user.storedRightsConfirmed = false;
    return value;
  };
  const host = openReviewTestHost(options);
  t.after(host.close);
  const args = await selected('profiles');
  await host.api.handoff(...args);
  assert.deepEqual(await host.api.requestReview(...args), { status: 'session_revoked' });
  assert.equal((await host.api.read('profiles')).status, 'session_revoked');
  assert.equal((await host.api.read('sales')).status, 'session_revoked');
  who.user.storedRightsConfirmed = true;
  assert.deepEqual(await bind().decision(...args), { status: 'pending' });
});

test('operator permission and a self-declared verdict cannot substitute for a reviewer on the host or raw journal', async t => {
  const { options, owner, selected, control, bind, state } = persistent(t);
  const spoofed = { ...owner, readVerified: async () => { throw Error('unexpected author verdict'); } };
  const host = openReviewTestHost({ ...options, authority: spoofed, reviewer: undefined });
  t.after(host.close);
  const args = await selected('profiles');
  const sent = await host.api.handoff(...args);
  assert.ok(sent.status === 'accepted');
  assert.deepEqual(await host.api.decision(...args), { status: 'pending', canRequest: false, receipt: sent.receipt });
  assert.equal((await host.api.requestReview(...args)).status, 'request_forbidden');
  const raw = openTestReviewJournal(options.location, spoofed, () => state.now);
  t.after(() => raw.close());
  assert.equal((await bind(raw).confirmDecision(...args)).status, 'forbidden');
  assert.equal(control.reads, 0);
  assert.equal(host.exportCheckpoint().checkpoint.decisions, 0);
});

for (const section of ['sales', 'profiles'] as const) {
  test('reviewer assignment, identity and station permissions are mandatory for ' + section, async t => {
    const { reviewer, reviewScope, first, options, selected, control, state, who } = persistent(t);
    first.reasons = ['PAYOUT_MISMATCH'];
    const args = await selected(section);
    const start = reviewer.current;
    let patch = {};
    reviewer.current = reference => ({ ...start(reference)!, ...patch });
    const host = openReviewTestHost(options);
    t.after(host.close);
    await host.api.handoff(...args);
    for (const [subject, diff] of [
      [reviewScope.user, { id: who.user.id }], [reviewScope.user, { roles: [Role.CLIENT] }],
      [reviewScope.user, { authSource: 'headers' }], [reviewScope.user, { storedRightsConfirmed: false }],
      [reviewScope.user, { permissions: section === 'sales' ? [shift] : [read, shift] }],
      [reviewScope.user, { stationIds: [id(301)] }], [reviewScope.user, { permissionStationScopes: {} }],
      [reviewScope, { tenantId: id(331) }], [reviewScope, { stationId: id(332) }],
      [reviewScope, { sellerId: id(333) }], [reviewScope, { day: '2030-01-16' }]
    ] as const) {
      const original = { ...subject };
      Object.assign(subject, diff);
      assert.deepEqual(await host.api.requestReview(...args), { status: 'unknown' });
      Object.assign(subject, original);
    }
    for (patch of [{ key: 'f'.repeat(64) }, { receiptId: id(700) }, { purpose: 'read' }, { environment: 'live' },
      { grantId: 'private' }, { section: section === 'sales' ? 'profiles' : 'sales' },
      { expiresAt: new Date(state.now).toISOString() }, { validFrom: new Date(state.now + 1).toISOString() }]) {
      assert.deepEqual(await host.api.requestReview(...args), { status: 'unknown' });
    }
    assert.equal(control.reads, 0);
    assert.equal(host.exportCheckpoint().checkpoint.decisions, 0);
    patch = {};
    assert.equal((await host.api.requestReview(...args)).status, 'resolved');
    assert.equal(control.reads, 1);
    const latest = host.exportCheckpoint();
    host.close();
    const restarted = openReviewTestHost({ ...options, ...latest, reviewer: undefined });
    t.after(restarted.close);
    assert.equal((await restarted.api.decision(...args)).status, 'resolved');
    control.permitted = false;
    assert.deepEqual(await restarted.api.decision(...args), { status: 'row_forbidden' });
    assert.equal(control.reads, 1);
  });
}

test('ambiguous answers and grant changes during both awaited reads cannot be accepted', async t => {
  const { reviewer, reviewScope, selected, options, state, pilot } = persistent(t);
  const args = await selected('profiles');
  const original = reviewer.lookup, assigned = reviewer.current, list = pilot.listProfiles!;
  let mode = '', changed = false;
  reviewer.current = reference => ({ ...assigned(reference)!, ...(changed ? { grantId: id(625) } : {}) });
  reviewer.lookup = async query => {
    const page = await original(query);
    const [row] = page.decisions;
    if (mode === 'revoke') reviewScope.user.storedRightsConfirmed = false;
    if (mode === 'replace') changed = true;
    if (mode === 'wrong-grant') return { ...page, grantId: id(626) };
    if (mode === 'other') return { ...page, decisions: [{ ...row, reviewerId: id(627) }] };
    if (mode === 'conflict') return { ...page, decisions: [row, { ...row, outcome: 'rejected' }] };
    if (mode === 'incomplete') return { ...page, complete: false as true };
    if (mode === 'injected') return { ...page, accepted: true };
    if (mode === 'expired') state.now += 60000;
    if (mode === 'source') mode = 'next-read';
    return page;
  };
  pilot.listProfiles = async input => {
    const page = await list(input);
    if (mode === 'next-read') reviewScope.user.storedRightsConfirmed = false;
    return page;
  };
  const now = state.now;
  const host = openReviewTestHost(options);
  t.after(host.close);
  await host.api.handoff(...args);
  for (mode of ['wrong-grant', 'other', 'conflict', 'incomplete', 'injected', 'replace', 'expired', 'revoke', 'source']) {
    assert.deepEqual(await host.api.requestReview(...args), { status: 'unknown' });
    assert.equal(host.exportCheckpoint().checkpoint.decisions, 0);
    changed = false;
    state.now = now;
    reviewScope.user.storedRightsConfirmed = true;
  }
});
