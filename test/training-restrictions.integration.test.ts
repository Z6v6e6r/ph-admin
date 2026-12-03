import 'reflect-metadata';
import * as assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { Module } from '@nestjs/common';
import { ValidationPipe } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { INestApplication } from '@nestjs/common';
import { MongoClient } from 'mongodb';
import { ClientScriptController } from '../src/client-script/client-script.controller';
import { PlayerRatingsService } from '../src/player-ratings/player-ratings.service';
import { VivaAdminService } from '../src/integrations/viva/viva-admin.service';
import { TrainingEligibilityController } from '../src/training-restrictions/training-eligibility.controller';
import { TrainingRestrictionsController } from '../src/training-restrictions/training-restrictions.controller';
import { TrainingRestrictionsRepository } from '../src/training-restrictions/training-restrictions.repository';
import { TrainingRestrictionsService } from '../src/training-restrictions/training-restrictions.service';
import { TrainingTypeCatalogService } from '../src/training-restrictions/training-type-catalog.service';
import { TrainingTypeCatalogEntry } from '../src/training-restrictions/training-restrictions.types';

const TEST_URI_KEY = 'TRAINING_RESTRICTIONS_TEST_MONGODB_URI';
const TEST_DB_KEY = 'TRAINING_RESTRICTIONS_TEST_MONGODB_DB';
const DB_PATTERN = /^phab_training_ci_[1-9][0-9]*_[a-f0-9]{32}$/;
const INTEGRATION_TOKEN = 'training-eligibility-test-token-0123456789';
const ACTOR = {
  id: 'it-admin-1',
  login: 'it-chief',
  title: 'Test Chief',
  roles: ['SUPER_ADMIN'],
  permissions: ['*'],
  stationIds: [],
  connectorRoutes: []
};

function requireTestUri(): string {
  const uri = process.env[TEST_URI_KEY];
  if (!uri) throw new Error(TEST_URI_KEY + '_REQUIRED_NO_SKIP');
  const target = /^mongodb:\/\/127\.0\.0\.1:([1-9][0-9]{0,4})\/\?replicaSet=rs0(?:&directConnection=true)?$/.exec(uri);
  if (!target || Number(target[1]) > 65535) throw new Error(TEST_URI_KEY + '_UNSAFE_TARGET');
  return 'mongodb://127.0.0.1:' + target[1] + '/?replicaSet=rs0&directConnection=true';
}

function requireDbName(): string {
  const name = String(process.env[TEST_DB_KEY] ?? '');
  if (!DB_PATTERN.test(name)) throw new Error(TEST_DB_KEY + '_INVALID');
  return name;
}

class FakeVivaAdminService {
  types: TrainingTypeCatalogEntry[] = [
    { typeId: 605, name: 'Падел групповая тренировка', format: 'GROUP', deleted: false, showToUser: true, directionCount: 24 },
    { typeId: 847, name: 'Игра+Тренер', format: 'GROUP', deleted: false, showToUser: true, directionCount: 10 },
    { typeId: 2349, name: 'Корпоративные клиенты', format: 'GROUP', deleted: false, showToUser: true, directionCount: 2 },
    { typeId: 599, name: 'Игра в падел', format: 'PERSONAL', deleted: false, showToUser: true, directionCount: 0 },
    { typeId: 491, name: 'Футбольная Академия', format: 'GROUP', deleted: true, showToUser: true, directionCount: 3 }
  ];
  fail = false;
  calls = 0;

  async listExerciseTypes(): Promise<{
    observedAt: string;
    request: { method: 'GET'; path: string; query: string };
    types: TrainingTypeCatalogEntry[];
  }> {
    this.calls += 1;
    if (this.fail) {
      const error: any = new Error('Viva CRM request failed with status 503');
      error.status = 503;
      throw error;
    }
    return {
      observedAt: new Date().toISOString(),
      request: { method: 'GET', path: '/api/v1/exercises/types', query: '?page=0&size=500' },
      types: this.types.map((type) => ({ ...type }))
    };
  }
}

class FakePlayerRatingsService {
  level: number | null = 3;
  fail = false;
  conflict = false;
  calls = 0;

  async resolveCanonicalLevelByIdentity(): Promise<{ ratingNumeric: number } | null> {
    this.calls += 1;
    if (this.fail) throw new Error('player rating store down');
    if (this.conflict) {
      const { ConflictException } = await import('@nestjs/common');
      throw new ConflictException({ code: 'PLAYER_RATING_IDENTITY_CONFLICT' });
    }
    if (this.level === null) return null;
    return { ratingNumeric: this.level };
  }
}

@Module({
  controllers: [TrainingRestrictionsController, TrainingEligibilityController, ClientScriptController],
  providers: [
    TrainingRestrictionsRepository,
    TrainingTypeCatalogService,
    TrainingRestrictionsService,
    { provide: VivaAdminService, useValue: new FakeVivaAdminService() },
    { provide: PlayerRatingsService, useValue: new FakePlayerRatingsService() }
  ]
})
class TrainingRestrictionsIntegrationModule {}

type HttpResult = { status: number; json: any; text: string; headers: Headers };

async function main(): Promise<void> {
  const uri = requireTestUri();
  const dbName = requireDbName();
  const admin = new MongoClient(uri, { serverSelectionTimeoutMS: 5000 });
  await admin.connect();
  await admin.db(dbName).dropDatabase();

  process.env.NODE_ENV = 'test';
  process.env.TRAINING_RESTRICTIONS_MONGODB_URI = uri;
  process.env.TRAINING_RESTRICTIONS_MONGODB_DB = dbName;
  process.env.TRAINING_LEVEL_GUARD_ENABLED = 'true';
  process.env.TRAINING_LEVEL_GUARD_SHADOW = 'false';
  process.env.TRAINING_RESTRICTIONS_ADMIN_ENABLED = 'true';
  process.env.TRAINING_ELIGIBILITY_INTEGRATION_TOKEN = INTEGRATION_TOKEN;
  process.env.VIVA_TENANT_ID = 'iSkq6G';

  let app: INestApplication | null = null;
  try {
    app = await NestFactory.create(TrainingRestrictionsIntegrationModule, { logger: false });
    app.setGlobalPrefix('api');
    app.useGlobalPipes(new ValidationPipe({ transform: true, whitelist: true, forbidNonWhitelisted: true }));
    app.use((request: any, _response: any, next: () => void) => {
      request.user = ACTOR;
      next();
    });
    await app.listen(0, '127.0.0.1');
    const address = app.getHttpServer().address();
    const port = typeof address === 'object' && address ? address.port : 0;
    assert.ok(port > 0);
    const baseUrl = 'http://127.0.0.1:' + port + '/api';
    const viva = app.get(VivaAdminService) as unknown as FakeVivaAdminService;
    const ratings = app.get(PlayerRatingsService) as unknown as FakePlayerRatingsService;
    const repository = app.get(TrainingRestrictionsRepository);

    const request = async (path: string, init?: RequestInit): Promise<HttpResult> => {
      const response = await fetch(baseUrl + path, init);
      const text = await response.text();
      let json: any = null;
      try { json = text ? JSON.parse(text) : null; } catch { json = null; }
      return { status: response.status, json, text, headers: response.headers };
    };
    const jsonInit = (method: string, body: unknown): RequestInit => ({
      method,
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body)
    });
    const evaluate = async (body: Record<string, unknown>): Promise<HttpResult> =>
      request('/internal/training-eligibility/evaluate', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-cup-training-eligibility-token': INTEGRATION_TOKEN
        },
        body: JSON.stringify(body)
      });
    const collections = () => admin.db(dbName);

    // 1. The admin page is passive, then its Refresh button publishes a live catalog.
    const beforeRefresh = await request('/admin/training-restrictions');
    assert.equal(beforeRefresh.status, 200);
    assert.equal(beforeRefresh.json.catalog.source, 'UNAVAILABLE');
    assert.equal(viva.calls, 0);
    const initial = await request('/admin/training-restrictions/catalog/refresh', jsonInit('POST', {}));
    assert.equal(viva.calls, 1);
    assert.equal(initial.status, 200);
    assert.equal(initial.json.catalog.source, 'LIVE');
    assert.equal(initial.json.revision, 0);
    assert.equal(initial.json.tenantId, 'iSkq6G');
    assert.ok(initial.json.types.some((type: any) => type.typeId === 605 && type.restricted === false));

    // 2. Set a rule through the admin API, persisted in real Mongo.
    const set = await request('/admin/training-restrictions/605', jsonInit('PUT', {
      minLevel: 2,
      maxLevel: 4,
      expectedRevision: 0,
      idempotencyKey: 'itest-set-0001',
      reason: 'Интеграционная проверка диапазона D+..B'
    }));
    assert.equal(set.status, 200, set.text);
    assert.equal(set.json.changed, true);
    assert.equal(set.json.revision, 1);
    assert.equal(set.json.rule.minGrade, 'D+');
    assert.equal(set.json.rule.maxGrade, 'B');

    const ruleDoc = await collections().collection('training_level_rule').findOne({ typeId: 605 });
    assert.ok(ruleDoc);
    assert.equal(ruleDoc.minLevel, 2);
    assert.equal(ruleDoc.maxLevel, 4);
    assert.equal(ruleDoc.revision, 1);
    assert.equal(await collections().collection('training_level_rule_event').countDocuments(), 1);
    const eventDoc = await collections().collection('training_level_rule_event').findOne({});
    assert.equal(eventDoc?.action, 'SET');
    assert.equal(eventDoc?.actor.id, ACTOR.id);
    assert.equal(eventDoc?.typeId, 605);
    const metaDoc = await collections().collection('training_restrictions_meta').findOne({ _id: 'ruleset' } as any);
    assert.equal(metaDoc?.revision, 1);
    const ruleIndexes = await collections().collection('training_level_rule').indexes();
    assert.ok(ruleIndexes.some((index) => index.name === 'training_level_rule_type_uq' && index.unique === true));
    const eventIndexes = await collections().collection('training_level_rule_event').indexes();
    assert.ok(eventIndexes.some((index) => index.name === 'training_level_rule_event_idem_uq' && index.unique === true));
    assert.ok(eventIndexes.some((index) => index.name === 'training_level_rule_event_time_id'));
    assert.ok(eventIndexes.some((index) => index.name === 'training_level_rule_event_type_time_id'));

    // 3. Admin overview keeps the rule bound to the Viva type id.
    const overview = await request('/admin/training-restrictions');
    assert.equal(overview.status, 200);
    const type605 = overview.json.types.find((type: any) => type.typeId === 605);
    assert.equal(type605.restricted, true);
    assert.equal(type605.rule.minLevel, 2);
    assert.equal(type605.rule.maxLevel, 4);

    // 4. Server eligibility guard: inclusive bounds and negative cases.
    const eligible = await evaluate({ vivaTypeId: 605, clientId: 'client-1', requestId: 'req-eligible' });
    assert.equal(eligible.status, 200);
    assert.equal(eligible.json.decision, 'ALLOW');
    assert.equal(eligible.json.code, 'ELIGIBLE');
    assert.equal(eligible.json.enforced, true);
    assert.equal(eligible.json.requestId, 'req-eligible');
    assert.equal(eligible.json.rule.minLevel, 2);
    assert.equal(eligible.json.rule.maxLevel, 4);
    assert.equal(eligible.json.player.level, 3);
    assert.equal(eligible.json.player.grade, 'C');

    ratings.level = 2;
    assert.equal((await evaluate({ vivaTypeId: 605, clientId: 'client-1' })).json.code, 'ELIGIBLE');
    ratings.level = 4;
    assert.equal((await evaluate({ vivaTypeId: 605, clientId: 'client-1' })).json.code, 'ELIGIBLE');
    ratings.level = 1.99;
    const below = await evaluate({ vivaTypeId: 605, clientId: 'client-1' });
    assert.equal(below.json.decision, 'DENY');
    assert.equal(below.json.code, 'OUT_OF_RANGE');
    ratings.level = 4.01;
    assert.equal((await evaluate({ vivaTypeId: 605, clientId: 'client-1' })).json.code, 'OUT_OF_RANGE');
    ratings.level = null;
    assert.equal((await evaluate({ vivaTypeId: 605, clientId: 'client-1' })).json.code, 'LEVEL_UNKNOWN');
    ratings.level = 3;
    ratings.fail = true;
    assert.equal((await evaluate({ vivaTypeId: 605, clientId: 'client-1' })).json.code, 'SOURCE_UNAVAILABLE');
    ratings.fail = false;
    ratings.conflict = true;
    assert.equal((await evaluate({ vivaTypeId: 605, clientId: 'client-1' })).json.code, 'LEVEL_IDENTITY_CONFLICT');
    ratings.conflict = false;

    // 5. No rule reads no player level and stays unrestricted.
    const ratingsCalls = ratings.calls;
    const unrestricted = await evaluate({ vivaTypeId: 847, clientId: 'client-1' });
    assert.equal(unrestricted.json.decision, 'ALLOW');
    assert.equal(unrestricted.json.code, 'UNRESTRICTED');
    assert.equal(ratings.calls, ratingsCalls, 'an unrestricted type must not read the player level');

    // 6. A new Viva type appears without a rule and is unrestricted.
    viva.types.push({ typeId: 2572, name: 'Резидентство', format: 'GROUP', deleted: false, showToUser: true, directionCount: 1 });
    await request('/admin/training-restrictions/catalog/refresh', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
    const afterNewType = await request('/admin/training-restrictions');
    const newType = afterNewType.json.types.find((type: any) => type.typeId === 2572);
    assert.ok(newType);
    assert.equal(newType.format, 'GROUP', 'the new Viva group type keeps its provider format');
    assert.equal(newType.restricted, false);
    const untouched605 = afterNewType.json.types.find((type: any) => type.typeId === 605);
    assert.equal(untouched605.rule.minLevel, 2, 'an unrelated new GROUP type never moves an existing range');
    assert.equal(untouched605.rule.maxLevel, 4);
    assert.equal((await evaluate({ vivaTypeId: 2572, clientId: 'client-1' })).json.code, 'UNRESTRICTED');

    // 6b. A repeated provider record never duplicates a CUP row or a rule target.
    const repeatedNewType: TrainingTypeCatalogEntry = {
      typeId: 2572, name: 'Резидентство (повтор)', format: 'GROUP', deleted: false, showToUser: true, directionCount: 1
    };
    viva.types.push(repeatedNewType);
    await request('/admin/training-restrictions/catalog/refresh', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
    const repeated = await request('/admin/training-restrictions');
    const repeatedIds = repeated.json.types.map((type: any) => type.typeId);
    assert.equal(new Set(repeatedIds).size, repeatedIds.length, 'a repeated provider id must not duplicate a CUP row');
    assert.equal(repeatedIds.filter((typeId: number) => typeId === 2572).length, 1);
    const storedSnapshot = await collections().collection('training_type_catalog').findOne({});
    assert.equal(
      storedSnapshot?.types.filter((type: any) => type.typeId === 2572).length,
      1,
      'the stored snapshot keeps one record per Viva type id'
    );
    assert.equal(storedSnapshot?.providerRequest?.method, 'GET', 'LEVEL-D03: the snapshot is read-only provenance');
    const storedIds = storedSnapshot?.types.map((type: any) => type.typeId) ?? [];
    assert.equal(new Set(storedIds).size, storedIds.length, 'the stored snapshot never keeps duplicate type ids');
    viva.types.splice(viva.types.indexOf(repeatedNewType), 1);

    // 7. Rename keeps the rule; removing the range makes the type unrestricted.
    viva.types = viva.types.map((type) => type.typeId === 605
      ? { ...type, name: 'Падел групповая тренировка (новое имя)' }
      : type);
    await request('/admin/training-restrictions/catalog/refresh', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
    const renamed = await request('/admin/training-restrictions');
    const renamedType = renamed.json.types.find((type: any) => type.typeId === 605);
    assert.equal(renamedType.name, 'Падел групповая тренировка (новое имя)');
    assert.equal(renamedType.restricted, true);
    assert.equal(renamedType.rule.minLevel, 2);

    const reset = await request('/admin/training-restrictions/605', jsonInit('DELETE', {
      expectedRevision: 1,
      idempotencyKey: 'itest-reset-0001',
      reason: 'Интеграционное снятие ограничения'
    }));
    assert.equal(reset.status, 200, reset.text);
    assert.equal(reset.json.changed, true);
    assert.equal(reset.json.revision, 2);
    assert.equal(reset.json.rule, null);
    assert.equal(await collections().collection('training_level_rule').countDocuments(), 0);
    assert.equal(await collections().collection('training_level_rule_event').countDocuments(), 2);
    assert.equal((await evaluate({ vivaTypeId: 605, clientId: 'client-1' })).json.code, 'UNRESTRICTED');

    // 8. Idempotent replay and revision conflict do not create a second event.
    const replay = await request('/admin/training-restrictions/605', jsonInit('PUT', {
      minLevel: 2,
      maxLevel: 4,
      expectedRevision: 0,
      idempotencyKey: 'itest-set-0001',
      reason: 'Интеграционная проверка диапазона D+..B'
    }));
    assert.equal(replay.status, 200, replay.text);
    assert.equal(replay.json.replayed, true);
    assert.equal(replay.json.changed, false);
    assert.equal(await collections().collection('training_level_rule_event').countDocuments(), 2);
    const conflict = await request('/admin/training-restrictions/847', jsonInit('PUT', {
      minLevel: 1,
      maxLevel: 7,
      expectedRevision: 0,
      idempotencyKey: 'itest-conflict-0001',
      reason: 'Интеграционный конфликт ревизии'
    }));
    assert.equal(conflict.status, 409, conflict.text);
    assert.equal(conflict.json.code, 'TRAINING_RULE_REVISION_CONFLICT');

    // 9. Events endpoint returns the newest first.
    const events = await request('/admin/training-restrictions/events?typeId=605&limit=10');
    assert.equal(events.status, 200);
    assert.equal(events.json.items.length, 2);
    assert.deepEqual(
      events.json.items.map((event: any) => event.action).sort(),
      ['RESET', 'SET']
    );
    for (const event of events.json.items) {
      assert.equal(event.actor.id, ACTOR.id);
      assert.equal(event.typeId, 605);
    }

    // 10. Unknown, personal and deleted types fail closed before any decision.
    assert.equal((await evaluate({ vivaTypeId: 999, clientId: 'client-1' })).status, 404);
    assert.equal((await evaluate({ vivaTypeId: 599, clientId: 'client-1' })).status, 400);
    assert.equal((await evaluate({ vivaTypeId: 491, clientId: 'client-1' })).status, 409);
    const noIdentity = await evaluate({ vivaTypeId: 605 });
    assert.equal(noIdentity.status, 400);
    assert.equal(noIdentity.json.code, 'PLAYER_IDENTITY_REQUIRED');
    const unauthorized = await request('/internal/training-eligibility/evaluate', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-cup-training-eligibility-token': 'x'.repeat(32) },
      body: JSON.stringify({ vivaTypeId: 605, clientId: 'client-1' })
    });
    assert.equal(unauthorized.status, 401);

    // 10b. Shadow target rejection stays HTTP 200 and non-enforcing (F3/C08).
    process.env.TRAINING_LEVEL_GUARD_SHADOW = 'true';
    const shadowDeleted = await evaluate({ vivaTypeId: 491, clientId: 'client-1' });
    assert.equal(shadowDeleted.status, 200, shadowDeleted.text);
    assert.equal(shadowDeleted.json.decision, 'DENY');
    assert.equal(shadowDeleted.json.code, 'SOURCE_UNAVAILABLE');
    assert.equal(shadowDeleted.json.enforced, false);
    assert.equal(shadowDeleted.json.shadow, true);
    process.env.TRAINING_LEVEL_GUARD_SHADOW = 'false';

    // 11. Cached and unavailable catalog behavior.
    // A rule must exist before the provider fails, otherwise "kept" proves nothing.
    const preservedSet = await request('/admin/training-restrictions/605', jsonInit('PUT', {
      minLevel: 2,
      maxLevel: 4,
      expectedRevision: 2,
      idempotencyKey: 'itest-set-0002',
      reason: 'Интеграционная проверка сохранности правила'
    }));
    assert.equal(preservedSet.status, 200, preservedSet.text);
    assert.equal(preservedSet.json.revision, 3);
    viva.fail = true;
    const cachedRefresh = await request('/admin/training-restrictions/catalog/refresh', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}'
    });
    assert.equal(cachedRefresh.status, 200);
    assert.equal(cachedRefresh.json.catalog.source, 'CACHED');
    assert.equal(cachedRefresh.json.catalog.stale, true);
    assert.equal(cachedRefresh.json.catalog.errorCode, 'VIVA_HTTP_503');
    assert.ok(cachedRefresh.json.catalog.fetchedAt, 'the last successful refresh time survives a failed refresh');
    const cachedRule = cachedRefresh.json.types.find((type: any) => type.typeId === 605);
    assert.equal(cachedRule.restricted, true, 'a failed Viva read keeps the persisted rule');
    assert.equal(cachedRule.rule.minLevel, 2);
    assert.equal(cachedRule.rule.maxLevel, 4);

    // 11b. CACHED is never admission authority (F1/C06), even when it is fresh.
    const cachedDecision = await evaluate({ vivaTypeId: 605, clientId: 'client-1' });
    assert.equal(cachedDecision.status, 200, cachedDecision.text);
    assert.equal(cachedDecision.json.decision, 'DENY');
    assert.equal(cachedDecision.json.code, 'SOURCE_UNAVAILABLE');
    assert.equal(cachedDecision.json.retryable, true);
    assert.equal(cachedDecision.json.enforced, true);

    process.env.TRAINING_LEVEL_GUARD_SHADOW = 'true';
    const cachedShadow = await evaluate({ vivaTypeId: 605, clientId: 'client-1' });
    assert.equal(cachedShadow.status, 200, cachedShadow.text);
    assert.equal(cachedShadow.json.enforced, false);
    assert.equal(cachedShadow.json.shadow, true);
    assert.equal(cachedShadow.json.retryable, true);
    process.env.TRAINING_LEVEL_GUARD_SHADOW = 'false';

    await collections().collection('training_type_catalog').deleteMany({});
    const unavailableRefresh = await request('/admin/training-restrictions/catalog/refresh', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}'
    });
    assert.equal(unavailableRefresh.status, 200);
    assert.equal(unavailableRefresh.json.catalog.source, 'UNAVAILABLE');
    assert.equal(unavailableRefresh.json.catalog.fetchedAt, null);
    const unavailableRule = unavailableRefresh.json.types.find((type: any) => type.typeId === 605);
    assert.equal(unavailableRule.restricted, true, 'an unavailable catalogue never drops a persisted rule');
    assert.equal(unavailableRule.rule.minLevel, 2);
    assert.equal(
      await collections().collection('training_level_rule').countDocuments({ typeId: 605 }),
      1,
      'the rule store is untouched by a failed catalogue refresh'
    );
    const unavailableDecision = await evaluate({ vivaTypeId: 605, clientId: 'client-1' });
    assert.equal(unavailableDecision.status, 200);
    assert.equal(unavailableDecision.json.decision, 'DENY');
    assert.equal(unavailableDecision.json.code, 'SOURCE_UNAVAILABLE');
    assert.equal(unavailableDecision.json.retryable, true);
    const unavailableSet = await request('/admin/training-restrictions/605', jsonInit('PUT', {
      minLevel: 2,
      maxLevel: 4,
      expectedRevision: 4,
      idempotencyKey: 'itest-unavailable-0001',
      reason: 'Интеграционная недоступность каталога'
    }));
    assert.equal(unavailableSet.status, 503);
    assert.equal(unavailableSet.json.code, 'TRAINING_TYPE_CATALOG_UNAVAILABLE');

    // A concurrent older response cannot supersede a newer failed refresh, even on first load.
    const failedAt = new Date(Date.now() - 2_000).toISOString();
    const olderAt = new Date(Date.now() - 3_000).toISOString();
    const newerAt = new Date(Date.now() - 1_000).toISOString();
    const replicaSnapshot = {
      tenantId: 'replica-order-test',
      observedAt: olderAt,
      fetchedAt: olderAt,
      source: 'VIVA' as const,
      providerRequest: { method: 'GET' as const, path: '/api/v1/exercises/types', query: '?page=0&size=500' },
      types: viva.types
    };
    await repository.markCatalogRefreshFailed(replicaSnapshot.tenantId, { at: failedAt, errorCode: 'VIVA_HTTP_503' });
    await repository.saveCatalog(replicaSnapshot);
    const failedFirst = await repository.latestCatalog(replicaSnapshot.tenantId);
    assert.equal(failedFirst?.source, undefined);
    assert.deepEqual(failedFirst?.types, [], 'an older reader sees an empty, readable failure marker');
    await repository.saveCatalog({ ...replicaSnapshot, fetchedAt: failedAt });
    assert.equal((await repository.latestCatalog(replicaSnapshot.tenantId))?.source, undefined, 'failure wins a timestamp tie');
    await repository.saveCatalog({ ...replicaSnapshot, fetchedAt: newerAt });
    await repository.markCatalogRefreshFailed(replicaSnapshot.tenantId, { at: failedAt, errorCode: 'VIVA_HTTP_503' });
    await repository.saveCatalog(replicaSnapshot);
    const committed = await repository.latestCatalog(replicaSnapshot.tenantId);
    assert.equal(committed?.source, 'VIVA');
    if (committed?.source !== 'VIVA') throw new Error('Expected the newest success');
    assert.equal(committed.fetchedAt, newerAt);
    assert.equal(committed.refreshFailure, undefined);

    // Restore live catalogue for the UI wiring check.
    viva.fail = false;
    await request('/admin/training-restrictions/catalog/refresh', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}'
    });

    // 12. Admin UI script is served by the same application and names the same endpoints.
    const ui = await request('/client-script/training-restrictions-admin.js');
    assert.equal(ui.status, 200);
    assert.match(ui.headers.get('content-type') || '', /application\/javascript/);
    assert.match(ui.headers.get('cache-control') || '', /no-store/);
    for (const marker of [
      '/admin/training-restrictions',
      '/admin/training-restrictions/events',
      '/admin/training-restrictions/catalog/refresh',
      'trainingRestrictionsAdminEnabled',
      'training-restrictions:read',
      'training-restrictions:write'
    ]) assert.ok(ui.text.includes(marker), marker);
    assert.match(ui.text, /method: 'PUT'/);
    assert.match(ui.text, /method: 'DELETE'/);
    const routeSource = await import('node:fs/promises').then((fs) =>
      fs.readFile('src/training-restrictions/training-restrictions.controller.ts', 'utf8'));
    for (const method of ['@Get()', "@Get('events')", "@Post('catalog/refresh')", "@Put(':typeId')", "@Delete(':typeId')"]) {
      assert.ok(routeSource.includes(method), method);
    }

    await repository.close();
    console.log('Training restrictions integration test passed');
  } finally {
    await app?.close().catch(() => undefined);
    await admin.db(dbName).dropDatabase().catch(() => undefined);
    await admin.close().catch(() => undefined);
  }
}

main().then(
  () => process.exit(0),
  (error) => {
    console.error(error);
    process.exit(1);
  }
);
