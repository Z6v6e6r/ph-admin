import 'reflect-metadata';
import * as assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { test } from 'node:test';
import { NotFoundException } from '@nestjs/common';
import { MongoClient, type ClientSession } from 'mongodb';
import { ResidencyProviderSyncService } from '../src/subscriptions/residency-provider-sync.service';
import { bindingFixture, newTournamentPurchase } from './residency-provider-sync.test';
import { TournamentCheckoutService } from '../src/tournaments/tournament-checkout.service';
import { TournamentServerBookingService } from '../src/tournaments/tournament-server-booking.service';
import type { TournamentServerBookingAttempt } from '../src/tournaments/tournament-server-booking';
import { TournamentsPersistenceService } from '../src/tournaments/tournaments-persistence.service';
import { TournamentsService } from '../src/tournaments/tournaments.service';
import { FPR_CUP_REGISTRATION_PATHS, FPR_V5_COMPATIBILITY_DIGEST, FPR_V5_TOURNAMENT_CATEGORIES, classifyFprTournament, fprDigest, fprV5Dictionary, fprV5Price, fprV5Publication, fprVivaEventKey } from '../src/tournaments/residency-fpr-v5';
import { VivaAdminService, type VivaExerciseTypeCatalog } from '../src/integrations/viva/viva-admin.service';

const fixture = process.env.R3_ISOLATED_MONGO;
const specialTariffId = 'd087196f-3de6-4098-bd64-2a8748192c95';
const promoFixture: { discountPrice?: unknown; discountPercent?: unknown } = {};
if (fixture) assert.match(new URL(fixture).href, /^mongodb:\/\/127\.0\.0\.1:\d+\/\?replicaSet=(?:r3isolated|residency_test)$/);
const event = { tenantKey: 'fixture-tenant', tournamentId: 'fixture-tournament', exerciseId: 'exercise-new', studioId: 'studio-a' };
const piterEvent = { ...event, tenantKey: 'iSkq6G', studioId: '1ea77cbf-bc36-49a1-96d6-f35c216a409b' };
const piterOffer = { id: '774eecdc-fc2c-4a89-b147-821f0931c724', productType: 'SERVICE', cost: 200_000, trialCost: 50_000 };
const piterType = { exerciseTypeId: '1013', directionId: '5550' };

const now = Date.now();
const confirmedEventKeys = [fprVivaEventKey(event)];
const publicationDigest = (scope: unknown[], keys = confirmedEventKeys) => fprDigest([
  FPR_V5_COMPATIBILITY_DIGEST, ...scope, 'VIVA_CONFIRMED_EVENTS_V1', [...keys].sort(),
]);

const at = (hours: number) => new Date(now + hours * 3600000).toISOString();
const exercise = { id: event.exerciseId, studio: { id: event.studioId },
  type: { id: 1013, format: 'GROUP' }, direction: { id: 5280 }, timeFrom: at(1), timeTo: at(5),
  inBooking: false, isCancelled: false };
const organizationId = 'fixture-organization';
const categoryIds = FPR_V5_TOURNAMENT_CATEGORIES;
const catalog = (when: number): VivaExerciseTypeCatalog => ({
  observedAt: new Date(when).toISOString(),
  studioScope: { studioId: event.studioId, organizationId },
  request: { method: 'GET', path: '/api/v1/exercises/types', query: '?page=0&size=100' },
  types: categoryIds.map(typeId => ({ typeId, name: 'Provider category', format: 'GROUP', deleted: false,
    showToUser: true, directionCount: 1, directions: [{ name: 'Fixture', directionId: 5280, deleted: false }] }))
});

test('verified classification and existing B21 rounding', () => {
  const types = fprV5Dictionary(event, catalog(now), organizationId, categoryIds, now).categories;
  assert.equal(classifyFprTournament(event, exercise, types, now).exerciseTypeId, '1013');
  const { isCancelled: _absentInVivaDto, ...publicExercise } = exercise;
  assert.equal(classifyFprTournament(event, publicExercise, types, now).exerciseTypeId, '1013');
  for (const flag of ['cancelled', 'canceled', 'isCancelled', 'archived', 'deleted']) {
    assert.throws(() => classifyFprTournament(event, { ...publicExercise, [flag]: true }, types, now));
  }
  assert.throws(() => classifyFprTournament(event, { ...publicExercise, type: { id: 2349, format: 'GROUP' } }, types, now));
  assert.equal(fprV5Price(10999), 5500);
  assert.throws(() => classifyFprTournament(event, { ...exercise, direction: { id: 7291 }, type: { id: 839 } }, types, now), /Conflict/);
  assert.throws(() => classifyFprTournament(event, { ...exercise, type: { id: 2572, format: 'GROUP' } }, new Map([...types, [2572, [5280]]]), now));
  assert.throws(() => classifyFprTournament(event, { ...exercise, type: { id: 847, format: 'GROUP' }, name: 'Турнир' }, types, now));
  assert.throws(() => classifyFprTournament(event, { ...exercise, exerciseTypeId: 2572 }, types, now));
  assert.throws(() => classifyFprTournament(event, { ...exercise, studioId: 'studio-b' }, types, now));
  assert.throws(() => fprV5Price(0));
});

test('League 839 uses the current LEVEL direction identity and halves a clean 5500 RUB tariff', () => {
  const snapshot = catalog(now);
  snapshot.types.find(row => row.typeId === 839)!.directions = [
    { directionId: 5278, name: 'League', deleted: false }
  ];
  const types = fprV5Dictionary(event, snapshot, organizationId, categoryIds, now).categories;
  const league = { ...exercise, type: { id: 839, format: 'GROUP' }, direction: { id: 5278 } };
  const classified = classifyFprTournament(event, league, types, now);
  assert.equal(classified.directionId, '5278');
  assert.throws(() => classifyFprTournament(event, { ...league, direction: { id: 5280 } }, types, now));
  assert.equal(fprV5Price(550_000), 275_000);
  assert.equal(fprV5Price(550_000, 240_000), 240_000);
});

test('FPR enforces the earliest authoritative cutoff at the exact millisecond', () => {
  const types = fprV5Dictionary(event, catalog(now), organizationId, categoryIds, now).categories;
  const start = Date.parse(exercise.timeFrom);
  const earlier = new Date(start - 15 * 60_000).toISOString();
  const cutoff = Date.parse(earlier);
  assert.equal(classifyFprTournament(event, exercise, types, start - 1).cutoffAt, start);
  assert.equal(classifyFprTournament(event, exercise, types, now, at(1), [at(2)]).cutoffAt, start);
  assert.equal(classifyFprTournament(event, exercise, types, now, at(1), [at(1)]).cutoffAt, start);
  const provider = { ...exercise, registrationDeadline: earlier };
  assert.equal(classifyFprTournament(event, provider, types, cutoff - 1, at(1), [at(2)]).cutoffAt, cutoff);
  assert.equal(classifyFprTournament(event, exercise, types, cutoff - 1, at(1), [earlier]).cutoffAt, cutoff);
  assert.equal(classifyFprTournament(event, exercise, types, cutoff - 1, at(1),
    [earlier, earlier.replace('Z', '+00:00')]).cutoffAt, cutoff);
  assert.throws(() => classifyFprTournament(event, provider, types, cutoff));
  assert.throws(() => classifyFprTournament(event, exercise, types, start));
  for (const invalid of ['', '2026-02-31T12:00:00Z', '2026-12-09T12:00:00', 123]) {
    assert.throws(() => classifyFprTournament(event, exercise, types, now, at(1), [invalid]));
  }
  assert.throws(() => classifyFprTournament(event, exercise, types, now, at(2)));
  assert.throws(() => classifyFprTournament(event, exercise, types, now, at(1), [earlier, at(2)]));
  assert.throws(() => classifyFprTournament(event, { ...exercise, clientsCount: 8, maxClientsCount: 8 }, types, now));
  assert.throws(() => classifyFprTournament(event, { ...exercise, availableSpots: [] }, types, now));
  assert.equal(classifyFprTournament(event,
    { ...exercise, clientsCount: 7, maxClientsCount: 8, availableSpots: [3] }, types, now).cutoffAt, start);
});

test('FPR a changed organizer deadline blocks a reserved operation before a provider send', { skip: !fixture }, async () => {
  await withFprFixture(async ({ effective, persistence, makeService, setPublication, call }) => {
    let writes = 0;
    const service = makeService(persistence, { createExerciseBooking: async () => {
      writes++;
      return { outcome: 'CREATED', bookingId: 'must-not-dispatch' };
    } });
    setPublication(true);
    await effective.updateOne({ id: event.tournamentId }, { $set: { registrationDeadline: at(-0.2) } });
    await assert.rejects(call(service, 'deadline-before-reserve'), /Conflict/);
    await effective.updateOne({ id: event.tournamentId }, { $set: { registrationDeadline: at(0.5) } });
    const key = { operationId: 'deadline-before-dispatch', clientSubscriptionId: 'fixture-owned-right' };
    const quote = await service.residencyFprV5(event.exerciseId, 'fixture-bearer', 'fixture-writer',
      FPR_V5_COMPATIBILITY_DIGEST, key, false, true);
    assert.ok('quoteDigest' in quote);
    assert.equal((await call(service, key.operationId)).state, 'RESERVED');
    await effective.updateOne({ id: event.tournamentId }, { $set: { registrationDeadline: at(-0.1) } });
    const dispatch = (phase: string) => service.dispatchFprV5(event.exerciseId, 'fixture-bearer', 'fixture-writer',
      FPR_V5_COMPATIBILITY_DIGEST, { ...key, quoteDigest: quote.quoteDigest, phase });
    assert.equal((await dispatch('BOOKING')).state, 'PENDING_CONFIRMATION');
    assert.equal(writes, 0);
    assert.equal((await service.reconcileFprV5(event.exerciseId, 'fixture-bearer', 'fixture-writer', key)).state,
      'PENDING_CONFIRMATION');
  });
});

test('publication allows only the two confirmed Viva tournament categories', t => {
  const values = {
    SUBSCRIPTIONS_RESIDENCY_FPR_V5_ENABLED: 'true',
    SUBSCRIPTIONS_RESIDENCY_FPR_V5_EFFECTIVE_AT: at(-1),
    SUBSCRIPTIONS_RESIDENCY_FPR_V5_CATALOG_TENANTS: event.tenantKey,
    SUBSCRIPTIONS_RESIDENCY_FPR_V5_CATALOG_ORGANIZATION: organizationId,
    SUBSCRIPTIONS_RESIDENCY_FPR_V5_TOURNAMENT_CATEGORY_IDS: '1013,839',
    SUBSCRIPTIONS_RESIDENCY_FPR_V5_CONFIRMED_EVENTS: JSON.stringify(confirmedEventKeys),
    SUBSCRIPTIONS_RESIDENCY_FPR_V5_PUBLICATION_DIGEST: ''
  };
  const saved = new Map(Object.keys(values).map(key => [key, process.env[key]]));
  t.after(() => {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  const expected = publicationDigest([at(-1), organizationId, [event.tenantKey], categoryIds]);
  Object.assign(process.env, { ...values, SUBSCRIPTIONS_RESIDENCY_FPR_V5_PUBLICATION_DIGEST: expected });
  assert.deepEqual(fprV5Publication(FPR_V5_COMPATIBILITY_DIGEST, event, now).categoryIds, categoryIds);
  const anotherExercise = { ...event, exerciseId: 'unconfirmed-exercise-at-same-studio' };
  const unpublished = (error: unknown) =>
    (error as { response?: { code?: string } }).response?.code === 'FPR_V5_NOT_PUBLISHED';
  assert.throws(() => fprV5Publication(FPR_V5_COMPATIBILITY_DIGEST, anotherExercise, now), unpublished);
  const extended = [...confirmedEventKeys, fprVivaEventKey(anotherExercise)];
  process.env.SUBSCRIPTIONS_RESIDENCY_FPR_V5_CONFIRMED_EVENTS = JSON.stringify(extended);
  assert.throws(() => fprV5Publication(FPR_V5_COMPATIBILITY_DIGEST, event, now), unpublished);
  process.env.SUBSCRIPTIONS_RESIDENCY_FPR_V5_PUBLICATION_DIGEST =
    publicationDigest([at(-1), organizationId, [event.tenantKey], categoryIds], extended);
  assert.equal(fprV5Publication(FPR_V5_COMPATIBILITY_DIGEST, anotherExercise, now).categoryIds.length, 2);
  for (const invalid of ['', '{', '[]', JSON.stringify([confirmedEventKeys[0], confirmedEventKeys[0]]), '["*"]']) {
    process.env.SUBSCRIPTIONS_RESIDENCY_FPR_V5_CONFIRMED_EVENTS = invalid;
    assert.throws(() => fprV5Publication(FPR_V5_COMPATIBILITY_DIGEST, event, now), unpublished);
  }
  process.env.SUBSCRIPTIONS_RESIDENCY_FPR_V5_CONFIRMED_EVENTS = JSON.stringify(confirmedEventKeys);

  for (const unverified of [[839], [839, 839], [839, 2349], [839, 1013, 2572]]) {
    process.env.SUBSCRIPTIONS_RESIDENCY_FPR_V5_TOURNAMENT_CATEGORY_IDS = unverified.join(',');
    process.env.SUBSCRIPTIONS_RESIDENCY_FPR_V5_PUBLICATION_DIGEST = publicationDigest([at(-1), organizationId, [event.tenantKey], unverified]);
    assert.throws(() => fprV5Publication(FPR_V5_COMPATIBILITY_DIGEST, event, now));
  }
});

test('publication binds each exact widget/studio to its RUB organization and rejects ambiguous scope', t => {
  const values = {
    SUBSCRIPTIONS_RESIDENCY_FPR_V5_ENABLED: 'true',
    SUBSCRIPTIONS_RESIDENCY_FPR_V5_EFFECTIVE_AT: at(-1),
    SUBSCRIPTIONS_RESIDENCY_FPR_V5_TOURNAMENT_CATEGORY_IDS: '1013,839',
    SUBSCRIPTIONS_RESIDENCY_FPR_V5_CATALOG_STUDIO_ORGANIZATIONS: '',
    SUBSCRIPTIONS_RESIDENCY_FPR_V5_CONFIRMED_EVENTS: JSON.stringify(confirmedEventKeys),
    SUBSCRIPTIONS_RESIDENCY_FPR_V5_PUBLICATION_DIGEST: ''
  };
  const saved = new Map(Object.keys(values).map(key => [key, process.env[key]]));
  t.after(() => {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  const a = [event.tenantKey, event.studioId, organizationId];
  const b = [event.tenantKey, 'studio-other', 'org-other'];
  const secondWidget = ['widget-other', event.studioId, 'org-third'];
  const otherStudioEvent = { ...event, studioId: 'studio-other' };
  const otherWidgetEvent = { ...event, tenantKey: 'widget-other' };
  const keys = [...confirmedEventKeys, fprVivaEventKey(otherStudioEvent), fprVivaEventKey(otherWidgetEvent)];
  const digest = publicationDigest([at(-1), 'VIVA_STUDIO_ORGANIZATIONS_V1', [a, b, secondWidget], categoryIds], keys);
  Object.assign(process.env, { ...values,
    SUBSCRIPTIONS_RESIDENCY_FPR_V5_CATALOG_STUDIO_ORGANIZATIONS: JSON.stringify([secondWidget, b, a]),
    SUBSCRIPTIONS_RESIDENCY_FPR_V5_CONFIRMED_EVENTS: JSON.stringify(keys),
    SUBSCRIPTIONS_RESIDENCY_FPR_V5_PUBLICATION_DIGEST: digest });
  assert.equal(fprV5Publication(FPR_V5_COMPATIBILITY_DIGEST, event, now).organizationId, organizationId);
  assert.equal(fprV5Publication(FPR_V5_COMPATIBILITY_DIGEST, otherStudioEvent, now).organizationId, 'org-other');
  assert.equal(fprV5Publication(FPR_V5_COMPATIBILITY_DIGEST, otherWidgetEvent, now).organizationId, 'org-third');
  assert.throws(() => fprV5Publication(FPR_V5_COMPATIBILITY_DIGEST, { ...otherWidgetEvent, studioId: 'studio-other' }, now));
  for (const scope of [[a, a], [a, [event.tenantKey, event.studioId, 'foreign-org']], [[event.tenantKey, '*', organizationId]]]) {
    process.env.SUBSCRIPTIONS_RESIDENCY_FPR_V5_CATALOG_STUDIO_ORGANIZATIONS = JSON.stringify(scope);
    assert.throws(() => fprV5Publication(FPR_V5_COMPATIBILITY_DIGEST, event, now));
  }
  assert.notEqual(fprVivaEventKey(event), fprVivaEventKey({ ...event, studioId: 'other-studio' }));
  assert.notEqual(fprVivaEventKey(event), fprVivaEventKey({ ...event, tenantKey: 'other-widget' }));
});

test('mapped catalog admits new event keys only in digest-bound widget and organization scope', t => {
  const flag = 'SUBSCRIPTIONS_RESIDENCY_FPR_V5_MAPPED_CATALOG_ENABLED';
  const events = 'SUBSCRIPTIONS_RESIDENCY_FPR_V5_CONFIRMED_EVENTS';
  const policy = 'SUBSCRIPTIONS_RESIDENCY_FPR_V5_PUBLICATION_DIGEST';
  const scope = 'SUBSCRIPTIONS_RESIDENCY_FPR_V5_CATALOG_STUDIO_ORGANIZATIONS';
  const studios = [[event.tenantKey, event.studioId, organizationId]];
  const values = {
    [flag]: 'true', [events]: undefined, [scope]: JSON.stringify(studios),
    SUBSCRIPTIONS_RESIDENCY_FPR_V5_ENABLED: 'true',
    SUBSCRIPTIONS_RESIDENCY_FPR_V5_EFFECTIVE_AT: at(-1),
    SUBSCRIPTIONS_RESIDENCY_FPR_V5_TOURNAMENT_CATEGORY_IDS: '1013,839',
    [policy]: fprDigest([FPR_V5_COMPATIBILITY_DIGEST, at(-1),
      'VIVA_STUDIO_ORGANIZATIONS_V1', studios, categoryIds, 'VIVA_MAPPED_CATALOG_V1'])
  };
  t.after(() => {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  const saved = new Map(Object.keys(values).map(key => [key, process.env[key]]));
  for (const [key, value] of Object.entries(values)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  const read = (input = event) => fprV5Publication(FPR_V5_COMPATIBILITY_DIGEST, input, now);
  assert.equal(read().organizationId, organizationId);
  assert.equal(read({ ...event, exerciseId: 'tomorrows-new-exercise' }).policyDigest, values[policy]);
  assert.throws(() => read({ ...event, studioId: 'unknown-studio' }));
  assert.throws(() => read({ ...event, tenantKey: 'foreign-widget' }));
  process.env[events] = JSON.stringify(confirmedEventKeys);
  assert.throws(() => read());
  delete process.env[events];
  process.env[flag] = 'typo';
  assert.throws(() => read());
  process.env[flag] = 'true';
  process.env[policy] = publicationDigest([at(-1), 'VIVA_STUDIO_ORGANIZATIONS_V1', studios, categoryIds]);
  assert.throws(() => read());
  process.env[policy] = values[policy]!;
  delete process.env[scope];
  assert.throws(() => read());
});

test('mapped catalog quotes newly mapped paid tournaments and still rejects ambiguous prices and unbound events',
  { skip: !fixture }, async () => {
    await withFprFixture(async ({ makeService, persistence, setPromo, setPublication, changeAmount, retireMapping }) => {
      const mode = 'SUBSCRIPTIONS_RESIDENCY_FPR_V5_MAPPED_CATALOG_ENABLED';
      const scope = 'SUBSCRIPTIONS_RESIDENCY_FPR_V5_CATALOG_STUDIO_ORGANIZATIONS';
      const events = 'SUBSCRIPTIONS_RESIDENCY_FPR_V5_CONFIRMED_EVENTS';
      const policy = 'SUBSCRIPTIONS_RESIDENCY_FPR_V5_PUBLICATION_DIGEST';
      const saved = new Map([mode, scope, events, policy].map(key => [key, process.env[key]]));
      const studios = [[event.tenantKey, event.studioId, organizationId]];
      try {
        setPublication(true);
        process.env[mode] = 'true';
        process.env[scope] = JSON.stringify(studios);
        delete process.env[events];
        process.env[policy] = fprDigest([FPR_V5_COMPATIBILITY_DIGEST,
          process.env.SUBSCRIPTIONS_RESIDENCY_FPR_V5_EFFECTIVE_AT,
          'VIVA_STUDIO_ORGANIZATIONS_V1', studios, categoryIds, 'VIVA_MAPPED_CATALOG_V1']);
        const service = makeService(persistence);
        const quote = () => service.residencyFprV5('exercise-next', 'fixture-bearer', 'fixture-writer',
          FPR_V5_COMPATIBILITY_DIGEST, { operationId: 'new-catalog-event', clientSubscriptionId: 'fixture-owned-right' },
          false, true);
        changeAmount(550000);
        const priced = await quote();
        assert.ok('priceMinor' in priced);
        assert.equal(priced.priceMinor, 275000);
        setPromo({ discountPrice: 400000, discountPercent: 0 });
        await assert.rejects(quote, (error: any) => error.getResponse().code === 'FPR_PRICE_UNVERIFIED');
        setPromo({});
        retireMapping('exercise-next');
        await assert.rejects(quote, (error: any) => error.getResponse().code === 'FPR_VIVA_ONLY_ADMISSION_REQUIRED');
      } finally {
        for (const [key, value] of saved) {
          if (value === undefined) delete process.env[key];
          else process.env[key] = value;
        }
      }
    });
  });

test('Viva-only identification uses a verified stable event key and preserves the admission barrier', { skip: !fixture }, async () => {
  await withFprFixture(async ({ db, effective, persistence, makeService, setPublication, retireMapping }) => {
    const key = 'fixture-native-only';
    retireMapping(event.exerciseId);
    setPublication(true);
    const scope = [[event.tenantKey, event.studioId, organizationId]];
    const field = 'SUBSCRIPTIONS_RESIDENCY_FPR_V5_CATALOG_STUDIO_ORGANIZATIONS';
    const old = process.env[field];
    process.env[field] = JSON.stringify(scope);
    process.env.SUBSCRIPTIONS_RESIDENCY_FPR_V5_PUBLICATION_DIGEST = publicationDigest([process.env.SUBSCRIPTIONS_RESIDENCY_FPR_V5_EFFECTIVE_AT,
      'VIVA_STUDIO_ORGANIZATIONS_V1', scope, categoryIds]);
    try {
      const service = makeService(persistence);
      await assert.rejects(service.residencyFprV5(event.exerciseId, 'fixture-bearer', 'fixture-writer',
        FPR_V5_COMPATIBILITY_DIGEST, { operationId: key, clientSubscriptionId: 'fixture-owned-right' }, false, true),
      (error: any) => {
        assert.deepEqual(error.getResponse(), { code: 'FPR_VIVA_ONLY_ADMISSION_REQUIRED', eventKey: fprVivaEventKey(event) });
        return true;
      });
      assert.equal(await db.collection('tournament_fpr_v5_operations').countDocuments(), 0);
      assert.equal((await effective.findOne({ id: event.tournamentId }))?.details.booking, undefined);
    } finally {
      if (old === undefined) delete process.env[field];
      else process.env[field] = old;
    }
  });
});

test('a Viva-only event uses the exact canonical CUP mapping and its current admission rules', { skip: !fixture }, async () => {
  await withFprFixture(async ({ db, effective, persistence, makeService, setPublication, call }) => {
    const identity = { clientId: 'client-a', tenantKey: event.tenantKey, phoneNorm: '79990000001' };
    const key = { operationId: 'native-bound-event', clientSubscriptionId: 'fixture-owned-right' };
    const canonical = new TournamentsService(null as never, null as never, null as never, persistence,
      null as never, null as never);
    canonical.verifyCheckoutOwner = async () => identity as Awaited<ReturnType<TournamentsService['verifyCheckoutOwner']>>;
    canonical.isFprNetworkWidget = tenant => tenant === event.tenantKey;
    let rating = 1;
    canonical.resolveTournamentAdmissionLevel = async () => ({ status: 'OK', ratingNumeric: rating });
    const service = makeService(persistence, undefined, canonical);
    const quote = () => service.residencyFprV5(event.exerciseId, 'fixture-bearer', 'fixture-writer',
      FPR_V5_COMPATIBILITY_DIGEST, key, false, true);
    const rejectsCode = (work: Promise<unknown>, code: string) => assert.rejects(work,
      (error: { response?: { code?: string } }) => error.response?.code === code);
    await effective.deleteOne({ id: event.tournamentId });
    const scope = [[event.tenantKey, event.studioId, organizationId]];
    const field = 'SUBSCRIPTIONS_RESIDENCY_FPR_V5_CATALOG_STUDIO_ORGANIZATIONS';
    const previousScope = process.env[field];
    process.env[field] = JSON.stringify(scope);
    process.env.SUBSCRIPTIONS_RESIDENCY_FPR_V5_PUBLICATION_DIGEST = publicationDigest([process.env.SUBSCRIPTIONS_RESIDENCY_FPR_V5_EFFECTIVE_AT,
      'VIVA_STUDIO_ORGANIZATIONS_V1', scope, categoryIds]);
    setPublication(true);
    try {
      await rejectsCode(quote(), 'FPR_VIVA_ONLY_ADMISSION_REQUIRED');
      assert.equal(await db.collection('tournament_fpr_v5_operations').countDocuments(), 0);

      // This row represents an authorized CUP organizer's explicit mapping and rules.
      // The public checkout must not create it or infer those rules from Viva.
      const ownerRow = { id: event.tournamentId, exerciseId: event.exerciseId, studioId: event.studioId,
        name: 'Canonical tournament', slug: 'canonical-tournament', status: 'REGISTRATION',
        gender: 'MIXED', accessLevels: ['3'], levelTolerance: 0, maxPlayers: 2, updatedAt: at(-3),
        startsAt: exercise.timeFrom, endsAt: exercise.timeTo, participants: [], waitlist: [],
        details: { booking: { vivaExerciseId: event.exerciseId, vivaStudioId: event.studioId,
          vivaWidgetId: event.tenantKey } } };
      await effective.insertOne({ ...ownerRow });
      await rejectsCode(quote(), 'LEVEL_NOT_ALLOWED');

      rating = 3;
      assert.equal((await quote()).state, 'QUOTED');
      await effective.insertOne({ ...ownerRow, id: 'conflicting-canonical-owner' });
      await rejectsCode(quote(), 'TOURNAMENT_TARGET_AMBIGUOUS');
      await effective.deleteOne({ id: 'conflicting-canonical-owner' });
      await effective.updateOne({ id: event.tournamentId }, { $set: { 'details.booking.vivaWidgetId': 'other-widget' } });
      await rejectsCode(quote(), 'TOURNAMENT_IDENTITY_MISMATCH');
      await effective.updateOne({ id: event.tournamentId }, { $set: { 'details.booking.vivaWidgetId': event.tenantKey,
        participants: [{ phone: '79990000002' }, { phone: '79990000003' }] } });
      await rejectsCode(call(service, key.operationId), 'FPR_RULE_OR_CAPACITY_CHANGED');
      assert.equal(await db.collection('tournament_fpr_v5_operations').countDocuments(), 0);
      await effective.updateOne({ id: event.tournamentId }, { $set: { participants: [{ phone: '79990000002' }] } });
      assert.equal((await call(service, key.operationId)).state, 'RESERVED');
      const journal = await db.collection('tournament_fpr_v5_operations').findOne({});
      assert.deepEqual(journal?.originalEvent, event);
    } finally {
      if (previousScope === undefined) delete process.env[field];
      else process.env[field] = previousScope;
    }
  });
});

test('FPR attributes a body-loss booking only to the 201 Location on the original verified response', async (t) => {
  const viva = new VivaAdminService() as any;
  viva.resolveAccessToken = async () => 'fixture-viva-credential';
  viva.getResolvedSettings = async () => ({ config: { baseUrl: 'https://api.vivacrm.ru' } });
  const oldFetch = global.fetch;
  t.after(() => { global.fetch = oldFetch; });
  const target = 'https://api.vivacrm.ru/api/v1/exercises/event-a/bookings';
  const base = { exerciseId: 'event-a', clientId: 'client-a', phone: '79990000001', recoverCreatedLocation: true };
  const cases = [
    { status: 201, location: '/api/v1/exercises/event-a/bookings/booking-a', known: true },
    { status: 201, location: '/api/v1/clients/client-a/bookings/booking-a', known: true },
    { status: 201, location: '/api/v1/exercises/event-other/bookings/booking-a' },
    { status: 201, location: 'https://other.invalid/api/v1/exercises/event-a/bookings/booking-a' },
    { status: 201, location: '/api/v1/exercises/event-a/bookings/booking-a?redirect=1' },
    { status: 201, location: '/api/v1/clients/client-other/bookings/booking-a' },
    { status: 201, location: '/api/v1/clients/client-a/bookings/booking-a', url: target + '/other' },
    { status: 201, location: '/api/v1/clients/client-a/bookings/booking-a', json: { id: 'foreign-booking' } },
    { status: 201, location: '/api/v1/clients/client-a/bookings/booking-a', enabled: false },
    { status: 201 },
    { status: 200, location: '/api/v1/clients/client-a/bookings/booking-a' }
  ] as const;
  for (const scenario of cases) {
    let calls = 0;
    global.fetch = (async (request: string, init?: RequestInit) => {
      assert.equal(request, target);
      assert.equal(init?.method, 'POST');
      calls++;
      const response = new Response(null, { status: scenario.status,
        headers: 'location' in scenario ? { Location: scenario.location } : {} });
      Object.defineProperty(response, 'url', { value: 'url' in scenario ? scenario.url : target });
      response.json = async () => {
        if ('json' in scenario) return scenario.json;
        throw new Error('truncated provider body');
      };
      return response;
    }) as typeof fetch;
    const result = await viva.createExerciseBooking({ ...base,
      recoverCreatedLocation: !('enabled' in scenario), forbidRedirect: true });
    assert.equal(result.outcome, 'known' in scenario ? 'CREATED' : 'UNKNOWN');
    if ('known' in scenario) assert.equal(result.bookingId, 'booking-a');
    assert.equal(calls, 1);
  }
});

async function withFprFixture(run: (fixtureContext: {
  db: ReturnType<MongoClient['db']>;
  persistence: TournamentsPersistenceService;
  effective: ReturnType<ReturnType<MongoClient['db']>['collection']>;
  makeService: (storage: TournamentsPersistenceService, provider?: Partial<VivaAdminService>,
    canonical?: TournamentsService, rightReader?: ResidencyProviderSyncService['readFprV5TournamentRight']) => TournamentCheckoutService;
  call: (service: TournamentCheckoutService, operationId: string,
    options?: { exerciseId?: string; right?: string; abort?: boolean }) => ReturnType<TournamentCheckoutService['residencyFprV5']>;
  setPromo: (value: typeof promoFixture) => void;
  retireMapping: (id: string) => void;
  setPublication: (enabled: boolean) => void;
  changeRightOwner: (value: string) => void;
  changeRightEnd: (value: number) => void;
  changePurchase: (value: number) => void;
  changeCurrency: (value: string | undefined) => void;
  changeAmount: (value: number) => void;
  changeTrialCost: (value: number) => void;
  useSpecialTariff: (directionId: number, serviceId?: string) => void;
  extendPublication: (exerciseId: string) => void;
  changeCatalogue: (value?: VivaExerciseTypeCatalog) => void;
  getProviderReads: () => number;
}) => Promise<void>, target = event) {
  const event = target;
  const confirmedEventKeys = [fprVivaEventKey(event)];
  const dbName = 'r3_fpr_' + process.pid;
  const effectiveAt = at(-1);
  process.env.TOURNAMENTS_MONGODB_URI = fixture!;
  process.env.TOURNAMENTS_MONGODB_DB = dbName;
  process.env.TOURNAMENTS_MONGODB_COLLECTION = 'custom_tournaments';
  process.env.SUBSCRIPTIONS_RESIDENCY_FPR_V5_ENABLED = 'false';
  process.env.SUBSCRIPTIONS_RESIDENCY_FPR_V5_CONFIRMED_EVENTS = JSON.stringify(confirmedEventKeys);
  process.env.SUBSCRIPTIONS_RESIDENCY_FPR_V5_PUBLICATION_DIGEST = publicationDigest(
    [effectiveAt, organizationId, [event.tenantKey], categoryIds], confirmedEventKeys);
  process.env.SUBSCRIPTIONS_RESIDENCY_FPR_V5_CATALOG_TENANTS = event.tenantKey;
  process.env.SUBSCRIPTIONS_RESIDENCY_FPR_V5_CATALOG_ORGANIZATION = organizationId;
  process.env.SUBSCRIPTIONS_RESIDENCY_FPR_V5_TOURNAMENT_CATEGORY_IDS = categoryIds.join(',');
  process.env.SUBSCRIPTIONS_RESIDENCY_FPR_V5_EFFECTIVE_AT = effectiveAt;
  const driver = new MongoClient(fixture!);
  const db = driver.db(dbName);
  const persistence = new TournamentsPersistenceService();
  const effective = db.collection('custom_tournaments');
  let rightOwner = 'client-a';
  let rightEnd = Date.parse(at(8));
  let amount = 10999;
  let currentCatalogue: VivaExerciseTypeCatalog | undefined;
  let purchasedAt = Date.parse(at(-0.5));
  let tariffCurrency: string | undefined = 'RUB';
  let trialCost: number | undefined;
  let tariffId = 'authoritative-tariff';
  let tariffDirection = exercise.direction.id;
  let promo = promoFixture;
  let retiredExerciseId: string | undefined;
  let providerReads = 0;
  let actor = { tenantKey: event.tenantKey, clientId: 'client-a', phoneNorm: '79990000001' };
  const authorities = {
    verifyCheckoutOwner: async (auth: string, token: string) => {
      assert.equal(auth, 'fixture-bearer');
      assert.equal(token, 'fixture-writer');
      return { ...actor };
    },
    refreshCheckoutIdentity: async (exerciseId: string, verified: typeof actor) => {
      if (exerciseId === retiredExerciseId) throw new NotFoundException({ code: 'TOURNAMENT_TARGET_UNMAPPED' });
      const row = await effective.findOne({ exerciseId });
      if (!row) throw new NotFoundException();
      const readPath = (path: string) => path.split('.').reduce((value, part) => value?.[part], row);
      const fprRegistration = { startsAt: row.startsAt, deadlines: FPR_CUP_REGISTRATION_PATHS.map(readPath),
        checks: FPR_CUP_REGISTRATION_PATHS.map(path => readPath(path) === undefined
          ? { $eq: [{ $type: '$' + path }, 'missing'] } : { $eq: ['$' + path, { $literal: readPath(path) }] }) };
      return { ...event, exerciseId, actor: verified, tournament: { id: row.id }, fprRegistration,
        mappingChecks: [{ $eq: ['$exerciseId', exerciseId] }] };
    },
    assertTournamentOwnerNewOperationsOpen: () => undefined,
    isFprNetworkWidget: () => true,
    checkCheckoutAdmission: async (context: { exerciseId: string }) => {
      const row = await effective.findOne({ exerciseId: context.exerciseId });
      return { updatedAt: row!.updatedAt, gender: 'ANY', accessLevels: [] };
    }
  };
  const makeService = (storage: TournamentsPersistenceService, provider?: Partial<VivaAdminService>,
    canonical?: TournamentsService, rightReader?: ResidencyProviderSyncService['readFprV5TournamentRight']) => {
    const readCatalog = async (studioScope: unknown) => {
      assert.deepEqual(studioScope, { studioId: event.studioId, organizationId });
      providerReads++;
      return currentCatalogue ?? { ...catalog(Date.now()), studioScope };
    };
    const service = new TournamentCheckoutService(canonical ?? authorities as never, storage, {
      ...provider,
      createExerciseBooking: provider?.createExerciseBooking && (async (input: Parameters<VivaAdminService['createExerciseBooking']>[0]) => {
        if (input.beforeResidencyDispatch && !await input.beforeResidencyDispatch()) {
          return { outcome: 'REJECTED', reasonCode: 'FIXTURE_PRE_POST_REFUSED' };
        }
        return provider.createExerciseBooking!({ ...input,
          beforeResidencyDispatch: input.beforeResidencyDispatch && (async () => true) });
      }),
      listExerciseTypes: async (options: { studioScope: unknown }) => readCatalog(options.studioScope)
    } as never, {
      readFprV5TournamentRight: rightReader ?? (async (_auth: string, expected: { clientId: string }) => {
        if (rightOwner !== expected.clientId) throw new Error('fixture right belongs to a different holder');
        return { activeFrom: Date.parse(at(-2)), activeTo: rightEnd, purchasedAt };
      }),
      readFprV5TournamentCatalog: readCatalog
    } as never);
    (service as any).http = async (path: string, _auth: string, body?: unknown) => {
      assert.equal(body, undefined, 'the end-user provider reader must only issue GET');
      providerReads++;
      const exerciseId = path.includes('exercise-next') ? 'exercise-next' : event.exerciseId;
      return path.includes('/products/')
        ? { products: [{ id: tariffId, productType: 'SERVICE', cost: amount,
          currency: tariffCurrency, trialCost, ...promo }], totalElements: 1 }
        : { ...exercise, id: exerciseId, studio: { id: event.studioId }, direction: { id: tariffDirection } };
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
    await run({ db, persistence, effective, makeService, call, setPromo: value => { promo = value; },
      retireMapping: id => { retiredExerciseId = id; },
      setPublication: value => { process.env.SUBSCRIPTIONS_RESIDENCY_FPR_V5_ENABLED = String(value); },
      changeRightOwner: value => { rightOwner = value; }, changeRightEnd: value => { rightEnd = value; },
      changePurchase: value => { purchasedAt = value; }, changeCurrency: value => { tariffCurrency = value; },
      extendPublication: exerciseId => {
        const keys = [...confirmedEventKeys, fprVivaEventKey({ ...event, exerciseId })];
        process.env.SUBSCRIPTIONS_RESIDENCY_FPR_V5_CONFIRMED_EVENTS = JSON.stringify(keys);
        process.env.SUBSCRIPTIONS_RESIDENCY_FPR_V5_PUBLICATION_DIGEST =
          publicationDigest([effectiveAt, organizationId, [event.tenantKey], categoryIds], keys);
      },
      changeCatalogue: value => { currentCatalogue = value; },
      changeAmount: value => { amount = value; }, changeTrialCost: value => { trialCost = value; },
      useSpecialTariff: (directionId, serviceId = specialTariffId) => {
        tariffId = serviceId;
        tariffDirection = directionId;
        currentCatalogue = { ...catalog(Date.now()), studioScope: { studioId: event.studioId, organizationId } };
        for (const type of currentCatalogue.types) type.directions = [{ name: 'Fixture', directionId: directionId, deleted: false }];
      },
      getProviderReads: () => providerReads });
  } finally {
    await persistence.onModuleDestroy();
    await db.dropDatabase();
    await driver.close();
  }
}

test('FPR quotes before provider activation and rechecks payment before reserving', { skip: !fixture }, async () => {
  await withFprFixture(async ({ db, persistence, makeService, setPublication }) => {
    setPublication(true);
    const source = newTournamentPurchase();
    const paidAt = at(-0.5);
    Object.assign(source.transaction, { client: { id: 'client-a' }, createDate: paidAt, paymentDate: paidAt });
    source.subscription.purchaseDate = paidAt;
    const snapshot = bindingFixture();
    snapshot.mapping.tenantId = event.tenantKey;
    snapshot.publications[0].effectiveAt = at(-1);
    const config = ['SUBSCRIPTIONS_RESIDENCY_SYNC_STUDIO_ID', 'SUBSCRIPTIONS_RUNTIME_CONTEXT_MAX_STALENESS_SECONDS'];
    const prior = config.map(key => process.env[key]);
    process.env[config[0]] = event.studioId;
    process.env[config[1]] = '60';
    try {
      const sync = new ResidencyProviderSyncService({
        authorizeResidencyTournamentRead: async () => ({ tenantId: event.tenantKey, providerClientId: 'client-a' })
      } as never, { binding: async () => snapshot } as never, {
        readResidencySubscriptionEvidence: async () => ({ ...structuredClone(source),
          instanceObservedAt: new Date().toISOString(), productObservedAt: new Date().toISOString() })
      } as never);
      let bookingPosts = 0, paymentPosts = 0;
      const bookingId = 'fresh-booking';
      const service = makeService(persistence, {
        createExerciseBooking: async () => {
          bookingPosts++;
          return { outcome: 'CREATED', bookingId };
        },
        readClientBookingHistory: async () => new Map([[bookingId, { id: bookingId, clientId: 'client-a',
          exerciseId: event.exerciseId, studioId: event.studioId, isCancelled: false }]]),
        createBookingPaymentCheckout: async () => { paymentPosts++; throw Error('payment not expected'); }
      }, undefined, sync.readFprV5TournamentRight.bind(sync));
      const key = { operationId: 'fresh-purchase', clientSubscriptionId: source.subscription.subscriptionId };
      const quote = await service.residencyFprV5(event.exerciseId, 'fixture-bearer', 'fixture-writer',
        FPR_V5_COMPATIBILITY_DIGEST, key, false, true);
      assert.ok('quoteDigest' in quote && quote.state === 'QUOTED');
      assert.equal(quote.priceMinor, 5500);
      const reserve = () => service.residencyFprV5(event.exerciseId, 'fixture-bearer', 'fixture-writer',
        FPR_V5_COMPATIBILITY_DIGEST, { ...key, quoteDigest: quote.quoteDigest });
      source.transaction.transactionRefunds = [{ status: 'PENDING' }];
      await assert.rejects(reserve(), (e: any) => e.getResponse?.().code === 'RESIDENCY_7291_INSTANCE_UNVERIFIED');
      assert.equal(await db.collection('tournament_fpr_v5_operations').countDocuments(), 0);
      source.transaction.transactionRefunds = [];
      const held = await reserve();
      assert.ok('admission' in held && held.state === 'RESERVED');
      assert.equal(held.admission?.priceMinor, quote.priceMinor);
      assert.deepEqual(await reserve(), held);
      assert.equal(await db.collection('tournament_fpr_v5_operations').countDocuments(), 1);
      const dispatch = (phase: string) => service.dispatchFprV5(event.exerciseId, 'fixture-bearer', 'fixture-writer',
        FPR_V5_COMPATIBILITY_DIGEST, { ...key, phase, quoteDigest: quote.quoteDigest });
      source.transaction.transactionRefunds = [{ status: 'PENDING' }];
      await dispatch('BOOKING');
      assert.equal(bookingPosts, 0);
      source.transaction.transactionRefunds = [];
      assert.equal((await dispatch('BOOKING')).state, 'BOOKING_ACKNOWLEDGED');
      assert.equal(bookingPosts, 1);
      source.subscription.status = 'REFUNDED';
      await dispatch('PAYMENT');
      assert.equal(paymentPosts, 0);
      assert.equal(bookingPosts, 1);
    } finally {
      config.forEach((key, i) => { if (prior[i] === undefined) delete process.env[key]; else process.env[key] = prior[i]; });
    }
  });
});

test('verified FPR admission uses seat ledger and survives restart and inverse', { skip: !fixture }, async () => {
  await withFprFixture(async ({ db, persistence, effective, makeService, call, setPublication, changeRightOwner,
    changeRightEnd, changeCurrency, changeAmount, getProviderReads, extendPublication }) => {
    const main = makeService(persistence);
    await assert.rejects(call(main, 'original-key'), /Service Unavailable/);
    assert.equal(getProviderReads(), 0);
    setPublication(true);
    await assert.rejects(main.residencyFprV5(event.exerciseId, 'fixture-bearer', 'fixture-writer', 'invalid',
      { operationId: 'original-key', clientSubscriptionId: 'fixture-owned-right' }), /Service Unavailable/);
    changeRightOwner('another-holder');
    await assert.rejects(call(main, 'original-key'), /different holder/);
    changeRightOwner('client-a');
    changeRightEnd(now - 1);
    await assert.rejects(call(main, 'original-key'), /Conflict/);
    changeRightEnd(Date.parse(at(8)));
    changeCurrency('USD');
    await assert.rejects(call(main, 'original-key'), /Conflict/);
    changeCurrency(undefined);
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
    assert.equal(original.admission?.tariffId, 'authoritative-tariff');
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
    changeAmount(5000);
    await assert.rejects(call(main, 'different-key'), /Conflict/);

    const rebooted = new TournamentsPersistenceService();
    try {
      setPublication(false);
      const successor = makeService(rebooted);
      const beforeReplay = getProviderReads();
      assert.deepEqual(await call(successor, 'original-key'), original);
      assert.equal(getProviderReads(), beforeReplay);
      const withdrawn = await call(successor, 'original-key', { abort: true });
      assert.equal(withdrawn.state, 'REFUSED');
      assert.deepEqual(await call(successor, 'original-key'), withdrawn);
      setPublication(true);
      await assert.rejects(call(successor, 'next-original', { exerciseId: 'exercise-next' }), /Service Unavailable/);
      extendPublication('exercise-next');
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
  });
});

test('FPR wins each dispatch CAS once, then recovers a lost payment ACK by GET on the original binding',
  { skip: !fixture }, async () => {
    await withFprFixture(async ({ persistence, effective, makeService, call, setPublication, retireMapping,
      changeCatalogue, changeAmount }) => {
      const exerciseId = event.exerciseId, bookingId = 'booking-one', transactionId = 'transaction-one';
      let bookingPosts = 0, paymentPosts = 0;
      let booking: Record<string, unknown> | undefined;
      let transaction: Record<string, any> | undefined;
      const provider: Partial<VivaAdminService> = {
        createExerciseBooking: async input => {
          assert.equal(await input.beforeResidencyDispatch?.(), true);
          bookingPosts++;
          booking = { id: bookingId, exerciseId, clientId: 'client-a', studioId: event.studioId, isCancelled: false };
          return { outcome: 'CREATED', bookingId };
        },
        createBookingPaymentCheckout: async input => {
          assert.equal(await input.beforeResidencyDispatch?.(), true);
          assert.equal(input.exactFprService, true);
          assert.deepEqual(input.bookingIds, [bookingId]);
          assert.equal(input.amountMinor, 5500);
          assert.equal(input.discountAmountMinor, 5499);
          paymentPosts++;
          booking = { ...booking, transactionId };
          transaction = { id: transactionId, clientId: 'client-a', studioId: event.studioId, currency: 'RUB',
            discountReason: input.discountReason, sum: 10999, toPay: 5500, paymentMethod: 'SMS', status: 'UNPAID',
            products: [{ id: input.productId, type: 'SERVICE', count: 1, discount: 5499, paymentBookingIds: [bookingId] }] };
          throw new Error('provider committed but the HTTP response was lost');
        },
        readClientBookingHistory: async () => booking ? new Map([[bookingId, booking]]) : new Map(),
        readTournamentCopayTransaction: async id => {
          assert.equal(id, transactionId);
          return transaction ? { status: 200, data: transaction } : undefined;
        }
      };
      const main = makeService(persistence, provider);
      const key = { operationId: 'dispatch-original', clientSubscriptionId: 'fixture-owned-right' };
      setPublication(true);
      const quote = await main.residencyFprV5(exerciseId, 'fixture-bearer', 'fixture-writer',
        FPR_V5_COMPATIBILITY_DIGEST, key, false, true);
      assert.equal(quote.state, 'QUOTED');
      assert.ok('quoteDigest' in quote && typeof quote.quoteDigest === 'string');
      assert.equal((await effective.findOne({ id: event.tournamentId }))?.details.booking, undefined);
      const original = { ...key, quoteDigest: quote.quoteDigest };
      const dispatch = (service: TournamentCheckoutService, phase: string) => service.dispatchFprV5(exerciseId,
        'fixture-bearer', 'fixture-writer', FPR_V5_COMPATIBILITY_DIGEST, { ...original, phase });
      const readback = (service: TournamentCheckoutService) =>
        service.reconcileFprV5(exerciseId, 'fixture-bearer', 'fixture-writer', original);
      setPublication(true);
      assert.equal((await call(main, original.operationId)).state, 'RESERVED');
      await assert.rejects(main.dispatchFprV5(exerciseId, 'fixture-bearer', 'fixture-writer',
        FPR_V5_COMPATIBILITY_DIGEST, { ...original, phase: 'BOOKING', quoteDigest: 'altered' }), /Conflict/);
      assert.equal(bookingPosts, 0);
      const withoutDirection = catalog(Date.now());
      for (const type of withoutDirection.types) type.directions = [{ name: 'Fixture', directionId: 5278, deleted: false }];
      changeCatalogue(withoutDirection);
      assert.equal((await dispatch(main, 'BOOKING')).state, 'PENDING_CONFIRMATION');
      changeCatalogue({ ...catalog(Date.now()), studioScope: { studioId: 'other-studio', organizationId } });
      assert.equal((await dispatch(main, 'BOOKING')).state, 'PENDING_CONFIRMATION');
      changeCatalogue();
      changeAmount(12000);
      assert.equal((await dispatch(main, 'BOOKING')).state, 'PENDING_CONFIRMATION');
      changeAmount(10999);

      const claimBooking = persistence.claimFprBooking.bind(persistence);
      persistence.claimFprBooking = async (...args) => {
        await effective.updateOne({ id: event.tournamentId }, { $inc: { 'residencyFprV5Exception.revision': 1 } });
        return claimBooking(...args);
      };
      assert.equal((await dispatch(main, 'BOOKING')).state, 'PENDING_CONFIRMATION');
      persistence.claimFprBooking = claimBooking;
      await effective.updateOne({ id: event.tournamentId }, { $unset: { residencyFprV5Exception: '' } });
      assert.equal(bookingPosts, 0);
      assert.equal((await effective.findOne({ id: event.tournamentId }))?.details.booking.pendingJoinPayments[0]
        .providerCreateAttemptedAt, undefined);
      await Promise.all(Array.from({ length: 5 }, () => dispatch(main, 'BOOKING')));
      assert.equal(bookingPosts, 1);
      assert.equal((await call(main, original.operationId, { abort: true })).state, 'PENDING_CONFIRMATION');
      await assert.rejects(call(main, 'dispatch-different'), /Conflict/);
      assert.deepEqual(await readback(main), { state: 'BOOKING_ACKNOWLEDGED', bookingId });
      const resumed = await main.residencyFprV5(exerciseId, 'fixture-bearer', 'fixture-writer',
        FPR_V5_COMPATIBILITY_DIGEST, key, false, true);
      assert.equal(resumed.state, 'QUOTED');
      assert.ok('quoteDigest' in resumed);
      assert.equal(resumed.quoteDigest, original.quoteDigest);

      changeAmount(12000); // An acknowledged booking must keep its original admitted amount.
      await Promise.all(Array.from({ length: 5 }, () => dispatch(main, 'PAYMENT')));
      assert.equal(paymentPosts, 1);
      assert.deepEqual(await readback(main), { state: 'PAYMENT_PENDING', bookingId, transactionId });
      transaction!.cardPaymentInfo = { status: 'PENDING', paymentUrl: 'https://pay.vivacrm.ru/fixture' };
      transaction!.paymentDueDate = at(0.5);
      assert.deepEqual(await readback(main), { state: 'PAYMENT_PENDING', bookingId, transactionId, toPayMinor: 5500,
        paymentUrl: 'https://pay.vivacrm.ru/fixture', paymentExpiresAt: at(0.5) });
      transaction!.cardPaymentInfo.paymentUrl = 'https://example.test/fixture';
      assert.deepEqual(await readback(main), { state: 'PAYMENT_PENDING', bookingId, transactionId });

      setPublication(false);
      retireMapping(exerciseId);
      const fresh = new TournamentsPersistenceService();
      try {
        const rebooted = makeService(fresh, provider);
        transaction!.status = 'PAID';
        transaction!.toPay = 5499;
        assert.equal((await readback(rebooted)).state, 'PENDING_CONFIRMATION');
        transaction!.toPay = 5500;
        const correlation = transaction!.discountReason;
        transaction!.discountReason = 'different-operation';
        assert.equal((await readback(rebooted)).state, 'PENDING_CONFIRMATION');
        transaction!.discountReason = correlation;
        transaction!.transactionStatus = { transactionStatus: 'UNPAID' };
        assert.equal((await readback(rebooted)).state, 'PENDING_CONFIRMATION');
        delete transaction!.transactionStatus;
        const terminal = { state: 'COMPLETED', bookingId, transactionId };
        process.env.SUBSCRIPTIONS_RESIDENCY_FPR_V5_RECOVERY_ENABLED = 'true';
        try { assert.deepEqual(await rebooted.reconcilePendingFprPayments(), { checked: 1, completed: 1 }); }
        finally { delete process.env.SUBSCRIPTIONS_RESIDENCY_FPR_V5_RECOVERY_ENABLED; }
        assert.deepEqual(await readback(rebooted), terminal);
        assert.deepEqual(await readback(rebooted), terminal);
        assert.deepEqual(await dispatch(rebooted, 'BOOKING'), terminal);
        assert.deepEqual(await dispatch(rebooted, 'PAYMENT'), terminal);
        const row = await effective.findOne({ id: event.tournamentId });
        assert.equal(row?.participants.length, 1);
        assert.equal(row?.participants[0].vivaBookingId, bookingId);
        assert.equal(row?.participants[0].paymentStatus, 'PAID');
        assert.equal(bookingPosts, 1);
        assert.equal(paymentPosts, 1);
      } finally { await fresh.onModuleDestroy(); }
    });
  });

test('FPR reads the original key after full booking ACK loss without retrying or adopting an ambiguous booking',
  { skip: !fixture }, async () => {
    await withFprFixture(async ({ db, effective, persistence, makeService, call, setPublication, retireMapping }) => {
      let bookingPosts = 0, paymentPosts = 0, providerReads = 0;
      const provider: Partial<VivaAdminService> = {
        createExerciseBooking: async () => {
          bookingPosts++;
          throw new Error('booking POST acknowledgement lost');
        },
        createBookingPaymentCheckout: async () => {
          paymentPosts++;
          throw new Error('unexpected payment POST');
        },
        readClientBookingHistory: async () => {
          providerReads++;
          return new Map([['ambiguous-id', { id: 'ambiguous-id', clientId: 'client-a',
            exerciseId: event.exerciseId, studioId: event.studioId, isCancelled: false }]]);
        }
      };
      const service = makeService(persistence, provider);
      setPublication(true);
      const key = { operationId: 'lost-booking', clientSubscriptionId: 'fixture-owned-right' };
      const admitted = await call(service, key.operationId);
      assert.equal(admitted.state, 'RESERVED');
      assert.ok('admission' in admitted);
      const original = { ...key, quoteDigest: fprDigest(admitted.admission) };
      const dispatch = (phase: string) => service.dispatchFprV5(event.exerciseId, 'fixture-bearer', 'fixture-writer',
        FPR_V5_COMPATIBILITY_DIGEST, { ...original, phase });
      assert.equal((await dispatch('BOOKING')).state, 'PENDING_CONFIRMATION');
      assert.equal((await service.reconcileFprV5(event.exerciseId, 'fixture-bearer', 'fixture-writer', original)).state,
        'PENDING_CONFIRMATION');
      assert.equal((await dispatch('BOOKING')).state, 'PENDING_CONFIRMATION');
      assert.equal((await service.residencyFprV5(event.exerciseId, 'fixture-bearer', 'fixture-writer',
        FPR_V5_COMPATIBILITY_DIGEST, key, false, true)).state, 'ALREADY_STARTED');
      assert.equal((await dispatch('PAYMENT')).state, 'PENDING_CONFIRMATION');
      assert.equal((await call(service, original.operationId, { abort: true })).state, 'PENDING_CONFIRMATION');
      await assert.rejects(call(service, 'replacement-operation'), /Conflict/);
      setPublication(false);
      retireMapping(event.exerciseId);
      const reopened = new TournamentsPersistenceService();
      try {
        const reader = makeService(reopened, provider);
        const status = (request: unknown) => reader.reconcileFprV5(event.exerciseId, 'fixture-bearer', 'fixture-writer',
          request);
        const expected = { state: 'PENDING_CONFIRMATION', code: 'FPR_ORIGINAL_STATE_UNVERIFIED' };
        assert.deepEqual(await Promise.all([status(original), status(original), status(original)]),
          [expected, expected, expected]);
        await assert.rejects(status({ ...original, clientSubscriptionId: 'different-owned-right' }), /Conflict/);
        for (const phase of ['BOOKING', 'PAYMENT']) {
          assert.deepEqual(await reader.dispatchFprV5(event.exerciseId, 'fixture-bearer', 'fixture-writer',
            FPR_V5_COMPATIBILITY_DIGEST, { ...original, phase }), expected);
        }
        assert.equal(await db.collection('tournament_fpr_v5_operations').countDocuments({ originalEvent: { $exists: true } }), 1);
        const row = await effective.findOne({ id: event.tournamentId });
        const pending = row?.details.booking.pendingJoinPayments;
        assert.equal(pending.length, 1);
        assert.equal(pending[0].ownerCommand.requestOperationId, original.operationId);
        assert.equal(pending[0].state, 'PROVIDER_RESULT_UNKNOWN');
        assert.ok(pending[0].providerCreateAttemptedAt);
        assert.equal(pending[0].fprBookingId, undefined);
        assert.equal(pending[0].fprPaymentAttemptedAt, undefined);
        assert.deepEqual(row?.participants ?? [], []);
      } finally { await reopened.onModuleDestroy(); }
      assert.equal(bookingPosts, 1);
      assert.equal(paymentPosts, 0);
      assert.equal(providerReads, 0);
    });
  });

test('FPR prevents a second booking under a different key when the original CUP row was archived',
  { skip: !fixture }, async t => {
    for (const originalHasGuard of [true, false]) {
      await t.test(originalHasGuard ? 'with a dispatch guard' : 'with a historical FPR row', async () => {
        await withFprFixture(async ({ db, effective, persistence, makeService, setPublication, call }) => {
          const canonical = new TournamentsService(null as never, null as never, null as never, persistence,
            null as never, null as never);
          canonical.verifyCheckoutOwner = async () => ({ clientId: 'client-a', tenantKey: event.tenantKey,
            phoneNorm: '79990000001' }) as Awaited<ReturnType<TournamentsService['verifyCheckoutOwner']>>;
          canonical.resolveCheckoutIdentity = async exerciseId =>
            canonical.refreshCheckoutIdentity(exerciseId, await canonical.verifyCheckoutOwner());
          canonical.isFprNetworkWidget = tenant => tenant === event.tenantKey;
          canonical.resolveTournamentAdmissionLevel = async () => ({ status: 'OK', ratingNumeric: 3 });
          let bookingPosts = 0;
          const service = makeService(persistence, {
            createExerciseBooking: async () => {
              bookingPosts++;
              throw new Error('fixture loses the entire booking response');
            }
          }, canonical);
          const details = { booking: { vivaExerciseId: event.exerciseId, vivaStudioId: event.studioId,
            vivaWidgetId: event.tenantKey } };
          await effective.updateOne({ id: event.tournamentId }, { $set: { details, gender: 'MIXED' } });
          setPublication(true);
          const dispatch = async (operationId: string) => {
            const admission = await call(service, operationId);
            assert.equal(admission.state, 'RESERVED');
            assert.ok('admission' in admission);
            return service.dispatchFprV5(event.exerciseId, 'fixture-bearer', 'fixture-writer',
              FPR_V5_COMPATIBILITY_DIGEST, { operationId, clientSubscriptionId: 'fixture-owned-right',
                quoteDigest: fprDigest(admission.admission), phase: 'BOOKING' });
          };
          assert.equal((await dispatch('original-before-remap')).state, 'PENDING_CONFIRMATION');
          assert.equal(bookingPosts, 1);
          const original = await effective.findOne({ id: event.tournamentId });
          assert.ok(original);
          const { _id, ...newMapping } = original;
          await effective.updateOne({ _id }, { $set: { archived: true }, $unset: {
            exerciseId: '', studioId: '', 'details.booking.vivaExerciseId': '', 'details.booking.vivaWidgetId': '',
            'details.booking.vivaStudioId': ''
          } });
          await effective.insertOne({ ...newMapping, id: 'replacement-cup-tournament', slug: 'replacement-cup-tournament', details });
          const journal = db.collection<{ _id: string }>('tournament_fpr_v5_operations');
          const dispatchGuard = { _id: /^fpr-booking-dispatch:/ };
          assert.equal(await journal.countDocuments(dispatchGuard), 1);
          if (!originalHasGuard) await journal.deleteOne(dispatchGuard);

          assert.deepEqual(await service.residencyFprV5(event.exerciseId, 'fixture-bearer', 'fixture-writer',
            FPR_V5_COMPATIBILITY_DIGEST, { operationId: 'replacement-quote', clientSubscriptionId: 'fixture-owned-right' },
            false, true), { state: 'ALREADY_STARTED' });
          const attempts = await Promise.allSettled([dispatch('replacement-key-one'), dispatch('replacement-key-two')]);
          assert.equal(bookingPosts, 1, 'a new CUP row and request key must not cause another provider send');
          for (const attempt of attempts) {
            assert.equal(attempt.status, 'rejected');
            assert.equal(attempt.reason.getResponse().code, 'FPR_ORIGINAL_STATE_UNVERIFIED');
          }
          const replacement = await effective.findOne({ id: 'replacement-cup-tournament' });
          assert.ok(replacement);
          const regular = { ...original.details.booking.pendingJoinPayments[0], state: 'PROVIDER_CREATE_PENDING',
            transactionId: 'ordinary-checkout-after-remap', ownerCommand: { kind: 'CHECKOUT' } };
          delete regular.providerCreateAttemptedAt;
          await effective.updateOne({ _id: replacement._id },
            { $set: { 'details.booking.pendingJoinPayments': [regular] } });
          assert.equal(await persistence.claimTournamentCheckout(replacement.id, regular, {
            updatedAt: replacement.updatedAt, gender: replacement.gender, accessLevels: replacement.accessLevels
          }, [{ $eq: ['$exerciseId', event.exerciseId] }]), false,
          'ordinary checkout cannot dispatch another paid transaction for an FPR booking with lost ACK');
          const held = await effective.findOne({ _id: replacement._id });
          assert.equal(held?.details.booking.pendingJoinPayments[0].state, 'PROVIDER_CREATE_PENDING');
          await assert.rejects(service.subscriptionAdmission(event.exerciseId, 'fixture-bearer',
            { operationId: 'subscription-after-remap', clientSubscriptionId: 'ordinary-subscription' }),
          (error: any) => error.getResponse().code === 'TOURNAMENT_OPERATION_ALREADY_STARTED');
          assert.equal(await journal.countDocuments({ originalEvent: { $exists: true } }), 1);
          assert.equal((await service.reconcileFprV5(event.exerciseId, 'fixture-bearer', 'fixture-writer',
            { operationId: 'original-before-remap', clientSubscriptionId: 'fixture-owned-right' })).state, 'PENDING_CONFIRMATION');
        });
      });
    }
  });

test('FPR preserves the original payment claim through racing status sync and an explicit mapping edit',
  { skip: !fixture }, async () => {
    await withFprFixture(async ({ effective, persistence, makeService, setPublication, call }) => {
      setPublication(true);
      assert.equal((await call(makeService(persistence), 'journal-cas')).state, 'RESERVED');
      const original = await effective.findOne({ id: event.tournamentId });
      assert.ok(original);
      const op = original.details.booking.pendingJoinPayments[0];
      assert.equal(await persistence.claimFprBooking(original.id, op, {
        updatedAt: original.updatedAt, gender: original.gender, accessLevels: original.accessLevels
      }, [{ $eq: ['$exerciseId', event.exerciseId] }]), true);
      const bookingId = 'booking-journal-cas';
      assert.equal(await persistence.updateFprDispatch(original.id, op, { phase: 'BOOKING_ACK', bookingId }), true);
      const paymentClaim = { phase: 'PAYMENT_CLAIM', bookingId, at: at(0),
        mappingChecks: [{ $eq: ['$exerciseId', event.exerciseId] }] } as const;
      const secondWriter = new TournamentsPersistenceService();
      await secondWriter.readFprOperation({ tenantKey: event.tenantKey, clientId: op.clientId, operationId: 'journal-cas' });
      const storage = persistence as any;
      const getCollection = storage.collection.bind(storage);
      storage.collection = async (...args: unknown[]) => {
        const collection = await getCollection(...args);
        const updateOne = collection.updateOne.bind(collection);
        collection.updateOne = async (...update: any[]) => {
          if (update[1]?.$set?.details) {
            assert.equal(await secondWriter.updateFprDispatch(original.id, op, paymentClaim), true);
          }
          return updateOne(...update);
        };
        return collection;
      };
      try {
        await assert.rejects(persistence.updateCustomTournament(original.id, { statusReason: 'Provider status sync' }),
          (error: any) => error.getResponse().code === 'TOURNAMENT_LOCAL_OWNER_REQUIRED');
      } finally {
        delete storage.collection;
        await secondWriter.onModuleDestroy();
      }
      const claimed = await effective.findOne({ id: original.id });
      await persistence.updateCustomTournament(original.id, {
        exerciseId: 'different-mapping',
        details: { booking: { vivaExerciseId: 'different-mapping', pendingJoinPayments: [] } }
      });
      const remapped = await effective.findOne({ id: original.id });
      assert.equal(remapped?.details.booking.vivaExerciseId, 'different-mapping');
      assert.deepEqual(remapped?.details.booking.pendingJoinPayments, claimed?.details.booking.pendingJoinPayments);
      assert.equal(remapped?.details.booking.pendingJoinPayments[0].fprPaymentAttemptedAt, paymentClaim.at);
      assert.equal(await persistence.updateFprDispatch(original.id, op, paymentClaim), false);
    });
  });

test('FPR commits only one booking claim across two independently reserved CUP rows', { skip: !fixture }, async () => {
  await withFprFixture(async ({ db, effective, persistence, makeService, setPublication, call }) => {
    const service = makeService(persistence);
    setPublication(true);
    const first = await call(service, 'first-reservation');
    assert.equal(first.state, 'RESERVED');
    const old = await effective.findOne({ id: event.tournamentId });
    assert.ok(old);
    const { _id, ...mapped } = old;
    await effective.updateOne({ _id }, { $set: { archived: true }, $unset: { exerciseId: '' } });
    const replacementId = 'replacement-for-booking-race';
    await effective.insertOne({ ...mapped, id: replacementId, details: {} });
    assert.equal((await call(service, 'second-reservation')).state, 'RESERVED');
    await effective.updateOne({ _id }, { $set: { archived: false, exerciseId: event.exerciseId } });

    // Both contenders already hold a reservation from a time when their mapping was unique.
    const claim = async (id: string) => {
      const current = await effective.findOne({ id });
      assert.ok(current);
      return persistence.claimFprBooking(id, current.details.booking.pendingJoinPayments[0], {
        updatedAt: current.updatedAt, gender: current.gender, accessLevels: current.accessLevels
      }, [{ $eq: ['$exerciseId', event.exerciseId] }]);
    };
    const journal = db.collection<{ _id: string }>('tournament_fpr_v5_operations');
    const guard = { _id: /^fpr-booking-dispatch:/ };
    await db.command({ collMod: 'tournament_fpr_v5_operations', validator: { $nor: [guard] } });
    await assert.rejects(claim(event.tournamentId), /Service Unavailable/);
    const restored = await effective.findOne({ _id });
    assert.equal(restored?.details.booking.pendingJoinPayments[0].state, 'PROVIDER_CREATE_PENDING');
    assert.equal(await journal.countDocuments(guard), 0);

    await db.command({ collMod: 'tournament_fpr_v5_operations', validator: {} });
    const claims = await Promise.allSettled([claim(event.tournamentId), claim(replacementId)]);
    assert.equal(claims.filter(result => result.status === 'fulfilled' && result.value).length, 1);
    assert.equal(await journal.countDocuments(guard), 1);
    const attempts = await effective.find({ id: { $in: [event.tournamentId, replacementId] } }).toArray();
    assert.deepEqual(attempts.map(row => row.details.booking.pendingJoinPayments[0].state).sort(),
      ['PROVIDER_CREATE_PENDING', 'PROVIDER_RESULT_UNKNOWN']);
  });
});

test('ordinary checkout and FPR cannot both dispatch across a row replacement', { skip: !fixture }, async () => {
  await withFprFixture(async ({ effective, persistence, makeService, setPublication, call }) => {
    setPublication(true);
    assert.equal((await call(makeService(persistence), 'parallel-fpr')).state, 'RESERVED');
    const original = await effective.findOne({ id: event.tournamentId });
    assert.ok(original);
    const fpr = original.details.booking.pendingJoinPayments[0];
    const ordinary = { ...fpr, transactionId: 'parallel-ordinary', ownerCommand: { kind: 'CHECKOUT' } };
    const { _id, ...mapped } = original;
    const replacement = { ...mapped, id: 'parallel-ordinary-row', slug: 'parallel-ordinary-row',
      details: { booking: { pendingJoinPayments: [ordinary] } } };
    await effective.insertOne(replacement);
    const mapping = [{ $eq: ['$exerciseId', event.exerciseId] }];
    const rule = { updatedAt: original.updatedAt, gender: original.gender, accessLevels: original.accessLevels };
    const permitted = await Promise.all([
      persistence.claimFprBooking(original.id, fpr, rule, mapping),
      persistence.claimTournamentCheckout(replacement.id, ordinary, rule, mapping)
    ]);
    assert.ok(permitted.filter(Boolean).length <= 1);
    assert.equal(await persistence.claimFprBooking(original.id, fpr, rule, mapping), false);
  });
});

test('FREE, server-booking and FPR share the dispatch fence after widget and CUP row replacement', { skip: !fixture }, async t => {
  for (const [first, second] of [['FPR', 'FREE'], ['FREE', 'FPR'], ['FPR', 'SERVER'], ['SERVER', 'FPR'],
    ['FREE', 'SERVER'], ['SERVER', 'FREE'], ['FREE', 'FREE'], ['SERVER', 'SERVER']] as const) {
    await t.test(`${first} before ${second}`, async () => {
      await withFprFixture(async ({ persistence, effective, makeService, setPublication, call }) => {
        setPublication(true);
        assert.equal((await call(makeService(persistence), 'widget-original')).state, 'RESERVED');
        const row = await effective.findOne({ id: event.tournamentId });
        assert.ok(row);
        const fpr = row.details.booking.pendingJoinPayments[0];
        const alternateWidget = 'other-viva-widget';
        const { _id, ...baseRow } = row;
        const captured = (kind: typeof first | typeof second, widgetId: string) => ({
          ...baseRow, gender: 'MIXED', startsAt: at(1), endsAt: at(3), details: {
            sourceTournamentSnapshot: { source: 'VIVA' },
            booking: { vivaExerciseId: event.exerciseId, vivaStudioId: event.studioId, vivaWidgetId: widgetId,
              ...(kind === 'FPR' ? { pendingJoinPayments: [{ ...fpr, widgetId }] } : {}),
              ...(kind === 'SERVER' ? { serverBooking: { baseAmountMinor: 5500, discountReason: 'Fixture' } } : {}) }
          }
        });
        await effective.replaceOne({ _id }, captured(first, event.tenantKey));
        const dispatches: string[] = [];
        let nextProvider: string;
        const provider: Partial<VivaAdminService> = {
          createExerciseBooking: async input => {
            assert.equal(input.forbidRedirect, true);
            assert.equal(input.exerciseId, event.exerciseId);
            assert.equal(input.clientId, fpr.clientId);
            dispatches.push(nextProvider);
            return { outcome: 'UNKNOWN', reasonCode: 'FIXTURE_NO_ACK' };
          },
          listExerciseBookings: async () => [{ id: 'foreign-match', exerciseId: event.exerciseId, clientId: fpr.clientId }],
          createBookingPaymentCheckout: async () => assert.fail('an unattributed booking cannot start a payment')
        };
        const canonical = new TournamentsService(null as never, null as never, null as never, persistence, null as never,
          null as never, provider as VivaAdminService, undefined, undefined, {
            verifyTrustedBearer: async (auth: string) => ({ actor: {
              verified: true, clientId: fpr.clientId, phoneNorm: fpr.phone, tenantKey: auth, name: 'Fixture'
            } })
          } as never);
        const internals = canonical as any;
        internals.hydrateCustomTournament = async (target: unknown) => target;
        internals.fetchVivaJoinPurchaseOptions = async () => [];
        internals.enrichTournamentParticipantWithViva = async (participant: unknown) => participant;
        const server = new TournamentServerBookingService(canonical, persistence, provider as VivaAdminService);
        const previousMode = process.env.TOURNAMENT_SERVER_BOOKING_MODE;
        process.env.TOURNAMENT_SERVER_BOOKING_MODE = 'enabled';
        const send = async (kind: string, id: string, slug: string, widgetId: string) => {
          nextProvider = kind;
          if (kind === 'FREE') {
            return canonical.registerPublicParticipant(slug, { name: 'Fixture', phone: fpr.phone, clientId: fpr.clientId,
              vivaAuthorizationHeader: widgetId });
          }
          if (kind === 'SERVER') return server.join(id, widgetId, 'widget-fixture-idempotency-key');
          const target = await canonical.readCheckoutTarget(event.exerciseId, widgetId);
          const rule = { gender: 'MIXED' as const, updatedAt: row.updatedAt, accessLevels: [] };
          if (await persistence.claimFprBooking(id, { ...fpr, widgetId }, rule, target.mappingChecks)) dispatches.push(kind);
        };
        try {
          await send(first, event.tournamentId, row.slug, event.tenantKey);
          assert.deepEqual(dispatches, [first]);
          await effective.updateOne({ _id }, { $set: { archived: true } });
          await effective.insertOne({ ...captured(second, alternateWidget), id: 'replacement-row', slug: 'replacement-row' });
          await send(second, 'replacement-row', 'replacement-row', alternateWidget);
          await send(second, 'replacement-row', 'replacement-row', alternateWidget);
          if (first === 'SERVER') {
            const original = await server.status(event.tournamentId, event.tenantKey);
            assert.equal(original.state, 'BOOKING_UNKNOWN');
            assert.equal(original.errorCode, 'BOOKING_ATTRIBUTION_REQUIRED');
            assert.equal(original.bookingId, null);
          }
          assert.deepEqual(dispatches, [first], 'one synthetic booking, zero retries after widget replacement');
        } finally {
          if (previousMode === undefined) delete process.env.TOURNAMENT_SERVER_BOOKING_MODE;
          else process.env.TOURNAMENT_SERVER_BOOKING_MODE = previousMode;
        }
      });
    });
  }
});

test('FPR and server-booking stop when both phases commit before the final read', { skip: !fixture, timeout: 15000 }, async () => {
  await withFprFixture(async ({ persistence, effective, makeService, setPublication, call }) => {
    setPublication(true);
    assert.equal((await call(makeService(persistence), 'parallel-server-original')).state, 'RESERVED');
    const row = await effective.findOne({ id: event.tournamentId });
    assert.ok(row);
    const fpr = row.details.booking.pendingJoinPayments[0];
    const server = await persistence.serverBookingAttemptsCollection();
    const original = { _id: 'server-other-row:client-a', schemaVersion: 1, tournamentId: 'server-other-row',
      clientId: fpr.clientId, exerciseId: fpr.exerciseId, studioId: fpr.studioId,
      idempotencyKey: 'fixture-server-parallel-key', generation: 1, revision: 1, state: 'ADMITTED',
      price: { baseAmountMinor: 5500, discountMinor: 0, discountReason: 'Fixture', productId: null },
      startDecision: {} as TournamentServerBookingAttempt['startDecision'], providerDecision: null,
      bookingId: null, payment: null, errorCode: null, createdAt: at(0), updatedAt: at(0) } as const;
    const claiming = { ...original, revision: 2, state: 'BOOKING' as const };
    await server.insertOne(original);
    const internals = persistence as any;
    const checkServer: (exerciseId: string, clientId: string, session: ClientSession, exceptId?: string) => Promise<boolean> =
      internals.hasServerBookingDispatch.bind(persistence);
    const checkFpr = persistence.hasFprBookingAttempt.bind(persistence);
    let arrivals = 0;
    let release!: () => void;
    const both = new Promise<void>(resolve => { release = resolve; });
    const arrive = async () => { if (++arrivals === 2) release(); await both; };
    internals.hasServerBookingDispatch = async (...args: Parameters<typeof checkServer>) => {
      if (!args[2].inTransaction() && !args[3]) await arrive();
      return checkServer(...args);
    };
    persistence.hasFprBookingAttempt = async (...args) => {
      if (args[2] && !args[2].inTransaction()) await arrive();
      return checkFpr(...args);
    };
    const rule = { gender: row.gender, updatedAt: row.updatedAt, accessLevels: row.accessLevels };
    assert.deepEqual(await Promise.all([
      persistence.claimFprBooking(row.id, fpr, rule, [{ $eq: ['$exerciseId', fpr.exerciseId] }]),
      persistence.claimServerBookingDispatch(claiming, 1)
    ]), [false, 'BLOCKED']);
    assert.equal(arrivals, 2);
    internals.hasServerBookingDispatch = checkServer;
    persistence.hasFprBookingAttempt = checkFpr;
    assert.equal((await server.findOne({ _id: original._id }))?.state, 'BOOKING');
    assert.equal(await persistence.claimServerBookingDispatch(claiming, 1), 'STALE');
    assert.equal(await persistence.claimFprBooking(row.id, fpr, rule, [{ $eq: ['$exerciseId', fpr.exerciseId] }]), false);

    // A read failure after a different durable phase also leaves that phase non-retryable.
    const another = { ...original, _id: 'server-later-row:client-a', tournamentId: 'server-later-row' };
    await server.insertOne(another);
    persistence.hasFprBookingAttempt = async () => { throw new Error('injected read failure after commit'); };
    await assert.rejects(persistence.claimServerBookingDispatch({ ...another, revision: 2, state: 'BOOKING' }, 1),
      /injected read failure after commit/);
    persistence.hasFprBookingAttempt = checkFpr;
    assert.equal((await server.findOne({ _id: another._id }))?.state, 'BOOKING');
    assert.equal(await persistence.claimServerBookingDispatch({ ...another, revision: 2, state: 'BOOKING' }, 1), 'STALE');
  });
});

test('FPR cannot send when a different row granted ordinary subscription admission', { skip: !fixture }, async () => {
  await withFprFixture(async ({ effective, persistence, makeService, setPublication, call }) => {
    setPublication(true);
    assert.equal((await call(makeService(persistence), 'fpr-with-existing-subscription')).state, 'RESERVED');
    const original = await effective.findOne({ id: event.tournamentId });
    assert.ok(original);
    const fpr = original.details.booking.pendingJoinPayments[0];
    const ordinary = { ...fpr, transactionId: 'old-subscription-admission', ownerCommand: { kind: 'SUBSCRIPTION' } };
    const { _id, ...mapped } = original;
    await effective.insertOne({ ...mapped, id: 'old-subscription-row', archived: true,
      details: { booking: { pendingJoinPayments: [ordinary] } } });
    assert.equal(await persistence.claimFprBooking(original.id, fpr, {
      updatedAt: original.updatedAt, gender: original.gender, accessLevels: original.accessLevels
    }, [{ $eq: ['$exerciseId', event.exerciseId] }]), false);
  });
});

test('legacy public purchase and subscription claims share the FPR fence in both orders', { skip: !fixture }, async t => {
  for (const kind of ['TRANSACTION', 'SUBSCRIPTION_BOOKING'] as const) {
    for (const first of ['legacy', 'fpr', 'concurrent'] as const) {
      await t.test(`${kind}: ${first}`, async () => {
        await withFprFixture(async ({ effective, persistence, makeService, setPublication, call }) => {
          setPublication(true);
          assert.equal((await call(makeService(persistence), 'fpr-public-race')).state, 'RESERVED');
          const original = await effective.findOne({ id: event.tournamentId });
          assert.ok(original);
          const fpr = original.details.booking.pendingJoinPayments[0];
          const { _id, ...mapped } = original;
          const legacyId = 'legacy-public-row';
          const legacy = { transactionId: 'legacy-public-attempt', operationType: kind, exerciseId: fpr.exerciseId,
            phone: fpr.phone, clientId: kind === 'SUBSCRIPTION_BOOKING' ? fpr.clientId : undefined,
            state: kind === 'TRANSACTION' ? 'PROVIDER_CREATE_PENDING' : 'PENDING_PAYMENT' };
          await effective.insertOne({ ...mapped, id: legacyId, slug: legacyId,
            details: { booking: { pendingJoinPayments: [legacy] } } });
          const rule = { updatedAt: original.updatedAt, gender: original.gender, accessLevels: original.accessLevels };
          const claimFpr = () => persistence.claimFprBooking(original.id, fpr, rule, [{ $eq: ['$exerciseId', event.exerciseId] }]);
          const claimLegacy = async () => Boolean(kind === 'TRANSACTION'
            ? await persistence.claimPublicJoinTransactionCreate(legacyId, legacy.transactionId, legacy.phone, at(0), rule)
            : await persistence.claimPublicJoinSubscriptionBooking(legacyId, legacy.transactionId, legacy.phone,
              'claim-public', at(0), at(0.1)));
          if (first === 'legacy') {
            assert.equal(await claimLegacy(), true);
            await persistence.updateCustomTournament(legacyId, { exerciseId: 'replacement-legacy-map', details: {} });
            const preserved = await effective.findOne({ id: legacyId });
            assert.equal(preserved?.details.booking.pendingJoinPayments[0].providerCreateAttemptedAt, at(0));
            assert.equal(await claimFpr(), false);
          } else if (first === 'fpr') {
            assert.equal(await claimFpr(), true);
            assert.equal(await claimLegacy(), false);
            assert.equal(await claimLegacy(), false);
          } else {
            const claims = await Promise.all([claimFpr(), claimLegacy()]);
            assert.ok(claims.filter(Boolean).length <= 1);
            assert.deepEqual(await Promise.all([claimFpr(), claimLegacy()]), [false, false]);
          }
        });
      });
    }
  }
});

test('historical public Viva purchase on an archived row still fences FPR without an attempt timestamp', { skip: !fixture }, async () => {
  await withFprFixture(async ({ effective, persistence, makeService, setPublication, call }) => {
    setPublication(true);
    assert.equal((await call(makeService(persistence), 'fpr-with-historical-payment')).state, 'RESERVED');
    const current = await effective.findOne({ id: event.tournamentId });
    assert.ok(current);
    const fpr = current.details.booking.pendingJoinPayments[0];
    const legacy = { exerciseId: fpr.exerciseId, phone: fpr.phone, operationType: 'TRANSACTION',
      transactionId: 'original-viva-transaction', state: 'PENDING_PAYMENT',
      checkoutUrl: 'https://fixture.invalid/original-viva-transaction' };
    await effective.insertOne({ id: 'legacy-payment-row', slug: 'legacy-payment-row', archived: true,
      exerciseId: 'remapped-exercise', details: { booking: { pendingJoinPayments: [legacy] } } });
    const rule = { updatedAt: current.updatedAt, gender: current.gender, accessLevels: current.accessLevels };
    const claimFpr = () => persistence.claimFprBooking(current.id, fpr, rule, [{ $eq: ['$exerciseId', fpr.exerciseId] }]);
    assert.equal(await claimFpr(), false);
    await effective.updateOne({ id: 'legacy-payment-row' }, {
      $set: { 'details.booking.pendingJoinPayments.0.clientId': fpr.clientId,
        'details.booking.pendingJoinPayments.0.phone': '12025550102' } });
    assert.equal(await claimFpr(), false, 'the saved client id still fences FPR after a phone change');
    await effective.updateOne({ id: 'legacy-payment-row' }, {
      $unset: { 'details.booking.pendingJoinPayments.0.checkoutUrl': '' } });
    assert.equal(await claimFpr(), true, 'an old row without evidence of dispatch does not fence FPR');
  });
});

test('FPR still sees an ordinary checkout claim after replacing its mapping details', { skip: !fixture }, async () => {
  await withFprFixture(async ({ effective, persistence, makeService, setPublication, call }) => {
    setPublication(true);
    assert.equal((await call(makeService(persistence), 'fpr-with-edited-ordinary-row')).state, 'RESERVED');
    const original = await effective.findOne({ id: event.tournamentId });
    assert.ok(original);
    const { _id, ...mapped } = original;
    const fpr = original.details.booking.pendingJoinPayments[0];
    const ordinary = { ...fpr, transactionId: 'ordinary-edited', ownerCommand: { kind: 'CHECKOUT' } };
    const ordinaryId = 'ordinary-edited-row';
    await effective.insertOne({ ...mapped, id: ordinaryId, slug: ordinaryId,
      details: { booking: { pendingJoinPayments: [ordinary] } } });
    const rule = { updatedAt: original.updatedAt, gender: original.gender, accessLevels: original.accessLevels };
    const mapping = [{ $eq: ['$exerciseId', event.exerciseId] }];
    assert.equal(await persistence.claimTournamentCheckout(ordinaryId, ordinary, rule, mapping), true);
    await persistence.updateCustomTournament(ordinaryId, { exerciseId: 'edited-map',
      details: { booking: { vivaExerciseId: 'edited-map', pendingJoinPayments: [] } } });
    const edited = await effective.findOne({ id: ordinaryId });
    assert.equal(edited?.details.booking.pendingJoinPayments[0].state, 'PROVIDER_RESULT_UNKNOWN');
    assert.equal(await persistence.claimFprBooking(original.id, fpr, rule, mapping), false);
    await effective.updateOne({ id: ordinaryId }, { $set: { 'details.booking.pendingJoinPayments.0.state': 'OWNER_CANCELLED' } });
    assert.equal(await persistence.claimFprBooking(original.id, fpr, rule, mapping), false,
      'cancellation alone does not grant a new FPR dispatch for the same exercise and client');
    await effective.updateOne({ id: ordinaryId }, { $set: { archived: true, sourceTournamentId: 'legacy-import-source' },
      $unset: { name: '' } });
    await assert.rejects(persistence.createCustomTournament({ sourceTournamentId: 'legacy-import-source',
      name: 'Restored public tournament', maxPlayers: 8 } as Parameters<TournamentsPersistenceService['createCustomTournament']>[0]),
    (error: any) => error.getResponse().code === 'TOURNAMENT_LOCAL_OWNER_REQUIRED');
    assert.equal((await effective.findOne({ id: ordinaryId }))?.details.booking.pendingJoinPayments[0].transactionId,
      ordinary.transactionId);
  });
});

test('FPR quotes and reserves confirmed ordinary Viva prices independently of trial price', { skip: !fixture }, async () => {
  await withFprFixture(async ({ db, makeService, persistence, setPublication, changeAmount, changeTrialCost, useSpecialTariff, extendPublication }) => {
    setPublication(true);
    extendPublication('exercise-next');
    const service = makeService(persistence);
    const journal = db.collection('tournament_fpr_v5_operations');
    const cases = [
      { exerciseId: event.exerciseId, directionId: 5280, baseMinor: 400_000, trialCost: 600_000, priceMinor: 200_000 },
      { exerciseId: 'exercise-next', directionId: 3284, baseMinor: 300_000, trialCost: 600_000, priceMinor: 150_000 },
    ];
    for (const { exerciseId, directionId, baseMinor, trialCost, priceMinor } of cases) {
      useSpecialTariff(directionId);
      changeAmount(baseMinor);
      changeTrialCost(trialCost);
      const request = { operationId: `trial-cost-${baseMinor}`, clientSubscriptionId: 'fixture-owned-right' };
      const quote = await service.residencyFprV5(exerciseId, 'fixture-bearer', 'fixture-writer',
        FPR_V5_COMPATIBILITY_DIGEST, request, false, true);
      assert.equal(quote.state, 'QUOTED');
      assert.equal(quote.tariffId, specialTariffId);
      assert.equal(quote.baseMinor, baseMinor);
      assert.equal(quote.priceMinor, priceMinor);
      assert.equal(await journal.countDocuments({ 'admission.baseMinor': baseMinor }), 0);

      const reservation = await service.residencyFprV5(exerciseId, 'fixture-bearer', 'fixture-writer',
        FPR_V5_COMPATIBILITY_DIGEST, { ...request, quoteDigest: quote.quoteDigest });
      assert.equal(reservation.state, 'RESERVED');
      const record = await journal.findOne({ 'admission.baseMinor': baseMinor });
      assert.equal(record?.admission.priceMinor, priceMinor);
      assert.equal(record?.admission.tariffId, quote.tariffId);
    }
  });
});

test('FPR uses the confirmed ordinary price through the booking-bound Viva payment adapter', { skip: !fixture }, async () => {
  const standard = { target: event, direction: 5280, productId: specialTariffId, base: 400_000, trial: 600_000 };
  const piter = { target: piterEvent, direction: 5550, productId: piterOffer.id, base: 200_000, trial: 50_000 };
  for (const { target, direction, productId, base, trial, adminCost } of [
    { ...standard, adminCost: 400_000 }, { ...standard, adminCost: 600_000 },
    { ...piter, adminCost: 200_000 }, { ...piter, adminCost: 50_000 },
  ]) {
    await withFprFixture(async ({ persistence, makeService, setPublication, changeAmount, changeTrialCost, useSpecialTariff }) => {
      setPublication(true);
      changeAmount(base);
      changeTrialCost(trial);
      useSpecialTariff(direction, productId);
      const bookingId = 'trial-offer-booking', transactionId = 'trial-offer-transaction';
      const provider = new VivaAdminService();
      let booking: Record<string, unknown> | undefined;
      let transaction: Record<string, unknown> | undefined;
      let bookingPosts = 0, transactionPosts = 0;
      Object.assign(provider, {
        resolveAccessToken: async () => 'fixture-admin',
        getResolvedSettings: async () => ({ config: { baseUrl: 'https://viva.example.test' } }),
        resolveAdminClient: async ({ clientId }: { clientId: string }) => ({ id: clientId }),
        fetchAdminJson: async (path: string) => {
          assert.equal(path, `/api/v1/contracts/clients/client-a?productIds=${productId}`);
          return [];
        },
        fetchAdminJsonWithBody: async (path: string, _token: string, _base: string, body: Record<string, any>) => {
          if (path === '/api/v1/products/available/by-booking') {
            assert.deepEqual(body, { clientId: 'client-a', studioId: target.studioId, bookingIds: [bookingId] });
            return [{ id: productId, productType: 'SERVICE', cost: adminCost,
              pricingDetails: [{ clientBookingId: bookingId }] }];
          }
          assert.equal(path, '/api/v1/transactions');
          assert.equal(body.clientId, 'client-a');
          assert.equal(body.studioId, target.studioId);
          assert.deepEqual(body.products, [
            { id: productId, type: 'SERVICE', count: 1, customAmount: null, discount: base / 2, bookingIds: [bookingId] },
          ]);
          transactionPosts++;
          booking = { ...booking, transactionId };
          transaction = { id: transactionId, clientId: 'client-a', studioId: target.studioId, currency: 'RUB',
            paymentMethod: 'SMS', discountReason: body.discountReason, sum: base, toPay: base / 2, status: 'UNPAID',
            products: body.products };
          return transaction;
        },
      });
      const service = makeService(persistence, {
        createExerciseBooking: async () => {
          bookingPosts++;
          booking = { id: bookingId, exerciseId: event.exerciseId, clientId: 'client-a', studioId: target.studioId,
            isCancelled: false };
          return { outcome: 'CREATED', bookingId };
        },
        createBookingPaymentCheckout: provider.createBookingPaymentCheckout.bind(provider),
        readClientBookingHistory: async () => booking ? new Map([[bookingId, booking]]) : new Map(),
        readTournamentCopayTransaction: async () => transaction ? { status: 200, data: transaction } : undefined,
      });
      const key = { operationId: 'trial-offer-original', clientSubscriptionId: 'fixture-owned-right' };
      const wire = [event.exerciseId, 'fixture-bearer', 'fixture-writer', FPR_V5_COMPATIBILITY_DIGEST] as const;
      const readback = () => service.reconcileFprV5(wire[0], wire[1], wire[2], original);
      const quote = await service.residencyFprV5(...wire, key, false, true);
      assert.equal(quote.state, 'QUOTED');
      assert.equal(quote.priceMinor, base / 2);
      const original = { ...key, quoteDigest: quote.quoteDigest };
      assert.equal((await service.residencyFprV5(...wire, original)).state, 'RESERVED');
      await service.dispatchFprV5(...wire, { ...original, phase: 'BOOKING' });
      assert.equal(bookingPosts, 1);
      assert.equal((await readback()).state, 'BOOKING_ACKNOWLEDGED');
      await service.dispatchFprV5(...wire, { ...original, phase: 'PAYMENT' });
      await service.dispatchFprV5(...wire, { ...original, phase: 'PAYMENT' });
      assert.equal(transactionPosts, adminCost === base ? 1 : 0);
      if (adminCost === base) {
        assert.deepEqual(await readback(), { state: 'PAYMENT_PENDING', bookingId, transactionId });
      } else {
        assert.equal((await readback()).state, 'PENDING_CONFIRMATION');
      }
    }, target);
  }
});

test('FPR delta rejects promoted tariffs and recovers original seat after remap', { skip: !fixture }, async () => {
  await withFprFixture(async ({ extendPublication, db, persistence, effective, makeService, call, setPromo, retireMapping,
    setPublication, getProviderReads }) => {
    const service = makeService(persistence);
    setPublication(true);
    const journal = db.collection('tournament_fpr_v5_operations');
    for (const promo of [{ discountPrice: 3_000 }, { discountPercent: 15 }]) {
      setPromo(promo);
      await assert.rejects(call(service, 'promo-original'), (error: unknown) =>
        (error as { response?: { code: string } }).response?.code === 'FPR_PRICE_UNVERIFIED');
    }
    assert.equal(await journal.countDocuments(), 0);
    assert.equal((await effective.findOne({ id: event.tournamentId }))?.details.booking, undefined);
    setPromo({ discountPrice: null, discountPercent: 0 });
    const admission = await call(service, 'original-key');
    assert.equal(admission.state, 'RESERVED');
    const old = await persistence.writeFprException(event, [{ $eq: ['$exerciseId', event.exerciseId] }],
      0, true, 'original exception', 'fixture-admin');

    retireMapping(event.exerciseId);
    const remapped = { ...event, exerciseId: 'remapped-exercise' };
    const exactNewMap = [{ $eq: ['$exerciseId', remapped.exerciseId] }];
    await effective.updateOne({ id: event.tournamentId }, { $set: { exerciseId: remapped.exerciseId } });
    await assert.rejects(persistence.readFprException(remapped, exactNewMap), /Conflict/);
    await assert.rejects(persistence.writeFprException(remapped, exactNewMap, old.revision, true,
      'no explicit binding', 'fixture-admin'), /Conflict/);
    await assert.rejects(persistence.writeFprException(remapped, exactNewMap, old.revision, true,
      'stale old binding', 'fixture-admin', 'sha256:' + '0'.repeat(64)), /Conflict/);
    const rebound = await persistence.writeFprException(remapped, exactNewMap, old.revision, true,
      'confirm old exclusion for the new event', 'fixture-admin', old.eventDigest);
    assert.equal(rebound.previousEventDigest, old.eventDigest);
    assert.equal(rebound.revision, old.revision + 1);
    assert.equal(await db.collection('tournament_fpr_v5_exception_audit').countDocuments(), 2);

    setPublication(false);
    const readsBefore = getProviderReads();
    assert.deepEqual(await call(service, 'original-key'), admission);
    await assert.rejects(call(service, 'original-key', { exerciseId: remapped.exerciseId }), /Conflict/);
    const withdrawn = await call(service, 'original-key', { abort: true });
    assert.equal(withdrawn.state, 'REFUSED');
    assert.deepEqual(await call(service, 'original-key'), withdrawn);
    assert.equal(readsBefore, getProviderReads());

    setPublication(true);
    extendPublication('exercise-next');
    const started = await call(service, 'attempted-key', { exerciseId: 'exercise-next' });
    assert.equal(started.state, 'RESERVED');
    const beforeWrongSeat = await effective.findOne({ id: 'fixture-next' });
    const attemptedSeat = beforeWrongSeat!.details.booking.pendingJoinPayments[0];
    await persistence.abortTournamentSubscription('fixture-next',
      { ...attemptedSeat, exerciseId: 'unrelated-exercise' }, 'FPR_V5_WITHDRAWN_BEFORE_DISPATCH');
    assert.deepEqual(await effective.findOne({ id: 'fixture-next' }), beforeWrongSeat);
    await effective.updateOne({ id: 'fixture-next' }, {
      $set: { exerciseId: 'another-exercise', 'details.booking.pendingJoinPayments.0.providerCreateAttemptedAt': at(0) }
    });
    retireMapping('exercise-next');
    assert.equal((await call(service, 'attempted-key', { exerciseId: 'exercise-next', abort: true })).state,
      'PENDING_CONFIRMATION');

    // A legacy v5 row has no recoverable identity once its live mapping disappears.
    await journal.updateOne({ 'originalEvent.exerciseId': event.exerciseId }, { $unset: { originalEvent: '' } });
    assert.equal((await call(service, 'original-key', { abort: true })).state, 'PENDING_CONFIRMATION');
    assert.equal(await journal.countDocuments(), 2);
  });
});

test('FPR applies from publication to an older active right without rewriting it', { skip: !fixture }, async () => {
  await withFprFixture(async ({ db, makeService, persistence, call, setPublication, changePurchase, changeRightEnd }) => {
    const service = makeService(persistence);
    const operationId = 'older-right';
    const olderPurchase = Date.parse(at(-3));
    changePurchase(olderPurchase);
    await assert.rejects(call(service, operationId), /Service Unavailable/);
    setPublication(true);
    for (const purchase of [NaN, -Infinity, Date.parse(at(1))]) {
      changePurchase(purchase);
      await assert.rejects(call(service, operationId), (error: unknown) =>
        (error as { response?: { code: string } }).response?.code === 'FPR_RIGHT_WINDOW_MISMATCH');
    }
    changePurchase(olderPurchase);
    for (const end of [NaN, Infinity, Date.parse(at(3))]) {
      changeRightEnd(end);
      await assert.rejects(call(service, operationId), (error: unknown) =>
        (error as { response?: { code: string } }).response?.code === 'FPR_RIGHT_WINDOW_MISMATCH');
    }
    changeRightEnd(Date.parse(at(8)));
    const journal = db.collection('tournament_fpr_v5_operations');
    assert.equal(await journal.countDocuments(), 0);
    const saved = await call(service, operationId);
    assert.equal(saved.state, 'RESERVED');
    assert.equal(await journal.countDocuments(), 1);
    setPublication(false);
    changeRightEnd(now - 1);
    assert.deepEqual(await call(service, operationId), saved);
  });
});

test('FPR exception editor receives remap metadata while admission fails closed', { skip: !fixture }, async () => {
  await withFprFixture(async ({ persistence, effective }) => {
    const original = await persistence.writeFprException(event, [{ $eq: ['$exerciseId', event.exerciseId] }],
      0, true, 'original exception', 'fixture-admin');
    const changed = { ...event, exerciseId: 'remapped-exercise' };
    const newMapping = [{ $eq: ['$exerciseId', changed.exerciseId] }];
    await effective.updateOne({ id: event.tournamentId }, { $set: { exerciseId: changed.exerciseId } });
    await assert.rejects(persistence.readFprException(changed, newMapping), (error: unknown) =>
      (error as { response?: { code: string } }).response?.code === 'FPR_EXCEPTION_BINDING_CHANGED');
    assert.deepEqual(await persistence.readFprException(changed, newMapping, true),
      { ...original, bindingChanged: true });
    const recorded = await persistence.writeFprException(changed, newMapping, original.revision,
      true, 'confirm current event', 'fixture-admin', original.eventDigest);
    assert.deepEqual(await persistence.readFprException(changed, newMapping, true), recorded);
  });
});

test('Viva catalogue proves studio and organization and refreshes direction membership', async () => {
  const calls: string[] = [];
  let providerTypes = [{ id: 1013, name: 'Fixture category', format: 'GROUP', deleted: false,
    directions: [{ id: 5280, deleted: false }] }];
  const viva = new VivaAdminService() as any;
  viva.resolveExistingAccessToken = async () => 'fixture-only';
  viva.getResolvedSettings = async () => ({ config: { baseUrl: 'https://api.vivacrm.ru' } });
  viva.fetchExerciseTypeCatalogPage = async (path: string) => {
    calls.push(path);
    if (path === '/api/v1/studios/studio-a') {
      return { id: event.studioId, organization: { id: organizationId, currency: 'RUB' } };
    }
    assert.match(path, /^\/api\/v1\/exercises\/types\?page=0&size=\d+$/);
    return { content: providerTypes, last: true, totalElements: providerTypes.length, totalPages: 1, number: 0 };
  };
  const studioScope = { studioId: event.studioId, organizationId };
  const read = async () => {
    const snapshot: VivaExerciseTypeCatalog = await viva.listExerciseTypes({ studioScope });
    return fprV5Dictionary(event, snapshot, organizationId, [1013], Date.now());
  };
  const first = await read();
  assert.equal(first.categories.get(1013)?.length, 1);
  const freshDirection = { ...exercise, direction: { id: 6000 } };
  assert.throws(() => classifyFprTournament(event, freshDirection, first.categories, now));
  providerTypes[0].directions.push({ id: 6000, deleted: false });
  const second = await read();
  assert.notEqual(first.dictionaryRevision, second.dictionaryRevision);
  assert.equal(classifyFprTournament(event, freshDirection, second.categories, now).directionId, '6000');
  providerTypes[0].directions[1].deleted = true;
  const third = await read();
  assert.equal(first.dictionaryRevision, third.dictionaryRevision);
  assert.throws(() => classifyFprTournament(event, freshDirection, third.categories, now));
  await assert.rejects(viva.listExerciseTypes({ studioScope: { ...studioScope, organizationId: 'other-organization' } }));
  assert.throws(() => fprV5Dictionary(event, catalog(now - 30_001), organizationId, categoryIds, now));
  assert.throws(() => fprV5Dictionary({ ...event, studioId: 'other' }, catalog(now), organizationId, categoryIds, now));
  const duplicate = catalog(now);
  duplicate.types.push(duplicate.types[0]);
  assert.throws(() => fprV5Dictionary(event, duplicate, organizationId, categoryIds, now));
  const incomplete = catalog(now);
  delete incomplete.types[0].directions;
  assert.throws(() => fprV5Dictionary(event, incomplete, organizationId, categoryIds, now));
  const priorReader = await viva.listExerciseTypes();
  assert.deepEqual(priorReader.types[0].directions.map((d: {directionId: number}) => d.directionId), [5280, 6000]);
  assert.throws(() => fprV5Dictionary(event, priorReader, organizationId, [1013], Date.now()));
  assert.equal(priorReader.studioScope, undefined);
  assert.equal(calls.filter(path => path.startsWith('/api/v1/studios/')).length, 4);
  providerTypes[0].directions.push({ id: 6000, deleted: false });
  await assert.rejects(read, /FPR_CATALOG_UNVERIFIED|Service Unavailable/);
  providerTypes[0].directions.pop();
  Reflect.deleteProperty(providerTypes[0].directions[0], 'deleted');
  await assert.rejects(read, /FPR_CATALOG_UNVERIFIED|Service Unavailable/);
});

test('ordinary Viva tariff rejects contradictory or ambiguous offers', () => {
  const checkout = new TournamentCheckoutService(undefined as never, undefined as never) as any;
  const read = (payload: unknown) => checkout.readFprTariff(payload, event);
  const offer = { id: 'ordinary-service', productType: 'SERVICE', cost: 10999 };
  assert.deepEqual(read({ products: [offer], last: true, totalElements: 1 }), offer);
  assert.equal(fprV5Price(read([{ ...offer, cost: 550000, trialCost: 550000 }]).cost), 275000);
  const liveShapeOffer = { ...offer, trialCost: 10999, discountPrice: null, discountPercent: null };
  assert.deepEqual(read({ products: [liveShapeOffer], last: true, first: true, hasNext: false,
    totalPages: 1, number: 0, numberOfElements: 1, totalElements: 1 }), liveShapeOffer);
  assert.equal(read([{ ...offer, trialCost: 5000 }]).cost, offer.cost);
  for (const payload of [
    [offer, { ...offer, id: 'other-service' }],
    [offer, null],
    { products: [offer], totalElements: 2 },
    { products: [offer], last: false },
    { products: [offer], hasNext: true },
    { products: [offer], totalPages: 2, number: 0 },
    { products: [offer], number: 1, last: true },
    { products: [offer], first: false },
    { products: [offer], numberOfElements: 2 },
    { products: [offer], data: [offer] },
    [{ ...offer, exerciseId: 'unrelated' }],
    [{ ...offer, studio: { id: 'other' } }],
    [{ ...offer, currency: 'USD' }],
    [{ ...offer, discountPrice: 9000 }],
    [{ ...offer, discountParts: [{ amount: 2 }] }]
  ]) assert.throws(() => read(payload));
});

test('FPR halves the verified Piter ordinary tariff, never the trial price', async () => {
  const checkout = new TournamentCheckoutService(undefined as never, undefined as never) as any;
  let reads = 0;
  checkout.http = async (url: string, auth: unknown, body: unknown) => {
    assert.equal(url, `https://api.vivacrm.ru/end-user/api/v2/iSkq6G/products/one-times?exerciseId=${event.exerciseId}`);
    assert.equal(auth, undefined);
    assert.equal(body, undefined);
    reads++;
    return [piterOffer];
  };
  assert.deepEqual(await checkout.readFprPrice([piterOffer], piterEvent, undefined, piterType),
    { id: piterOffer.id, amounts: { baseMinor: 200_000, priceMinor: 100_000 } });
  // The personal offer can omit trial metadata. The public tariff must still confirm it.
  const returning = await checkout.readFprPrice([{ ...piterOffer, trialCost: undefined }], piterEvent, undefined, piterType);
  assert.equal(returning.amounts.priceMinor, 100_000);
  assert.equal(reads, 2);
  const promotion = { tariffId: piterOffer.id, baseMinor: 200_000, availableMinor: 50_000 };
  await assert.rejects(checkout.readFprPrice([{ ...piterOffer, cost: 50_000 }], piterEvent, promotion, piterType),
    (error: any) => error.getResponse().code === 'FPR_PROMOTION_BEST_PRICE');
});

test('FPR rejects changed Piter scope, service, prices and conflicting public offers', async () => {
  const checkout = new TournamentCheckoutService(undefined as never, undefined as never) as any;
  const refused = (error: any) => error.getResponse().code === 'FPR_PRICE_UNVERIFIED';
  checkout.http = async () => assert.fail('unexpected public read');
  for (const [target, offer, type] of [
    [{ ...piterEvent, studioId: 'other-studio' }, piterOffer, piterType],
    [{ ...piterEvent, tenantKey: 'other-widget' }, piterOffer, piterType],
    [piterEvent, piterOffer, { ...piterType, exerciseTypeId: '839' }],
    [piterEvent, piterOffer, { ...piterType, directionId: '5280' }],
    [piterEvent, { ...piterOffer, id: specialTariffId }, piterType],
    [piterEvent, { ...piterOffer, cost: 250_000 }, piterType],
    [piterEvent, { ...piterOffer, cost: 50_000 }, piterType],
    [piterEvent, { ...piterOffer, trialCost: 75_000 }, piterType],
  ]) await assert.rejects(checkout.readFprPrice([offer], target, undefined, type), refused);
  for (const change of [{ id: 'other' }, { cost: 250_000 }, { trialCost: 60_000 }, { trialCost: null }, { currency: 'USD' }]) {
    checkout.http = async () => [{ ...piterOffer, ...change }];
    await assert.rejects(checkout.readFprPrice([piterOffer], piterEvent, undefined, piterType), refused);
  }
});

test('FPR trial offer requires the same clean public tariff and ordinary price', async () => {
  const checkout = new TournamentCheckoutService(undefined as never, undefined as never) as any;
  const offer = { id: specialTariffId, productType: 'SERVICE', cost: 400_000, trialCost: 600_000 };
  const classification = { exerciseTypeId: '1013', directionId: '5280' };
  const unverified = (error: any) => error.getResponse().code === 'FPR_PRICE_UNVERIFIED';
  for (const publicOffer of [{ ...offer, id: 'different-service' }, { ...offer, cost: 550_000 },
    { ...offer, discountPrice: 350_000 }, { ...offer, studioId: 'other-studio' }]) {
    checkout.http = async (url: string, auth: unknown, body: unknown) => {
      assert.equal(url, `https://api.vivacrm.ru/end-user/api/v2/${event.tenantKey}/products/one-times?exerciseId=${event.exerciseId}`);
      assert.equal(auth, undefined);
      assert.equal(body, undefined);
      return [publicOffer];
    };
    await assert.rejects(checkout.readFprPrice([offer], event, undefined, classification), unverified);
  }
});

test('FPR leaves unverified trial offers closed without an extra Viva read', async () => {
  const checkout = new TournamentCheckoutService(undefined as never, undefined as never) as any;
  checkout.http = async () => assert.fail('unverified groups must not request the second provider offer');
  const offer = { id: specialTariffId, productType: 'SERVICE', cost: 400_000, trialCost: 600_000 };
  for (const [payload, classification] of [
    [offer, { exerciseTypeId: '1013', directionId: '5550' }],
    [offer, { exerciseTypeId: '839', directionId: '5280' }],
    [{ ...offer, cost: 300_000 }, { exerciseTypeId: '1013', directionId: '5280' }],
    [{ ...offer, id: 'other-service' }, { exerciseTypeId: '1013', directionId: '5280' }],
  ]) {
    await assert.rejects(checkout.readFprPrice([payload], event, undefined, classification),
      (error: any) => error.getResponse().code === 'FPR_PRICE_UNVERIFIED');
  }
});

test('FPR uses verified promotion evidence and keeps a better or equal offer on its existing route', async () => {
  const checkout = new TournamentCheckoutService(undefined as never, undefined as never) as any;
  const tariffId = 'promoted-service', baseMinor = 600000;
  const offer = (cost: number) => [{ id: tariffId, productType: 'SERVICE', cost, trialCost: 990000, discountPrice: cost }];
  const price = (availableMinor: number) =>
    checkout.readFprPrice(offer(availableMinor), event, { tariffId, baseMinor, availableMinor });
  assert.deepEqual(await price(400000), { id: tariffId, amounts: { baseMinor, availableMinor: 400000, priceMinor: 300000 } });
  for (const [availableMinor, expected] of [[400000, 300000], [300000, 300000], [250000, 250000], [0, 0]]) {
    assert.equal(fprV5Price(baseMinor, availableMinor), expected);
    if (availableMinor <= 300000) await assert.rejects(price(availableMinor),
      (error: any) => error.getResponse().code === 'FPR_PROMOTION_BEST_PRICE');
  }
  await assert.rejects(checkout.readFprPrice(offer(400000), event));
  await assert.rejects(checkout.readFprPrice(offer(400000), event, { tariffId, baseMinor, availableMinor: 300000 }));
  assert.throws(() => fprV5Price(baseMinor, -1));
  assert.throws(() => fprV5Price(baseMinor, baseMinor + 1));
});

test('confirmed FPR cancellation advances one generation and keeps exact original replay', { skip: !fixture }, async () => {
  await withFprFixture(async ({ db, effective, persistence, makeService, setPublication }) => {
    const original = { operationId: 'original-rebook-key', clientSubscriptionId: 'fixture-owned-right' };
    const bookingId = 'original-rebook-booking';
    let booking: Record<string, any> | undefined;
    const nextBookingId = 'successor-booking';
    const nextTxId = 'successor-transaction';
    let successorBooking: Record<string, any> | undefined;
    let successorTx: Record<string, any> | undefined;
    let bookingPosts = 0;
    let paymentPosts = 0;
    const provider: Partial<VivaAdminService> = {
      createExerciseBooking: async () => {
        bookingPosts++;
        if (bookingPosts > 1) {
          successorBooking = { id: nextBookingId, exerciseId: event.exerciseId, clientId: 'client-a',
            studioId: event.studioId, isCancelled: false };
          return { outcome: 'CREATED', bookingId: nextBookingId };
        }
        booking = { id: bookingId, exerciseId: event.exerciseId, clientId: 'client-a',
          studioId: event.studioId, isCancelled: false, settled: false };
        return { outcome: 'CREATED', bookingId };
      },
      readClientBookingHistory: async () => new Map([booking, successorBooking].filter(row => !!row)
        .map(row => [row!.id, row!])),
      createBookingPaymentCheckout: async input => {
        paymentPosts++;
        assert.deepEqual(input.bookingIds, [nextBookingId]);
        successorBooking!.transactionId = nextTxId;
        successorTx = { id: nextTxId, clientId: 'client-a', studioId: event.studioId, currency: 'RUB',
          discountReason: input.discountReason, sum: 10999, toPay: 5500, paymentMethod: 'SMS', status: 'UNPAID',
          products: [{ id: input.productId, type: 'SERVICE', count: 1, discount: 5499, paymentBookingIds: [nextBookingId] }] };
        throw new Error('lost successor payment acknowledgement');
      },
      readTournamentCopayTransaction: async id => id === nextTxId ? successorTx : undefined
    };
    const service = makeService(persistence, provider);
    const input = (operationId: string) => ({ ...original, operationId });
    const admission = (instance: TournamentCheckoutService, operationId: string, preview = false) =>
      instance.residencyFprV5(event.exerciseId, 'fixture-bearer', 'fixture-writer',
        FPR_V5_COMPATIBILITY_DIGEST, input(operationId), false, preview);
    const status = (instance: TournamentCheckoutService, operationId: string) =>
      instance.reconcileFprV5(event.exerciseId, 'fixture-bearer', 'fixture-writer', input(operationId));
    const dispatch = (instance: TournamentCheckoutService, operationId: string, quoteDigest: string, phase: string) =>
      instance.dispatchFprV5(event.exerciseId, 'fixture-bearer', 'fixture-writer', FPR_V5_COMPATIBILITY_DIGEST,
        { ...input(operationId), quoteDigest, phase });
    setPublication(true);
    const first = await admission(service, original.operationId, true);
    assert.equal((await admission(service, original.operationId)).state, 'RESERVED');
    assert.equal((await dispatch(service, original.operationId, first.quoteDigest, 'BOOKING')).state, 'BOOKING_ACKNOWLEDGED');
    const before = (await effective.findOne({ id: event.tournamentId }))!.details.booking.pendingJoinPayments[0];
    const held = await status(service, original.operationId);
    await assert.rejects(admission(service, 'different-key'), /Conflict/);
    booking = undefined;
    await assert.rejects(admission(service, 'different-key'), /Conflict/);
    booking = { id: bookingId, exerciseId: event.exerciseId, clientId: 'other-client', studioId: event.studioId,
      isCancelled: true, settled: false };
    await assert.rejects(admission(service, 'different-key'), /Conflict/);
    booking = { ...booking, clientId: 'client-a', status: 'CANCELLED', transactionId: 'unbound-tx' };
    await assert.rejects(admission(service, 'different-key'), /Conflict/);
    delete booking.transactionId;
    const rebook = await admission(service, original.operationId, true);
    assert.equal(rebook.state, 'QUOTED');
    assert.match(rebook.operationId, /^fpr-rebook-sha256:[a-f0-9]{64}$/);

    // Independent clients can receive valid quotes but only one can advance the guard.
    const options = [rebook.operationId, 'concurrent-other-key'];
    const results = await Promise.allSettled(options.map(key => admission(service, key)));
    const winners = results.flatMap((result, index) =>
      result.status === 'fulfilled' && result.value.state === 'RESERVED' ? [options[index]!] : []);
    assert.equal(winners.length, 1);
    const winner = winners[0]!;
    const after = (await effective.findOne({ id: event.tournamentId }))!.details.booking.pendingJoinPayments;
    assert.equal(after.length, 2);
    const { fprRebooking, ...preserved } = after[0];
    assert.deepEqual(preserved, before);
    assert.equal(fprRebooking.financialOutcome, 'NO_PAYMENT_DISPATCHED');
    assert.equal(fprRebooking.successorOperationId, after[1].transactionId);
    assert.equal(await db.collection('tournament_fpr_v5_operations').countDocuments(), 3);

    const rebooted = new TournamentsPersistenceService();
    try {
      const fresh = makeService(rebooted, provider);
      assert.deepEqual(await status(fresh, original.operationId), held);
      assert.deepEqual(await dispatch(fresh, original.operationId, first.quoteDigest, 'PAYMENT'), held);
      assert.equal(paymentPosts, 0);
      assert.equal((await admission(fresh, winner)).state, 'RESERVED');
      const target = await effective.findOne({ id: event.tournamentId });
      const rule = { updatedAt: target!.updatedAt, gender: target!.gender, accessLevels: target!.accessLevels };
      const serverCollection = await rebooted.serverBookingAttemptsCollection();
      const server = { _id: 'server-other-row:client-a', revision: 1, generation: 1, state: 'ADMITTED',
        exerciseId: event.exerciseId, clientId: 'client-a' } as TournamentServerBookingAttempt;
      await serverCollection.insertOne(server);
      const alternate = 'legacy-after-rebook';
      const phone = before.phone;
      const legacy = { transactionId: alternate, operationType: 'TRANSACTION', exerciseId: event.exerciseId,
        phone, state: 'PROVIDER_CREATE_PENDING' };
      await effective.insertOne({ id: alternate, exerciseId: 'fixture-archived-map', gender: 'ANY', accessLevels: [],
        status: 'OPEN', updatedAt: rule.updatedAt, details: { booking: { pendingJoinPayments: [legacy] } } });
      const competitor = (kind: string) => ({ ...legacy, transactionId: alternate + kind, clientId: 'client-a',
        ownerCommand: { kind } });
      const [serverClaim, legacyClaim, freeClaim, ordinaryClaim] = await Promise.all([
        rebooted.claimServerBookingDispatch({ ...server, state: 'BOOKING', revision: 2 }, 1),
        rebooted.claimPublicJoinTransactionCreate(alternate, alternate, phone, at(0), rule),
        rebooted.reservePublicJoinPayment(event.tournamentId, competitor('FREE_BOOKING'), rule),
        rebooted.reservePublicJoinPayment(event.tournamentId, competitor('CHECKOUT'), rule),
        ...Array.from({ length: 4 }, () => dispatch(fresh, winner, rebook.quoteDigest, 'BOOKING'))
      ]);
      assert.equal(serverClaim, 'STALE');
      assert.equal((await serverCollection.findOne({ _id: server._id }))?.state, 'REJECTED');
      assert.equal(legacyClaim, null);
      assert.equal(freeClaim, null);
      assert.equal(ordinaryClaim, null);
      assert.equal(bookingPosts, 2);
      assert.deepEqual(await status(fresh, winner), { state: 'BOOKING_ACKNOWLEDGED', bookingId: 'successor-booking' });
      await assert.rejects(admission(fresh, 'generation-three-without-new-proof'), /Conflict/);
      await Promise.all(Array.from({ length: 4 }, () => dispatch(fresh, winner, rebook.quoteDigest, 'PAYMENT')));
      assert.equal(paymentPosts, 1);
      assert.equal((await status(fresh, winner)).state, 'PAYMENT_PENDING');
    } finally { await rebooted.onModuleDestroy(); }

    // Recover the new operation after a process restart with publication off.
    const recovery = new TournamentsPersistenceService();
    setPublication(false);
    successorTx!.status = 'PAID';
    process.env.SUBSCRIPTIONS_RESIDENCY_FPR_V5_RECOVERY_ENABLED = 'true';
    try {
      const reader = makeService(recovery, provider);
      assert.deepEqual(await reader.reconcilePendingFprPayments(), { checked: 1, completed: 1 });
      assert.deepEqual(await status(reader, winner), {
        state: 'COMPLETED', bookingId: nextBookingId, transactionId: nextTxId
      });
      assert.deepEqual(await status(reader, original.operationId), held);
      assert.equal(bookingPosts, 2);
      assert.equal(paymentPosts, 1);
    } finally {
      delete process.env.SUBSCRIPTIONS_RESIDENCY_FPR_V5_RECOVERY_ENABLED;
      await recovery.onModuleDestroy();
    }
  });
});

test('a refund must be terminal, full, correlated and bound to the exact original booking and transaction',
  { skip: !fixture }, async () => {
    await withFprFixture(async ({ effective, persistence, makeService, call, setPublication }) => {
      const key = 'paid-rebook-original', bookingId = 'paid-rebook-booking', transactionId = 'paid-rebook-tx';
      let booking: Record<string, any> | undefined;
      let tx: Record<string, any> | undefined;
      const provider: Partial<VivaAdminService> = {
        createExerciseBooking: async () => {
          booking = { id: bookingId, exerciseId: event.exerciseId, clientId: 'client-a',
            studioId: event.studioId, isCancelled: false };
          return { outcome: 'CREATED', bookingId };
        },
        createBookingPaymentCheckout: async input => {
          booking = { ...booking, transactionId };
          tx = { id: transactionId, clientId: 'client-a', studioId: event.studioId, currency: 'RUB',
            discountReason: input.discountReason, sum: 10999, toPay: 5500, paymentMethod: 'SMS', status: 'PAID',
            products: [{ id: input.productId, type: 'SERVICE', count: 1, discount: 5499, paymentBookingIds: [bookingId] }] };
          throw new Error('lost payment acknowledgement');
        },
        readClientBookingHistory: async () => booking ? new Map([[bookingId, booking]]) : new Map(),
        readTournamentCopayTransaction: async () => tx
      };
      const service = makeService(persistence, provider);
      const input = { operationId: key, clientSubscriptionId: 'fixture-owned-right' };
      setPublication(true);
      const quote = await service.residencyFprV5(event.exerciseId, 'fixture-bearer', 'fixture-writer',
        FPR_V5_COMPATIBILITY_DIGEST, input, false, true);
      assert.equal((await call(service, key)).state, 'RESERVED');
      const dispatch = (phase: string) => service.dispatchFprV5(event.exerciseId, 'fixture-bearer',
        'fixture-writer', FPR_V5_COMPATIBILITY_DIGEST, { ...input, quoteDigest: quote.quoteDigest, phase });
      assert.equal((await dispatch('BOOKING')).state, 'BOOKING_ACKNOWLEDGED');
      const completed = await dispatch('PAYMENT');
      assert.deepEqual(completed, { state: 'COMPLETED', bookingId, transactionId });
      booking!.isCancelled = true;
      const attempt = () => call(service, 'paid-rebook-new');
      await assert.rejects(attempt(), /Conflict/);
      Object.assign(tx!, { status: 'REFUND', refundSum: 5499, transactionRefunds: [{ status: 'COMPLETED' }] });
      await assert.rejects(attempt(), /Conflict/);
      Object.assign(tx!, { refundSum: 5500, transactionRefunds: [{ status: 'PENDING' }] });
      await assert.rejects(attempt(), /Conflict/);
      const correlation = tx!.discountReason;
      Object.assign(tx!, { transactionRefunds: [{ status: 'COMPLETED' }], discountReason: 'unbound' });
      await assert.rejects(attempt(), /Conflict/);
      tx!.discountReason = correlation;
      tx!.products[0].paymentBookingIds = ['wrong-booking'];
      await assert.rejects(attempt(), /Conflict/);
      tx!.products[0].paymentBookingIds = [bookingId];
      assert.equal((await attempt()).state, 'RESERVED');
      assert.deepEqual(await dispatch('PAYMENT'), completed);
      const row = await effective.findOne({ id: event.tournamentId });
      assert.equal(row?.participants.length, 0);
      assert.equal(row?.details.booking.pendingJoinPayments[0].state, 'OWNER_COMPLETED');
      assert.equal(row?.details.booking.pendingJoinPayments[0].fprRebooking.transactionId, transactionId);
    });
  });

test('withdrawal and BOOKING serialize on the same FPR guard and retain all predecessor outcomes', { skip: !fixture }, async () => {
  await withFprFixture(async ({ db, effective, persistence, makeService, setPublication }) => {
    setPublication(true);
    let posts = 0;
    let cancelled = false;
    let notifyBooking: () => void = () => undefined;
    let finishBooking: () => void = () => undefined;
    const providerReached = new Promise<void>(resolve => { notifyBooking = resolve; });
    const providerGate = new Promise<void>(resolve => { finishBooking = resolve; });
    const service = makeService(persistence, {
      createExerciseBooking: async () => {
        if (++posts === 1) return { outcome: 'CREATED', bookingId: 'fixture-original-booking' };
        notifyBooking();
        await providerGate;
        return { outcome: 'CREATED', bookingId: 'fixture-next-booking' };
      },
      readClientBookingHistory: async () => new Map([['fixture-original-booking', {
        id: 'fixture-original-booking', exerciseId: event.exerciseId, studioId: event.studioId,
        clientId: 'client-a', isCancelled: cancelled, settled: false
      }]])
    });
    const route = [event.exerciseId, 'fixture-bearer', 'fixture-writer', FPR_V5_COMPATIBILITY_DIGEST] as const;
    const body = (operationId: string) => ({ operationId, clientSubscriptionId: 'fixture-owned-right' });
    const quote = () => service.residencyFprV5(...route, body('race-root'), false, true);
    const admit = (input: Record<string, unknown>) => service.residencyFprV5(...route, input);
    const withdraw = (input: Record<string, unknown>) => service.residencyFprV5(...route, input, true);
    const dispatch = (input: Record<string, unknown>) => service.dispatchFprV5(...route, { ...input, phase: 'BOOKING' });
    const prepare = async () => {
      const view = await quote();
      assert.equal(view.state, 'QUOTED');
      const input = { ...body(view.operationId ?? 'race-root'), quoteDigest: view.quoteDigest };
      assert.equal((await admit(input)).state, 'RESERVED');
      return input;
    };
    assert.equal((await dispatch(await prepare())).state, 'BOOKING_ACKNOWLEDGED');
    cancelled = true;
    const revoked = await prepare();
    const guards = db.collection('tournament_fpr_v5_operations');
    const guard = () => guards.findOne({ generation: { $gte: 2 } });
    const match = { id: event.tournamentId };
    const history = async () => (await effective.findOne(match))!.details.booking.pendingJoinPayments;
    let claimReady: () => void = () => undefined;
    let letClaimProceed: () => void = () => undefined;
    const awaitingClaim = new Promise<void>(resolve => { claimReady = resolve; });
    const claimGate = new Promise<void>(resolve => { letClaimProceed = resolve; });
    const realClaim = persistence.claimFprBooking.bind(persistence);
    persistence.claimFprBooking = async (...input) => {
      claimReady();
      await claimGate;
      return realClaim(...input);
    };
    const staleDispatch = dispatch(revoked);
    try {
      await awaitingClaim;
      assert.equal((await withdraw(revoked)).state, 'REFUSED');
      assert.equal((await guard())?.withdrawn, true);
      assert.equal((await guard())?.reserved, undefined);
    } finally { letClaimProceed(); }
    assert.equal((await staleDispatch).state, 'PENDING_CONFIRMATION');
    assert.equal(posts, 1);
    persistence.claimFprBooking = realClaim;
    assert.equal((await withdraw(revoked)).state, 'REFUSED');
    assert.equal((await admit(revoked)).state, 'REFUSED');
    const [original, withdrawn] = await history();
    assert.equal(withdrawn.ownerNoDispatch, true);
    assert.equal(withdrawn.providerCreateAttemptedAt, undefined);

    // Check an older guard left reserved by the previous binary, and fail closed
    // when the proof from its predecessor is missing.
    await guards.updateOne({ generation: 2 }, { $unset: { withdrawn: '' }, $set: { reserved: true } });
    await effective.updateOne(match, { $unset: { 'details.booking.pendingJoinPayments.0.fprRebooking': '' } });
    await assert.rejects(admit(body('no-predecessor-proof')), /Conflict/);
    await effective.updateOne(match, { $set: { 'details.booking.pendingJoinPayments.0.fprRebooking': original.fprRebooking } });

    const winner = await prepare();
    assert.notEqual(winner.operationId, revoked.operationId);
    assert.equal((await guard())?.generation, 3);
    const inProgress = dispatch(winner);
    try {
      await providerReached;
      assert.equal((await withdraw(winner)).state, 'PENDING_CONFIRMATION');
      assert.equal((await guard())?.withdrawn, undefined);
      assert.equal((await guard())?.reserved, undefined);
    } finally { finishBooking(); }
    assert.equal((await inProgress).state, 'BOOKING_ACKNOWLEDGED');
    await assert.rejects(admit(body('current-booking-still-active')), /Conflict/);
    const after = await history();
    assert.deepEqual(after[0], original, 'the first cancellation proof is immutable across withdrawal and dispatch');
    assert.deepEqual(after[1].fprRebooking, { ...original.fprRebooking, generation: 2,
      successorOperationId: after[2].transactionId, viaWithdrawnReservation: true });
    assert.equal(posts, 2);
  });
});

test('a fresh OS process reopens a withdrawn FPR guard and another recovers after a lost payment response',
  { skip: !fixture, timeout: 45_000 }, async t => {
    await withFprFixture(async ({ db, persistence, makeService, setPublication }) => {
      let cancelled = false;
      const bookingId = 'process-original-booking';
      const originalKey = 'process-original-key';
      const actor = { clientId: 'client-a', tenantKey: event.tenantKey, phoneNorm: '79990000001' };
      const service = makeService(persistence, {
        createExerciseBooking: async () => ({ outcome: 'CREATED', bookingId }),
        readClientBookingHistory: async () => new Map([[bookingId, {
          id: bookingId, exerciseId: event.exerciseId, studioId: event.studioId,
          clientId: actor.clientId, isCancelled: cancelled, settled: false
        }]])
      });
      const route = [event.exerciseId, 'fixture-bearer', 'fixture-writer', FPR_V5_COMPATIBILITY_DIGEST] as const;
      const key = (operationId: string) => ({ operationId, clientSubscriptionId: 'fixture-owned-right' });
      setPublication(true);
      const initialQuote = await service.residencyFprV5(...route, key(originalKey), false, true);
      await service.residencyFprV5(...route, key(originalKey));
      assert.equal((await service.dispatchFprV5(...route, {
        ...key(originalKey), quoteDigest: initialQuote.quoteDigest, phase: 'BOOKING'
      })).state, 'BOOKING_ACKNOWLEDGED');
      cancelled = true;
      const revokedQuote = await service.residencyFprV5(...route, key(originalKey), false, true);
      const revokedKey = revokedQuote.operationId;
      assert.equal((await service.residencyFprV5(...route, key(revokedKey))).state, 'RESERVED');

      const pids = new Set([process.pid]);
      const guards = db.collection('tournament_fpr_v5_operations');
      const runStage = async (stage: string, operationId?: string) => {
        const recover = stage === 'recover';
        const env = Object.fromEntries(Object.entries(process.env).filter(([name]) =>
          /^(PATH|R3_ISOLATED_MONGO|TOURNAMENTS_MONGODB_(URI|DB|COLLECTION)|SUBSCRIPTIONS_RESIDENCY_FPR_V5_.*)$/.test(name)));
        const child = fork(require.resolve('./fixtures/fprWithdrawRecoveryProcess.cjs'), [], {
          execArgv: ['-r', require.resolve('ts-node/register/transpile-only')],
          env: { ...env, SUBSCRIPTIONS_RESIDENCY_FPR_V5_ENABLED: String(!recover),
            TOURNAMENT_OWNER_RECOVERY_ONLY: String(recover), SUBSCRIPTIONS_RESIDENCY_FPR_V5_RECOVERY_ENABLED: String(recover) }
        });
        t.after(() => { if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL'); });
        const exited = once(child, 'exit');
        const reply = once(child, 'message');
        child.send({ stage, event, actor, exercise, catalog: catalog(Date.now()), originalKey, revokedKey,
          nextKey: { value: operationId }, right: {
            activeFrom: Date.parse(at(-2)), activeTo: Date.parse(at(8)), purchasedAt: Date.parse(at(-0.5))
          } });
        const message = await Promise.race([
          reply.then(([payload]) => payload),
          exited.then(([code, signal]) => { throw new Error('Child exited before reporting: ' + code + '/' + signal); })
        ]) as { pid: number; kind: string; message?: string; operationId?: string };
        assert.notEqual(message.kind, 'failure', message.message);
        assert.equal(message.pid, child.pid);
        assert.equal(pids.has(message.pid), false);
        pids.add(message.pid);
        if (!recover) child.kill('SIGKILL');
        assert.deepEqual(await exited, recover ? [0, null] : [null, 'SIGKILL']);
        return message;
      };

      assert.equal((await runStage('withdraw')).kind, 'withdrawn');
      assert.equal((await guards.findOne({ generation: 2 }))?.withdrawn, true);
      const lost = await runStage('reserve-and-crash');
      assert.equal(lost.kind, 'payment-committed-without-ack');
      assert.equal(typeof lost.operationId, 'string');
      assert.equal((await guards.findOne({ generation: 3 }))?.reserved, undefined);
      const pending = await persistence.listPendingFprPayments(0, 10);
      assert.equal(pending.length, 1);
      assert.equal(typeof pending[0].operation.fprPaymentAttemptedAt, 'string');
      assert.equal(pending[0].operation.providerTransactionId, undefined);
      const recovered = await runStage('recover', lost.operationId);
      assert.equal(recovered.kind, 'recovered');
      assert.equal(pids.size, 4);
      assert.equal((await persistence.listPendingFprPayments(0, 10)).length, 0);
    });
  });

test('FPR reconciles a paid Viva seat without treating a manual discount as an LK invoice',
  { skip: !fixture }, async () => {
    await withFprFixture(async ({ persistence, effective, makeService, setPublication, call, changeAmount }) => {
      const { exerciseId, studioId, tournamentId } = event;
      const bookingId = 'paid-seat', transactionId = 'sale-paid', clientId = 'client-a';
      const key = { operationId: 'original-claim', clientSubscriptionId: 'fixture-owned-right' };
      const booking: Record<string, any> = { id: bookingId, exerciseId, studioId, clientId, isCancelled: false };
      let posts = 0, invalidations = 0;
      let active = [booking], bills: Record<string, any>[] = [];
      let tx: Record<string, any> = {};
      let organization = organizationId;
      const provider: Partial<VivaAdminService> = {
        createExerciseBooking: async () => { posts++; return { outcome: 'CREATED', bookingId }; },
        createBookingPaymentCheckout: async () => { posts++; throw new Error('no confirmed invoice'); },
        readClientBookingHistory: async () => new Map([[bookingId, booking]]),
        readTournamentCopayTransaction: async id => { assert.equal(id, transactionId); return tx; },
        readActiveExerciseBookings: async id => { assert.equal(id, exerciseId); return active; },
        readResidency7291Studio: async id => {
          assert.equal(id, studioId); return { organizationId: organization, onlinePaymentEnabled: true };
        },
        readFprBookingPayments: async (...ids) => {
          assert.deepEqual(ids, [clientId, studioId, 'authoritative-tariff', bookingId]); return bills;
        }
      };
      const service = makeService(persistence, provider);
      const tournaments = (service as any).tournaments;
      tournaments.invalidatePaidTournamentRoster = (id: string) => { assert.equal(id, exerciseId); invalidations++; };
      tournaments.readCheckoutTarget = async () => ({
        ...event, tournament: { id: tournamentId }, mappingChecks: [{ $eq: ['$exerciseId', exerciseId] }],
        fprRegistration: { startsAt: at(1), checks: [{ $eq: ['$startsAt', at(1)] }] }
      });
      setPublication(true);
      changeAmount(550000);
      const filter = { id: tournamentId };
      await effective.updateOne(filter, { $set: { status: 'REGISTRATION', startsAt: at(1) } });
      const quote = await service.residencyFprV5(exerciseId, 'fixture-bearer', 'fixture-writer',
        FPR_V5_COMPATIBILITY_DIGEST, key, false, true);
      assert.ok('quoteDigest' in quote);
      assert.equal((await call(service, key.operationId)).state, 'RESERVED');
      const dispatch = (phase: string) => service.dispatchFprV5(exerciseId, 'fixture-bearer', 'fixture-writer',
        FPR_V5_COMPATIBILITY_DIGEST, { ...key, quoteDigest: quote.quoteDigest, phase });
      const read = () => service.reconcileFprV5(exerciseId, 'fixture-bearer', 'fixture-writer', key);
      const pending = async () => assert.equal((await read()).state, 'PENDING_CONFIRMATION');
      await dispatch('BOOKING');
      await dispatch('PAYMENT');
      assert.equal(posts, 2);
      await pending();
      const when = new Date().toISOString();
      Object.assign(booking, { transactionId, settled: true, bookingSettlement: { status: 'PAID' } });
      const product = { id: 'authoritative-tariff', type: 'SERVICE', cost: 550000, count: 1,
        discount: 275000, refundStatus: 'NONE', paymentBookingIds: [bookingId] };
      const sale = { id: transactionId, status: 'PAID', organization: { id: organizationId },
        client: { id: clientId }, paymentStudio: { id: studioId }, paymentMethod: 'SMS',
        sum: 550000, toPay: 275000, discount: 275000, discountReason: 'Резидент', possibleDoublePayment: false,
        products: [product], createDate: when, paymentDate: when, cardPaymentInfo: { status: 'CONFIRMED' } };
      const unpaid = { ...sale, id: 'older-unpaid', status: 'UNPAID', cardPaymentInfo: { status: 'REJECTED' }, paymentDate: null };
      bills = [unpaid, sale];
      tx = sale;
      await pending();
      process.env.SUBSCRIPTIONS_RESIDENCY_FPR_V5_RECOVERY_ENABLED = 'true';
      try {
        for (const mismatch of [
          { currency: 'USD' }, { organization: { id: 'other' } }, { paymentStudio: { id: 'wrong' } },
          { toPay: 1 }, { clientId: 'other' }, { discountReason: 'PH-FPR:' + '0'.repeat(64) },
          { status: 'WAITING' }, { paymentDate: undefined }, { paymentDate: at(-3) },
          { possibleDoublePayment: true }, { refundSum: 1 }, { transactionRefunds: [{}] },
          { cardPaymentInfo: { status: 'PENDING' } }, { products: [{ ...product, paymentBookingIds: ['other'] }] },
          { products: [{ ...product, id: 'other' }] }, { products: [{ ...product, refundStatus: 'FULL' }] }
        ]) {
          tx = { ...sale, ...mismatch };
          await pending();
        }
        tx = sale;
        organization = 'other'; await pending(); organization = organizationId;
        bills = [sale, { ...sale, id: 'second-paid' }]; await pending();
        for (const paidSignal of [{ cardPaymentInfo: { status: 'CONFIRMED' } }, { paid: true },
          { cardPaymentInfo: { status: 'PENDING' } },
          { bookingSettlement: { status: 'PAID' } }, { paymentDate: when }]) {
          bills = [sale, { ...unpaid, ...paidSignal }]; await pending();
        }
        bills = []; await pending(); bills = [unpaid, sale];
        booking.settled = false; await pending(); booking.settled = true;
        booking.isCancelled = true; await pending(); booking.isCancelled = false;
        active = [{ ...booking, id: 'replacement' }]; await pending();
        active = [booking, { ...booking, id: 'second' }]; await pending();
        for (const conflict of [{ settled: false }, { bookingSettlement: { status: 'UNPAID' } },
          { transactionStatus: { transactionStatus: 'REFUND' } }, { isCanceled: true }]) {
          active = [{ ...booking, ...conflict }]; await pending();
        }
        active = [booking];
        for (const conflict of [{ refundSum: 1 }, { transactionRefunds: [{ status: 'COMPLETED' }] },
          { currency: 'USD' }, { paymentStatus: 'REFUND' }, { refundStatus: 'PARTIAL' }]) {
          bills = [{ ...sale, ...conflict }]; await pending();
        }
        bills = [sale, unpaid];
        for (const patch of [{ archived: true }, { status: 'CANCELED' }, { status: 'FINISHED' },
          { startsAt: at(-1) }, { participants: [{ id: 'another', vivaBookingId: bookingId }] }]) {
          await effective.updateOne(filter, { $set: patch }); await pending();
          await effective.updateOne(filter, { $set: { archived: false, status: 'REGISTRATION',
            startsAt: at(1), participants: [] } });
        }
        const before = await effective.findOne(filter);
        assert.equal(before?.participants.length, 0);
        assert.equal(before?.details.booking.pendingJoinPayments[0].providerTransactionId, undefined);
        assert.equal(invalidations, 0);
        const results = await Promise.all([service.reconcilePendingFprPayments(), read(), read()]);
        assert.ok(results.slice(1).every(r => 'state' in r && r.state === 'COMPLETED'));
        assert.deepEqual(await read(), { state: 'COMPLETED', bookingId, transactionId });
        assert.deepEqual(await service.reconcilePendingFprPayments(), { checked: 0, completed: 0 });
        const row = await effective.findOne(filter);
        assert.equal(row?.participants.length, 1);
        assert.equal(row?.participants[0].vivaBookingId, bookingId);
        assert.equal(row?.participants[0].paymentStatus, 'PAID');
        const op = row?.details.booking.pendingJoinPayments[0];
        assert.equal(op.fprSettlementSource, 'VIVA_PAID_BOOKING');
        assert.equal(op.ownerReceipt, undefined);
        assert.equal(invalidations, 1);
        assert.equal(posts, 2);
        const view = Object.create(TournamentsService.prototype);
        assert.equal(view.completedFprBookings(row).get(row?.participants[0].id), bookingId);
        assert.equal(view.completedCopayBookings(row).size, 0, 'public registration contract is unchanged');
        const countOnly = { source: 'VIVA', participantsCount: 1 };
        assert.equal(view.mergeCustomWithSourceTournament(row, countOnly).participants[0].paymentStatus, 'PAID');
        const empty = { ...countOnly, participants: [], participantsCount: 0 };
        assert.equal(view.mergeCustomWithSourceTournament(row, empty).participants.length, 0);
        const stale = { ...countOnly, participants: [{ id: clientId, vivaBookingId: bookingId,
          name: 'Existing', status: 'REGISTERED', paymentStatus: 'UNPAID' }] };
        const merged = view.mergeCustomWithSourceTournament(row, stale);
        assert.equal(merged.participants.length, 1);
        assert.equal(merged.participants[0].paymentStatus, 'PAID');
        for (const vivaBookingId of [undefined, 'replacement']) {
          const different = { ...countOnly, participants: [{ id: 'foreign-client', name: 'Other',
            phone: op.phone, vivaBookingId, status: 'REGISTERED' }] };
          const replaced: { participants: { paymentStatus?: string }[] } = view.mergeCustomWithSourceTournament(row, different);
          assert.equal(replaced.participants.length, 1);
          assert.equal(replaced.participants[0].paymentStatus, undefined);
        }
        const old = { exerciseId, fetchedAt: at(-1), participants: [] };
        let refreshes = 0;
        Object.assign(view, {
          tournamentsPersistence: { readVivaMechanicsRoster: async () => old },
          vivaMechanicsRosterCache: new Map([[exerciseId, old]]),
          vivaMechanicsRosterInFlight: new Map(),
          vivaAdminService: { readMechanicsParticipants: async () => { refreshes++; return [{ id: clientId,
            name: 'Existing', vivaBookingId: bookingId }]; } }
        });
        const older = Promise.resolve(old).finally(() => view.vivaMechanicsRosterInFlight.delete(exerciseId));
        view.vivaMechanicsRosterInFlight.set(exerciseId, older);
        const live = await view.loadVivaMechanicsRoster(row, exerciseId, true);
        assert.equal(view.withRosterPaymentState(row, live, []).participants[0].paymentStatus, 'PAID');
        assert.equal(refreshes, 1);
        assert.equal(view.rosterIncludesSettlements(row, old), false);
        assert.equal(view.rosterIncludesSettlements(row, { ...old, fetchedAt: at(1) }), true);
        assert.equal(view.occupiedTournamentSeats(row), 1);
      } finally { delete process.env.SUBSCRIPTIONS_RESIDENCY_FPR_V5_RECOVERY_ENABLED; }
    });
  });

test('FPR payment pages require a complete, unambiguous client history and include top-level booking links', async () => {
  const viva = Object.create(VivaAdminService.prototype);
  const items = [
    { id: 'one', products: [{ paymentBookingIds: ['booking'] }] },
    { id: 'two', products: [], bookingId: 'booking' },
    { id: 'three', products: [{ clientBookingId: 'other' }] }
  ];
  let total = 3;
  viva.residencyAdminReader = async () => async (path: string) => {
    const url = new URL(path, 'https://fixture.invalid');
    assert.equal(url.pathname, '/api/v1/transactions');
    assert.equal(url.searchParams.get('clientIds'), 'client');
    assert.equal(url.searchParams.get('productIds'), 'tariff');
    assert.equal(url.searchParams.get('studioId'), 'studio');
    const page = Number(url.searchParams.get('page'));
    return { number: page, totalPages: 2, totalElements: total, last: page === 1,
      numberOfElements: page ? 2 : 1, content: page ? items.slice(1) : items.slice(0, 1) };
  };
  const read = () => viva.readFprBookingPayments('client', 'studio', 'tariff', 'booking');
  assert.deepEqual(await read(), items.slice(0, 2));
  total = 4;
  await assert.rejects(read());
  total = 3;
  items[1].id = items[0].id;
  await assert.rejects(read());
});
