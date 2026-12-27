import 'reflect-metadata';
import * as assert from 'node:assert/strict';
import { test } from 'node:test';
import { randomUUID } from 'node:crypto';
import { MongoClient } from 'mongodb';
import { CURRENT_ADMIN_SESSION_KEY } from '../src/common/rbac/roles.decorator';
import { PERMISSIONS_KEY } from '../src/common/rbac/permissions.decorator';
import { RequestUser } from '../src/common/rbac/request-user.interface';
import { TournamentsService } from '../src/tournaments/tournaments.service';
import { TournamentsController } from '../src/tournaments/tournaments.controller';
import { TournamentsPersistenceService } from '../src/tournaments/tournaments-persistence.service';
import { VivaTournamentSnapshotService } from '../src/integrations/viva/viva-tournament-snapshot.service';
import { DISPLAY_SCHEMA, DisplayDocument, VivaOrganizerDisplay, VivaOrganizerDisplayController }
  from '../src/tournaments/viva-organizer-display';

const id = 'viva-tournament-display-fixture-188', date = '2027-01-03';
const startsAt = '2027-01-02T21:15:00.000Z', displayName = 'Анна-Мария Тестовая';
const now = Date.parse('2027-01-02T19:00:00Z');
const actor: RequestUser = { id: 'test-manager', authSource: 'token', roles: [], permissions: ['tournaments:write'],
  stationIds: ['station-test'], connectorRoutes: [] };
const other = { ...actor, permissionStationScopes: { 'tournaments:write': ['another'] } };
const source = { id, exerciseId: 'ex-188', source: 'VIVA', name: 'Test', studioId: 'station-test',
  startsAt: '2027-01-03T00:15:00+03:00', endsAt: '2027-01-03T01:15:00+03:00',
  status: 'REGISTRATION', maxPlayers: 12, participantsCount: 0 };
function fixture(collection?: unknown) {
  const at = new Date(now).toISOString();
  const doc = { windowFrom: date, windowTo: date, generatedAt: at, lastSuccessfulAt: at,
    tournaments: [{ ...source }], tournamentsCount: 1, dateLastSuccessfulAt: { [date]: at } };
  const customs: object[] = [];
  let row: DisplayDocument | undefined;
  const local = {
    findOne: async () => row,
    find: () => ({ limit: () => ({ toArray: async () => row ? [row] : [] }) }),
    insertOne: async (value: DisplayDocument) => {
      if (row) throw Object.assign(new Error(), {code: 11000});
      row = value;
    },
    updateOne: async (filter: DisplayDocument, change: { $set: Partial<DisplayDocument>; $push: { receipts: DisplayDocument['receipts'][0] } }) => {
      if (!row || row.revision !== filter.revision) return { modifiedCount: 0 };
      row = { ...row, ...change.$set, receipts: [...row.receipts, change.$push.receipts] };
      return { modifiedCount: 1 };
    }
  };
  const service = new VivaOrganizerDisplay({
    organizerDisplayCollection: async () => collection || local,
    readOrganizerDisplayLinks: async (keys: string[]) => {
      assert.deepEqual(keys, [id, doc.tournaments[0].exerciseId]);
      return customs;
    }
  } as unknown as TournamentsPersistenceService, Object.create(TournamentsService.prototype), {
    readOwnerPreparationSnapshot: async () => ({ document: doc, freshnessIntervalMs: 60000 })
  } as unknown as VivaTournamentSnapshotService);
  const payload = (state: { target: string; revision: number }, name: string | null = displayName) => ({
    operationId: randomUUID(), expectedRevision: state.revision, target: state.target, confirmed: true,
    action: name === null ? 'REVOKE' : 'SET', displayName: name, startsAt
  });
  const send = (body: ReturnType<typeof payload>, staff = actor) => service.command(id, body, body.operationId, staff);
  return { doc, service, payload, send, customs, local };
}

test('token and permission guards, station scope even on status and revoked permissions', async t => {
  t.mock.method(Date, 'now', () => now);
  const { service, payload, send } = fixture();
  for (const fn of ['read','status','command'] as const) {
    assert.equal(Reflect.getMetadata(CURRENT_ADMIN_SESSION_KEY, VivaOrganizerDisplayController.prototype[fn]), true);
  }
  assert.deepEqual(Reflect.getMetadata(PERMISSIONS_KEY, VivaOrganizerDisplayController), ['tournaments:write']);
  const body = payload(await service.read(id, startsAt, actor));
  for (const user of [other, { ...actor, authSource: 'headers' as const }, { ...actor, storedRightsConfirmed: false },
    { ...actor, permissions: ['tournaments:read'] }]) {
    await assert.rejects(service.read(id, startsAt, user));
    await assert.rejects(send(body, user));
  }
  await send(body);
  await assert.rejects(service.status(id, body.operationId, other));
  assert.equal((await service.status(id, body.operationId, { ...actor, id: 'second' })).status, 'UNKNOWN');
});

test('public projection contains only approved text, correct public id and UTC time for Moscow midnight', async t => {
  t.mock.method(Date, 'now', () => now);
  const { service, payload, send, doc } = fixture();
  const first = payload(await service.read(id, startsAt, actor));
  const result = await send(first);
  assert.deepEqual(await send(first), result);
  await assert.rejects(send({ ...first, displayName: 'Иное Имя' }));
  assert.deepEqual(await service.project(date), { schema: DISPLAY_SCHEMA, date, items: [
    { id: 'b1f3aaed-1caf-46db-8978-a35454f38c5a', startsAt, displayName }
  ] });
  const next = payload(await service.read(id, startsAt, actor), 'Тест Д’Арк');
  await send(next);
  assert.equal((await service.project(date)).items[0].displayName, 'Тест Д’Арк');
  const current = await service.read(id, startsAt, actor);
  doc.dateLastSuccessfulAt[date] = 'invalid';
  assert.equal((await service.read(id, startsAt, actor)).canSet, false);
  await assert.rejects(send(payload(current, 'Новое Имя')));
  await send(payload(current, null));
  doc.dateLastSuccessfulAt[date] = doc.generatedAt;
  await send(first);
  assert.deepEqual((await service.project(date)).items, []);
  assert.equal((await service.read(id, startsAt, actor)).revision, 3);
});

test('contacts, invisible text, markup, account ids, stale targets and noncanonical input are refused', async t => {
  t.mock.method(Date, 'now', () => now);
  const { service, send, payload } = fixture();
  const state = await service.read(id, startsAt, actor);
  for (const name of ['', ' A', 'A  B', 'A--B', 'D-', 'Б\u200bоб', 'A\n', 'Иван 123', '@contact', 'example.org',
    'mailto:hi', '<b>Имя</b>', 'a'.repeat(121), 'e\u0301']) await assert.rejects(send(payload(state, name)));
  for (const change of [{target:'0'.repeat(64)}, {account:randomUUID()}, {confirmed:false}, {startsAt:date},
    {expectedRevision:2}, {action:'REVOKE'}, {action:'ASSIGN'}]) await assert.rejects(send({ ...payload(state), ...change }));
  await assert.rejects(service.command(id, payload(state), randomUUID(), actor));
  assert.deepEqual((await service.project(date)).items, []);
});

test('missing or stale observations, duplicates, hidden source, drift and conflicting links never publish', async t => {
  let clock = now;
  t.mock.method(Date, 'now', () => clock);
  const { service, send, payload, doc, customs, local } = fixture();
  await send(payload(await service.read(id, startsAt, actor)));
  for (const change of [{ studioId: 'moved' }, { exerciseId: 'changed' }, { status: 'CANCELED' },
    { isPublic:false }, {startsAt:'2027-01-03T00:16:00+03:00'}]) {
    doc.tournaments[0] = { ...source, ...change };
    assert.deepEqual((await service.project(date)).items, []);
  }
  doc.tournaments[0] = source;
  doc.tournaments.push(source); doc.tournamentsCount++;
  await assert.rejects(service.project(date));
  doc.tournaments.pop(); doc.tournamentsCount--;
  const linked = { ...source, id:'custom', sourceTournamentId:id, ownerPreparationMappingTypes:{
    details:'missing',booking:'missing',bookingViva:'missing',joinFlow:'missing',joinFlowViva:'missing'
  } };
  customs.push(linked);
  assert.equal((await service.project(date)).items.length, 1);
  for (const change of [{ studioId: 'other' }, { endsAt: '2027-01-03T02:15:00+03:00' }]) {
    customs[0] = { ...linked, ...change };
    assert.deepEqual((await service.project(date)).items, []);
  }
  customs[0] = linked;
  customs.push({ ...linked, id:'duplicate' });
  assert.equal((await service.project(date)).items.length, 0);
  customs.length = 0;
  for (const bad of [{ windowFrom:'2027-02-31' }, { lastSuccessfulAt:'2027-01-03T00:00:00Z' },
    { dateLastSuccessfulAt:{} }, { dateLastSuccessfulAt:{[date]:new Date(now - 60001).toISOString()} }]) {
    const old = { ...doc }; Object.assign(doc, bad);
    if ('dateLastSuccessfulAt' in bad) {
      assert.deepEqual((await service.project(date)).items, []);
      assert.equal((await service.read(id, startsAt, actor)).canSet, false);
    } else await assert.rejects(service.project(date));
    Object.assign(doc, old);
  }
  const current = await service.read(id, startsAt, actor);
  doc.tournaments[0] = { ...source, startsAt };
  await assert.rejects(service.read(id, startsAt, other));
  assert.deepEqual((await service.project(date)).items, []);
  doc.tournaments[0] = source;
  clock = Date.parse(startsAt) + 60000;
  doc.lastSuccessfulAt = doc.generatedAt = doc.dateLastSuccessfulAt[date] = new Date(clock).toISOString();
  assert.deepEqual((await service.project(date)).items, []);
  await assert.rejects(send(payload(current)), { status: 404 });
  clock = now;
  doc.lastSuccessfulAt = doc.generatedAt = doc.dateLastSuccessfulAt[date] = new Date(now).toISOString();
  const find = local.find;
  local.find = () => { clock += 60001; return find(); };
  await assert.rejects(service.project(date));
});

test('ordinary list contract unchanged, projection bypasses caches, mixed refresh rejected', async t => {
  t.mock.method(Date, 'now', () => now);
  const { service } = fixture();
  const old = [{ id }];
  const ctl = new TournamentsController({ findAll: async () => old } as unknown as TournamentsService,
    null!, null!, undefined, undefined, undefined, service);
  assert.equal(await ctl.findAll(date), old);
  const headers: Record<string,string> = {};
  const data = await ctl.findAll(date, undefined, undefined, undefined, undefined, DISPLAY_SCHEMA,
    { setHeader: (k:string,v:string) => { headers[k] = v; } } as never);
  assert.equal(headers['Cache-Control'], 'private, no-store');
  assert.deepEqual(data, { schema:DISPLAY_SCHEMA, date, items:[] });
  assert.throws(() => ctl.findAll(date, undefined, undefined, 'if-stale', undefined, DISPLAY_SCHEMA));
  await assert.rejects(service.project('2027-02-29'));
});

test('two isolated Mongo writers, concurrent insert and replace, status without replay',
  { skip: !process.env.DISPLAY_TEST_LOOPBACK_PORT }, async t => {
    const port = process.env.DISPLAY_TEST_LOOPBACK_PORT!;
    assert.match(port, /^[1-9][0-9]{4}$/);
    const client = new MongoClient('mongodb://127.0.0.1:' + port + '/?directConnection=true&retryWrites=false',
      { serverSelectionTimeoutMS: 2000, writeConcern:{ w:'majority', j:true } });
    try {
      await client.connect();
      const db = client.db('synthetic_display_' + randomUUID().replace(/-/g,''));
      const persistence = Object.assign(Object.create(TournamentsPersistenceService.prototype),
        { db, mongoUri: 'synthetic-only', collectionName: 'synthetic_custom', indexesEnsured: false });
      const raw = db.collection('synthetic_custom');
      await raw.insertMany(Array.from({ length: 3152 }, (_, index) => ({ id: 'foreign-' + index })));
      const linked = { ...source, sourceTournamentId: id, id: 'linked', isPublic: true };
      await raw.insertOne(linked);
      const keys = [id, source.exerciseId];
      assert.deepEqual((await persistence.readOrganizerDisplayLinks(keys)).map((r: {id:string}) => r.id), ['linked']);
      assert.equal((await persistence.readOwnerPreparationCustomRecords()).length, 501);
      const collection = await persistence.organizerDisplayCollection();
      const a = fixture(collection), b = fixture(collection);
      t.mock.method(Date, 'now', () => now);
      for (let revision=0; revision<2; revision++) {
        const state = await a.service.read(id, startsAt, actor);
        assert.equal(state.revision, revision);
        const commands = [a.payload(state), b.payload(state, 'Тест Два')];
        const attempts = await Promise.allSettled([a.send(commands[0]), b.send(commands[1])]);
        assert.equal(attempts.filter(x => x.status === 'fulfilled').length, 1);
        const original = commands[attempts.findIndex(x => x.status === 'fulfilled')];
        assert.equal((await b.service.status(id, original.operationId, actor)).status, 'CONFIRMED');
        assert.equal((await b.service.project(date)).items[0].displayName, original.displayName);
      }
      assert.equal(await collection.countDocuments(), 1);
      const real = fixture(collection);
      Object.assign(real.service, { persistence });
      assert.equal((await real.service.project(date)).items.length, 1);
      const aliases = ['id','sourceTournamentId','exerciseId','details.booking.vivaExerciseId',
        'details.booking.exerciseId','details.booking.viva.exerciseId','details.joinFlow.vivaExerciseId',
        'details.joinFlow.exerciseId','details.joinFlow.viva.exerciseId','sourceTournamentSnapshot.id',
        'sourceTournamentSnapshot.exerciseId','details.sourceTournamentSnapshot.id',
        'details.sourceTournamentSnapshot.exerciseId'];
      for (const [i, path] of aliases.entries()) {
        const nested = path.split('.').reduceRight<unknown>((value, key) => ({ [key]: value }), source.exerciseId);
        await raw.insertOne({ id:'conflicting-' + i, archived:true, ...(nested as object) });
      }
      assert.equal((await persistence.readOrganizerDisplayLinks(keys)).length, 14);
      assert.deepEqual((await real.service.project(date)).items, []);
      await raw.insertOne({ id:'spaces', sourceTournamentId:' ' + id + ' ', isPublic:false });
      assert.equal((await persistence.readOrganizerDisplayLinks(keys)).length, 15);
      await assert.rejects(real.service.project(date));
      await raw.insertOne({ id:'bom', sourceTournamentId:'\ufeff' + id, isPublic:false });
      assert.equal((await persistence.readOrganizerDisplayLinks(keys)).length, 16);
      await raw.insertMany(Array.from({ length: 501 }, (_, i) => ({ id:'extra-' + i, exerciseId:source.exerciseId })));
      assert.equal((await persistence.readOrganizerDisplayLinks(keys)).length, 501);
      await assert.rejects(real.service.project(date));
      const same = a.payload(await a.service.read(id, startsAt, actor), 'Тест Одновременный');
      const [left, right] = await Promise.all([a.send(same), b.send(same)]);
      assert.deepEqual(left, right);
      assert.equal((await collection.findOne({})).receipts.length, 3);
      await collection.updateOne({}, { $set:{ displayName:'Иное Имя' } });
      assert.deepEqual((await a.service.project(date)).items, []);
      await collection.updateOne({}, { $set:{ displayName:same.displayName, receipts:[] } });
      assert.deepEqual((await b.service.project(date)).items, []);
    } finally { await client.close(); }
  });
