import * as assert from 'node:assert/strict';
import { test } from 'node:test';
import { randomUUID } from 'node:crypto';
import type { Response } from 'express';
import { AuthPersistenceService } from '../src/auth/auth-persistence.service';
import { AuthService } from '../src/auth/auth.service';
import type { AdminRoleDefinition } from '../src/auth/auth.types';
import type { RequestUser, RequestWithUser } from '../src/common/rbac/request-user.interface';
import { Role } from '../src/common/rbac/role.enum';
import { CURRENT_ADMIN_SESSION_KEY } from '../src/common/rbac/roles.decorator';
import { gameSalesAccess } from '../src/common/rbac/game-sales-access';
import type { SellerPublication } from '../src/legal-entities/seller-publication.service';
import { PilotAdminController } from '../src/pilot-admin/pilot-admin.controller';
import { PilotAdminService, PilotBinding, PilotSession } from '../src/pilot-admin/pilot-admin.service';
import { bindCatalog } from '../src/pilot-admin/catalog-adapter';
import type { FinanceOwner } from '../src/pilot-admin/finance-adapter';
import type { FinanceRefund } from '../src/pilot-finance/finance-queue';
import { UiController } from '../src/ui/ui.controller';
import type { WorkplaceServices } from '../src/pilot-admin/workplace';

const id = (n: number) => '00000000-0000-4000-8000-' + String(n).padStart(12, '0');
const tenantId = id(2), stationId = id(3), orderId = id(8), differenceId = id(9), refundId = id(10);
const asOf = '2030-01-15T12:30:00+03:00';
const origin = 'https://cup.invalid';
const cupStationKey = 'pilot-station';
const testIdempotencyKey = '0000000000000000';
const financeKeys = ['shift.read', 'refund.read', 'refund.decide'].map(k => 'game_sales.' + k);
const profile = {
  tenantId, stationId, sellerProfileId: id(1), sellerProfileVersion: 3,
  serviceId: id(4), serviceVersion: 5, sellerId: id(5), sellerKind: 'legal_entity',
  channel: 'lk2_web', validFrom: '2030-01-01T00:00:00Z', validUntil: '2030-02-01T00:00:00Z',
  environment: 'test', acquiringRouteId: id(6), fiscalRouteId: id(7), fiscalIssuer: 'direct',
  fiscalPolicyVersion: 2, state: 'published'
};
const approve = { action: 'approve', differenceId, orderId, refundId, expectedVersion: 1 };

function fixture(role = Role.STATION_ADMIN, services?: WorkplaceServices) {
  const global = role === Role.SUPER_ADMIN;
  const stationIds = global ? [] : [cupStationKey];
  const permissions = global ? ['*'] : role === Role.MANAGER ? ['schedule:write'] : financeKeys;
  const staff: RequestUser = {
    id: 'synthetic-operator', authSource: 'token', roles: [role], roleIds: [role],
    stationIds, permissions, connectorRoutes: [],
    permissionStationScopes: Object.fromEntries((global ? ['schedule:write'] : permissions)
      .map(key => [key, global ? null : [cupStationKey]]))
  };
  const roles: AdminRoleDefinition[] = [
    { id: role, permissions, isSystem: true, name: role, stationIds, updatedAt: asOf, createdAt: asOf }
  ];
  const state = { revoked: false, db: true, active: true, disabled: false, bodyType: true,
    loseReply: false, unknown: false, crossStation: false, loop: false, drift: false, stale: false };
  const auth = {
    isEnabled: () => true,
    resolveCustomerStaff: async () => state.revoked ? undefined : staff,
    resolveUserFromRequest: async () => ({ source: 'token', user: staff }),
    hasStaffAccess: () => true
  } as unknown as AuthService;
  const persistence = { isEnabled: () => state.db, loadRoles: async () => roles } as unknown as AuthPersistenceService;
  const writes: unknown[] = [];
  const records: SellerPublication[] = [];
  const receipts = new Map<string, { fingerprint: string }>();
  const row: FinanceRefund = { refundId, orderId, version: 1, currency: 'RUB', amountMinor: 230000, status: 'requested' };
  const fail = async (): Promise<never> => { throw new Error('unexpected write'); };
  const finance: FinanceOwner = {
    desk: {
      shift: async (station, day, cursor) => ({
        stationId: state.crossStation ? id(17) : station, day,
        asOf: cursor && state.drift ? '2030-01-15T12:29:00+03:00' : asOf,
        orders: cursor ? [] : [{ orderId, version: 2, paymentStatus: 'captured', amountMinor: 250000,
          currency: 'RUB', saleScope: 'NEW_SALE_PREBLOCKED', stationId }],
        differences: cursor ? [{ orderId, differenceId, dueAt: asOf, reason: 'REFUND_UNVERIFIED',
          blockNewSale: true, assigneeRole: 'finance' }] : [],
        nextCursor: cursor && !state.loop ? null : id(14)
      }),
      refunds: async (_, cursor) => ({ refunds: cursor ? [row] : [], nextCursor: cursor ? null : id(13) }),
      refund: fail, verify: fail, recordEvidence: fail,
      async decide(refund, body, key) {
        writes.push({ refund, body, key });
        return { ...row, version: 2, status: 'approved', orderId: state.unknown ? id(29) : orderId };
      }
    },
    lookup: async (_, key) => receipts.get(key) ?? null,
    audit: async () => new Map([[refundId, [{ at: asOf, action: 'requested', version: 1, actorId: 'original-operator' }]]]),
    async deliverOnce(dispatch, send) {
      await send();
      receipts.set(dispatch.idempotencyKey, { fingerprint: dispatch.fingerprint });
      if (state.loseReply) throw new Error('upstream detail');
    }
  };
  const station = { tenantId, stationId, cupStationKey, revision: 3,
    contractVersion: 1 as const, environment: 'test' as const };
  const session: PilotSession = {
    ...station, current: () => state.active, actorId: staff.id, sellerPublisher: true,
    grants: ['game_sales.schedule.write', ...financeKeys], finance,
    seller: {
      selected: async () => profile, routes: { isApproved: async () => true },
      journal: {
        read: async () => records, append: async (_, revision, entry) => {
          if (revision !== records.length) return false;
          records.push(entry);
          return true;
        }
      },
      async deliverInOrder(accepted, send) {
        return { ...accepted, observation: await send(records[accepted.revision - 1]) };
      },
      async isAcknowledged(receipt, candidate, observation) {
        return records[receipt.revision - 1]?.commandId === receipt.commandId &&
          candidate.sellerProfileId === profile.sellerProfileId && observation.commandId === id(20);
      },
      async publishGameSaleSellerProfile(snapshot, key, trace) {
        writes.push({ snapshot, key, trace });
        return { commandId: id(20), version: 3, observedAt: asOf };
      }
    },
    catalog: bindCatalog({
      catalogView: () => ({
        stationId, station: 'Пилот', courtId: id(30), court: 'Корт', address: null,
        capacity: 4, courtKind: 'padel', category: 'Игра', direction: 'Падел', service: 'Аренда',
        receiptName: 'Корт', seller: 'Организация', sellerProfileVersion: 3,
        durationMinutes: 60, serviceVersion: 5, cancellationTerms: 'До начала',
        poolVersion: 2, expectedVersion: 0, timeZone: 'Europe/Moscow', slots: [], revision: 'r',
        acquiringRouteId: id(6)
      }),
      async publishSchedule(actor, source, draft, key, publisher) {
        assert.equal(actor.user.id, staff.id);
        assert.deepEqual(draft, { revision: 'r', selected: [0] });
        return await publisher.publish({ mode: 'PREBLOCKED', stationId: source.station.id, courtId: id(30),
          serviceId: id(4), serviceVersion: 5, directionId: id(31), categoryId: id(32),
          timeZone: 'Europe/Moscow', slots: [], poolVersion: 2, expectedVersion: 0 }, key) as
          { stationId: string; courtId: string; version: number; publishedAt: string };
      }
    }, async () => ({ tenantId, cupStationKey, station: { id: state.stale ? id(19) : stationId }, court: { id: id(30) } }),
    { publish: async (data, key) => {
      writes.push({ data, key });
      return { stationId, courtId: id(30), version: 1, publishedAt: asOf };
    } })
  };
  const route: PilotBinding = { ...station, stationName: 'Тестовая станция', enabled: true, origin, open: async () => session };
  const service = new PilotAdminService(auth, persistence, { current: () => state.disabled ? undefined : route },services);
  const headers: Record<string, string> = {
    Origin: origin, 'X-Game-Sales-Version': '1', 'Idempotency-Key': testIdempotencyKey
  };
  const req = { authSource: 'token', user: staff, query: {}, get: (name: string) => headers[name],
    is: () => state.bodyType, protocol: 'https', headers: {} } as unknown as RequestWithUser;
  const preview = async () => {
    const view = await service.preview(req, staff.id);
    if (view) headers['X-Game-Sales-Context'] = view.context;
    return view;
  };
  const run = (feature: string, body?: unknown) =>
    service.handle(req, feature, randomUUID(), body === undefined ? undefined : { body });
  return { service, run, req, auth, persistence, preview, state, headers, writes, staff, roles, session, records, route };
}

test('global admin sees a redacted prepared revision, with no inherited finance grants', async () => {
  const { preview, run, records, writes, roles, staff } = fixture(Role.SUPER_ADMIN);
  const manifest = await preview();
  assert.ok(manifest?.seller && manifest.catalog && !manifest.finance);
  const view = await run('seller');
  assert.ok('review' in view && 'expectedRevision' in view);
  assert.doesNotMatch(JSON.stringify(view), /RouteId|sellerId|tenantId|fiscal|merchant|credentials/);
  const command = { review: view.review, expectedRevision: view.expectedRevision };
  await assert.rejects(run('seller', { ...command, profile }), /INVALID/);
  await assert.rejects(run('seller', { ...command, review: 'changed' }), /RECHECK/);
  assert.deepEqual(await run('seller', command), { revision: 1, acknowledged: true });
  assert.equal(records.length, 1);
  assert.deepEqual(writes, [{ snapshot: profile, key: records[0].commandId, trace: records[0].correlationId }]);
  roles[0].stationIds = [cupStationKey];
  await assert.rejects(run('seller'), /FORBIDDEN/);
  roles[0].stationIds = [];
  staff.permissionStationScopes!['schedule:write'] = [cupStationKey];
  await assert.rejects(run('seller'), /FORBIDDEN/);
});

test('revocation while verifying the merchant prevents even the local journal append', async () => {
  const { preview, run, state, session, records, writes } = fixture(Role.SUPER_ADMIN);
  await preview();
  const view = await run('seller');
  assert.ok('review' in view && 'expectedRevision' in view);
  session.seller!.routes.isApproved = async () => { state.active = false; return true; };
  await assert.rejects(run('seller', { review: view.review, expectedRevision: view.expectedRevision }));
  assert.equal(records.length, 0);
  assert.equal(writes.length, 0);
});

test('manager can use the station catalog only and cannot swap the source binding', async () => {
  const { preview, run, state, writes, session } = fixture(Role.MANAGER);
  const view = await preview();
  assert.ok(view?.catalog && !view.finance && !view.seller);
  await assert.rejects(run('finance'), /FORBIDDEN/);
  await assert.rejects(run('seller'), /FORBIDDEN/);
  assert.doesNotMatch(JSON.stringify(await run('catalog')), /RouteId/);
  await run('catalog', { revision: 'r', selected: [0] });
  assert.equal(writes.length, 1);
  state.stale = true;
  await assert.rejects(run('catalog', { revision: 'r', selected: [0] }), /FORBIDDEN/);
  delete session.catalog;
  assert.equal(await preview(), undefined);
  assert.equal(writes.length, 1);
});

test('operator sees merged shift/refund pages, no identities, exact SDK payload and safe readback', async () => {
  const { preview, run, state, writes } = fixture();
  const view = await preview();
  assert.ok(view?.finance && !view.catalog && !view.seller);
  const result = await run('finance');
  assert.ok('cases' in result);
  assert.deepEqual(result.cases[0].refunds[0].actions, ['approve', 'reject']);
  assert.doesNotMatch(JSON.stringify(result), /actorId|original-operator|evidenceId/);
  state.loseReply = true;
  await assert.rejects(run('finance', approve), /UNAVAILABLE/);
  assert.deepEqual(await run('finance', approve), { replayed: true });
  assert.deepEqual(writes, [{ refund: refundId, body: { expectedVersion: 1, decision: 'approve' }, key: testIdempotencyKey }]);
  state.revoked = true;
  await assert.rejects(run('finance', approve), /SESSION/);
  assert.equal(writes.length, 1);
});

test('refuses old clients, foreign origins, content types, station caps and inactive owner sessions', async () => {
  const { preview, run, state, session, headers, req, writes, roles, staff } = fixture();
  await preview();
  for (const [name, value] of Object.entries({ Origin: 'https://other.invalid',
    'X-Game-Sales-Version': '2', 'X-Game-Sales-Context': 'stale', 'Idempotency-Key': '' })) {
    const before = headers[name];
    headers[name] = value;
    await assert.rejects(run('finance', approve), /FORBIDDEN|INVALID/);
    headers[name] = before;
  }
  state.bodyType = false;
  await assert.rejects(run('finance', approve), /INVALID/);
  state.bodyType = true;
  state.active = false;
  await assert.rejects(run('finance', approve), /FORBIDDEN/);
  state.active = true;
  session.stationId = id(25);
  await assert.rejects(run('finance'), /FORBIDDEN/);
  session.stationId = stationId;
  roles[0].stationIds = ['another-station'];
  await assert.rejects(run('finance', approve), /FORBIDDEN/);
  roles[0].stationIds = [cupStationKey];
  req.authSource = 'headers';
  await assert.rejects(run('finance'), /FORBIDDEN/);
  assert.throws(() => gameSalesAccess(staff, roles, session), /Forbidden/);
  req.authSource = 'token';
  state.db = false;
  await assert.rejects(run('finance'), /FORBIDDEN/);
  assert.equal(writes.length, 0);
});

test('no writes from mixed pages, cycles, unknown commands, missing owner grants or disabled binding', async () => {
  const { preview, run, state, session, route, writes } = fixture();
  await preview();
  for (const key of ['drift', 'loop', 'crossStation'] as const) {
    state[key] = true;
    await assert.rejects(run('finance', approve), /UNAVAILABLE/);
    state[key] = false;
  }
  session.grants = financeKeys.slice(0, 2);
  await assert.rejects(run('finance', approve), /FORBIDDEN/);
  session.grants = financeKeys;
  route.revision++;
  await assert.rejects(run('finance', approve), /FORBIDDEN/);
  route.revision--;
  state.disabled = true;
  await assert.rejects(run('finance', approve), /DISABLED/);
  assert.equal(writes.length, 0);
});

test('requires a correlated durable owner receipt for seller delivery and finance', async () => {
  const seller = fixture(Role.SUPER_ADMIN);
  await seller.preview();
  const view = await seller.run('seller');
  assert.ok('review' in view);
  seller.session.seller!.deliverInOrder = async () => ({
    revision: 1, commandId: id(90), observation: { commandId: id(91), version: 3, observedAt: asOf }
  });
  await assert.rejects(seller.run('seller', { review: view.review, expectedRevision: 0 }), /UNAVAILABLE/);
  assert.equal(seller.records.length, 1);
  assert.equal(seller.writes.length, 0);
  const operator = fixture();
  await operator.preview();
  operator.session.finance!.deliverOnce = async () => {};
  await assert.rejects(operator.run('finance', approve), /UNAVAILABLE/);
  assert.equal(operator.writes.length, 0);
});

test('seller receipts require a real zoned instant and durable proof for this exact publication', async () => {
  for (const observedAt of ['2030-02-31T12:00:00Z', '2030-01-15T24:00:00Z',
    '2030-01-15T12:00:00', '2030-01-15T12:00:00+24:00', '2030-01-15']) {
    const seller = fixture(Role.SUPER_ADMIN);
    await seller.preview();
    const view = await seller.run('seller');
    assert.ok('review' in view);
    seller.session.seller!.publishGameSaleSellerProfile = async () => ({ commandId: id(20), version: 3, observedAt });
    await assert.rejects(seller.run('seller', { review: view.review, expectedRevision: 0 }), /UNAVAILABLE/);
  }
  const seller = fixture(Role.SUPER_ADMIN);
  await seller.preview();
  const view = await seller.run('seller');
  assert.ok('review' in view);
  seller.session.seller!.isAcknowledged = async () => false;
  await assert.rejects(seller.run('seller', { review: view.review, expectedRevision: 0 }), /UNAVAILABLE/);
  assert.equal(seller.records.length, 1);
});

test('mismatched durable result is never reported as a successful refund', async () => {
  const { preview, run, state } = fixture();
  await preview();
  state.unknown = true;
  await assert.rejects(run('finance', approve), /UNAVAILABLE/);
});

test('controller uses mandatory current-session guard, no-store and one trace for audit', async () => {
  const { preview, service, req } = fixture();
  await preview();
  const controller = new PilotAdminController(service);
  for (const handler of [controller.read, controller.command]) {
    assert.equal(Reflect.getMetadata(CURRENT_ADMIN_SESSION_KEY, handler), true);
  }
  const headers: Record<string, string> = {};
  const response = { setHeader: (name: string, value: string) => { headers[name] = value; } } as unknown as Response;
  await controller.read(req, 'finance', response);
  assert.equal(headers['Cache-Control'], 'private, no-store');
  assert.equal(headers['X-Game-Sales-Version'], '1');
  assert.match(headers['X-Correlation-ID'], /^[0-9a-f-]{36}$/);
});

test('legacy UI loads no pilot code by default, enabled UI only includes its modules', async () => {
  const { service, auth, persistence, req, state } = fixture();
  const render = async (target: PilotAdminService) => {
    let html = '';
    const response = { setHeader: () => {}, send: (value: string) => { html = value; } } as unknown as Response;
    await new UiController(auth, target).adminPanel(req, response, {});
    assert.match(html, /client-script\/admin-panel\.js/);
    return html;
  };
  const old = await render(new PilotAdminService(auth, persistence));
  assert.doesNotMatch(old, /gameSalesPilot|pilot-finance|pilot-catalog/);
  const allowed = await render(service);
  assert.match(allowed, /gameSalesPilot/);
  assert.match(allowed, /client-script\/pilot-finance\.js/);
  assert.doesNotMatch(allowed, /pilot-catalog|acquiringRouteId/);
  state.revoked = true;
  assert.doesNotMatch(await render(service), /gameSalesPilot|pilot-finance/);
});

const workDay = '2030-01-15', serviceDay = '2030-01-16', sellerId = id(5);
type Local = NonNullable<PilotSession['workplace']>;
type DeskSource = NonNullable<Local['desk']>;
type ReportsSource = NonNullable<Local['reports']>;
type ShiftSubject = Parameters<DeskSource['load']>[0];
type SellerSubject = Parameters<ReportsSource['read']>[0];
type ShiftScope = Omit<ShiftSubject, 'actorId'> & { user: RequestUser };
type SellerScope = ShiftScope & { sellerId: string };
const subject = (s: ShiftScope) => ({ day:s.day, stationId:s.stationId, tenantId:s.tenantId, actorId:s.user.id });

// The composition root supplies these substitutes only in the isolated C08
// build. The station can supply source rows, never its own response projector.
const modules: WorkplaceServices = {
  PilotDeskService: class {
    constructor(private port: DeskSource) {}
    async list(s: ShiftScope) {
      const loaded = await this.port.load(subject(s));
      return { stationId: loaded.stationId, day: loaded.day, orders: loaded.orders.map(({orderId,version})=>({orderId,version})) };
    }
    async order(s: ShiftScope, key: string) {
      const view = await this.list(s);
      return { stationId:view.stationId, day:view.day, orderId:key, version:2, asOf };
    }
    async handoff(s: ShiftScope) {
      return { stationId, day: s.day, orderId, differenceId, destination: 'finance' };
    }
    async submit(s: ShiftScope, _: unknown, key: string) {
      await this.port.load(subject(s));
      await this.port.lookup!(subject(s),key);
      await this.port.record!({...subject(s), orderId, idempotencyKey:key, body:{reason:'initial'}});
      return { replayed:false, reviewCredit:false };
    }
  },
  PilotReportsService: class {
    constructor(private port: ReportsSource) {}
    target(s: SellerScope): SellerSubject { return { ...subject(s),sellerId:s.sellerId }; }
    async read(s: SellerScope) {
      const target = this.target(s);
      const data = await this.port.read(target) as { sellerId:string };
      return { stationId, day:s.day, sellerId:data.sellerId, canExport:true, review:'a'.repeat(64), canOpen:true };
    }
    async order(s: SellerScope) { return { stationId, day:s.day, sellerId, orderId, serviceDay }; }
    async exportRegister(s: SellerScope, review: string, correlationId: string) {
      const target = this.target(s);
      await this.port.read(target);
      await this.port.auditExport!({ ...target, correlationId, batchId:'d'.repeat(64),digest:review,asOf,entries:1 });
      return { register:{ stationId, sellerId, day:s.day, schema:'game-sales-day-v1' }, digest:'c'.repeat(64) };
    }
  }
};

function workplace() {
  const f = fixture(Role.STATION_ADMIN,modules);
  const extra = ['attendance.write', 'attendance.correct', 'reports.read', 'reports.export'].map(key => 'game_sales.' + key);
  const permissions = [...financeKeys, ...extra];
  f.staff.permissions = f.roles[0].permissions = permissions;
  f.session.grants = permissions;
  f.staff.permissionStationScopes = Object.fromEntries(permissions.map(k => [k, [cupStationKey]]));
  const order = { orderId, version: 2, stationId, paymentStatus:'captured', bookingStatus:'confirmed',
    refundStatus:'none',amountMinor:250000,currency:'RUB',saleScope:'NEW_SALE_PREBLOCKED',payerId:'private' };
  const enabled = { desk: true, finance: true, reports: true };
  const review = 'a'.repeat(64);
  const owner: NonNullable<PilotSession['workplace']> = {
    contractVersion: 1, sellerId,
    current: s => s.tenantId === tenantId && s.stationId === stationId && s.actorId === f.staff.id &&
      [workDay, serviceDay].includes(s.day) && enabled[s.feature],
    desk: {
      load: async s => ({...s,asOf, orders:[order],differences:[]}),
      lookup:async()=>null, record:async dispatch=>{f.writes.push(dispatch);return {};}
    },
    reports: {
      current:()=>true, read:async s=>({...s,privateField:'private'}),
      auditExport:async event=>{f.writes.push(event);return true;}
    }
  };
  f.session.workplace = owner;
  return { ...f, owner, enabled, review, order };
}

test('C08 opens the right service date, same-version payment and a single independently authorized refund case', async () => {
  const { preview, run, writes, enabled, order } = workplace();
  const menu = await preview();
  assert.ok(menu?.desk && menu.reports && menu.finance && !menu.attendance && !menu.canExport);
  assert.equal(menu.sellerId, sellerId);
  assert.doesNotMatch(JSON.stringify(menu), /tenantId|actorId|merchant|grantId|sellerProfileId/);
  const link = await run('reports', { op: 'order', day: workDay, orderId });
  assert.ok('serviceDay' in link && link.serviceDay === serviceDay);
  for (let count = 0; count < 2; count++) {
    const detail = await run('desk', { op: 'order', day: link.serviceDay, orderId });
    assert.ok('payment' in detail);
    assert.deepEqual(detail.payment, { paymentStatus: 'captured', amountMinor: 250000 });
  }
  const task = { day: serviceDay, orderId, differenceId };
  const handoff = await run('desk', { ...task, op: 'handoff' });
  assert.ok('destination' in handoff && handoff.destination === 'finance');
  const view = await run('desk', { ...task, op: 'case', destination: 'finance' });
  assert.ok('cases' in view && view.day === serviceDay && view.cases.length === 1);
  assert.equal(view.cases[0].refunds[0].refundId, refundId);
  await assert.rejects(run('desk', { ...task, op: 'case', destination: 'operations' }), /RECHECK/);
  await assert.rejects(run('desk', { ...task, op: 'caseSubmit', command: { ...approve, orderId: id(34) } }), /FORBIDDEN/);
  assert.equal(writes.length, 0);
  const envelope = { ...task, op: 'caseSubmit', command: approve };
  assert.deepEqual(await run('desk', envelope), { replayed: false });
  assert.deepEqual(await run('desk', envelope), { replayed: true });
  assert.equal(writes.length, 1);
  enabled.finance = false;
  await assert.rejects(run('desk', envelope), /FORBIDDEN/);
  await assert.rejects(run('finance'), /FORBIDDEN/);
  const hidden = await run('desk', {op:'order',day:serviceDay,orderId});
  assert.ok('payment' in hidden && hidden.payment===null);
  enabled.finance = true;
  order.version=7;
  await assert.rejects(run('desk', { op: 'order', day: serviceDay, orderId }), /FORBIDDEN/);
});

test('C08 switches for export, attendance and corrections are independent and require their own station permissions', async () => {
  const { preview, run, owner, review, writes, staff } = workplace();
  const mark = { op: 'submit', day: serviceDay, command: { orderId, expectedVersion: 2, action: 'present' } };
  const file = { op: 'export', day: workDay, review };
  await preview();
  const report = await run('reports', { op: 'read', day: workDay });
  assert.ok('canExport' in report && !report.canExport && report.review === null);
  await assert.rejects(run('reports', file), /FORBIDDEN/);
  await assert.rejects(run('desk', mark), /FORBIDDEN/);
  owner.attendanceEnabled = true;
  await assert.rejects(run('desk', mark), /FORBIDDEN/);
  await preview();
  await run('desk', mark);
  await assert.rejects(run('desk', { ...mark, command: { ...mark.command, action: 'correct' } }), /FORBIDDEN/);
  await assert.rejects(run('reports', file), /FORBIDDEN/);
  owner.exportEnabled = true;
  await preview();
  await run('reports', file);
  assert.equal(writes.length, 2);
  staff.permissionStationScopes!['game_sales.reports.export'] = ['unrelated'];
  assert.equal((await preview())?.canExport, false);
  await assert.rejects(run('reports', file), /FORBIDDEN/);
  assert.equal(writes.length, 2);
});

test('C08 refuses malformed dates, extra authority, foreign bindings, version drift and revoked readbacks', async () => {
  const { preview, run, owner, session, enabled, writes, state } = workplace();
  const read = { op: 'read', day: workDay };
  await preview();
  for (const patch of [{ day: '2030-02-30' }, { actorId: 'other' }, { sellerId }, { stationId }, { permission: '*' }]) {
    await assert.rejects(run('reports', { ...read, ...patch }), /INVALID/);
  }
  await assert.rejects(run('reports', { ...read, day: '2030-02-03' }), /FORBIDDEN/);
  const original = owner.reports!.read;
  owner.reports!.read = async s => ({ ...s, sellerId: id(44) });
  await assert.rejects(run('reports', read), /FORBIDDEN/);
  owner.reports!.read = async s => { enabled.reports = false; return original(s); };
  await assert.rejects(run('reports', read), /FORBIDDEN/);
  enabled.reports = true;
  session.workplace = { ...owner, contractVersion: 2 as 1 };
  const old = await preview();
  assert.ok(old?.finance && !old.reports && !old.desk && !old.sellerId);
  await assert.rejects(run('desk', { op: 'list', day: serviceDay }), /FORBIDDEN/);
  session.workplace = owner;
  session.grants = ['game_sales.shift.read'];
  const shift = await preview();
  assert.ok(shift?.desk && !shift.finance && !shift.reports && !shift.sellerId);
  const detail = await run('desk', { op: 'order', day: serviceDay, orderId });
  assert.ok('payment' in detail && detail.payment === null);
  await assert.rejects(run('desk', { op: 'handoff', day: serviceDay, orderId, differenceId }), /FORBIDDEN/);
  state.revoked = true;
  assert.equal(await preview(), undefined);
  assert.equal(writes.length, 0);
});

test('C08 does not record attendance or audit an export after a mid-request revocation', async () => {
  for (const disable of ['session', 'flag', 'grant']) {
    const { owner, enabled, preview, run, state, writes } = workplace();
    owner.attendanceEnabled = true;
    owner.desk!.lookup = async () => {
      if (disable === 'session') state.active = false;
      if (disable === 'flag') delete owner.attendanceEnabled;
      if (disable === 'grant') enabled.desk = false;
      return null;
    };
    await preview();
    await assert.rejects(run('desk', { op: 'submit', day: serviceDay,
      command: { orderId, expectedVersion: 2, action: 'present' } }), /FORBIDDEN/);
    assert.deepEqual(writes, []);
  }
  const { owner, preview, run, review, writes } = workplace();
  owner.exportEnabled = true;
  owner.reports!.read = async s => { delete owner.exportEnabled; return s; };
  await preview();
  await assert.rejects(run('reports', { op: 'export', day: workDay, review }), /FORBIDDEN/);
  assert.deepEqual(writes, []);
});

test('C08 never labels refunds, uncertainty, or cancelled bookings paid and omits private source fields', async () => {
  const { owner, preview, run, order } = workplace();
  const read = () => run('desk', { op: 'order', day: serviceDay, orderId });
  await preview();
  const report = await run('reports', { op: 'read', day: workDay });
  const list = await run('desk', { op: 'list', day: serviceDay });
  assert.doesNotMatch(JSON.stringify([report, list, await read()]), /payerId|privateField|private|actorId|tenantId/);
  for (const state of ['refunded', 'partial', 'pending', 'unknown']) {
    order.refundStatus = state;
    const value = await read();
    assert.ok('payment' in value && value.payment && value.payment.paymentStatus !== 'captured');
  }
  order.refundStatus = 'none';
  order.bookingStatus = 'cancelled';
  const cancelled = await read();
  assert.ok('payment' in cancelled && cancelled.payment?.paymentStatus === 'unknown');
  order.bookingStatus = 'confirmed';
  const load = owner.desk!.load;
  owner.desk!.load = async s => ({ ...await load(s), differences: [{ orderId, reason: 'UNKNOWN_ATTEMPT' }] });
  const ambiguous = await read();
  assert.ok('payment' in ambiguous && ambiguous.payment?.paymentStatus === 'unknown');
});
