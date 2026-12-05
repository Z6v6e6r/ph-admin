import 'reflect-metadata';
import * as assert from 'node:assert/strict';
import { test } from 'node:test';
import { MongoClient } from 'mongodb';
import { TournamentCheckoutService } from '../src/tournaments/tournament-checkout.service';
import { TournamentsPersistenceService } from '../src/tournaments/tournaments-persistence.service';
import { FPR_V5_COMPATIBILITY_DIGEST, classifyFprTournament, fprDigest, fprV5Price } from '../src/tournaments/residency-fpr-v5';

const fixture = process.env.R3_ISOLATED_MONGO;
if (fixture) assert.match(new URL(fixture).href, /^mongodb:\/\/127\.0\.0\.1:\d+\/\?replicaSet=r3isolated$/);
const event = { tenantKey: 'fixture-tenant', tournamentId: 'fixture-tournament', exerciseId: 'exercise-new', studioId: 'studio-a' };
const now = Date.now();
const at = (hours: number) => new Date(now + hours * 3600000).toISOString();
const exercise = { id: event.exerciseId, studio: { id: event.studioId },
  type: { id: 1013, format: 'GROUP' }, direction: { id: 5280 }, timeFrom: at(1), timeTo: at(5),
  inBooking: false, isCancelled: false };
const selector = (direction: number, type: number) => `viva:direction:${direction}:type:${type}`;
const types = [selector(5280, 1013), selector(5280, 2349)].sort();

test('verified classification and existing B21 rounding', () => {
  assert.equal(classifyFprTournament(event, exercise, types, now).exerciseTypeId, '1013');
  assert.equal(classifyFprTournament(event, { ...exercise, type: { id: 2349, format: 'GROUP' } }, types, now).exerciseTypeId, '2349');
  assert.equal(fprV5Price(10999), 5500);
  assert.throws(() => classifyFprTournament(event, { ...exercise, direction: { id: 7291 }, type: { id: 839 } }, types, now), /Conflict/);
  assert.throws(() => classifyFprTournament(event, { ...exercise, type: { id: 2572, format: 'GROUP' } }, [...types, selector(5280, 2572)], now));
  assert.throws(() => classifyFprTournament(event, { ...exercise, type: { id: 847, format: 'GROUP' }, name: 'Турнир' }, types, now));
  assert.throws(() => classifyFprTournament(event, { ...exercise, exerciseTypeId: 2572 }, types, now));
  assert.throws(() => classifyFprTournament(event, { ...exercise, studioId: 'studio-b' }, types, now));
  assert.throws(() => fprV5Price(0));
});

test('verified FPR admission uses seat ledger and survives restart and inverse', { skip: !fixture }, async () => {
  const dbName = 'r3_fpr_' + process.pid;
  const effectiveAt = at(-1);
  process.env.TOURNAMENTS_MONGODB_URI = fixture!;
  process.env.TOURNAMENTS_MONGODB_DB = dbName;
  process.env.TOURNAMENTS_MONGODB_COLLECTION = 'custom_tournaments';
  process.env.SUBSCRIPTIONS_RESIDENCY_FPR_V5_ENABLED = 'false';
  process.env.SUBSCRIPTIONS_RESIDENCY_FPR_V5_PUBLICATION_DIGEST = fprDigest([FPR_V5_COMPATIBILITY_DIGEST, effectiveAt, fprDigest(types)]);
  process.env.SUBSCRIPTIONS_RESIDENCY_FPR_V5_CONFIRMED_SELECTORS = types.join(',');
  process.env.SUBSCRIPTIONS_RESIDENCY_FPR_V5_EFFECTIVE_AT = effectiveAt;
  const driver = new MongoClient(fixture!);
  const db = driver.db(dbName);
  const persistence = new TournamentsPersistenceService();
  const effective = db.collection('custom_tournaments');
  let rightOwner = 'client-a';
  let rightEnd = Date.parse(at(8));
  let amount = 10999;
  let purchasedAt = Date.parse(at(-0.5));
  let tariffCurrency: string | undefined = 'RUB';
  let providerReads = 0;
  let actor = { clientId: 'client-a', phoneNorm: '79990000001' };
  const authorities = {
    verifyCheckoutOwner: async (auth: string, token: string) => {
      assert.equal(auth, 'fixture-bearer');
      assert.equal(token, 'fixture-writer');
      return { ...actor };
    },
    refreshCheckoutIdentity: async (exerciseId: string, verified: typeof actor) => {
      const row = await effective.findOne({ exerciseId });
      assert.ok(row);
      return { ...event, exerciseId, actor: verified, tournament: { id: row.id },
        mappingChecks: [{ $eq: ['$exerciseId', exerciseId] }] };
    },
    assertTournamentOwnerNewOperationsOpen: () => undefined,
    isFprNetworkWidget: () => true,
    checkCheckoutAdmission: async (context: { exerciseId: string }) => {
      const row = await effective.findOne({ exerciseId: context.exerciseId });
      return { updatedAt: row!.updatedAt, gender: 'ANY', accessLevels: [] };
    }
  };
  const makeService = (storage: TournamentsPersistenceService) => {
    const service = new TournamentCheckoutService(authorities as never, storage, undefined, {
      readFprV5TournamentRight: async (_auth: string, expected: { clientId: string }) => {
        if (rightOwner !== expected.clientId) throw new Error('fixture right belongs to a different holder');
        return { activeFrom: Date.parse(at(-2)), activeTo: rightEnd, purchasedAt };
      }
    } as never);
    (service as any).http = async (path: string, _auth: string, body?: unknown) => {
      assert.equal(body, undefined, 'provider writes are outside this candidate');
      providerReads++;
      const exerciseId = path.includes('exercise-next') ? 'exercise-next' : event.exerciseId;
      return path.includes('/products/')
        ? [{ id: 'authoritative-tariff', productType: 'SERVICE', cost: amount, exerciseId, studioId: event.studioId, currency: tariffCurrency }]
        : { ...exercise, id: exerciseId };
    };
    return service;
  };
  const call = (service: TournamentCheckoutService, operationId: string, options: { exerciseId?: string; right?: string; abort?: boolean } = {}) =>
    service.residencyFprV5(options.exerciseId ?? event.exerciseId, 'fixture-bearer', 'fixture-writer',
      FPR_V5_COMPATIBILITY_DIGEST, { operationId, clientSubscriptionId: options.right ?? 'fixture-owned-right' }, options.abort);
  try {
    await driver.connect();
    for (const name of ['custom_tournaments', 'tournament_fpr_v5_exception_audit', 'tournament_fpr_v5_operations']) {
      await db.createCollection(name);
    }
    await effective.insertMany([event, { ...event, tournamentId: 'fixture-next', exerciseId: 'exercise-next' }].map(item => ({
      id: item.tournamentId, exerciseId: item.exerciseId, studioId: item.studioId, status: 'OPEN',
      name: item.exerciseId, slug: item.exerciseId, gender: 'ANY', updatedAt: at(-3), accessLevels: [], maxPlayers: 8, details: {}
    })));
    const main = makeService(persistence);
    await assert.rejects(call(main, 'original-key'), /Service Unavailable/);
    assert.equal(providerReads, 0);
    process.env.SUBSCRIPTIONS_RESIDENCY_FPR_V5_ENABLED = 'true';
    await assert.rejects(main.residencyFprV5(event.exerciseId, 'fixture-bearer', 'fixture-writer', 'invalid',
      { operationId: 'original-key', clientSubscriptionId: 'fixture-owned-right' }), /Service Unavailable/);
    rightOwner = 'another-holder';
    await assert.rejects(call(main, 'original-key'), /different holder/);
    rightOwner = actor.clientId;
    rightEnd = now - 1;
    await assert.rejects(call(main, 'original-key'), /Conflict/);
    rightEnd = Date.parse(at(8));
    purchasedAt = Date.parse(at(-2));
    await assert.rejects(call(main, 'original-key'), /Conflict/);
    purchasedAt = Date.parse(at(-0.5));
    tariffCurrency = undefined;
    await assert.rejects(call(main, 'original-key'), /Conflict/);
    tariffCurrency = 'RUB';
    await db.command({ collMod: 'tournament_fpr_v5_operations', validator: { ownerOperationId: { $exists: false } } });
    await assert.rejects(call(main, 'original-key'), /Service Unavailable/);
    const rolledBack = await effective.findOne({ id: event.tournamentId });
    assert.equal(rolledBack?.details.booking, undefined);
    await db.command({ collMod: 'tournament_fpr_v5_operations', validator: {} });
    const results = await Promise.allSettled(Array.from({ length: 5 }, () => call(main, 'original-key')));
    const original = await call(main, 'original-key');
    assert.equal(original.state, 'RESERVED');
    assert.ok('admission' in original);
    assert.equal(original.admission?.priceMinor, 5500);
    assert.equal(original.admission?.exceptionRevision, 0);
    assert.ok(results.some(result => result.status === 'fulfilled'));
    for (const result of results) if (result.status === 'fulfilled') assert.deepEqual(result.value, original);
    assert.equal(await db.collection('tournament_fpr_v5_operations').countDocuments(), 1);
    const persisted = await effective.findOne({ id: event.tournamentId });
    assert.equal(persisted?.details.booking.pendingJoinPayments.length, 1);
    assert.equal(persisted?.details.booking.pendingJoinPayments[0].ownerCommand.kind, 'FPR_V5');
    await assert.rejects(call(main, 'original-key', { right: 'replacement-right' }), /Conflict/);
    await assert.rejects(call(main, 'original-key', { exerciseId: 'exercise-next' }), /Conflict/);
    await assert.rejects(call(main, 'different-key'), /Conflict/);
    const mapping = [{ $eq: ['$exerciseId', event.exerciseId] }];
    const excluded = await persistence.writeFprException(event, mapping, 0, true, 'fixture', 'fixture-admin');
    assert.equal(excluded.revision, 1);
    assert.deepEqual((await persistence.listFprExceptions('')).items.map(item => item.tournament.id), [event.tournamentId]);
    assert.equal(await db.collection('tournament_fpr_v5_exception_audit').countDocuments(), 1);
    await assert.rejects(persistence.writeFprException(event, mapping, 0, false, 'stale', 'fixture-admin'), /Conflict/);
    amount = 5000;
    await assert.rejects(call(main, 'different-key'), /Conflict/);

    const rebooted = new TournamentsPersistenceService();
    try {
      process.env.SUBSCRIPTIONS_RESIDENCY_FPR_V5_ENABLED = 'false';
      const successor = makeService(rebooted);
      const beforeReplay = providerReads;
      assert.deepEqual(await call(successor, 'original-key'), original);
      assert.equal(providerReads, beforeReplay);
      const withdrawn = await call(successor, 'original-key', { abort: true });
      assert.equal(withdrawn.state, 'REFUSED');
      assert.deepEqual(await call(successor, 'original-key'), withdrawn);
      process.env.SUBSCRIPTIONS_RESIDENCY_FPR_V5_ENABLED = 'true';
      // Another verified event is automatically in scope, with its own operation.
      const next = await call(successor, 'next-original', { exerciseId: 'exercise-next' });
      assert.equal(next.state, 'RESERVED');
      assert.ok('admission' in next);
      assert.equal(next.admission?.priceMinor, 2500);
      await effective.updateOne({ id: 'fixture-next' }, {
        $set: { 'details.booking.pendingJoinPayments.0.providerCreateAttemptedAt': at(0) }
      });
      assert.equal((await call(successor, 'next-original', { exerciseId: 'exercise-next', abort: true })).state, 'PENDING_CONFIRMATION');
      assert.equal((await call(successor, 'next-original', { exerciseId: 'exercise-next' })).state, 'PENDING_CONFIRMATION');
    } finally { await rebooted.onModuleDestroy(); }
  } finally {
    await persistence.onModuleDestroy();
    await db.dropDatabase();
    await driver.close();
  }
});
