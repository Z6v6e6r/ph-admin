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

function fixture(role = Role.STATION_ADMIN) {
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
  const service = new PilotAdminService(auth, persistence, { current: () => state.disabled ? undefined : route });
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
  assert.ok('review' in view);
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
  assert.ok('review' in view);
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
