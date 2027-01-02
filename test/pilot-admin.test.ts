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
import { bindRoster } from '../src/pilot-admin/roster-adapter';
import { invitationFingerprint, type AdminOpenGameRoster } from '../src/pilot-roster/roster';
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
const actorId = id(63);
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
    audit: async () => new Map([[refundId, [{ at: asOf, action: 'requested', version: 1, actorId: id(64) }]]]),
    async deliverOnce(dispatch, send) {
      await send();
      receipts.set(dispatch.idempotencyKey, { fingerprint: dispatch.fingerprint });
      if (state.loseReply) throw new Error('upstream detail');
    }
  };
  const station = { tenantId, stationId, cupStationKey, revision: 3,
    contractVersion: 1 as const, environment: 'test' as const };
  const session: PilotSession = {
    ...station, current: () => state.active, actorId, cupActorId: staff.id, identityRevision: 1, sellerPublisher: true,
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
        assert.equal(actor.user.id, actorId);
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
  const identity = { ...station, version: 1 as const, actorId, cupActorId: staff.id, identityRevision: 1,
    expiresAt: '2099-12-01T10:00:00.000Z', active: true };
  const route: PilotBinding = { ...station, stationName: 'Тестовая станция', enabled: true, origin,
    actorDirectory: { byCup: () => [identity], byLk2: () => [identity] }, open: async () => session };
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
  return { service, run, req, auth, persistence, preview, state, headers, writes, staff, roles, session, records, route, identity };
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
      await this.port.record!({...subject(s), orderId, idempotencyKey:key, operationId:'recordGameSaleAttendance',
        correlationId:id(65),fingerprint:'a'.repeat(64),body:{reason:'initial', expectedVersion:2,
          attendanceStatus:'present',serviceStatus:'not_provided'}});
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
  const order: Awaited<ReturnType<DeskSource['load']>>['orders'][number] & { payerId: string } = {
    orderId, version: 2, stationId, paymentStatus:'captured', bookingStatus:'confirmed',
    bookingId:id(23), courtId:id(25), startsAt: serviceDay+'T12:00:00+03:00', endsAt:serviceDay+'T13:00:00+03:00',
    serviceStatus:'not_provided', refundStatus:'none',amountMinor:250000,currency:'RUB',
    saleScope:'NEW_SALE_PREBLOCKED',payerId:'private' };
  const enabled = { desk: true, finance: true, reports: true };
  const review = 'a'.repeat(64);
  const owner: NonNullable<PilotSession['workplace']> = {
    contractVersion: 1, sellerId,
    current: s => s.tenantId === tenantId && s.stationId === stationId && s.actorId === actorId &&
      [workDay, serviceDay].includes(s.day) && enabled[s.feature],
    desk: {
      load: async s => ({...s,asOf, orders:[order],differences:[],nextCursor:null}),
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
  for (const state of ['refunded', 'partial', 'pending', 'unknown'] as const) {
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
  owner.desk!.load = async s => ({ ...await load(s), differences: [{
    orderId, reason: 'UNKNOWN_ATTEMPT',differenceId,assigneeRole:'finance',dueAt:asOf,blockNewSale:true }] });
  const ambiguous = await read();
  assert.ok('payment' in ambiguous && ambiguous.payment?.paymentStatus === 'unknown');
});

test('MVP1 requires the same active actor in both directory indexes, session and station', async () => {
  const f = fixture();
  const { identity, session, preview, route, run, writes, staff } = f;
  let opens = 0;
  route.open = async input => {
    opens++;
    assert.equal(input.actorId, actorId);
    assert.equal(input.cupActorId, staff.id);
    assert.equal(input.identityRevision, 1);
    return session;
  };
  const manifest = await preview();
  assert.ok(manifest?.finance);
  assert.doesNotMatch(JSON.stringify(manifest), /actorId|identityRevision|synthetic-operator/);
  const original = route.actorDirectory;
  const byCup = original.byCup, byLk2 = original.byLk2;
  for (const index of ['byCup', 'byLk2'] as const) {
    for (const matches of [[], [identity, identity], ...[
      { tenantId: id(82) }, { stationId: id(83) }, { environment: 'production' }, { version: 2 },
      { actorId: id(84) }, { cupActorId: 'other' }, { identityRevision: 7 }, { active: false },
      { actorId: 'not-an-actor' }, { actorId: '00000000-0000-0000-0000-000000000000' },
      { expiresAt: '2020-01-01T00:00:00.000Z' }, { expiresAt: '2099-02-31T00:00:00.000Z' },
    ].map(fields => [{ ...identity, ...fields }])]) {
      original[index] = () => matches as typeof identity[];
      assert.equal(await preview(), undefined);
      await assert.rejects(run('finance', approve), /FORBIDDEN/);
    }
    original.byCup = byCup;
    original.byLk2 = byLk2;
  }
  assert.equal(opens, 1);
  session.cupActorId = 'other';
  await assert.rejects(run('finance', approve), /FORBIDDEN/);
  session.cupActorId = staff.id;
  session.actorId = staff.id;
  await assert.rejects(run('finance', approve), /FORBIDDEN/);
  session.actorId = actorId;
  session.identityRevision = 2;
  await assert.rejects(run('finance', approve), /FORBIDDEN/);
  assert.deepEqual(writes, []);
});

test('MVP1 blocks self-approval, self-verification and aliases in the owner audit history', async () => {
  const { preview, run, session, writes, staff, roles } = fixture();
  const permissions = [...financeKeys, 'game_sales.refund.verify'];
  staff.permissions = roles[0].permissions = permissions;
  staff.permissionStationScopes!['game_sales.refund.verify'] = [cupStationKey];
  session.grants = permissions;
  const source = session.finance!;
  await preview();
  source.audit = async s => {
    assert.equal(s.actorId, actorId);
    return new Map([[refundId, [{ at: asOf, action: 'requested', version: 1, actorId }]]]);
  };
  const view = await run('finance');
  assert.ok('cases' in view);
  assert.deepEqual(view.cases[0].refunds[0].actions, []);
  await assert.rejects(run('finance', approve), /RECHECK/);
  source.audit = async () => new Map([[refundId, [{ at: asOf, action: 'requested', version: 1, actorId: staff.id }]]]);
  await assert.rejects(run('finance', approve), /UNAVAILABLE/);
  source.desk.refunds = async () => ({ nextCursor: null, refunds: [{
    orderId, refundId, status: 'pending', version: 3, amountMinor: 230000, currency: 'RUB'
  }] });
  source.audit = async () => new Map([[refundId, [
    { at: asOf, action: 'requested', version: 1, actorId: id(91) },
    { at: asOf, action: 'approved', version: 2, actorId: id(92) },
    { at: asOf, action: 'recorded', version: 3, actorId, evidenceId: id(93) },
  ]]]);
  await assert.rejects(run('finance', { ...approve, action:'verify', expectedVersion:3, evidenceId:id(94) }), /RECHECK/);
  assert.deepEqual(writes, []);
});

test('MVP1 pins the identity revision through a read, delivery guard and the last pre-record check', async () => {
  const f = fixture();
  await f.preview();
  f.session.finance!.deliverOnce = async (_, send) => {
    f.identity.active = false;
    await send();
  };
  await assert.rejects(f.run('finance', approve), /UNAVAILABLE|FORBIDDEN/);
  assert.deepEqual(f.writes, []);
  const g = workplace();
  g.owner.attendanceEnabled = true;
  await g.preview();
  g.owner.desk!.lookup = async () => { g.identity.identityRevision++; return null; };
  await assert.rejects(g.run('desk', {op:'submit',day:serviceDay,
    command:{ orderId, action:'present',expectedVersion:2 }}), /FORBIDDEN/);
  assert.deepEqual(g.writes, []);
  const h = fixture();
  await h.preview();
  h.identity.identityRevision++;
  h.session.identityRevision++;
  await assert.rejects(h.run('finance', approve), /FORBIDDEN/);
  assert.deepEqual(h.writes, []);
});

test('MVP1 uses the actual C05 and C07 services with one mapped actor, no port or history data in the browser', async () => {
  const f = fixture();
  const deskDay = '2025-01-16', reportDay = '2025-01-15';
  const startsAt = deskDay + 'T09:00:00+03:00', endsAt = deskDay + 'T10:00:00+03:00';
  const stamp = new Date(Date.now() - 1000).toISOString();
  const permission = 'game_sales.reports.read';
  const permissions = [...financeKeys, permission];
  f.staff.permissions = f.roles[0].permissions = permissions;
  f.staff.permissionStationScopes![permission] = [cupStationKey];
  f.session.grants = permissions;
  const totals = {salesMinor:250000,capturedMinor:250000,advanceMinor:250000,providedMinor:0,
    refundedMinor:0,payoutMinor:0,feeMinor:0,cancelledMinor:0,debtMinor:0};
  const item = { stationId,orderId,bookingId:id(77),courtId:id(80),version:2,startsAt,endsAt,amountMinor:250000,
    currency:'RUB',bookingStatus:'confirmed',paymentStatus:'captured',refundStatus:'none',serviceStatus:'not_provided',
    saleScope:'NEW_SALE_PREBLOCKED',payerId:'private',providerResponse:'private' } as const;
  const check = (s:ShiftSubject) => s.actorId === actorId && s.tenantId === tenantId && s.stationId === stationId;
  f.session.workplace = {
    contractVersion:1,sellerId,current:check,
    desk:{load:async s=>({...s,asOf:stamp,nextCursor:null,orders:[item],differences:[]})},
    reports:{current:check,read:async s=>({
      ...s,asOf:stamp,version:1,complete:true,ageSeconds:0,timeZone:'Europe/Moscow',currency:'RUB',
      missingSources:[],status:'open',totals,rows:[{...item,sellerId,receiptStatus:'issued',orderVersion:2,
        expectedPayoutDay:deskDay,attendanceStatus:null,debtMinor:0,status:'open',reasons:['PAYOUT_PENDING'],totals,
        entries:['sale','capture','advance'].map((kind,i)=>({entryId:id(81+i),kind,amountMinor:250000,
          occurredAt:reportDay+'T10:00:00+03:00'}))}]
    })}
  };
  assert.ok((await f.preview())?.reports);
  const summary=await f.run('reports',{op:'read',day:reportDay});
  assert.ok('canOpen' in summary && summary.canOpen && !summary.canExport);
  const link=await f.run('reports',{op:'order',day:reportDay,orderId});
  assert.ok('serviceDay' in link && link.serviceDay===deskDay);
  const detail=await f.run('desk',{op:'order',day:link.serviceDay,orderId});
  assert.ok('payment' in detail && detail.payment?.paymentStatus==='captured');
  assert.doesNotMatch(JSON.stringify([summary,link,detail]), /private|payerId|providerResponse|actorId|tenantId|entries/);
  assert.deepEqual(f.writes,[]);
});

const rosterRead = 'game_sales.roster.read', rosterInvite = 'game_sales.roster.invite';
const gameId = id(73), gameDay = '2098-12-10', key = id(91);
const readRoster = { op: 'card', day: gameDay, gameId };
const invitation = { expectedVersion: 4, applicationId: id(82), seat: 4 };
const issueInvite = { op: 'invite', day: gameDay, gameId, command: invitation };

function rosterFixture() {
  const f = fixture();
  f.headers['Idempotency-Key'] = key;
  f.staff.permissions = [rosterRead, rosterInvite];
  f.roles[0].permissions = [rosterRead, rosterInvite];
  f.session.grants = [rosterRead, rosterInvite];
  f.staff.permissionStationScopes = { [rosterRead]: [cupStationKey], [rosterInvite]: [cupStationKey] };
  const time = (hm: string) => gameDay + 'T' + hm + ':00+03:00';
  const state = { allowed: true, lose: false, foreign: false, stale: false, revokedOnLookup: false,
    noJournal: false, denyInvite: false, reads: 0, journal: 0, calls: 0, version: 4 };
  const receipt: { value: (typeof invitation & { rosterVersion: number }) | null } = { value: null };
  const read = async (target: string): Promise<AdminOpenGameRoster> => {
    state.reads++;
    assert.equal(target, gameId);
    const invited = state.version === 5 && !state.stale;
    return {
      gameId, stationId: state.foreign ? id(89) : stationId, courtId: id(74), bookingId: id(75),
      status: 'recruiting', rosterVersion: invited ? 5 : 4, startsAt: time('18:00'),
      recruitmentClosesAt: time('16:00'), topUpExpiresAt: time('16:15'),
      seats: [1,2,3,4].map(seat => ({ seat, seatVersion: 1,
        state: seat === 4 ? (invited ? 'invited' : 'available') : 'paid' })),
      applications: [
        ...[1,2,3].map(seat => ({ applicationId: id(75 + seat), applicationVersion: 1, seat,
          state: 'paid' as const, payer: 'private' })),
        { applicationId: invitation.applicationId, applicationVersion: invited ? 2 : 1,
          ...(invited ? { seat: 4, state: 'invited' as const, expiresAt: time('15:55') } :
            { state: 'queued' as const, queuePosition: 1 }) }
      ]
    };
  };
  const owner: Parameters<typeof bindRoster>[0] = {
    tenantId, stationId, actorId, environment: 'test',
    current: grant => state.allowed && !(grant === rosterInvite && state.denyInvite),
    client: {
      roster: read,
      async invite(target, body, token) {
        state.calls++;
        assert.equal(target, gameId);
        assert.equal(token, key);
        assert.deepEqual(body, invitation);
        assert.equal(state.version, invitation.expectedVersion);
        state.version++;
        receipt.value = { ...invitation, rosterVersion: state.version };
        if (state.lose) throw Error('private');
        return read(target);
      }
    },
    async lookup(target, token) {
      state.journal++;
      assert.deepEqual(target, { tenantId, stationId, actorId, gameId, day: gameDay });
      assert.equal(token, key);
      if (state.revokedOnLookup) f.state.active = false;
      if (state.noJournal) throw Error('private journal');
      return receipt.value;
    }
  };
  f.session.roster = bindRoster(owner);
  return { ...f, owner, receipt, rosterState: state };
}

test('D08 test-only roster tab needs independent explicit grants in both systems and the right identity', async () => {
  for (const change of ['production', 'foreign', 'actor', 'scope', 'role', 'token', 'upstream', 'wildcard']) {
    const f = rosterFixture();
    if (change === 'production') {
      f.session.environment = f.route.environment = 'production';
      Object.assign(f.identity, { environment: 'production' });
    }
    if (change === 'foreign') f.session.roster = bindRoster({ ...f.owner, tenantId: id(80) });
    if (change === 'actor') f.session.roster = bindRoster({ ...f.owner, actorId: id(81) });
    if (change === 'scope') f.staff.permissionStationScopes![rosterRead] = ['other'];
    if (change === 'role') f.roles[0].stationIds = ['other'];
    if (change === 'token') f.state.revoked = true;
    if (change === 'upstream') f.session.grants = [rosterInvite];
    if (change === 'wildcard') f.roles[0].permissions = ['*'];
    assert.equal(await f.preview(), undefined);
    await assert.rejects(f.run('roster', readRoster), /FORBIDDEN|SESSION/);
    assert.equal(f.rosterState.reads, 0);
  }
});

test('D08 serves only the enabled SDK, delegates an exact D02 command and projects only allowed fields', async () => {
  const f = rosterFixture();
  const view = await f.preview();
  assert.ok(view?.roster && view.rosterInvite && !view.finance && !view.desk);
  let page = '';
  await new UiController(f.auth, f.service).adminPanel(f.req, {
    setHeader() {}, send(value: string) { page = value; }
  } as unknown as Response, {});
  assert.match(page, /client-script\/pilot-roster\.js/);
  assert.doesNotMatch(page, /client-script\/pilot-(desk|finance)\.js/);
  const card = await f.run('roster', readRoster);
  assert.ok('offer' in card && 'day' in card && card.day === gameDay);
  assert.deepEqual(card.offer, invitation);
  assert.doesNotMatch(JSON.stringify(card), /private|payer|amountMinor|actorId|tenantId|applications/);
  assert.deepEqual(await f.run('roster', issueInvite),
    { rosterVersion: 5, replayed: false, day: gameDay, gameId, stationId });
  assert.equal(f.rosterState.calls, 1);
});

test('D08 lost response resolves by original owner receipt, rejecting key drift and a stale read', async () => {
  const f = rosterFixture();
  await f.preview();
  f.rosterState.lose = true;
  await assert.rejects(f.run('roster', issueInvite), /GAME_SALES_UNAVAILABLE/);
  f.rosterState.stale = true;
  await assert.rejects(f.run('roster', issueInvite), /GAME_SALES_UNAVAILABLE/);
  f.rosterState.stale = false;
  assert.deepEqual(await f.run('roster', issueInvite),
    { replayed: true, rosterVersion: 5, day: gameDay, gameId, stationId });
  await assert.rejects(f.run('roster', { ...issueInvite, command: { ...invitation, seat: 2 } }), /RECHECK/);
  assert.equal(f.rosterState.calls, 1);
  assert.equal(f.rosterState.journal, 4);
});

test('D08 missing write permission or receipt reader produces a read-only card', async () => {
  for (const source of ['session','role','owner','reader']) {
    const f = rosterFixture();
    if (source === 'session') f.session.grants = [rosterRead];
    if (source === 'role') f.roles[0].permissions = [rosterRead];
    if (source === 'owner') f.rosterState.denyInvite = true;
    if (source === 'reader') f.session.roster = bindRoster({ ...f.owner, lookup: undefined });
    const view = await f.preview();
    assert.ok(view?.roster && !view.rosterInvite);
    const card = await f.run('roster', readRoster);
    assert.ok('offer' in card && card.offer === null);
    await assert.rejects(f.run('roster', issueInvite), /FORBIDDEN/);
    assert.equal(f.rosterState.journal, 0);
    assert.equal(f.rosterState.calls, 0);
  }
});

test('D08 unknown receipt, foreign data, expired session and stale versions cannot dispatch', async () => {
  for (const reason of ['unknown', 'foreign', 'revoke', 'changed', 'version', 'receipt']) {
    const f = rosterFixture();
    await f.preview();
    if (reason === 'unknown') f.rosterState.noJournal = true;
    if (reason === 'foreign') f.rosterState.foreign = true;
    if (reason === 'revoke') f.rosterState.revokedOnLookup = true;
    if (reason === 'changed') f.session.grants = [rosterRead];
    if (reason === 'version') f.rosterState.version = 5;
    if (reason === 'receipt') f.receipt.value = { ...invitation, rosterVersion: 8 };
    await assert.rejects(f.run('roster', issueInvite), /FORBIDDEN|UNAVAILABLE|RECHECK/);
    assert.equal(f.rosterState.calls, 0);
  }
});

test('D08 rejects hidden scope, sender fields, untrusted station/day, unknown flags and GET', async () => {
  const f = rosterFixture();
  await f.preview();
  for (const body of [undefined, { ...readRoster, command: invitation }, { ...readRoster, day: '2098-02-31' },
    { ...readRoster, actorId }, { ...readRoster, stationId }, { ...readRoster, gameId: 'viva_123' },
    { ...readRoster, op: 'refund' }, { ...issueInvite, command: { ...invitation, payerId: actorId } }]) {
    await assert.rejects(f.run('roster', body), /INVALID/);
  }
  assert.equal(f.rosterState.reads, 0);
  assert.equal(f.rosterState.calls, 0);
});

const listRoster = { op: 'list', day: gameDay };
const slot = { gameId, courtId: id(74), startsAt: gameDay + 'T18:00:00+03:00', rosterVersion: 4 };

function shiftSchedule() {
  const f = rosterFixture();
  const day = { tenantId, actorId, stationId, day: gameDay as string, complete: true as const, items: [slot] };
  const state = { lists: 0, onList: () => {} };
  f.owner.list = async target => {
    assert.deepEqual(target, { tenantId, actorId, stationId, day: gameDay });
    state.lists++;
    state.onList();
    return day;
  };
  f.session.roster = bindRoster(f.owner);
  return { ...f, day, schedule: state };
}

test('D10 lists only the current staff station day in Moscow and permits read-only drill-down', async () => {
  const f = shiftSchedule();
  f.session.grants = [rosterRead];
  const early = { ...slot, gameId: id(77), startsAt: '2098-12-09T21:00:00Z' };
  f.day.items = [Object.assign({ privateNote: 'must not escape' }, slot), early];
  const manifest = await f.preview();
  assert.ok(manifest?.rosterList && !manifest.rosterInvite);
  assert.deepEqual(await f.run('roster', listRoster),
    { stationId, day: gameDay, complete: true, items: [early, slot] });
  assert.equal(f.rosterState.reads, 0);
  const card = await f.run('roster', readRoster);
  assert.ok('offer' in card && !card.offer);
  await assert.rejects(f.run('roster', issueInvite), /FORBIDDEN/);
  assert.equal(f.schedule.lists, 2);
  assert.equal(f.rosterState.calls, 0);
});

test('D10 rejects foreign, malformed, incomplete or stale day data and blocks direct ID bypass', async () => {
  for (const patch of [
    { tenantId: id(4) }, { actorId: id(5) }, { stationId: id(6) }, { day: '2098-12-11' }, { complete: false },
    { items: [slot, slot] }, { items: [{ ...slot, courtId: 'viva_123' }] },
    { items: [{ ...slot, gameId: 'viva_123' }] }, { items: [{ ...slot, rosterVersion: 0 }] },
    ...['2098-12-09T20:59:59Z', '2098-12-10T21:00:00Z', '2098-12-10T18:00:00',
      '2098-11-40T18:00:00+03:00'].map(startsAt => ({ items: [{ ...slot, startsAt }] })),
    { items: Array.from({ length: 101 }, (_, i) => ({ ...slot, gameId: id(300 + i) })) }
  ]) {
    const f = shiftSchedule();
    await f.preview();
    Object.assign(f.day, patch);
    for (const body of [listRoster, readRoster, issueInvite])
      await assert.rejects(f.run('roster', body), /UNAVAILABLE/);
    assert.equal(f.rosterState.reads + f.rosterState.calls + f.rosterState.journal, 0);
  }
  for (const patch of [{ courtId: id(92) }, { startsAt: gameDay + 'T18:01:00+03:00' }, { rosterVersion: 5 }]) {
    const f = shiftSchedule();
    await f.preview();
    f.day.items = [{ ...slot, ...patch }];
    for (const body of [readRoster, issueInvite])
      await assert.rejects(f.run('roster', body), /UNAVAILABLE/);
    assert.equal(f.rosterState.calls + f.rosterState.journal, 0);
  }
});

test('D10 distinguishes an empty day from an incomplete result and accepts exactly 100 entries', async () => {
  const f = shiftSchedule();
  await f.preview();
  f.day.items = [];
  assert.deepEqual(await f.run('roster', listRoster), { day: gameDay, stationId, complete: true, items: [] });
  for (const body of [readRoster, issueInvite]) await assert.rejects(f.run('roster', body), /FORBIDDEN/);
  assert.equal(f.rosterState.reads + f.rosterState.calls, 0);
  f.day.items = Array.from({ length: 100 }, (_, i) => ({ ...slot, gameId: id(300 + i) }));
  const result = await f.run('roster', listRoster);
  assert.ok('items' in result && result.items?.length === 100);
});

test('D10 checks revocation across list await, closed old binding, exact fields and no default grants', async () => {
  const legacy = rosterFixture();
  assert.equal((await legacy.preview())?.rosterList, undefined);
  await assert.rejects(legacy.run('roster', listRoster), /FORBIDDEN/);
  for (const kind of ['staff', 'owner', 'swap', 'session']) {
    const f = shiftSchedule();
    await f.preview();
    for (const attack of [{ tenantId }, { actorId }, { stationId }, { gameId }, { day: '2098-02-31' }, { command: invitation }])
      await assert.rejects(f.run('roster', { ...listRoster, ...attack }), /INVALID/);
    assert.equal(f.schedule.lists, 0);
    f.schedule.onList = () => {
      if (kind === 'staff') f.session.grants = [];
      if (kind === 'owner') f.rosterState.allowed = false;
      if (kind === 'swap') f.owner.list = undefined;
      if (kind === 'session') f.state.active = false;
    };
    await assert.rejects(f.run('roster', listRoster), /FORBIDDEN/);
    assert.equal(f.schedule.lists, 1);
  }
});

test('D10 same-key recovery after a day lookup preserves the first committed invitation', async () => {
  const f = shiftSchedule();
  await f.preview();
  f.rosterState.lose = true;
  await assert.rejects(f.run('roster', issueInvite), /UNAVAILABLE/);
  f.day.items = [{ ...slot, rosterVersion: 5 }];
  assert.deepEqual(await f.run('roster', issueInvite),
    { rosterVersion: 5, replayed: true, day: gameDay, gameId, stationId });
  assert.equal(f.rosterState.calls, 1);
  assert.equal(f.schedule.lists, 2);
});

function recoveryFixture() {
  const f = shiftSchedule();
  const target = { tenantId, actorId, stationId, day: gameDay, gameId };
  const time = Date.now();
  const reference = { ...target, key, fingerprint: invitationFingerprint(target, invitation),
    issuedAt: new Date(time - 5000).toISOString(), expiresAt: new Date(time + 120000).toISOString() };
  const state = { recent: 0, pending: false, onRecent: () => {}, onDirectory: () => {} };
  const directory = { tenantId, actorId, stationId, day: gameDay,
    courts: [{ courtId: slot.courtId, name: 'Панорамный корт №3', internal: 'private' }] };
  f.owner.courts = async lookup => {
    assert.deepEqual(lookup, { tenantId, actorId, stationId, day: gameDay });
    state.onDirectory();
    return directory;
  };
  f.owner.recentInvite = async lookup => {
    assert.deepEqual(lookup, target);
    state.recent++;
    state.onRecent();
    return state.pending ? reference : null;
  };
  f.session.roster = bindRoster(f.owner);
  return { ...f, reference, directory, source: state };
}

test('D10 resolves names from the authorized directory only and rejects switched or ambiguous bindings', async () => {
  const f = recoveryFixture();
  f.session.grants = [rosterRead];
  await f.preview();
  f.day.items = [Object.assign({ courtName: 'Untrusted' }, slot)];
  assert.deepEqual(await f.run('roster', listRoster), { stationId, day: gameDay, complete: true,
    items: [{ ...slot, courtName: 'Панорамный корт №3' }] });
  const result = await f.run('roster', readRoster);
  assert.ok('courtName' in result && result.courtName === 'Панорамный корт №3' && !('inviteReceipt' in result));
  assert.equal(f.source.recent, 0);
  assert.equal(f.rosterState.journal, 0);
  for (const patch of [{ tenantId: id(1) + 'x' }, { actorId: id(99) }, { stationId: id(99) },
    { day: '2098-12-11' }, { courts: [] }, { courts: [f.directory.courts[0], f.directory.courts[0]] },
    ...['', '  ', '<div>test', 'Корт\n№3', 'A'.repeat(65)].map(name => ({ courts: [{ courtId: slot.courtId, name }] }))]) {
    const bad = recoveryFixture();
    await bad.preview();
    Object.assign(bad.directory, patch);
    for (const body of [listRoster, readRoster, issueInvite])
      await assert.rejects(bad.run('roster', body), /UNAVAILABLE/);
    assert.equal(bad.rosterState.calls + bad.rosterState.reads + bad.source.recent, 0);
  }
  const revoked = recoveryFixture();
  await revoked.preview();
  revoked.source.onDirectory = () => { revoked.state.active = false; };
  await assert.rejects(revoked.run('roster', listRoster), /FORBIDDEN/);
});

test('D10 after reload reads the original owner receipt without a browser command or second dispatch', async () => {
  const f = recoveryFixture();
  await f.preview();
  f.rosterState.lose = true;
  await assert.rejects(f.run('roster', issueInvite), /UNAVAILABLE/);
  f.source.pending = true;
  f.session.roster = bindRoster(f.owner);
  f.headers['Idempotency-Key'] = id(95);
  await f.preview();
  const recovered = await f.run('roster', readRoster);
  assert.ok('inviteReceipt' in recovered && recovered.inviteReceipt === 'confirmed' && 'rosterVersion' in recovered && recovered.rosterVersion === 5);
  for (const hidden of [key, f.reference.fingerprint, invitation.applicationId, actorId, 'private'])
    assert.ok(!JSON.stringify(recovered).includes(hidden));
  assert.equal(f.rosterState.calls, 1);
  assert.equal(f.rosterState.journal, 2);
  f.headers['Idempotency-Key'] = key;
  assert.deepEqual(await f.run('roster', issueInvite),
    { rosterVersion: 5, replayed: true, day: gameDay, gameId, stationId });
  assert.equal(f.rosterState.calls, 1);
  assert.equal(f.rosterState.journal, 3);
});

test('D10 journal reference with no receipt locks every dispatch including a direct retry', async () => {
  const f = recoveryFixture();
  f.source.pending = true;
  await f.preview();
  const view = await f.run('roster', readRoster);
  assert.ok('inviteReceipt' in view && view.inviteReceipt === 'unresolved' && 'offer' in view && !view.offer);
  for (const token of [key, id(92)]) {
    f.headers['Idempotency-Key'] = token;
    await assert.rejects(f.run('roster', issueInvite), /UNAVAILABLE/);
  }
  for (const field of ['key', 'receipt', 'fingerprint', 'courtName', 'issuedAt'])
    await assert.rejects(f.run('roster', { ...readRoster, [field]: 'unsafe' }), /INVALID/);
  assert.equal(f.rosterState.calls, 0);
});

test('D10 rejects expired, foreign, reused, stale or revoked references before any new invitation', async () => {
  for (const patch of [{ key: 'bad' }, { actorId: id(99) }, { stationId: id(99) }, { tenantId: id(99) },
    { gameId: id(99) }, { day: '2098-12-11' }, { fingerprint: 'bogus' },
    { issuedAt: new Date(Date.now() + 80000).toISOString() },
    { expiresAt: new Date(Date.now() - 2000).toISOString() },
    { expiresAt: new Date(Date.now() + 900000).toISOString() }]) {
    const f = recoveryFixture();
    f.source.pending = true;
    Object.assign(f.reference, patch);
    await f.preview();
    for (const body of [readRoster, issueInvite]) await assert.rejects(f.run('roster', body), /UNAVAILABLE/);
    assert.equal(f.rosterState.calls + f.rosterState.journal, 0);
  }
  for (const reason of ['fingerprint', 'unavailable', 'stale', 'revoked', 'changed']) {
    const f = recoveryFixture();
    f.source.pending = true;
    f.receipt.value = { ...invitation, rosterVersion: 5 };
    if (reason === 'fingerprint') f.reference.fingerprint = '0'.repeat(64);
    if (reason === 'unavailable') f.rosterState.noJournal = true;
    if (reason === 'revoked') f.source.onRecent = () => { f.state.active = false; };
    if (reason === 'changed') f.source.onRecent = () => { f.owner.recentInvite = undefined; };
    await f.preview();
    await assert.rejects(f.run('roster', readRoster),
      ['revoked','changed'].includes(reason) ? /FORBIDDEN/ : /UNAVAILABLE/);
    if (reason === 'revoked' || reason === 'changed') assert.equal(f.rosterState.journal, 0);
    assert.equal(f.rosterState.calls, 0);
  }
});

test('D10 a fresh request cannot silently drop a bound journal or directory', async () => {
  for (const field of ['recentInvite', 'courts'] as const) {
    const f = recoveryFixture();
    const manifest = await f.preview();
    assert.ok(manifest?.rosterRecovery && manifest.rosterNames);
    f.session.roster = bindRoster({ ...f.owner, [field]: undefined });
    await assert.rejects(f.run('roster', readRoster), /FORBIDDEN/);
    await assert.rejects(f.run('roster', issueInvite), /FORBIDDEN/);
    assert.equal(f.rosterState.journal + f.rosterState.calls, 0);
  }
});

type Reference = Parameters<NonNullable<Parameters<typeof bindRoster>[0]['reserveInvite']>>[0];

function reservationFixture() {
  const f = shiftSchedule();
  const data = {
    reserves: 0, reads: 0, stored: null as Reference | null, onReserve: () => {}, onReadback: () => {}
  };
  f.owner.recentInvite = async target => {
    assert.deepEqual(target, { tenantId, stationId, actorId, gameId, day: gameDay });
    data.reads++;
    if (data.stored) data.onReadback();
    return data.stored;
  };
  f.owner.reserveInvite = async ref => {
    data.reserves++;
    if (data.stored) return 'existing';
    data.stored = { ...ref };
    data.onReserve();
    return 'inserted';
  };
  const bind = () => { f.session.roster = bindRoster(f.owner); };
  bind();
  return { ...f, data, bind };
}

test('D11 inserts the scoped reference before the only dispatch and restores through a new binding', async () => {
  const f = reservationFixture();
  const view = await f.preview();
  assert.ok(view?.rosterRecovery && view.rosterReservation);
  const target = { tenantId, stationId, actorId, gameId, day: gameDay };
  const start = Date.now();
  f.data.onReserve = () => {
    assert.equal(f.rosterState.calls, 0);
    assert.equal(f.rosterState.journal, 1);
  };
  const result = await f.run('roster', issueInvite);
  assert.deepEqual(result, { rosterVersion: 5, replayed: false, day: gameDay, gameId, stationId });
  const issued = Date.parse(f.data.stored!.issuedAt);
  assert.ok(issued >= start && issued <= Date.now());
  assert.deepEqual(f.data.stored, { ...target, key, fingerprint: invitationFingerprint(target, invitation),
    issuedAt: new Date(issued).toISOString(), expiresAt: new Date(issued + 300000).toISOString() });
  assert.equal(f.data.reads, 2);
  assert.equal(f.schedule.lists, 2);
  f.bind();
  const card = await f.run('roster', readRoster);
  assert.ok('inviteReceipt' in card && card.inviteReceipt === 'confirmed');
  for (const hidden of [actorId, tenantId, key, f.data.stored!.fingerprint, invitation.applicationId])
    assert.ok(!JSON.stringify([result, card]).includes(hidden));
  assert.deepEqual(await f.run('roster', issueInvite), { ...result, replayed: true });
  assert.equal(f.data.reserves, 1);
  assert.equal(f.rosterState.calls, 1);
});

test('D11 concurrent submissions elect one sender', async () => {
  const f = reservationFixture();
  let unblock!: () => void;
  const barrier = new Promise<void>(resolve => { unblock = resolve; });
  const reserve = f.owner.reserveInvite!;
  let waiting = 0;
  f.owner.reserveInvite = async ref => {
    if (++waiting === 2) unblock();
    await barrier;
    return reserve(ref);
  };
  f.bind();
  await f.preview();
  const submits = await Promise.allSettled([f.run('roster', issueInvite), f.run('roster', issueInvite)]);
  assert.equal(waiting, 2);
  assert.equal(f.data.reserves, 2);
  assert.equal(f.rosterState.calls, 1);
  assert.equal(submits.filter(r => r.status === 'fulfilled' && 'replayed' in r.value && !r.value.replayed).length, 1);
  for (const r of submits) if (r.status === 'rejected') assert.match(r.reason.message, /UNAVAILABLE/);
});

test('D11 duplicate, lost reservation or missing readback cannot send, even after expiry or key change', async () => {
  for (const kind of ['existing', 'lost', 'missing', 'changed', 'malformed', 'absent']) {
    const f = reservationFixture();
    f.owner.reserveInvite = async ref => {
      f.data.reserves++;
      if (kind !== 'missing' && kind !== 'absent') f.data.stored = { ...ref };
      if (kind === 'lost' || kind === 'absent') throw Error('private');
      if (kind === 'changed') f.data.stored = { ...ref, fingerprint: '0'.repeat(64) };
      if (kind === 'malformed') return 'ok' as 'inserted';
      return kind === 'existing' ? 'existing' : 'inserted';
    };
    f.bind();
    await f.preview();
    await assert.rejects(f.run('roster', issueInvite), /UNAVAILABLE/);
    assert.equal(f.rosterState.journal, 2);
    if (f.data.stored) {
      f.bind();
      for (const token of [key, id(92)]) {
        f.headers['Idempotency-Key'] = token;
        await assert.rejects(f.run('roster', issueInvite), /UNAVAILABLE/);
      }
      f.data.stored = { ...f.data.stored, issuedAt: new Date(Date.now() - 300001).toISOString(),
        expiresAt: new Date(Date.now() - 1).toISOString() };
      await assert.rejects(f.run('roster', issueInvite), /UNAVAILABLE/);
    }
    assert.equal(f.data.reserves, 1);
    assert.equal(f.rosterState.calls, 0);
  }
});

test('D11 reconciles committed keys on a lost response at either hop and never replays the invitation', async () => {
  for (const kind of ['existing', 'reserve', 'invite', 'unconfirmed']) {
    const f = reservationFixture();
    if (kind === 'invite' || kind === 'unconfirmed') {
      f.rosterState.lose = true;
      if (kind === 'unconfirmed') {
        const send = f.owner.client.invite!;
        f.owner.client.invite = async (...args) => {
          try { return await send(...args); } finally { f.receipt.value = null; }
        };
      }
    } else {
      f.owner.reserveInvite = async ref => {
        f.data.stored = ref;
        f.rosterState.version = 5;
        f.receipt.value = { ...invitation, rosterVersion: 5 };
        if (kind === 'reserve') throw Error('reply lost');
        return 'existing';
      };
    }
    f.bind();
    await f.preview();
    if (kind === 'unconfirmed') {
      await assert.rejects(f.run('roster', issueInvite), /UNAVAILABLE/);
      const card = await f.run('roster', readRoster);
      assert.ok('inviteReceipt' in card && card.inviteReceipt === 'unresolved' && 'offer' in card && !card.offer);
      await assert.rejects(f.run('roster', issueInvite), /UNAVAILABLE/);
    } else {
      assert.deepEqual(await f.run('roster', issueInvite),
        { rosterVersion: 5, replayed: true, day: gameDay, gameId, stationId });
    }
    if (kind === 'invite') {
      assert.equal(f.rosterState.journal, 2);
      f.bind();
      f.headers['Idempotency-Key'] = id(96);
      await f.preview();
      const card = await f.run('roster', readRoster);
      assert.ok('inviteReceipt' in card && card.inviteReceipt === 'confirmed' &&
        'rosterVersion' in card && card.rosterVersion === 5);
      assert.equal(f.rosterState.journal, 3);
      assert.equal(f.data.reserves, 1);
    }
    assert.equal(f.rosterState.calls, kind === 'invite' || kind === 'unconfirmed' ? 1 : 0);
  }
});

test('D11 rechecks both grants, station day, actor, court and roster after the journal wait', async () => {
  for (const reason of ['session','access','actor','station','day','slot','revision','port','client','readback']) {
    const f = reservationFixture();
    f.data.onReserve = () => {
      if (reason === 'session') f.state.active = false;
      if (reason === 'access') f.rosterState.denyInvite = true;
      if (reason === 'actor') Object.assign(f.owner, { actorId: id(85) });
      if (reason === 'station') Object.assign(f.owner, { stationId: id(86) });
      if (reason === 'day') f.day.day = '2098-12-11';
      if (reason === 'slot') f.day.items = [{ ...slot, courtId: id(87) }];
      if (reason === 'revision') f.rosterState.version = 5;
      if (reason === 'port') f.owner.reserveInvite = undefined;
      if (reason === 'client') f.owner.client.invite = async () => { throw Error('unexpected'); };
      if (reason === 'readback') f.data.onReadback = () => { f.state.active = false; };
    };
    await f.preview();
    await assert.rejects(f.run('roster', issueInvite), /FORBIDDEN|UNAVAILABLE|RECHECK/);
    assert.equal(f.data.reserves, 1);
    assert.equal(f.rosterState.calls, 0);
  }
});

test('D11 refuses a partial binding, stale panel, revoked grants and ineligible requests before reservation', async () => {
  for (const missing of ['list','lookup','recentInvite'] as const) {
    const f = reservationFixture();
    f.owner[missing] = undefined;
    f.bind();
    assert.equal(await f.preview(), undefined);
    await assert.rejects(f.run('roster', issueInvite), /FORBIDDEN/);
    assert.equal(f.data.reserves, 0);
  }
  for (const reason of ['downgrade','rights','stale','wrong-day','unknown']) {
    const f = reservationFixture();
    await f.preview();
    if (reason === 'downgrade') { f.owner.reserveInvite = undefined; f.bind(); }
    if (reason === 'rights') f.session.grants = [rosterRead];
    if (reason === 'stale') f.rosterState.version = 5;
    if (reason === 'wrong-day') f.day.day = '2098-12-11';
    if (reason === 'unknown') f.rosterState.noJournal = true;
    await assert.rejects(f.run('roster', issueInvite), /FORBIDDEN|UNAVAILABLE|RECHECK/);
    assert.equal(f.data.reserves + f.rosterState.calls, 0);
  }
});

test('D11 changing the reservation capability inside a request invalidates the unchanged session', async () => {
  const f = reservationFixture();
  const bound = { ...f.session.roster! };
  f.session.roster = bound;
  assert.ok((await f.preview())?.rosterReservation);
  // Only the capability changes while the shift list is in flight. All other grants stay active.
  f.schedule.onList = () => { delete bound.reserveInvite; };
  await assert.rejects(f.run('roster', issueInvite), /GAME_SALES_FORBIDDEN/);
  assert.equal(f.schedule.lists, 1);
  assert.equal(f.data.reads + f.data.reserves + f.rosterState.journal + f.rosterState.calls, 0);
});

function financialRoster() {
  const f = shiftSchedule();
  const permissions = [rosterRead, 'game_sales.shift.read', 'game_sales.refund.read'];
  f.staff.permissions = f.roles[0].permissions = f.session.grants = permissions;
  f.staff.permissionStationScopes = Object.fromEntries(permissions.map(p => [p, [cupStationKey]]));
  const item = { orderId, kind: 'TOPUP', currency: 'RUB', reason: 'LATE_CAPTURE', amountMinor: 400000 } as const;
  const snapshot = { tenantId, stationId, gameId, rosterVersion: 4, items: [item] };
  const flow = { active: true, reads: 0, afterRead: () => {} };
  const before = f.owner.client.roster;
  f.owner.client.roster = async target => {
    const data = await before(target);
    return { ...data, status: 'reconciling',
      seats: data.seats.map(s => s.seat <= 2 ? s : { ...s, state: 'covered' }),
      applications: data.applications.slice(0, 2) };
  };
  const roster = f.session.roster = bindRoster(f.owner);
  const review = {
    tenantId, stationId, actorId, environment: 'test' as const, roster,
    current: (target: { gameId: string; day: string }) =>
      flow.active && target.gameId === gameId && target.day === gameDay,
    read: async (target: { rosterVersion: number }) => {
      flow.reads++;
      assert.deepEqual(target, { tenantId, stationId, gameId, actorId, day: gameDay, rosterVersion: 4 });
      flow.afterRead();
      return snapshot;
    }
  };
  Object.assign(f.session, { topUpReview: review });
  const reply: Record<string, string> = {};
  const endpoint = new PilotAdminController(f.service);
  const load = () => endpoint.command(f.req, 'roster', {
    setHeader(name: string, value: string) { reply[name] = value; }
  } as unknown as Response, readRoster);
  return { ...f, flow, review, snapshot, load, reply };
}

test('financial roster rechecks a resolved top-up even at the same revision through the existing POST card', async () => {
  const f = financialRoster();
  const view = await f.preview();
  assert.ok(view?.rosterList && !view.rosterInvite);
  assert.doesNotMatch(JSON.stringify(view), /topUpReview|amountMinor|LATE_CAPTURE/);
  const first = await f.load();
  assert.ok(first && typeof first === 'object' && 'topUpReview' in first);
  assert.deepEqual(first.topUpReview, { reason: 'LATE_CAPTURE', amountMinor: 400000 });
  assert.doesNotMatch(JSON.stringify(first), /tenantId|orderId|actorId|payerId|private/);
  assert.equal(f.reply['Cache-Control'], 'private, no-store');
  assert.equal(f.reply['X-Game-Sales-Version'], '1');
  f.snapshot.items = [];
  const refreshed = await f.load();
  assert.doesNotMatch(JSON.stringify(refreshed), /topUpReview|amountMinor|LATE_CAPTURE/);
  assert.equal(f.flow.reads, 2);
  assert.equal(f.rosterState.reads, 2);
  await f.run('roster', listRoster);
  await assert.rejects(f.run('roster', issueInvite), /FORBIDDEN/);
  for (const extra of [{ topUpReview: true }, { command: invitation }, { day: '2098-02-31' }, { gameId: 'viva_123' }])
    await assert.rejects(f.run('roster', { ...readRoster, ...extra }), /INVALID/);
  assert.equal(f.flow.reads, 2);
  assert.equal(f.rosterState.calls + f.writes.length, 0);
});

test('financial card rejects missing, mismatched and revoked test bindings without falling back to the regular roster', async () => {
  for (const change of ['missing', 'station', 'actor', 'tenant', 'production', 'port', 'role', 'invite', 'revoked',
    'duringList', 'duringRead', 'replace', 'failed', 'conflict']) {
    const f = financialRoster();
    await f.preview();
    if (change === 'missing') Reflect.deleteProperty(f.session, 'topUpReview');
    if (change === 'station') f.review.stationId = id(27);
    if (change === 'actor') f.review.actorId = id(27);
    if (change === 'tenant') f.review.tenantId = id(27);
    if (change === 'production') Object.assign(f.review, { environment: 'production' });
    if (change === 'port') f.review.roster = bindRoster(f.owner);
    if (change === 'role') f.staff.permissionStationScopes!['game_sales.refund.read'] = ['other'];
    if (change === 'invite') {
      f.session.grants = f.staff.permissions = f.roles[0].permissions = [...f.session.grants, rosterInvite];
      f.staff.permissionStationScopes![rosterInvite] = [cupStationKey];
    }
    if (change === 'revoked') f.flow.active = false;
    if (change === 'duringList') f.schedule.onList = () => { f.state.active = false; };
    if (change === 'duringRead') f.flow.afterRead = () => { f.state.active = false; };
    if (change === 'replace') f.flow.afterRead = () => { Object.assign(f.session, { topUpReview: { ...f.review } }); };
    if (change === 'failed') f.flow.afterRead = () => { throw Error('private payment reference'); };
    if (change === 'conflict') f.snapshot.rosterVersion++;
    await assert.rejects(f.load(), /GAME_SALES_(FORBIDDEN|UNAVAILABLE)/, change);
    assert.equal(f.flow.reads, ['duringRead', 'replace', 'failed', 'conflict'].includes(change) ? 1 : 0, change);
    assert.equal(f.rosterState.calls + f.writes.length, 0);
  }
});
