import * as assert from 'node:assert/strict';
import { VivaTournamentsService } from '../src/integrations/viva/viva-tournaments.service';
import { TournamentsService } from '../src/tournaments/tournaments.service';

const lyubertsy = '0ee051b1-53e2-443f-941c-9168e7b22245';
const zavidovo = '35a83a42-cf68-4c1c-ba1a-7fb5f1c744e9';
const from = '2027-01-03';
const to = '2027-01-06';

function exercise(studioId: string, date: string, count = 5) {
  return {
    id: studioId + '-' + date,
    studio: { id: studioId, name: studioId === lyubertsy ? 'Люберцы' : 'Завидово' },
    type: { id: 839, name: 'Падел Турнир' },
    timeFrom: date + 'T19:00:00+03:00', timeTo: date + 'T21:00:00+03:00',
    clientsCount: count, maxClientsCount: 12
  };
}

async function main() {
  const originalFetch = globalThis.fetch;
  const keys = ['VIVA_END_USER_WIDGET_ID', 'VIVA_END_USER_WIDGET_IDS', 'VIVA_END_USER_API_BASE_URL'];
  const original = keys.map(key => process.env[key]);
  delete process.env.VIVA_END_USER_WIDGET_ID;
  process.env.VIVA_END_USER_WIDGET_IDS = 'other,iSkq6G';
  process.env.VIVA_END_USER_API_BASE_URL = 'https://viva.example';
  const calls: URL[] = [];
  let failure = '';
  let active = 0;
  let peak = 0;
  globalThis.fetch = async (input, init) => {
    assert.equal(init?.method ?? 'GET', 'GET');
    const url = new URL(String(input));
    calls.push(url);
    const id = url.searchParams.get('studioId');
    const date = url.searchParams.get('date')!;
    if (!id && url.pathname.includes('/iSkq6G/') &&
      ((failure === 'network calendar' && url.pathname.endsWith('/exercises/dates')) ||
       (failure === 'network day' && url.pathname.endsWith('/exercises')))) {
      return new Response(null, { status: 503 });
    }
    if (url.pathname.endsWith('/exercises/dates')) {
      if (!id) return Response.json({ availableDates: [from] });
      if (failure === 'calendar') return Response.json({ error: 'unknown' });
      return Response.json({ availableDates: id === lyubertsy
        ? ['2027-01-02', from, '2027-01-04', '2027-01-04', to, '2027-01-07'] : [to] });
    }
    if (!url.pathname.endsWith('/exercises')) return Response.json([]);
    if (!id) return Response.json([exercise(lyubertsy, from, 0)]);
    if (id === lyubertsy) {
      active++;
      peak = Math.max(peak, active);
      await new Promise(resolve => setImmediate(resolve));
      active--;
    }
    if (id === zavidovo && failure === 'unavailable') return new Response(null, { status: 503 });
    if (id === zavidovo && failure === 'mismatch') return Response.json([exercise(lyubertsy, date)]);
    if (id !== lyubertsy && id !== zavidovo) return Response.json([]);
    return Response.json([exercise(id, date), {
      ...exercise(id, date), id: 'training', type: { id: 605, name: 'Тренировка' }
    }]);
  };
  try {
    const viva = new VivaTournamentsService();
    const list = await viva.listTournaments({ from, to });
    assert.ok(list);
    assert.deepEqual(list.map(t => t.id).sort(), [
      lyubertsy + '-' + from, lyubertsy + '-2027-01-04', lyubertsy + '-' + to, zavidovo + '-' + to
    ].sort(), 'merge club-only days, deduplicate overlaps and exclude training');
    assert.equal(list.find(t => t.id === lyubertsy + '-' + from)?.participantsCount, 5);
    assert.equal(peak, 2);
    const scoped = calls.filter(url => url.searchParams.has('studioId'));
    assert.equal(scoped.length, 6, 'two calendars plus four unique studio/day pairs');
    assert.ok(scoped.every(url => url.pathname.includes('/iSkq6G/') && !url.searchParams.has('studioIds')));
    for (const url of scoped.filter(url => url.pathname.endsWith('/dates'))) {
      assert.equal(url.searchParams.get('dateFrom'), from);
      assert.equal(url.searchParams.get('dateTo'), to);
      assert.ok(url.searchParams.getAll('exerciseTypeIds').includes('839'));
    }
    const admin = new TournamentsService(
      {} as never, viva, {} as never,
      { isEnabled: () => true, listCustomTournaments: async () => [] } as never,
      {} as never, {} as never, undefined, undefined,
      { listTournaments: async () => list, getFreshnessMetadata: () => undefined } as never
    );
    const forStations = (scope: string[] | null) => admin.findAll({
      from, to: to + 'T23:59:59+03:00',
      user: { id: 'test', roles: [], connectorRoutes: [], stationIds: [lyubertsy, zavidovo],
        permissions: ['tournaments:read'], permissionStationScopes: { 'tournaments:read': scope } }
    });
    assert.equal((await forStations(null)).length, 4);
    assert.deepEqual((await forStations([zavidovo])).map(t => t.studioName), ['Завидово']);
    assert.equal((await forStations(['Люберцы'])).length, 3);
    assert.deepEqual(await forStations([]), []);
    assert.equal((await admin.listPublicDirectory({ date: to })).count, 0, 'Viva import does not publish a card');

    for (failure of ['network calendar', 'network day', 'calendar', 'mismatch', 'unavailable']) {
      assert.equal(await viva.listTournaments({ from, to }), null, failure + ' must not produce a partial snapshot');
    }
    assert.equal(await viva.listTournaments({ date: to, includePast: true }), null);
    failure = '';
    assert.equal((await viva.listTournaments({ date: from }))?.length, 2, 'retry after a failed read');
    console.log('Viva studio calendars, scoped CUP visibility and provider failure checks passed');
  } finally {
    globalThis.fetch = originalFetch;
    keys.forEach((key, index) => {
      if (original[index] === undefined) delete process.env[key];
      else process.env[key] = original[index];
    });
  }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
