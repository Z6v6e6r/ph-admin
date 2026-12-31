import * as assert from 'node:assert/strict';
import { test } from 'node:test';
import { Role } from '../src/common/rbac/role.enum';
import type { DeskScope } from '../src/pilot-desk/shift';
import { AdminOpenGameRoster, PilotRosterService, RosterDispatch, RosterError, RosterPort } from '../src/pilot-roster/roster';

const id = (n: number) => '00000000-0000-4000-8000-' + String(n).padStart(12, '0');
const tenantId = id(1), stationId = id(2), gameId = id(3), actorId = id(4), bookingId = id(5);
const read = 'game_sales.roster.read', invite = 'game_sales.roster.invite';
const key = id(80), correlation = id(90);
const day = '2030-01-16', at = (time: string) => day + 'T' + time + ':00+03:00';
const error = (code: string) => (e: unknown) => e instanceof RosterError && e.code === code;
const body = { expectedVersion: 7, applicationId: id(15), seat: 4 };

function setup() {
  const scope: DeskScope = { tenantId, stationId, day, user: {
    id: actorId, roles: [Role.STATION_ADMIN], authSource: 'token', storedRightsConfirmed: true,
    permissions: [read, invite], stationIds: [stationId], connectorRoutes: [],
    permissionStationScopes: { [read]: [stationId], [invite]: [stationId] }
  } };
  const row: AdminOpenGameRoster = {
    gameId, bookingId, stationId, courtId: id(6), status: 'recruiting', rosterVersion: 7,
    startsAt: at('18:00'), recruitmentClosesAt: at('16:00'), topUpExpiresAt: at('16:15'),
    seats: [1,2,3,4].map(seat => ({ seat, state: seat === 4 ? 'available' : 'paid', seatVersion: 1 })),
    applications: [
      ...[1,2,3].map(seat => ({ applicationId: id(10 + seat), state: 'paid' as const, seat, applicationVersion: 1 })),
      { applicationId: id(14), seat: 4, state: 'left', applicationVersion: 2 },
      { applicationId: id(15), queuePosition: 1, state: 'queued', applicationVersion: 1 }
    ]
  };
  const state = { now: Date.parse(at('15:00')), live: true, loads: 0 };
  const calls: RosterDispatch[] = [];
  const receipts = new Map<string, { fingerprint: string; rosterVersion: number }>();
  const port: RosterPort = {
    current: () => state.live,
    load: async () => { state.loads++; return { tenantId, actorId, roster: structuredClone(row) }; },
    lookup: async (_target, k) => receipts.get(k) ?? null,
    invite: async command => {
      if (command.body.expectedVersion !== row.rosterVersion) throw { status: 409 };
      calls.push(command);
      row.rosterVersion++;
      row.seats[3].state = 'invited';
      row.seats[3].seatVersion++;
      row.applications = [...row.applications.slice(0, 4), {
        applicationId: id(15), applicationVersion: 2, state: 'invited', seat: 4, expiresAt: at('15:05')
      }];
      receipts.set(command.idempotencyKey, { fingerprint: command.fingerprint, rosterVersion: row.rosterVersion });
      return structuredClone(row);
    }
  };
  const service = new PilotRosterService(port, () => state.now);
  const card = () => service.card(scope, gameId);
  const submit = (data: unknown = body, k = key) => service.invite(scope, gameId, data, k, correlation);
  return { state, scope, row, port, calls, card, submit };
}

test('one court, four paid players, fifth only in queue, covered seats cannot be resold', async () => {
  const { row, card, submit, calls } = setup();
  row.seats[3].state = 'paid';
  row.applications[3].state = 'paid';
  const full = await card();
  assert.equal(full.seats.length, 4);
  assert.equal(full.bookingId, bookingId);
  assert.equal(full.queueLength, 1);
  assert.equal(full.offer, null);
  assert.ok(!JSON.stringify(full).includes(id(15)));
  row.seats[3].state = 'covered';
  row.applications[3].state = 'left';
  assert.equal((await card()).offer, null);
  await assert.rejects(submit(), error('ROSTER_CONFLICT'));
  assert.equal(calls.length, 0);
});

test('outgoing participant leaves one vacancy, only the first applicant may be invited', async () => {
  const { row, port, card, submit, calls } = setup();
  Object.assign(row.applications[0], { customerName: 'private', paymentLink: 'unsafe' });
  row.applications = [{ applicationId: id(16), queuePosition: 2, state: 'queued', applicationVersion: 1 },
    ...row.applications];
  const view = await card();
  assert.equal(view.queueLength, 2);
  assert.equal(view.seats[3].replacement, true);
  assert.deepEqual(view.offer, body);
  assert.doesNotMatch(JSON.stringify(view), /private|unsafe/);
  for (const data of [{ ...body, seat: 2 }, { ...body, applicationId: id(16) }])
    await assert.rejects(submit(data), error('ROSTER_CONFLICT'));
  for (const data of [null, { ...body, cancelBooking: true }, { ...body, stationId }, { ...body, seat: 5 }])
    await assert.rejects(submit(data), error('ROSTER_INVALID'));
  await assert.rejects(submit(body, 'bad'), error('ROSTER_INVALID'));
  delete port.lookup;
  assert.equal((await card()).offer, null);
  await assert.rejects(submit(), error('ROSTER_FORBIDDEN'));
  assert.equal(calls.length, 0);
});

test('invitation is bound to the exact game, command, actor and source roster', async () => {
  const { card, submit, calls } = setup();
  assert.deepEqual(await submit(), { replayed: false, rosterVersion: 8 });
  assert.deepEqual(calls[0].body, body);
  assert.equal(calls[0].actorId, actorId);
  assert.equal(calls[0].stationId, stationId);
  assert.equal(calls[0].gameId, gameId);
  assert.equal(calls[0].correlationId, correlation);
  assert.equal(calls[0].idempotencyKey, key);
  const after = await card();
  assert.equal(after.bookingId, bookingId);
  assert.equal(after.seats[3].expiresAt, at('15:05'));
  assert.equal(after.offer, null);
  assert.deepEqual(await submit(), { replayed: true, rosterVersion: 8 });
  await assert.rejects(submit({ ...body, seat: 1 }), error('IDEMPOTENCY_KEY_REUSED'));
  assert.equal(calls.length, 1);
});

test('a session from another station, header, revoked actor or unrelated role is denied before read', async () => {
  for (const change of [{ stationIds: [id(77)] }, { authSource: 'headers' }, { storedRightsConfirmed: false },
    { roles: [Role.CLIENT] }, { permissionStationScopes: { [read]: [id(77)] } }, { permissions: ['*'] }]) {
    const { card, scope, state } = setup();
    Object.assign(scope.user, change);
    await assert.rejects(card(), error('ROSTER_FORBIDDEN'));
    assert.equal(state.loads, 0);
  }
  const { scope, submit, card } = setup();
  scope.user.permissionStationScopes![invite] = [id(77)];
  assert.equal((await card()).offer, null);
  await assert.rejects(submit(), error('ROSTER_FORBIDDEN'));
});

test('incomplete, contradictory and unrelated owner responses fail closed', async () => {
  const invalid = [ { gameId: id(88) }, { stationId: id(90) }, { startsAt: at('17:00') },
    { rosterVersion: 0 }, { seats: [] }, { status: 'other' } ];
  for (const change of invalid) {
    const { row, card } = setup();
    Object.assign(row, change);
    await assert.rejects(card(), error('ROSTER_INCOMPLETE'));
  }
  for (const change of [{ tenantId: id(88) }, { actorId: id(77) }]) {
    const { row, port, card } = setup();
    port.load = async () => ({ tenantId, actorId, roster: row, ...change });
    await assert.rejects(card(), error('ROSTER_INCOMPLETE'));
  }
  for (const change of [{ queuePosition: 2 }, { applicationId: id(11) }, { seat: 2 }]) {
    const { row, card } = setup();
    Object.assign(row.applications[4], change);
    await assert.rejects(card(), error('ROSTER_INCOMPLETE'));
  }
});

test('late revocation while reading or retrieving a receipt prevents access', async () => {
  const { card, port, state } = setup();
  const load = port.load;
  port.load = async t => { state.live = false; return load(t); };
  await assert.rejects(card(), error('ROSTER_FORBIDDEN'));
  const other = setup();
  other.port.lookup = async () => { other.state.live = false; return null; };
  await assert.rejects(other.submit(), error('ROSTER_FORBIDDEN'));
  assert.equal(other.calls.length, 0);
});

test('no invites at or beyond the recruitment cutoff or across an unresolved payment', async () => {
  const { state, row, submit, card, calls } = setup();
  const cutoff = Date.parse(row.recruitmentClosesAt);
  state.now = cutoff - 1;
  assert.deepEqual((await card()).offer, body);
  for (const offset of [0, 1]) {
    state.now = cutoff + offset;
    await assert.rejects(submit(), error('ROSTER_CONFLICT'));
  }
  state.now = cutoff - 600000;
  for (const status of ['draft','topup','confirmed','converted','cancelled','reconciling'] as const) {
    row.status = status;
    assert.equal((await card()).offer, null);
  }
  row.status = 'recruiting';
  row.applications[2].state = row.seats[2].state = 'pending';
  assert.equal((await card()).reconcile, true);
  assert.equal((await card()).offer, null);
  row.applications[2].state = row.seats[2].state = 'held';
  row.applications[2].expiresAt = at('15:50');
  assert.equal((await card()).offer, null);
  assert.equal(calls.length, 0);
});

test('version changed after display or raced at the command owner', async () => {
  const { row, card, submit, calls, port } = setup();
  const original = (await card()).offer!;
  row.rosterVersion++;
  await assert.rejects(submit(original), error('ROSTER_CONFLICT'));
  assert.equal(calls.length, 0);
  port.invite = async () => { throw { status: 409 }; };
  await assert.rejects(submit((await card()).offer), error('ROSTER_CONFLICT'));
  port.invite = async () => { throw { status: 403 }; };
  await assert.rejects(submit((await card()).offer), error('ROSTER_FORBIDDEN'));
});

test('two competing invitations never create two reservations', async () => {
  const { calls, submit } = setup();
  const results = await Promise.allSettled([submit(), submit(body, id(91))]);
  assert.equal(results.filter(r => r.status === 'fulfilled').length, 1);
  assert.equal(calls.length, 1);
});

test('lost reply uses the matching receipt, malformed confirmation remains uncertain', async () => {
  const { submit, calls, port } = setup();
  const dispatch = port.invite!;
  port.invite = async c => { await dispatch(c); throw Error('private'); };
  await assert.rejects(submit(), error('ROSTER_UNKNOWN'));
  assert.deepEqual(await submit(), { replayed: true, rosterVersion: 8 });
  assert.equal(calls.length, 1);
  const different = setup();
  different.port.invite = async () => ({ ...different.row, rosterVersion: 8, bookingId: id(91) });
  await assert.rejects(different.submit(), error('ROSTER_UNKNOWN'));
  different.port.lookup = async () => { throw Error('unavailable'); };
  await assert.rejects(different.submit(), error('ROSTER_UNKNOWN'));
});

test('D11 invitation reservation stops at recruitment close and expires before dispatch', async () => {
  for (const drift of ['none', 'expired', 'backwards', 'revoked']) {
    const { state, port, submit, calls } = setup();
    state.now = Date.parse(at('15:58'));
    let checks = 0;
    port.reserveInvite = async ref => {
      assert.ok(Object.isFrozen(ref));
      assert.equal(ref.issuedAt, new Date(state.now).toISOString());
      assert.equal(ref.expiresAt, new Date(at('16:00')).toISOString());
      checks++;
      if (drift === 'expired') state.now = Date.parse(at('16:00'));
      if (drift === 'backwards') state.now--;
      if (drift === 'revoked') state.live = false;
      return 'inserted';
    };
    if (drift === 'none') await submit();
    else await assert.rejects(submit(), error(drift === 'revoked' ? 'ROSTER_FORBIDDEN' : 'ROSTER_UNKNOWN'));
    assert.equal(checks, 1);
    assert.equal(calls.length, drift === 'none' ? 1 : 0);
  }
});
