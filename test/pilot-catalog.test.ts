import * as assert from 'node:assert/strict';
import { test } from 'node:test';
import { Role } from '../src/common/rbac/role.enum';
import {
  CatalogBinding, CatalogError, CatalogOperator, catalogView, prepareSchedule, publishSchedule
} from '../src/pilot-catalog/pilot-catalog';

const id = (n: number) => '00000000-0000-4000-8000-' + String(n).padStart(12, '0');
const now = Date.parse('2030-01-15T12:00:00+03:00');
const slot = {
  startsAt: '2030-01-16T18:00:00+03:00', endsAt: '2030-01-16T19:30:00+03:00',
  amountMinor: 800000, currency: 'RUB' as const, priceVersion: 2
};
const actor: CatalogOperator = {
  tenantId: id(2), scheduleWriteStationIds: [id(3)],
  user: {
    id: 'editor', roles: [Role.STATION_ADMIN], authSource: 'token', storedRightsConfirmed: true,
    permissions: ['schedule:write'], stationIds: ['Yasenevo'], connectorRoutes: []
  }
};
const binding: CatalogBinding = {
  tenantId: id(2), cupStationKey: 'Yasenevo', mode: 'PREBLOCKED', poolVersion: 1, expectedVersion: 0,
  station: { id: id(3), title: 'Тестовая станция', address: null, version: 3,
    publicationStatus: 'PUBLISHED', timezone: 'Europe/Moscow' },
  court: { id: id(13), title: 'Корт А', stationId: id(3), kind: 'Крытый', capacity: 4, enabled: true },
  category: { id: id(21), sportId: id(23), title: 'Падел' },
  direction: { id: id(22), categoryId: id(21), title: 'Закрытая игра', enabled: true },
  service: { id: id(4), version: 5, title: 'Игра', directionId: id(22), courtId: id(13),
    receiptName: 'Аренда корта', durationMinutes: 90, state: 'published',
    cancellationTerms: 'Отмена по условиям продажи', unit: 'whole_court' },
  profile: {
    sellerProfileId: id(1), sellerProfileVersion: 3, tenantId: id(2), stationId: id(3),
    serviceVersion: 5, serviceId: id(4), channel: 'lk2_web', validFrom: '2030-01-01T00:00:00Z',
    validUntil: '2030-02-01T00:00:00Z', state: 'published'
  },
  sellerDisplayName: 'Тестовый продавец', slots: [slot]
};
const draft = { revision: catalogView(actor, binding).revision, selected: [0] };
const receipt = { stationId: id(3), courtId: id(13), version: 1, publishedAt: '2030-01-15T09:00:00Z' };
const rejects = (code: string) => (error: unknown) => error instanceof CatalogError && error.code === code;

test('LK2 #835 schedule fixture is projected exactly and secrets of server bindings stay private', () => {
  const view = catalogView(actor, binding);
  assert.equal(view.sellerProfileVersion, 3);
  assert.equal('profile' in view || 'tenantId' in view || 'sellerProfileId' in view, false);
  assert.deepEqual(prepareSchedule(actor, binding, draft, now), {
    stationId: id(3), courtId: id(13), serviceId: id(4), serviceVersion: 5,
    categoryId: id(21), directionId: id(22), poolVersion: 1, expectedVersion: 0,
    timeZone: 'Europe/Moscow', slots: [slot], mode: 'PREBLOCKED'
  });
});

test('both current staff permission scope and LK2 station grant are mandatory on each use', () => {
  for (const patch of [
    { roles: [] }, { roles: [Role.CLIENT] }, { permissions: [] }, { storedRightsConfirmed: false },
    { storedRightsConfirmed: undefined }, { authSource: 'headers' as const }, { stationIds: [] },
    { stationIds: ['Other'] }, { permissionStationScopes: { 'schedule:write': ['Other'] } }
  ]) {
    assert.throws(() => prepareSchedule({ ...actor, user: { ...actor.user, ...patch } }, binding, draft, now),
      rejects('CATALOG_FORBIDDEN'));
  }
  for (const patch of [{ tenantId: id(99) }, { scheduleWriteStationIds: [] }, { scheduleWriteStationIds: [id(99)] }]) {
    assert.throws(() => catalogView({ ...actor, ...patch }, binding), rejects('CATALOG_FORBIDDEN'));
  }
});

test('rejects unknown court, cross-station or revoked service, category, profile and mode mismatch', () => {
  for (const mutate of [
    (b: CatalogBinding) => b.court.id = id(55),
    (b: CatalogBinding) => b.court.stationId = id(55),
    (b: CatalogBinding) => b.court.enabled = false,
    (b: CatalogBinding) => b.direction.categoryId = id(55),
    (b: CatalogBinding) => b.service.directionId = id(55),
    (b: CatalogBinding) => b.direction.enabled = false,
    (b: CatalogBinding) => b.profile.stationId = id(55),
    (b: CatalogBinding) => b.profile.tenantId = id(55),
    (b: CatalogBinding) => b.profile.serviceVersion++,
    (b: CatalogBinding) => b.profile.state = 'revoked',
    (b: CatalogBinding) => b.profile.validUntil = '2030-01-16T18:30:00+03:00',
    (b: CatalogBinding) => b.station.publicationStatus = 'ARCHIVED',
    (b: CatalogBinding) => Object.assign(b, { mode: 'DYNAMIC_BREAK' })
  ]) {
    const changed = structuredClone(binding);
    mutate(changed);
    assert.throws(() => prepareSchedule(actor, changed, draft, now), CatalogError);
  }
  const archived = structuredClone(binding);
  archived.service.state = 'archived';
  assert.throws(() => prepareSchedule(actor, archived, draft, now), rejects('CATALOG_ARCHIVED'));
});

test('draft cannot override money, station, mode, version, court or add invalid indices', () => {
  for (const field of ['amountMinor', 'stationId', 'courtId', 'slots', 'mode', 'expectedVersion', 'priceVersion']) {
    assert.throws(() => prepareSchedule(actor, binding, { ...draft, [field]: 'x' }, now), rejects('CATALOG_DRAFT_INVALID'));
  }
  for (const selected of [[], [0, 0], [1], [-1], [0.1], ['0'], [null]]) {
    assert.throws(() => prepareSchedule(actor, binding, { ...draft, selected }, now), rejects('CATALOG_DRAFT_INVALID'));
  }
});

test('stale operator, pool, service, price or schedule cannot be silently re-priced', () => {
  for (const change of [
    { ...binding, expectedVersion: 1 }, { ...binding, poolVersion: 2 },
    { ...binding, slots: [{ ...slot, priceVersion: 3 }] },
    { ...binding, slots: [{ ...slot, amountMinor: 1 }] },
    { ...binding, service: { ...binding.service, version: 6 }, profile: { ...binding.profile, serviceVersion: 6 } },
    { ...binding, profile: { ...binding.profile, sellerProfileVersion: 4 } }
  ]) assert.throws(() => prepareSchedule(actor, change, draft, now), rejects('CATALOG_STALE'));
  assert.throws(() => prepareSchedule({ ...actor, user: { ...actor.user, id: 'other' } }, binding, draft, now),
    rejects('CATALOG_STALE'));
});

test('RUB kopecks, calendar, slot limits, boundaries and conflicting prices', () => {
  for (const patch of [{ amountMinor: 0 }, { amountMinor: 10_000_001 }, { amountMinor: 1.5 },
    { priceVersion: -1 }, { startsAt: '2030-02-30T18:00:00+03:00' },
    { startsAt: '2030-01-16T18:00:00' }, { endsAt: slot.startsAt }]) {
    assert.throws(() => catalogView(actor, { ...binding, slots: [{ ...slot, ...patch }] }), rejects('CATALOG_SLOT_INVALID'));
  }
  assert.throws(() => catalogView(actor, { ...binding, slots: [slot, { ...slot, amountMinor: 3 }] }),
    rejects('CATALOG_SLOT_INVALID'));
  assert.throws(() => catalogView(actor, { ...binding, slots: Array(251).fill(slot) }), rejects('CATALOG_SLOT_INVALID'));
  assert.throws(() => prepareSchedule(actor, binding, draft, Date.parse(slot.startsAt)), rejects('CATALOG_SLOT_INVALID'));
  const two = (startsAt: string, endsAt: string) => {
    const b = { ...binding, slots: [{ ...slot, startsAt, endsAt }, slot] };
    return prepareSchedule(actor, b, { revision: catalogView(actor, b).revision, selected: [1, 0] }, now);
  };
  assert.throws(() => two('2030-01-16T19:00:00+03:00', '2030-01-16T20:30:00+03:00'), rejects('CATALOG_SLOT_INVALID'));
  assert.deepEqual(two(slot.endsAt, '2030-01-16T21:00:00+03:00').slots[0], slot);
});

test('pass through same key on explicit replay, no automatic retry after ambiguous result', async () => {
  const calls: unknown[] = [];
  const owner = { async publish(body: unknown, key: string) {
    calls.push({ body, key });
    if (calls.length === 1) throw new Error('timeout');
    return receipt;
  } };
  await assert.rejects(publishSchedule(actor, binding, draft, 'bad', owner, now), rejects('CATALOG_DRAFT_INVALID'));
  assert.equal(calls.length, 0);
  const run = () => publishSchedule(actor, binding, draft, 'same-command', owner, now);
  await assert.rejects(run(), /timeout/);
  assert.equal(calls.length, 1);
  assert.deepEqual(await run(), receipt);
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[0], calls[1]);
});

test('never claim success from another court, unrelated version or malformed receipt', async () => {
  for (const result of [null, { ...receipt, version: 0 }, { ...receipt, stationId: id(6) },
    { ...receipt, courtId: id(8) }, { ...receipt, publishedAt: 'bad' }, { ...receipt, extra: true }]) {
    await assert.rejects(publishSchedule(actor, binding, draft, 'command-1',
      { publish: async () => result }, now), rejects('CATALOG_RECEIPT_UNKNOWN'));
  }
});
