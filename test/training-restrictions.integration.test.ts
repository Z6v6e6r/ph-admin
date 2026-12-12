import 'reflect-metadata';
import * as assert from 'node:assert/strict';
import { Module, ValidationPipe } from '@nestjs/common';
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

function baseTypes(): TrainingTypeCatalogEntry[] {
  return [
    {
      typeId: 605, name: 'Падел групповая тренировка', format: 'GROUP', deleted: false, showToUser: true,
      directionCount: 3,
      directions: [
        { directionId: 3107, name: 'Тренировка D', deleted: false },
        { directionId: 3137, name: 'Сплит D+', deleted: false },
        { directionId: 3686, name: 'Групповая тренировка D+', deleted: false }
      ]
    },
    {
      typeId: 839, name: 'Падел Турнир', format: 'GROUP', deleted: false, showToUser: true,
      directionCount: 1, directions: [{ directionId: 2617, name: 'Турнир от ПадлхАБ', deleted: false }]
    },
    {
      typeId: 840, name: 'Закрытые категории', format: 'GROUP', deleted: false, showToUser: true,
      directionCount: 1, directions: [{ directionId: 2617, name: 'Турнир от ПадлхАБ', deleted: false }]
    },
    {
      typeId: 847, name: 'Игра+Тренер', format: 'GROUP', deleted: false, showToUser: true,
      directionCount: 1, directions: [{ directionId: 2680, name: 'Игра+Тренер D+', deleted: false }]
    },
    { typeId: 599, name: 'Игра в падел', format: 'PERSONAL', deleted: false, showToUser: true, directionCount: 0, directions: [] },
    {
      typeId: 491, name: 'Футбольная Академия', format: 'GROUP', deleted: true, showToUser: true,
      directionCount: 1, directions: [{ directionId: 2556, name: 'Футбол 2014-2015', deleted: false }]
    },
    {
      typeId: 2572, name: 'Резидентство', format: 'GROUP', deleted: false, showToUser: true,
      directionCount: 1, directions: [{ directionId: 7024, name: 'Полотенца', deleted: false }]
    }
  ];
}

class FakeVivaAdminService {
  types: TrainingTypeCatalogEntry[] = baseTypes();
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
      types: this.types.map((type) => ({
        ...type,
        ...(type.directions ? { directions: type.directions.map((direction) => ({ ...direction })) } : {})
      }))
    };
  }
}

class FakePlayerRatingsService {
  level: number | null = 3;
  calls = 0;

  async resolveCanonicalLevelByIdentity(): Promise<{ ratingNumeric: number } | null> {
    this.calls += 1;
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
    const db = admin.db(dbName);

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
    const refresh = () => request('/admin/training-restrictions/catalog/refresh', jsonInit('POST', {}));
    const overview = async () => (await request('/admin/training-restrictions')).json;
    const revision = async () => Number((await overview()).revision) || 0;
    const put = (typeId: number, directionId: number, body: Record<string, unknown>) =>
      request('/admin/training-restrictions/' + typeId + '/directions/' + directionId, jsonInit('PUT', body));
    const remove = (typeId: number, directionId: number, body: Record<string, unknown>) =>
      request('/admin/training-restrictions/' + typeId + '/directions/' + directionId, jsonInit('DELETE', body));
    const setBody = (minLevel: number, maxLevel: number, expectedRevision: number, idempotencyKey: string) => ({
      minLevel,
      maxLevel,
      expectedRevision,
      idempotencyKey,
      reason: 'Интеграционная проверка диапазона направления'
    });

    // 1. Initial catalogue is live and includes directions.
    const initial = await refresh();
    assert.equal(initial.status, 200, initial.text);
    assert.equal(initial.json.catalog.source, 'LIVE');
    assert.equal(initial.json.catalog.directionsReady, true);
    assert.equal(initial.json.tenantId, 'iSkq6G');
    const initial605 = initial.json.types.find((type: any) => type.typeId === 605);
    assert.equal(initial605.directions.length, 3);
    assert.equal(initial605.restrictedDirectionCount, 0);

    // 2. Two directions of one category get independent ranges.
    const first = await put(605, 3107, setBody(2, 4, 0, 'itest-dir-set-0001'));
    assert.equal(first.status, 200, first.text);
    assert.equal(first.json.directionId, 3107);
    const second = await put(605, 3137, setBody(5, 7, 1, 'itest-dir-set-0002'));
    assert.equal(second.status, 200, second.text);
    assert.equal(second.json.directionId, 3137);

    const ruleDocs = await db.collection('training_direction_rule').find({}).toArray();
    assert.equal(ruleDocs.length, 2);
    assert.deepEqual(ruleDocs.map((rule: any) => rule.typeId), [605, 605]);
    assert.deepEqual(ruleDocs.map((rule: any) => rule.directionId).sort(), [3107, 3137]);
    assert.equal(await db.collection('training_level_rule').countDocuments(), 0, 'legacy category writes are not created');
    assert.equal(await db.collection('training_direction_rule_event').countDocuments(), 2);
    const ruleIndexes = await db.collection('training_direction_rule').indexes();
    assert.ok(ruleIndexes.some((index: any) => index.name === 'training_direction_rule_key_uq' && index.unique === true));
    const eventIndexes = await db.collection('training_direction_rule_event').indexes();
    const idemIndex: any = eventIndexes.find((index: any) => index.name === 'training_direction_rule_event_idem_uq');
    assert.ok(idemIndex && idemIndex.unique === true);
    assert.deepEqual(idemIndex.key, { tenantId: 1, idempotencyKey: 1 });
    assert.ok(eventIndexes.some((index: any) => index.name === 'training_direction_rule_event_key_time_id'));
    const metaDoc = await db.collection('training_restrictions_meta').findOne({ _id: 'ruleset' } as any);
    assert.equal(metaDoc?.revision, 2);

    // 3. Overview returns per-direction rules and one unrestricted direction.
    const afterSet = await overview();
    const type605 = afterSet.types.find((type: any) => type.typeId === 605);
    assert.equal(type605.restrictedDirectionCount, 2);
    assert.equal(type605.directions.find((d: any) => d.directionId === 3107).rule.minLevel, 2);
    assert.equal(type605.directions.find((d: any) => d.directionId === 3137).rule.minLevel, 5);
    assert.equal(type605.directions.find((d: any) => d.directionId === 3686).restricted, false);

    // 3b. The pre-direction API is an explicit tombstone, never a category write.
    const legacyPut = await request('/admin/training-restrictions/605', jsonInit('PUT', {
      minLevel: 2,
      maxLevel: 4,
      expectedRevision: 2,
      idempotencyKey: 'itest-legacy-put-0001',
      reason: 'Проверка запрета категорийной записи'
    }));
    assert.equal(legacyPut.status, 409, legacyPut.text);
    assert.equal(legacyPut.json.code, 'DIRECTION_SCOPE_REQUIRED');
    const legacyDelete = await request('/admin/training-restrictions/605', jsonInit('DELETE', {
      expectedRevision: 2,
      idempotencyKey: 'itest-legacy-delete-0001',
      reason: 'Проверка запрета категорийного снятия'
    }));
    assert.equal(legacyDelete.status, 409, legacyDelete.text);
    assert.equal(legacyDelete.json.code, 'DIRECTION_SCOPE_REQUIRED');
    assert.equal(await db.collection('training_level_rule').countDocuments(), 0);

    // 4. Admission uses the exact direction; an unrestricted neighbour never reads the level.
    ratings.level = 3;
    assert.equal((await evaluate({ vivaTypeId: 605, directionId: 3107, clientId: 'client-1' })).json.code, 'ELIGIBLE');
    assert.equal((await evaluate({ vivaTypeId: 605, directionId: 3137, clientId: 'client-1' })).json.code, 'OUT_OF_RANGE');
    const ratingCalls = ratings.calls;
    const unrestricted = await evaluate({ vivaTypeId: 605, directionId: 3686, clientId: 'client-1' });
    assert.equal(unrestricted.json.code, 'UNRESTRICTED');
    assert.equal(ratings.calls, ratingCalls, 'an unrestricted direction never reads the player level');

    // 5. Same direction id in two categories has independent rules.
    const revisionFor839 = await revision();
    assert.equal((await put(839, 2617, setBody(1, 2, revisionFor839, 'itest-dir-set-0003'))).status, 200);
    const revisionFor840 = await revision();
    assert.equal((await put(840, 2617, setBody(6, 7, revisionFor840, 'itest-dir-set-0004'))).status, 200);
    ratings.level = 1.5;
    assert.equal((await evaluate({ vivaTypeId: 839, directionId: 2617, clientId: 'client-1' })).json.code, 'ELIGIBLE');
    assert.equal((await evaluate({ vivaTypeId: 840, directionId: 2617, clientId: 'client-1' })).json.code, 'OUT_OF_RANGE');
    ratings.level = 6.5;
    assert.equal((await evaluate({ vivaTypeId: 839, directionId: 2617, clientId: 'client-1' })).json.code, 'OUT_OF_RANGE');
    assert.equal((await evaluate({ vivaTypeId: 840, directionId: 2617, clientId: 'client-1' })).json.code, 'ELIGIBLE');

    // 6. Renaming a direction (and its category) keeps the rule bound to ids.
    viva.types = viva.types.map((type) => type.typeId === 605
      ? {
          ...type,
          name: 'Падел групповая тренировка (новое имя)',
          directions: (type.directions || []).map((direction) => direction.directionId === 3107
            ? { ...direction, name: 'Переименованное направление D' }
            : direction)
        }
      : type);
    await refresh();
    const renamed = await overview();
    const renamedType = renamed.types.find((type: any) => type.typeId === 605);
    assert.equal(renamedType.name, 'Падел групповая тренировка (новое имя)');
    assert.equal(renamedType.directions.find((d: any) => d.directionId === 3107).name, 'Переименованное направление D');
    assert.equal(renamedType.directions.find((d: any) => d.directionId === 3107).rule.minLevel, 2);

    // 7. Reset removes only the selected direction.
    const resetRevision = await revision();
    const reset = await remove(605, 3107, {
      expectedRevision: resetRevision,
      idempotencyKey: 'itest-dir-reset-0001',
      reason: 'Интеграционное снятие ограничения направления'
    });
    assert.equal(reset.status, 200, reset.text);
    assert.equal(reset.json.rule, null);
    assert.equal(await db.collection('training_direction_rule').countDocuments({ directionId: 3107 }), 0);
    assert.equal(await db.collection('training_direction_rule').countDocuments({ directionId: 3137 }), 1);
    ratings.level = 3;
    assert.equal((await evaluate({ vivaTypeId: 605, directionId: 3107, clientId: 'client-1' })).json.code, 'UNRESTRICTED');
    assert.equal((await evaluate({ vivaTypeId: 605, directionId: 3137, clientId: 'client-1' })).json.code, 'OUT_OF_RANGE');

    // 8. A new direction defaults to unrestricted and never inherits a neighbour.
    viva.types = viva.types.map((type) => type.typeId === 605
      ? {
          ...type,
          directionCount: 4,
          directions: [...(type.directions || []), { directionId: 9999, name: 'Новое направление', deleted: false }]
        }
      : type);
    await refresh();
    const withNew = await overview();
    const newDirection = withNew.types.find((type: any) => type.typeId === 605)
      .directions.find((d: any) => d.directionId === 9999);
    assert.equal(newDirection.restricted, false);
    assert.equal((await evaluate({ vivaTypeId: 605, directionId: 9999, clientId: 'client-1' })).json.code, 'UNRESTRICTED');

    // 9. Legacy category rules stay visible and are not applied to any direction.
    const legacyNow = new Date().toISOString();
    await db.collection('training_level_rule').insertOne({
      typeId: 605,
      minLevel: 2,
      maxLevel: 4,
      revision: 1,
      schemaVersion: 1,
      updatedAt: legacyNow,
      updatedBy: { id: 'legacy-admin' },
      lastEventId: 'legacy-event'
    });
    await db.collection('training_level_rule_event').insertOne({
      id: 'legacy-event',
      schemaVersion: 1,
      typeId: 605,
      action: 'SET',
      before: null,
      after: { minLevel: 2, maxLevel: 4 },
      revisionBefore: 0,
      revisionAfter: 1,
      occurredAt: legacyNow,
      actor: { id: 'legacy-admin' },
      reason: 'Старое правило категории',
      idempotencyKey: 'legacy-event-key-0001'
    });
    const legacyOverview = await overview();
    const legacyType = legacyOverview.types.find((type: any) => type.typeId === 605);
    assert.equal(legacyType.legacyRule.minLevel, 2, 'the old category setting is preserved');
    assert.equal((await evaluate({ vivaTypeId: 605, directionId: 9999, clientId: 'client-1' })).json.code, 'UNRESTRICTED');

    // 10. Missing/unknown/deleted direction targets fail closed.
    const missingDirection = await evaluate({ vivaTypeId: 605, clientId: 'client-1' });
    assert.equal(missingDirection.status, 200);
    assert.equal(missingDirection.json.code, 'DIRECTION_REQUIRED');
    assert.equal(missingDirection.json.decision, 'DENY');
    assert.equal((await evaluate({ vivaTypeId: 605, directionId: 2617, clientId: 'client-1' })).status, 404);
    assert.equal((await evaluate({ vivaTypeId: 599, directionId: 599, clientId: 'client-1' })).status, 400);
    assert.equal((await evaluate({ vivaTypeId: 491, directionId: 2556, clientId: 'client-1' })).status, 409);

    // 11. Shadow keeps a rejected target non-blocking.
    process.env.TRAINING_LEVEL_GUARD_SHADOW = 'true';
    const shadowDeleted = await evaluate({ vivaTypeId: 491, directionId: 2556, clientId: 'client-1' });
    assert.equal(shadowDeleted.status, 200);
    assert.equal(shadowDeleted.json.code, 'SOURCE_UNAVAILABLE');
    assert.equal(shadowDeleted.json.enforced, false);
    assert.equal(shadowDeleted.json.retryable, false);
    process.env.TRAINING_LEVEL_GUARD_SHADOW = 'false';

    // 12. A failed catalogue refresh never deletes direction rules.
    const beforeFailure = await db.collection('training_direction_rule').countDocuments();
    viva.fail = true;
    const cached = await refresh();
    assert.equal(cached.status, 200);
    assert.equal(cached.json.catalog.source, 'CACHED');
    const cachedType = cached.json.types.find((type: any) => type.typeId === 605);
    assert.equal(cachedType.directions.find((d: any) => d.directionId === 3137).rule.minLevel, 5);
    assert.equal(await db.collection('training_direction_rule').countDocuments(), beforeFailure);
    const cachedDecision = await evaluate({ vivaTypeId: 605, directionId: 3137, clientId: 'client-1' });
    assert.equal(cachedDecision.status, 200);
    assert.equal(cachedDecision.json.code, 'SOURCE_UNAVAILABLE');
    assert.equal(cachedDecision.json.retryable, true);
    viva.fail = false;
    await refresh();

    // 13. An old snapshot without direction lists is readable but not admission authority.
    await db.collection('training_type_catalog').updateOne({ tenantId: 'iSkq6G' }, {
      $set: {
        types: [{
          typeId: 605, name: 'Падел групповая тренировка', format: 'GROUP',
          deleted: false, showToUser: true, directionCount: 3
        }]
      }
    });
    const oldSnapshot = await overview();
    assert.equal(oldSnapshot.catalog.directionsReady, false);
    const noDirections = await evaluate({ vivaTypeId: 605, directionId: 3137, clientId: 'client-1' });
    assert.equal(noDirections.status, 200);
    assert.equal(noDirections.json.code, 'SOURCE_UNAVAILABLE');
    assert.equal(noDirections.json.retryable, true);
    await refresh();

    // 14. Foreign-tenant rules are never visible or evaluated in this tenant.
    await db.collection('training_direction_rule').insertOne({
      tenantId: 'other-tenant',
      typeId: 605,
      directionId: 3137,
      minLevel: 1,
      maxLevel: 1,
      revision: 99,
      schemaVersion: 2,
      updatedAt: new Date().toISOString(),
      updatedBy: { id: 'other-admin' },
      lastEventId: 'other-event'
    });
    const tenantOverview = await overview();
    const tenantType = tenantOverview.types.find((type: any) => type.typeId === 605);
    assert.equal(tenantType.directions.find((d: any) => d.directionId === 3137).rule.minLevel, 5);
    ratings.level = 3;
    assert.equal((await evaluate({ vivaTypeId: 605, directionId: 3137, clientId: 'client-1' })).json.code, 'OUT_OF_RANGE');
    await db.collection('training_direction_rule').deleteMany({ tenantId: 'other-tenant' });

    // 15. Audit is immutable, direction-scoped and includes legacy history.
    const events = await request('/admin/training-restrictions/events?typeId=605&limit=100');
    assert.equal(events.status, 200);
    assert.ok(events.json.items.some((event: any) => event.scope === 'DIRECTION' && event.directionId === 3137));
    assert.ok(events.json.items.some((event: any) => event.scope === 'TYPE' && event.directionId === null));
    for (const event of events.json.items) {
      if (event.scope === 'DIRECTION') assert.equal(event.actor.id, ACTOR.id);
      else assert.equal(event.actor.id, 'legacy-admin');
      assert.ok(!('idempotencyKey' in event), 'the audit view never exposes idempotency keys');
    }

    // 16. Training changes never create game or tournament state.
    assert.equal(await db.collection('game_restrictions_settings').countDocuments(), 0);
    assert.equal(await db.collection('game_restrictions_event').countDocuments(), 0);

    // 17. Admin UI is served and names the direction-scoped routes.
    const ui = await request('/client-script/training-restrictions-admin.js');
    assert.equal(ui.status, 200);
    assert.match(ui.headers.get('content-type') || '', /application\/javascript/);
    assert.match(ui.headers.get('cache-control') || '', /no-store/);
    for (const marker of [
      '/admin/training-restrictions',
      '/admin/training-restrictions/events',
      '/admin/training-restrictions/catalog/refresh',
      '/directions/',
      'data-tr-toggle',
      'trainingRestrictionsAdminEnabled',
      'training-restrictions:read',
      'training-restrictions:write'
    ]) assert.ok(ui.text.includes(marker), marker);

    const routeSource = await import('node:fs/promises').then((fs) =>
      fs.readFile('src/training-restrictions/training-restrictions.controller.ts', 'utf8'));
    for (const method of ['@Get()', "@Get('events')", "@Post('catalog/refresh')", "@Put(':typeId/directions/:directionId')", "@Delete(':typeId/directions/:directionId')"]) {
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
