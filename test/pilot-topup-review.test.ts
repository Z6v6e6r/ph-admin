import * as assert from 'node:assert/strict';
import { test } from 'node:test';
import { Role } from '../src/common/rbac/role.enum';
import { bindRoster } from '../src/pilot-admin/roster-adapter';
import { readTestTopUpCard, type TopUpReviewOwner } from '../src/pilot-admin/topup-review';
import type { FinanceScope } from '../src/pilot-finance/finance-queue';
import type { AdminOpenGameRoster } from '../src/pilot-roster/roster';

const id = (n: number) => '00000000-0000-4000-8000-' + String(n).padStart(12, '0');
const tenantId = id(1), stationId = id(2), gameId = id(3), actorId = id(4), courtId = id(5);
const grants = ['game_sales.shift.read', 'game_sales.refund.read', 'game_sales.roster.read'];
const day = '2030-01-16', at = (time: string) => day + 'T' + time + ':00+03:00';

function setup(paid = 2) {
  const scope: FinanceScope = { tenantId, stationId, day, user: {
    id: actorId, roles: [Role.STATION_ADMIN], authSource: 'token', storedRightsConfirmed: true,
    permissions: [...grants], stationIds: [stationId], connectorRoutes: [],
    permissionStationScopes: Object.fromEntries(grants.map(key => [key, [stationId]]))
  } };
  const row: AdminOpenGameRoster = {
    gameId, bookingId: id(6), stationId, courtId, status: 'reconciling', rosterVersion: 7,
    startsAt: at('18:00'), recruitmentClosesAt: at('16:00'), topUpExpiresAt: at('16:15'),
    seats: [1,2,3,4].map(seat => ({ seat, state: seat <= paid ? 'paid' : 'covered', seatVersion: 1 })),
    applications: [1,2].slice(0, paid).map(seat => ({ applicationId: id(10 + seat), state: 'paid', seat, applicationVersion: 1 }))
  };
  const state = { enabled: true, listed: true, reads: 0, afterRead: () => {} };
  const item = { orderId: id(80), kind: 'TOPUP', reason: 'LATE_CAPTURE', amountMinor: 5000, currency: 'RUB' } as const;
  const snapshot = { tenantId, stationId, gameId, rosterVersion: row.rosterVersion, items: [item] };
  const roster = bindRoster({
    tenantId, stationId, actorId, environment: 'test', current: () => true,
    client: { roster: async () => row },
    list: async target => ({ ...target, complete: true, items: state.listed ?
      [{ gameId, courtId, rosterVersion: row.rosterVersion, startsAt: row.startsAt }] : [] })
  });
  const owner: TopUpReviewOwner = {
    tenantId, stationId, actorId, environment: 'test', roster,
    current: target => state.enabled && target.gameId === gameId && target.day === day && target.actorId === actorId,
    read: async target => {
      assert.deepEqual(target, { tenantId, stationId, actorId, day, gameId, rosterVersion: row.rosterVersion });
      state.reads++;
      state.afterRead();
      return snapshot;
    }
  };
  return { scope, owner, row, state, item, snapshot, read: () => readTestTopUpCard(owner, scope, gameId) };
}

test('the financial shift can distinguish an unallocated late capture from an unknown original attempt', async () => {
  for (const paid of [2, 1]) for (const reason of ['LATE_CAPTURE', 'UNKNOWN_ATTEMPT']) {
    const { read, item, state } = setup(paid);
    Object.assign(item, { reason });
    const card = await read();
    assert.deepEqual(card.topUpReview, { reason, amountMinor: 5000 });
    assert.equal(card.offer, null);
    assert.equal(card.seats.filter(s => s.state === 'paid').length, paid);
    assert.equal(card.seats.filter(s => s.state === 'covered').length, 4 - paid);
    assert.equal(state.reads, 1);
    for (const value of [item.orderId, tenantId, actorId, 'attemptId', 'payerId', 'orderId'])
      assert.equal(JSON.stringify(card).includes(value), false);
  }
});

test('an empty snapshot does not invent an incident for a reconciling or confirmed roster', async () => {
  const { snapshot, read, row } = setup();
  snapshot.items = [];
  assert.ok(!('topUpReview' in await read()));
  row.status = 'confirmed';
  assert.ok(!('topUpReview' in await read()));
});

test('require an active staff token, all three station grants and a listed game before reading finance', async () => {
  for (const skip of [...grants, 'day', 'list', 'staff', 'station', 'actor', 'tenant', 'test', 'revoked', 'origin']) {
    const { read, state, scope, owner } = setup();
    if (grants.includes(skip)) scope.user.permissionStationScopes![skip] = [id(7)];
    if (skip === 'day') scope.day = '2030-01-17';
    if (skip === 'list') state.listed = false;
    if (skip === 'staff') scope.user.roles = [Role.CLIENT];
    if (skip === 'station') owner.stationId = id(7);
    if (skip === 'actor') owner.actorId = id(7);
    if (skip === 'tenant') owner.tenantId = id(7);
    if (skip === 'test') Object.assign(owner, { environment: 'production' });
    if (skip === 'revoked') state.enabled = false;
    if (skip === 'origin') scope.user.authSource = 'headers';
    await assert.rejects(read());
    assert.equal(state.reads, 0);
  }
});

test('recheck permissions, session and reader identity after the financial observation', async () => {
  for (const skip of [...grants, 'session', 'actor', 'reader', 'tenant', 'day', 'station', 'malformed']) {
    const { state, scope, owner, read } = setup();
    state.afterRead = () => {
      if (grants.includes(skip)) scope.user.permissions = grants.filter(p => p !== skip);
      if (skip === 'malformed') Object.assign(scope.user.permissionStationScopes!, { [grants[2]]: stationId });
      if (skip === 'session') state.enabled = false;
      if (skip === 'actor') scope.user.id = id(77);
      if (skip === 'reader') owner.read = async () => { throw Error('private'); };
      if (skip === 'tenant') scope.tenantId = id(7);
      if (skip === 'station') scope.stationId = id(7);
      if (skip === 'day') scope.day = '2030-01-17';
    };
    await assert.rejects(read(), /Forbidden/);
    assert.equal(state.reads, 1);
  }
});

test('reject an ambiguous or mislabeled observation without returning a partial card or owner details', async () => {
  for (const patch of [{ tenantId: id(77) }, { stationId: id(77) }, { gameId: id(77) }, { rosterVersion: 6 },
    { rosterVersion: 8 }, { items: null }, { items: new Array(1) }, { payerId: 'private' }]) {
    const { read, snapshot } = setup();
    Object.assign(snapshot, patch);
    await assert.rejects(read(), /Service Unavailable/);
  }
  for (const patch of [{ orderId: '' }, { amountMinor: 1.5 }, { amountMinor: 0 }, { amountMinor: 10000001 },
    { reason: 'RETRY' }, { kind: 'SEAT' }, { currency: 'USD' }, { attemptId: 'private' }]) {
    const { read, item } = setup();
    Object.assign(item, patch);
    await assert.rejects(read(), /Service Unavailable/);
  }
  const { row, snapshot, item, owner, read } = setup();
  snapshot.items.push(item);
  await assert.rejects(read(), /Service Unavailable/);
  snapshot.items.pop();
  row.status = 'topup';
  await assert.rejects(read(), /Service Unavailable/);
  row.status = 'reconciling';
  row.seats = row.seats.map(s => s.state === 'covered' ? { ...s, state: 'available' } : s);
  await assert.rejects(read(), /Service Unavailable/);
  owner.read = async () => { throw Error('private'); };
  await assert.rejects(read(), /Service Unavailable/);
});
