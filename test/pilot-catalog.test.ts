import * as assert from 'node:assert/strict';
import { test } from 'node:test';
import { ConflictException, ForbiddenException } from '@nestjs/common';
import { bindTestYasenevoCatalog, type TestYasenevoSources } from '../src/pilot-catalog/yasenevo-catalog';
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

function configured() {
  const snapshot = {
    binding: { ...structuredClone(binding), slots: [{ ...slot, amountMinor: 750000 }] },
    day: '2030-01-16', termsVersion: 7,
    rates: [
      { dayType: 'weekday' as const, fromMinute: 480, untilMinute: 1140, hourlyMinor: 500000, priceVersion: 2 },
      { dayType: 'weekday' as const, fromMinute: 1140, untilMinute: 1380, hourlyMinor: 600000, priceVersion: 2 }
    ]
  };
  const registry = { tenantId: binding.tenantId, stationId: binding.station.id };
  const target = { ...registry, serviceId: binding.service.id, serviceVersion: binding.service.version,
    termsVersion: snapshot.termsVersion, day: snapshot.day };
  const plan = { ...target, confirmed: true, confirmedAt: new Date(now).toISOString(),
    validUntil: slot.endsAt, priceVersion: 2, rates: structuredClone(snapshot.rates) };
  const state = { time: now, active: true, response: plan as unknown, reads: 0,
    onRead: () => {}, onTariff: () => {} };
  const requests: unknown[] = [];
  const sources: TestYasenevoSources = {
    environment: 'test', yasenevoStation: registry,
    readCatalog: async () => { state.onRead(); return snapshot; },
    readTariff: async lookup => {
      requests.push(lookup);
      state.reads++;
      state.onTariff();
      return state.response;
    },
    current: () => state.active, clock: () => state.time
  };
  const calls: unknown[] = [];
  const publisher = { async publish(schedule: unknown, key: string) { calls.push({ schedule, key }); return receipt; } };
  const owner = bindTestYasenevoCatalog(sources, publisher);
  const read = () => owner.read(actor, binding.cupStationKey);
  const publish = (revision: string, guard = () => {}, extra = {}) => owner.publish(actor, binding.cupStationKey,
    { revision, selected: [0], ...extra }, 'schedule-001', guard);
  return { snapshot, registry, target, plan, state, sources, requests, calls, publisher, owner, read, publish };
}

test('registered station uses the starting hourly rate only after full coverage, with an unchanged schedule API', async () => {
  for (const later of [600000, 300000]) {
    const { snapshot, plan, read, publish, calls, target, requests } = configured();
    snapshot.rates[1].hourlyMinor = plan.rates[1].hourlyMinor = later;
    const view = await read();
    const expected = catalogView(actor, snapshot.binding);
    assert.deepEqual(view, { ...expected, revision: view.revision });
    assert.notEqual(view.revision, expected.revision);
    assert.equal(view.slots[0].amountMinor, 750000);
    assert.deepEqual(await publish(view.revision), receipt);
    assert.deepEqual(requests, [target, target]);
    assert.deepEqual(calls, [{ schedule: prepareSchedule(actor, snapshot.binding,
      { revision: expected.revision, selected: [0] }, now), key: 'schedule-001' }]);
  }
});

test('registration is independent of the station name, binding and browser claims', async () => {
  const { snapshot, read, publish, calls, sources, publisher, owner } = configured();
  snapshot.binding.station.title = 'Произвольное название';
  const view = await read();
  for (const field of ['amountMinor', 'termsVersion', 'yasenevoTariff', 'day', 'rates', 'priceVersion']) {
    await assert.rejects(publish(view.revision, () => {}, { [field]: 'client' }), ConflictException);
  }
  await assert.rejects(publish(catalogView(actor, snapshot.binding).revision), ConflictException);
  await assert.rejects(owner.read(actor, 'other'), ForbiddenException);
  for (const station of [{ tenantId: id(2), stationId: id(70) }, { tenantId: id(90), stationId: id(3) }]) {
    const other = bindTestYasenevoCatalog({ ...sources, yasenevoStation: station }, publisher);
    await assert.rejects(other.read(actor, binding.cupStationKey), ConflictException);
  }
  assert.throws(() => bindTestYasenevoCatalog({ ...sources, yasenevoStation: { tenantId: id(2), stationId: 'Yasenevo' } },
    publisher), ConflictException);
  assert.equal(calls.length, 0);
  // A similarly named, unconfigured station retains C02 pricing.
  const legacy = { ...binding, station: { ...binding.station, id: id(70), title: 'Ясенево' },
    court: { ...binding.court, stationId: id(70) }, profile: { ...binding.profile, stationId: id(70) } };
  assert.equal(catalogView({ ...actor, scheduleWriteStationIds: [id(70)] }, legacy).slots[0].amountMinor, 800000);
});

test('missing approval, conflicting scope or version, invalid day and elapsed confirmation block every send', async () => {
  const { read, publish, plan, state, calls } = configured();
  const view = await read();
  for (const patch of [null, undefined, { confirmed: false }, { tenantId: id(7) }, { stationId: id(7) },
    { serviceId: id(8) }, { serviceVersion: 8 }, { termsVersion: 0 }, { termsVersion: 8 }, { priceVersion: 3 },
    { day: '2030-01-17' }, { day: '2030-02-30' }, { confirmedAt: new Date(now + 1).toISOString() },
    { confirmedAt: '2029-02-30T00:00:00Z' }, { validUntil: '2030-01-16T19:29:59+03:00' },
    { validUntil: '2030-01-16T19:30:00' }, { validUntil: new Date(now).toISOString() },
    { client: true }, { rates: [] }, { rates: [...plan.rates].reverse() }]) {
    state.response = patch == null ? patch : { ...plan, ...patch };
    await assert.rejects(read(), ConflictException);
    await assert.rejects(publish(view.revision), ConflictException);
  }
  assert.equal(calls.length, 0);
});

test('price and complete grid must match for every candidate, including minutes after a rate change', async () => {
  for (const patch of [{ fromMinute: 1141 }, { fromMinute: 1139 }, { untilMinute: 1169 }, { untilMinute: 1140 },
    { fromMinute: 1140.5 }, { hourlyMinor: 0 }, { hourlyMinor: 10000001 }, { priceVersion: 3 },
    { dayType: 'weekend' }, { extra: 'invalid' }]) {
    const { snapshot, plan, read } = configured();
    Object.assign(snapshot.rates[1], patch);
    plan.rates = structuredClone(snapshot.rates);
    await assert.rejects(read(), ConflictException);
  }
  for (const patch of [{ amountMinor: 800000 }, { amountMinor: 750001 }, { priceVersion: 1 }]) {
    const { snapshot, read } = configured();
    Object.assign(snapshot.binding.slots[0], patch);
    await assert.rejects(read(), ConflictException);
  }
  const { snapshot, read, plan } = configured();
  plan.rates[1].hourlyMinor++; // total unchanged, independent grid drifted
  await assert.rejects(read(), ConflictException);
  plan.rates[1].hourlyMinor--;
  snapshot.binding.slots.push({ ...slot, startsAt: '2030-01-16T16:30:00+03:00', endsAt: slot.startsAt });
  await assert.rejects(read(), ConflictException);
});

test('Moscow day, weekend, exact band boundary and single rounding agree with the quote', async () => {
  const { snapshot, plan, read } = configured();
  snapshot.day = plan.day = '2030-01-19';
  snapshot.binding.slots[0] = { ...slot, startsAt: '2030-01-18T21:30:00Z', endsAt: '2030-01-18T23:00:00Z',
    amountMinor: 750002 };
  plan.validUntil = snapshot.binding.slots[0].endsAt;
  const rates = [{ dayType: 'weekend', fromMinute: 0, untilMinute: 30, hourlyMinor: 300000, priceVersion: 2 },
    { dayType: 'weekend', fromMinute: 30, untilMinute: 120, hourlyMinor: 500001, priceVersion: 2 }];
  Object.assign(snapshot, { rates });
  Object.assign(plan, { rates: structuredClone(rates) });
  assert.equal((await read()).slots[0].amountMinor, 750002);
  snapshot.day = plan.day = '2030-01-18';
  await assert.rejects(read(), ConflictException);
});

test('publication rechecks the full approval even when the displayed price stays the same', async () => {
  for (const change of ['expiry', 'confirmation', 'terms', 'second-rate']) {
    const { read, publish, snapshot, plan, calls } = configured();
    const { revision } = await read();
    if (change === 'expiry') plan.validUntil = '2030-01-16T22:00:00+03:00';
    if (change === 'confirmation') plan.confirmedAt = new Date(now - 1).toISOString();
    if (change === 'terms') snapshot.termsVersion = ++plan.termsVersion;
    if (change === 'second-rate') snapshot.rates[1].hourlyMinor = ++plan.rates[1].hourlyMinor;
    assert.equal((await read()).slots[0].amountMinor, 750000);
    await assert.rejects(publish(revision), ConflictException);
    assert.equal(calls.length, 0);
  }
});

test('revocation and drift while loading and immediately before dispatch never reach the test publisher', async () => {
  for (const change of ['role', 'revoked', 'grid', 'source', 'deadline', 'last-check', 'station']) {
    const { read, publish, snapshot, plan, state, sources, calls, registry } = configured();
    const { revision } = await read();
    if (change === 'role') state.onRead = () => { state.active = false; };
    if (change === 'revoked') state.onTariff = () => { state.active = false; };
    if (change === 'grid') state.onTariff = () => { snapshot.rates[0].hourlyMinor++; };
    if (change === 'source') state.onTariff = () => { sources.readTariff = async () => plan; };
    let checks = 0;
    await assert.rejects(publish(revision, () => {
      if (++checks !== 2) return;
      if (change === 'deadline') state.time = Date.parse(plan.validUntil);
      if (change === 'last-check') plan.rates[0].hourlyMinor++;
      if (change === 'station') registry.stationId = id(123);
    }));
    assert.equal(calls.length, 0);
  }
});

test('publisher replacement while reading the tariff or at the last guard cannot redirect a command', async () => {
  for (const phase of ['tariff', 'microtask', 'last-guard']) {
    const { read, publish, calls, state, publisher } = configured();
    const { revision } = await read();
    let redirected = 0, checks = 0;
    const replace = () => { publisher.publish = async () => { redirected++; return receipt; }; };
    if (phase === 'tariff') state.onTariff = replace;
    if (phase === 'microtask') state.onTariff = () => queueMicrotask(replace);
    await assert.rejects(publish(revision, () => {
      if (++checks === 2 && phase === 'last-guard') replace();
    }), ForbiddenException);
    assert.equal(redirected, 0);
    assert.equal(calls.length, 0);
  }
});
