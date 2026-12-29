import * as assert from 'node:assert/strict';
import { test } from 'node:test';
import { Role } from '../src/common/rbac/role.enum';
import type { RequestUser } from '../src/common/rbac/request-user.interface';
import { DeskSource, PreblockedDesk } from '../src/scheduling/preblocked-desk';
import { SchedulingController } from '../src/scheduling/scheduling.controller';
import { SchedulingService } from '../src/scheduling/scheduling.service';
import { MemorySchedulingStore } from '../src/scheduling/scheduling.store';

const stationId = 'Yasenevo';
const slot = { date: '2099-01-15', startMinute: 600, durationMinutes: 60 };
const input = { ...slot, stationId, courtId: 'court-1', title: 'Резерв ЛК2', type: 'COURT_RENTAL' as const };
const command = { ...input, deskPoolVersion: 4 };
const key = ['lk2desk', 'synthetic-1'].join('.');
const user: RequestUser = { id: 'desk', authSource: 'token', storedRightsConfirmed: true,
  roles: [Role.STATION_ADMIN], permissions: ['schedule:read', 'schedule:write', 'schedule:cancel'],
  stationIds: [stationId, 'Lyubertsy'], connectorRoutes: [] };
const uuid = (n: number) => '00000000-0000-4000-8000-' + String(n).padStart(12, '0');
const receipt = { holdId: uuid(10), quoteId: uuid(11), version: 1, expiresAt: '2099-01-15T09:50:00+03:00' };
const observation = { state: 'AVAILABLE', protection: 'VERIFIED', validUntil: receipt.expiresAt, poolVersion: 4 } as const;

function setup(store = new MemorySchedulingStore()) {
  const calls: unknown[] = [];
  const operator = { tenantId: uuid(1), subject: user.id, holdStationIds: [uuid(2)],
    async hold(body: unknown, id: string): Promise<unknown> { calls.push({ body, id }); return receipt; } };
  const source: DeskSource = {
    binding: { mode: 'PREBLOCKED', tenantId: uuid(1), stationId: uuid(2), courtId: uuid(3),
      cupStationId: stationId, cupCourtId: input.courtId, poolVersion: 4, slots: [{ ...slot }] },
    observe: () => observation, operator: () => operator
  };
  const service = new SchedulingService(store, undefined, new PreblockedDesk(source));
  const controller = new SchedulingController(service);
  const day = () => service.getDay(user, stationId, slot.date);
  return { calls, operator, source, service, controller, day, store };
}

function code(expected: string) {
  return (error: unknown) => (error as { getResponse?: () => { code?: string } }).getResponse?.().code === expected;
}
const conflict = code('SCHEDULE_DESK_CONFLICT');

test('existing POST returns only an expiring LK2 hold, never creates a CUP occurrence or local receipt', async () => {
  const { controller, day, calls, store, source } = setup();
  source.binding.courtId = uuid(9);
  source.binding.slots[0].startMinute = 660;
  assert.equal((await day()).deskWindows?.[0].canHold, true);
  assert.deepEqual(await controller.create(command, key, user), { state: 'HELD', expiresAt: receipt.expiresAt });
  assert.deepEqual(calls, [{ body: { stationId: uuid(2), courtId: uuid(3), poolVersion: 4,
    startsAt: '2099-01-15T10:00:00+03:00', endsAt: '2099-01-15T11:00:00+03:00' }, id: key }]);
  assert.equal((await day()).occurrences.length, 0);
  assert.ok(!await store.findIdempotency(user.id, key));
  assert.ok(!JSON.stringify(await day()).includes(uuid(2)));
});

test('legacy create, partial overlaps, technical closures and moves are blocked. Adjacent and other calendars work', async () => {
  const { controller, service, calls } = setup();
  for (const change of [{}, { startMinute: 570 }, { startMinute: 630 },
    { startMinute: 540, durationMinutes: 180 }, { type: 'TECHNICAL_CLOSURE' as const }]) {
    await assert.rejects(controller.create({ ...input, ...change }, 'legacy', user), conflict);
  }
  const old = await service.create({ ...input, startMinute: 540 }, user, 'before');
  await assert.rejects(service.create({ ...input, stationId: 'yasenevo' }, { ...user, stationIds: [] }, 'alias'), conflict);
  await service.create({ ...input, startMinute: 660 }, user, 'after');
  await service.create({ ...input, courtId: 'court-2' }, user, 'other-court');
  await service.create({ ...input, stationId: 'Lyubertsy' }, user, 'other-station');
  const tomorrow = await service.create({ ...input, date: '2099-01-16' }, user, 'other-date');
  await assert.rejects(service.update(old.id, { expectedVersion: 1, durationMinutes: 90 }, user, 'extend'), conflict);
  await assert.rejects(service.update(tomorrow.id, { expectedVersion: 1, date: slot.date }, user, 'move'), conflict);
  await service.update(old.id, { expectedVersion: 1, title: 'Редакция' }, user, 'edit');
  await service.cancel(old.id, { expectedVersion: 2, reason: 'Проверка' }, user, 'cancel');
  assert.equal(calls.length, 0);
});

test('missing adapter, stale parameters, lost intent and injected price or notes never fall back', async () => {
  const { store, controller, calls } = setup();
  const off = new SchedulingController(new SchedulingService(store));
  await assert.rejects(off.create(command, key, user), conflict);
  await assert.rejects(off.create(input, key, user), code('IDEMPOTENCY_KEY_REQUIRED'));
  for (const change of [{ deskPoolVersion: 3 }, { stationId: 'Lyubertsy' }, { courtId: 'court-2' },
    { durationMinutes: 30 }, { startMinute: 570 }]) {
    await assert.rejects(controller.create({ ...command, ...change }, key, user), conflict);
  }
  for (const change of [{ paymentStatus: 'PAID' as const }, { notes: 'extra' }, { title: 'extra' }]) {
    await assert.rejects(controller.create({ ...command, ...change }, key, user), code('SCHEDULE_DESK_INVALID'));
  }
  await assert.rejects(controller.create(command, undefined, user), code('SCHEDULE_DESK_INVALID'));
  assert.equal(calls.length, 0);
  assert.equal((await store.listByDay(stationId, slot.date)).length, 0);
});

test('both verified CUP and matching tenant, subject and station grant are mandatory', async () => {
  const { controller, source, operator, calls, day } = setup();
  for (const change of [{ authSource: 'headers' as const }, { roles: [] }, { storedRightsConfirmed: false },
    { authSource: undefined }, { roles: [Role.CLIENT] }, { storedRightsConfirmed: undefined }, { stationIds: [] }]) {
    await assert.rejects(controller.create(command, key, { ...user, ...change }), code('SCHEDULE_DESK_FORBIDDEN'));
  }
  await assert.rejects(controller.create(command, key, { ...user,
    permissionStationScopes: { 'schedule:write': ['Lyubertsy'] } }), code('SCHEDULE_STATION_FORBIDDEN'));
  for (const change of [{ subject: 'another' }, { tenantId: uuid(9) }, { holdStationIds: [] }]) {
    source.operator = () => ({ ...operator, ...change });
    await assert.rejects(controller.create(command, key, user), code('SCHEDULE_DESK_FORBIDDEN'));
    assert.equal((await day()).deskWindows?.[0].canHold, false);
  }
  source.operator = () => undefined;
  await assert.rejects(controller.create(command, key, user), code('SCHEDULE_DESK_FORBIDDEN'));
  assert.equal(calls.length, 0);
});

test('unknown, stale or lost proof, unconfirmed owner data and technical closes keep the guard', async () => {
  const { controller, source, calls, day } = setup();
  for (const change of [{ state: 'CLOSED' }, { state: 'BOOKED' }, { state: 'HELD' }, { state: 'CONFLICT' },
    { protection: 'LOST' }, { protection: 'UNKNOWN' }, { poolVersion: 3 }, { validUntil: '2000-01-01T10:00:00Z' }] as const) {
    source.observe = () => ({ ...observation, ...change });
    const view = await day();
    assert.equal(view.deskWindows?.[0].canHold, false);
    await assert.rejects(controller.create(command, key, user), conflict);
    await assert.rejects(controller.create(input, 'local', user), conflict);
  }
  source.observe = () => { throw new Error('unavailable'); };
  assert.equal((await day()).deskWindows?.[0].state, 'CONFLICT');
  await assert.rejects(controller.create(command, key, user), conflict);
  assert.equal(calls.length, 0);
});

test('old order conflict is shown once. A legacy technical closure cannot be removed or converted', async () => {
  for (const type of ['COURT_RENTAL', 'TECHNICAL_CLOSURE'] as const) {
    const store = new MemorySchedulingStore();
    const before = new SchedulingService(store);
    const old = await before.create({ ...input, type }, user, 'old');
    const { day, service, controller, calls } = setup(store);
    const view = await day();
    assert.equal(view.occurrences.length, 1);
    assert.equal(view.occurrences[0].deskConflict, true);
    assert.equal(view.deskWindows, undefined);
    assert.equal(view.summary.occupiedMinutes, type === 'COURT_RENTAL' ? 60 : 0);
    await assert.rejects(controller.create(command, key, user), conflict);
    await assert.rejects(service.update(old.id, { expectedVersion: 1, type: 'COURT_RENTAL', paymentStatus: 'UNPAID' },
      user, 'convert'), conflict);
    await assert.rejects(service.update(old.id, { expectedVersion: 1, startMinute: 840 }, user, 'move'), conflict);
    if (type === 'TECHNICAL_CLOSURE') await assert.rejects(service.cancel(old.id, { expectedVersion: 1 }, user, 'remove'), conflict);
    else await service.cancel(old.id, { expectedVersion: 1 }, user, 'cancel');
    assert.equal(calls.length, 0);
  }
});

test('player and desk contend at one synthetic capacity owner in either order', async () => {
  for (const playerFirst of [true, false]) {
    const { operator, controller, day } = setup();
    let winner: string | undefined;
    let release!: () => void;
    const turn = new Promise<void>(resolve => { release = resolve; });
    async function acquire(actor: string) {
      if ((actor === 'player') !== playerFirst) await turn;
      if (winner) throw Object.assign(new Error('occupied'), { status: 409 });
      winner = actor;
      release();
      return receipt;
    }
    operator.hold = () => acquire('desk');
    const [desk, player] = await Promise.allSettled([controller.create(command, key, user), acquire('player')]);
    assert.equal(winner, playerFirst ? 'player' : 'desk');
    assert.equal(desk.status, playerFirst ? 'rejected' : 'fulfilled');
    assert.equal(player.status, playerFirst ? 'fulfilled' : 'rejected');
    if (desk.status === 'rejected') assert.ok(conflict(desk.reason));
    assert.equal((await day()).occurrences.length, 0);
  }
});

test('lost response can replay only with the same owner key and subject. Malformed receipts stay uncertain', async () => {
  const { operator, controller, day, source } = setup();
  const ids: string[] = [];
  operator.hold = async (_, id) => {
    ids.push(id);
    if (ids.length === 1) throw new Error('lost');
    return receipt;
  };
  const uncertain = code('SCHEDULE_DESK_UNKNOWN');
  await assert.rejects(controller.create(command, key, user), uncertain);
  await assert.rejects(controller.create(input, 'local', user), conflict);
  source.observe = () => ({ ...observation, state: 'HELD', replay: { key, subject: user.id } });
  assert.ok(!JSON.stringify(await day()).includes(key));
  await assert.rejects(controller.create(command, key + '2', user), conflict);
  assert.deepEqual(await controller.create(command, key, user), { state: 'HELD', expiresAt: receipt.expiresAt });
  assert.deepEqual(ids, [key, key]);
  source.observe = () => observation;
  for (const malformed of [null, {}, { ...receipt, version: 0 }, { ...receipt, expiresAt: '2000-01-01T01:00:00Z' },
    { ...receipt, holdId: 'invalid' }, { ...receipt, quoteId: 'invalid' }, { ...receipt, quoteId: receipt.holdId },
    { ...receipt, extra: true }]) {
    operator.hold = async () => malformed;
    await assert.rejects(controller.create(command, key, user), uncertain);
  }
  assert.equal((await day()).occurrences.length, 0);
});

test('one partial legacy conflict counts only the uncovered minutes and one warning', async () => {
  const store = new MemorySchedulingStore();
  await new SchedulingService(store).create({ ...input, startMinute: 630, paymentStatus: 'PAID' }, user, 'old');
  const { day } = setup(store);
  const view = await day();
  assert.equal(view.occurrences.length, 1);
  assert.equal(view.summary.occupiedMinutes, 60);
  assert.equal(view.summary.attentionCount, 1);
  assert.deepEqual(view.deskWindows, [{ courtId: 'court-1', startMinute: 600, durationMinutes: 30,
    poolVersion: 4, state: 'CONFLICT', canHold: false }]);
});

test('ambiguous windows and invalid bindings fail before any command', () => {
  const { source, store } = setup();
  const make = () => new SchedulingService(store, undefined, new PreblockedDesk(source));
  source.binding.slots.push({ ...slot, startMinute: 630 });
  assert.throws(make, /SCHEDULE_DESK_OVERLAP/);
  source.binding.slots[1].startMinute = 660;
  assert.doesNotThrow(make);
  source.binding.poolVersion = 0;
  assert.throws(make, /SCHEDULE_DESK_BINDING_INVALID/);
});

test('a write-only delegate learns no title, time or booking identifier from legacy conflicts', async () => {
  const store = new MemorySchedulingStore();
  const old = await new SchedulingService(store).create({ ...input, title: 'Закрытая запись', startMinute: 570 },
    user, 'old');
  const { controller, calls } = setup(store);
  await assert.rejects(controller.create(command, key, { ...user, permissions: ['schedule:write'] }), error => {
    const body = (error as { getResponse(): unknown }).getResponse();
    assert.deepEqual(body, { code: 'SCHEDULE_DESK_CONFLICT', message: 'Окно ЛК2 недоступно. Обновите расписание.' });
    for (const secret of [old.id, old.title, '09:30']) assert.ok(!JSON.stringify(error).includes(secret));
    return true;
  });
  assert.equal(calls.length, 0);
});

test('impossible dates, rollover and invalid or missing offsets invalidate both proof and receipt', async () => {
  const { controller, day, calls, source, operator } = setup();
  for (const invalid of ['2099-02-31T12:00:00Z', '2099-02-29T12:00:00Z', '2099-01-15T24:00:00+03:00',
    '2099-01-15T12:00:00', '2099-01-15T12:00:00+14:01', '2099-01-15T12:00:00+03:60']) {
    source.observe = () => ({ ...observation, validUntil: invalid });
    assert.equal((await day()).deskWindows?.[0].state, 'CONFLICT');
    await assert.rejects(controller.create(command, key, user), conflict);
    source.observe = () => observation;
    operator.hold = async () => ({ ...receipt, expiresAt: invalid });
    await assert.rejects(controller.create(command, key, user), code('SCHEDULE_DESK_UNKNOWN'));
  }
  assert.equal(calls.length, 0);
  const expiresAt = '2096-02-29T12:00:00.123Z';
  operator.hold = async () => ({ ...receipt, expiresAt });
  assert.deepEqual(await controller.create(command, key, user), { state: 'HELD', expiresAt });
});
