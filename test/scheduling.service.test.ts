import * as assert from 'node:assert/strict';
import { ServiceUnavailableException } from '@nestjs/common';
import { SchedulingService } from '../src/scheduling/scheduling.service';
import { MemorySchedulingStore } from '../src/scheduling/scheduling.store';
import { RequestUser } from '../src/common/rbac/request-user.interface';

const admin: RequestUser = {
  id: 'admin-1',
  roles: ['SUPER_ADMIN'] as never[],
  permissions: ['*'],
  stationIds: [],
  connectorRoutes: []
};

const stationAdmin: RequestUser = {
  id: 'station-admin-1',
  roles: ['STATION_ADMIN'] as never[],
  permissions: ['schedule:read', 'schedule:write', 'schedule:cancel'],
  stationIds: ['Lyubertsy'],
  connectorRoutes: []
};

function createInput(overrides: Record<string, unknown> = {}) {
  return {
    stationId: 'Terehovo',
    date: '2026-12-19',
    courtId: 'court-1',
    startMinute: 600,
    durationMinutes: 60,
    type: 'COURT_RENTAL' as const,
    title: 'Аренда корта · Иван',
    meta: 'Клиент ЦУП',
    paymentStatus: 'PAID' as const,
    capacity: null,
    participants: 0,
    notes: 'Комментарий',
    ...overrides
  };
}

async function expectCode(factory: () => Promise<unknown>, code: string): Promise<void> {
  await assert.rejects(factory, (error: unknown) => {
    const payload = (error as { getResponse?: () => unknown }).getResponse?.();
    return Boolean(payload && typeof payload === 'object' && (payload as { code?: string }).code === code);
  });
}

async function main(): Promise<void> {
  const store = new MemorySchedulingStore();
  const service = new SchedulingService(store);

  const initial = await service.getDay(admin, 'Terehovo', '2026-12-19');
  assert.equal(initial.resources.length, 6);
  assert.equal(initial.stations.some((item) => item.id === 'Lyubertsy'), true);
  assert.equal(initial.summary.occurrenceCount, 0);
  assert.equal(initial.summary.loadPercent, 0);
  assert.equal(initial.permissions.write, true);

  const created = await service.create(createInput(), admin, 'create-key-1');
  assert.equal(created.version, 1);
  assert.equal(created.status, 'CONFIRMED');
  assert.equal(created.source, 'CUP');
  assert.equal(created.issue, null);

  const replay = await service.create(createInput(), admin, 'create-key-1');
  assert.equal(replay.id, created.id);
  const afterReplay = await service.getDay(admin, 'Terehovo', '2026-12-19');
  assert.equal(afterReplay.summary.occurrenceCount, 1);
  await expectCode(() => service.create(createInput({ title: 'Другое' }), admin, 'create-key-1'), 'IDEMPOTENCY_KEY_REUSED');
  await expectCode(() => service.create(createInput(), admin), 'IDEMPOTENCY_KEY_REQUIRED');

  await expectCode(
    () => service.create(createInput({ startMinute: 630 }), admin, 'create-key-conflict'),
    'SCHEDULE_RESOURCE_CONFLICT'
  );
  const adjacent = await service.create(createInput({ startMinute: 660, title: 'Следующее событие' }), admin, 'create-key-2');
  assert.equal(adjacent.startMinute, 660);
  await expectCode(
    () => service.create(createInput({ courtId: 'court-99' }), admin, 'create-key-bad-court'),
    'SCHEDULE_COURT_UNKNOWN'
  );
  await expectCode(
    () => service.create(createInput({ startMinute: 615, title: 'Не по сетке' }), admin, 'create-key-bad-grid'),
    'SCHEDULE_TIME_GRID_INVALID'
  );
  await expectCode(
    () => service.create(createInput({ startMinute: 1380 }), admin, 'create-key-outside'),
    'SCHEDULE_OUTSIDE_WORKDAY'
  );

  const closure = await service.create(
    createInput({ courtId: 'court-2', startMinute: 480, durationMinutes: 120, type: 'TECHNICAL_CLOSURE', title: 'Обслуживание', paymentStatus: 'PAID' }),
    admin,
    'create-key-closure'
  );
  assert.equal(closure.paymentStatus, 'FREE');
  assert.equal(closure.capacity, null);
  assert.equal(closure.participants, 0);
  await expectCode(
    () => service.create(createInput({ courtId: 'court-2', startMinute: 540, type: 'COURT_RENTAL' }), admin, 'create-key-conflict-closure'),
    'SCHEDULE_RESOURCE_CONFLICT'
  );

  const moved = await service.update(
    created.id,
    { expectedVersion: 1, courtId: 'court-3', startMinute: 720, durationMinutes: 90 },
    admin,
    'update-key-1'
  );
  assert.equal(moved.version, 2);
  assert.equal(moved.courtId, 'court-3');
  assert.equal(moved.startMinute, 720);
  assert.equal(moved.durationMinutes, 90);
  await expectCode(
    () => service.update(created.id, { expectedVersion: 1, title: 'Старая версия' }, admin, 'update-key-stale'),
    'SCHEDULE_VERSION_CONFLICT'
  );
  await expectCode(
    () => service.update(created.id, { expectedVersion: 2, courtId: 'court-1', startMinute: 660 }, admin, 'update-key-conflict'),
    'SCHEDULE_RESOURCE_CONFLICT'
  );

  const updated = await service.update(
    created.id,
    { expectedVersion: 2, title: 'Обновлённое название', type: 'OPEN_GAME', capacity: 4, participants: 3, paymentStatus: 'PARTIAL' },
    admin,
    'update-key-2'
  );
  assert.equal(updated.title, 'Обновлённое название');
  assert.equal(updated.issueType, 'roster');
  assert.equal(updated.paymentStatus, 'PARTIAL');

  const dayWithIssues = await service.getDay(admin, 'Terehovo', '2026-12-19');
  assert.equal(dayWithIssues.summary.attentionCount, 1);
  assert.equal(dayWithIssues.summary.attention.roster, 1);
  assert.equal(dayWithIssues.summary.occurrenceCount, 3);
  assert.equal(dayWithIssues.summary.sellableMinutes, 6 * 15 * 60 - 120);
  assert.equal(dayWithIssues.summary.occupiedMinutes, 60 + 90);

  const cancelled = await service.cancel(created.id, { expectedVersion: 3, reason: 'Клиент отказался' }, admin, 'cancel-key-1');
  assert.equal(cancelled.status, 'CANCELLED');
  assert.equal(cancelled.version, 4);
  const afterCancel = await service.getDay(admin, 'Terehovo', '2026-12-19');
  assert.equal(afterCancel.summary.occurrenceCount, 2);
  assert.equal(afterCancel.occurrences.some((item) => item.id === created.id), false);
  await expectCode(
    () => service.update(created.id, { expectedVersion: 4, title: 'После отмены' }, admin, 'update-key-cancelled'),
    'SCHEDULE_OCCURRENCE_CANCELLED'
  );

  const rebooked = await service.create(
    createInput({ courtId: 'court-3', startMinute: 720, durationMinutes: 90, title: 'Повторный слот' }),
    admin,
    'create-key-rebook'
  );
  assert.equal(rebooked.courtId, 'court-3');

  const events = await service.listEvents(created.id, admin);
  assert.deepEqual(events.map((event) => event.type), ['CREATED', 'MOVED', 'UPDATED', 'CANCELLED']);
  assert.equal(events[0].actorId, 'admin-1');

  await expectCode(() => service.getDay(stationAdmin, 'Terehovo', '2026-12-19'), 'SCHEDULE_STATION_FORBIDDEN');
  const allowedStationDay = await service.getDay(stationAdmin, 'Lyubertsy', '2026-12-19');
  assert.equal(allowedStationDay.stationId, 'Lyubertsy');
  assert.equal(allowedStationDay.permissions.write, true);
  const forbiddenCreate = service.create(createInput({ stationId: 'Terehovo' }), stationAdmin, 'station-forbidden-1');
  await expectCode(() => forbiddenCreate, 'SCHEDULE_STATION_FORBIDDEN');

  const readOnly: RequestUser = {
    id: 'support-1',
    roles: ['SUPPORT'] as never[],
    permissions: ['schedule:read'],
    stationIds: [],
    connectorRoutes: []
  };
  const readOnlyDay = await service.getDay(readOnly, 'Terehovo', '2026-12-19');
  assert.equal(readOnlyDay.permissions.read, true);
  assert.equal(readOnlyDay.permissions.write, false);
  assert.equal(readOnlyDay.permissions.cancel, false);

  const race = await Promise.allSettled([
    service.create(createInput({ courtId: 'court-4', startMinute: 840, title: 'Гонка A' }), admin, 'race-a'),
    service.create(createInput({ courtId: 'court-4', startMinute: 840, title: 'Гонка B' }), admin, 'race-b')
  ]);
  assert.equal(race.filter((item) => item.status === 'fulfilled').length, 1);
  const rejected = race.find((item) => item.status === 'rejected') as PromiseRejectedResult;
  assert.equal((rejected.reason as { getResponse?: () => { code?: string } }).getResponse?.().code, 'SCHEDULE_RESOURCE_CONFLICT');

  await expectCode(
    () => service.create(createInput({ type: 'COURT_RENTAL', paymentStatus: 'FREE' }), admin, 'create-key-free'),
    'SCHEDULE_PAYMENT_STATUS_INVALID'
  );
  await expectCode(
    () => service.create(createInput({ title: '   ' }), admin, 'create-key-empty-title'),
    'SCHEDULE_TITLE_INVALID'
  );

  const adminScopedOccurrence = await service.create(
    createInput({ courtId: 'court-5', startMinute: 900, title: 'Scope check' }),
    admin,
    'scope-create'
  );
  await expectCode(
    () => service.update(adminScopedOccurrence.id, { expectedVersion: 1, title: 'Нет доступа' }, stationAdmin, 'scope-update'),
    'SCHEDULE_STATION_FORBIDDEN'
  );
  await expectCode(
    () => service.cancel(adminScopedOccurrence.id, { expectedVersion: 1 }, stationAdmin, 'scope-cancel'),
    'SCHEDULE_STATION_FORBIDDEN'
  );
  await expectCode(
    () => service.listEvents(adminScopedOccurrence.id, stationAdmin),
    'SCHEDULE_STATION_FORBIDDEN'
  );

  const idemOccurrence = await service.create(
    createInput({ courtId: 'court-6', startMinute: 960, title: 'Idem base' }),
    admin,
    'idem-base'
  );
  const updatedOnce = await service.update(
    idemOccurrence.id,
    { expectedVersion: 1, title: 'Idem update' },
    admin,
    'idem-update-key'
  );
  const updatedReplay = await service.update(
    idemOccurrence.id,
    { expectedVersion: 1, title: 'Idem update' },
    admin,
    'idem-update-key'
  );
  assert.equal(updatedReplay.version, updatedOnce.version);
  assert.equal(updatedOnce.version, 2);
  const cancelledOnce = await service.cancel(
    idemOccurrence.id,
    { expectedVersion: 2, reason: 'Idem cancel' },
    admin,
    'idem-cancel-key'
  );
  const cancelledReplay = await service.cancel(
    idemOccurrence.id,
    { expectedVersion: 2, reason: 'Idem cancel' },
    admin,
    'idem-cancel-key'
  );
  assert.equal(cancelledReplay.version, cancelledOnce.version);
  assert.equal(cancelledOnce.status, 'CANCELLED');

  // Two service instances sharing the same store must still serialize the same station/day.
  const sharedStore = new MemorySchedulingStore();
  const serviceA = new SchedulingService(sharedStore);
  const serviceB = new SchedulingService(sharedStore);
  const crossInstanceRace = await Promise.allSettled([
    serviceA.create(createInput({ courtId: 'court-6', startMinute: 1080, title: 'Инстанс A' }), admin, 'cross-a'),
    serviceB.create(createInput({ courtId: 'court-6', startMinute: 1080, title: 'Инстанс B' }), admin, 'cross-b')
  ]);
  assert.equal(crossInstanceRace.filter((item) => item.status === 'fulfilled').length, 1);
  const crossRejected = crossInstanceRace.find((item) => item.status === 'rejected') as PromiseRejectedResult;
  assert.equal(
    (crossRejected.reason as { getResponse?: () => { code?: string } }).getResponse?.().code,
    'SCHEDULE_RESOURCE_CONFLICT'
  );

  // A failed atomic commit must not leave an occurrence behind; the same key is retryable.
  const failingStore = new MemorySchedulingStore();
  const originalCommit = failingStore.commit.bind(failingStore);
  let failCommit = true;
  failingStore.commit = async (input) => {
    if (failCommit) {
      failCommit = false;
      throw new ServiceUnavailableException({
        code: 'SCHEDULING_PERSISTENCE_UNAVAILABLE',
        message: 'storage down'
      });
    }
    return originalCommit(input);
  };
  const failingService = new SchedulingService(failingStore);
  const failedInput = createInput({ courtId: 'court-5', startMinute: 1080, title: 'Сбой записи' });
  await expectCode(() => failingService.create(failedInput, admin, 'fail-key'), 'SCHEDULING_PERSISTENCE_UNAVAILABLE');
  const afterFailure = await failingService.getDay(admin, 'Terehovo', '2026-12-19');
  assert.equal(afterFailure.occurrences.some((item) => item.title === 'Сбой записи'), false);
  const retried = await failingService.create(failedInput, admin, 'fail-key');
  assert.equal(retried.title, 'Сбой записи');

  console.log('scheduling.service: ok');
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});

