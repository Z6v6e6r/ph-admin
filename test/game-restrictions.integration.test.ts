import 'reflect-metadata';
import * as assert from 'node:assert/strict';
import { Module, ValidationPipe } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { INestApplication } from '@nestjs/common';
import { MongoClient } from 'mongodb';
import { GameRestrictionsController } from '../src/game-restrictions/game-restrictions.controller';
import { GameRestrictionsInternalController } from '../src/game-restrictions/game-restrictions-internal.controller';
import { GameRestrictionsRepository } from '../src/game-restrictions/game-restrictions.repository';
import { GameRestrictionsService } from '../src/game-restrictions/game-restrictions.service';

const TEST_URI_KEY = 'GAME_RESTRICTIONS_TEST_MONGODB_URI';
const TEST_DB_KEY = 'GAME_RESTRICTIONS_TEST_MONGODB_DB';
// MongoDB caps database names at 63 characters; keep the disposable prefix short enough
// for a five-digit pid plus a 32-character random suffix.
const DB_PATTERN = /^phab_game_ci_[1-9][0-9]*_[a-f0-9]{32}$/;
const INTEGRATION_TOKEN = 'game-restrictions-integration-token-0123456789';
const ACTOR = {
  id: 'it-game-admin-1',
  login: 'it-game-chief',
  title: 'Test Game Chief',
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

@Module({
  controllers: [GameRestrictionsController, GameRestrictionsInternalController],
  providers: [GameRestrictionsRepository, GameRestrictionsService]
})
class GameRestrictionsIntegrationModule {}

type HttpResult = { status: number; json: any; text: string; headers: Headers };

async function main(): Promise<void> {
  const uri = requireTestUri();
  const dbName = requireDbName();
  const admin = new MongoClient(uri, { serverSelectionTimeoutMS: 5000 });
  await admin.connect();
  await admin.db(dbName).dropDatabase();

  process.env.NODE_ENV = 'test';
  process.env.GAME_RESTRICTIONS_MONGODB_URI = uri;
  process.env.GAME_RESTRICTIONS_MONGODB_DB = dbName;
  process.env.GAME_LEVEL_GUARD_MODE = 'off';
  process.env.GAME_RESTRICTIONS_ADMIN_ENABLED = 'true';
  process.env.GAME_RESTRICTIONS_INTEGRATION_TOKEN = INTEGRATION_TOKEN;
  process.env.VIVA_TENANT_ID = 'iSkq6G';

  let app: INestApplication | null = null;
  try {
    app = await NestFactory.create(GameRestrictionsIntegrationModule, { logger: false });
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
    const collections = () => admin.db(dbName);

    // 1. Empty setting starts from the environment mode.
    const initial = await request('/admin/game-restrictions');
    assert.equal(initial.status, 200);
    assert.equal(initial.json.revision, 0);
    assert.equal(initial.json.mode, 'OFF');
    assert.equal(initial.json.modeSource, 'ENVIRONMENT');
    assert.equal(initial.json.tenantId, 'iSkq6G');
    assert.equal(initial.json.corridor, null);
    assert.equal(initial.json.flags.adminEnabled, true);

    // 2. Save through the admin API and read the real Mongo document.
    const saved = await request('/admin/game-restrictions', jsonInit('PUT', {
      mode: 'SHADOW',
      corridor: { lowerOffset: 0.5, upperOffset: 0.5 },
      expectedRevision: 0,
      idempotencyKey: 'itest-game-restrictions-0001',
      reason: 'Интеграционная проверка коридора и режима'
    }));
    assert.equal(saved.status, 200, saved.text);
    assert.equal(saved.json.changed, true);
    assert.equal(saved.json.revision, 1);
    assert.equal(saved.json.settings.mode, 'SHADOW');
    assert.equal(saved.json.settings.modeSource, 'SETTINGS');
    assert.deepEqual(saved.json.settings.corridor, { lowerOffset: 0.5, upperOffset: 0.5 });

    const settingsDoc: any = await collections().collection('game_restrictions_settings').findOne({ _id: 'settings' } as any);
    assert.ok(settingsDoc);
    assert.equal(settingsDoc.mode, 'SHADOW');
    assert.equal(settingsDoc.revision, 1);
    assert.equal(settingsDoc.updatedBy.id, ACTOR.id);
    assert.equal(await collections().collection('game_restrictions_event').countDocuments(), 1);
    const eventDoc: any = await collections().collection('game_restrictions_event').findOne({});
    assert.equal(eventDoc.action, 'UPDATE');
    assert.equal(eventDoc.actor.id, ACTOR.id);
    assert.equal(eventDoc.before, null);
    assert.equal(eventDoc.after.mode, 'SHADOW');
    const eventIndexes = await collections().collection('game_restrictions_event').indexes();
    assert.ok(eventIndexes.some((index: any) => index.name === 'game_restrictions_event_idem_uq' && index.unique === true));
    assert.ok(eventIndexes.some((index: any) => index.name === 'game_restrictions_event_time_id'));

    // 3. Overview and journal readback.
    const overview = await request('/admin/game-restrictions');
    assert.equal(overview.status, 200);
    assert.equal(overview.json.mode, 'SHADOW');
    assert.equal(overview.json.modeSource, 'SETTINGS');
    assert.equal(overview.json.revision, 1);
    const events = await request('/admin/game-restrictions/events?limit=20');
    assert.equal(events.status, 200);
    assert.equal(events.json.items.length, 1);
    assert.equal(events.json.items[0].reason, 'Интеграционная проверка коридора и режима');

    // 4. Cabinet read API returns the corridor and the server-side preview.
    const rules = await request('/internal/game-restrictions/rules?organizerLevel=4', {
      headers: { 'x-cup-game-restrictions-token': INTEGRATION_TOKEN }
    });
    assert.equal(rules.status, 200, rules.text);
    assert.equal(rules.json.mode, 'SHADOW');
    assert.equal(rules.json.enforced, false);
    assert.equal(rules.json.shadow, true);
    // LEVEL-D04: the configured corridor participates in the decision even in SHADOW;
    // it vetoes only under ENFORCE.
    assert.equal(rules.json.corridorApplied, true);
    assert.equal(rules.json.corridorEnforced, false);
    assert.equal(rules.json.networkScope, 'ALL_STATIONS');
    assert.deepEqual(rules.json.corridor, { lowerOffset: 0.5, upperOffset: 0.5 });
    assert.deepEqual(rules.json.effectiveRange, {
      organizerLevel: 4,
      minLevel: 3.5,
      maxLevel: 4.5,
      minGrade: 'C+',
      maxGrade: 'B',
      clampedLower: false,
      clampedUpper: false
    });
    const noLevel = await request('/internal/game-restrictions/rules', {
      headers: { 'x-cup-game-restrictions-token': INTEGRATION_TOKEN }
    });
    assert.equal(noLevel.status, 200);
    assert.equal(noLevel.json.effectiveRange, null);
    const unauthorized = await request('/internal/game-restrictions/rules', {
      headers: { 'x-cup-game-restrictions-token': 'wrong-token' }
    });
    assert.equal(unauthorized.status, 401);

    // 5. Revision conflict, idempotent replay and unchanged settings.
    const conflict = await request('/admin/game-restrictions', jsonInit('PUT', {
      mode: 'ENFORCE',
      corridor: { lowerOffset: 0.5, upperOffset: 0.5 },
      expectedRevision: 0,
      idempotencyKey: 'itest-game-restrictions-0002',
      reason: 'Конфликт ревизии должен быть отклонён'
    }));
    assert.equal(conflict.status, 409);
    assert.equal(conflict.json.code, 'GAME_RESTRICTIONS_REVISION_CONFLICT');
    const replay = await request('/admin/game-restrictions', jsonInit('PUT', {
      mode: 'SHADOW',
      corridor: { lowerOffset: 0.5, upperOffset: 0.5 },
      expectedRevision: 0,
      idempotencyKey: 'itest-game-restrictions-0001',
      reason: 'Интеграционная проверка коридора и режима'
    }));
    assert.equal(replay.status, 200);
    assert.equal(replay.json.replayed, true);
    assert.equal(replay.json.changed, false);
    assert.equal(await collections().collection('game_restrictions_event').countDocuments(), 1);
    const unchanged = await request('/admin/game-restrictions', jsonInit('PUT', {
      mode: 'SHADOW',
      corridor: { lowerOffset: 0.5, upperOffset: 0.5 },
      expectedRevision: 1,
      idempotencyKey: 'itest-game-restrictions-0003',
      reason: 'Повтор без изменения должен быть идемпотентным'
    }));
    assert.equal(unchanged.status, 200);
    assert.equal(unchanged.json.changed, false);
    assert.equal(await collections().collection('game_restrictions_event').countDocuments(), 1);

    // 6. Validation and mode transition.
    const invalid = await request('/admin/game-restrictions', jsonInit('PUT', {
      mode: 'ON',
      corridor: { lowerOffset: 0.5, upperOffset: 0.5 },
      expectedRevision: 1,
      idempotencyKey: 'itest-game-restrictions-0004',
      reason: 'Невалидный режим должен быть отклонён'
    }));
    assert.equal(invalid.status, 400);
    // LEVEL-D04: ENFORCE without the network corridor is a silent bypass and is rejected.
    const enforceWithoutCorridor = await request('/admin/game-restrictions', jsonInit('PUT', {
      mode: 'ENFORCE',
      corridor: null,
      expectedRevision: 1,
      idempotencyKey: 'itest-game-restrictions-0006',
      reason: 'ENFORCE без сетевого коридора должен быть отклонён'
    }));
    assert.equal(enforceWithoutCorridor.status, 400);
    assert.equal(enforceWithoutCorridor.json.code, 'GAME_CORRIDOR_REQUIRED_FOR_ENFORCE');
    assert.equal(await collections().collection('game_restrictions_event').countDocuments(), 1);
    const off = await request('/admin/game-restrictions', jsonInit('PUT', {
      mode: 'OFF',
      corridor: null,
      expectedRevision: 1,
      idempotencyKey: 'itest-game-restrictions-0005',
      reason: 'Отключение ограничений сохраняет журнал и настройку'
    }));
    assert.equal(off.status, 200);
    assert.equal(off.json.settings.mode, 'OFF');
    assert.equal(off.json.settings.corridor, null);
    assert.equal(off.json.revision, 2);
    assert.equal(await collections().collection('game_restrictions_event').countDocuments(), 2);

    console.log(JSON.stringify({
      result: 'PASS',
      db: dbName,
      checks: 6,
      settingsRevision: off.json.revision,
      events: 2
    }));
  } finally {
    // The Nest repository owns its Mongo client. Close it explicitly so the disposable
    // integration process exits instead of holding the CI step open.
    const repository = app?.get(GameRestrictionsRepository, { strict: false });
    await app?.close().catch(() => undefined);
    await repository?.close().catch(() => undefined);
    await admin.db(dbName).dropDatabase().catch(() => undefined);
    await admin.close().catch(() => undefined);
  }
}

void main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
