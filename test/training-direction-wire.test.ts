import 'reflect-metadata';
import * as assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { AddressInfo } from 'node:net';
import { Module, ValidationPipe } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { PlayerRatingsService } from '../src/player-ratings/player-ratings.service';
import { TrainingEligibilityController } from '../src/training-restrictions/training-eligibility.controller';
import { TrainingRestrictionsRepository } from '../src/training-restrictions/training-restrictions.repository';
import { TrainingRestrictionsService } from '../src/training-restrictions/training-restrictions.service';
import { TrainingTypeCatalogService } from '../src/training-restrictions/training-type-catalog.service';
import {
  TrainingDirectionKey,
  TrainingDirectionRuleDocument,
  TrainingEligibilityResult,
  TrainingTypeCatalogSnapshotDocument
} from '../src/training-restrictions/training-restrictions.types';

const tenantId = 'wire-fixture';
const typeId = 605;
const token = 'training-wire-test-token-loopback-only';
const directions = [3107, 3137, 3686];
const now = new Date().toISOString();
const snapshot: TrainingTypeCatalogSnapshotDocument = {
  tenantId, observedAt: now, fetchedAt: now, source: 'VIVA',
  providerRequest: { method: 'GET', path: '/api/v1/exercises/types', query: '' },
  types: [{
    typeId, name: 'Group training', format: 'GROUP', deleted: false, showToUser: true,
    directionCount: directions.length,
    directions: directions.map(directionId => ({ directionId, name: 'Direction ' + directionId, deleted: false }))
  }]
};

let ruleReads = 0;
const rules = new Map<number, TrainingDirectionRuleDocument>(
  [[3107, 2, 4], [3137, 5, 7]].map(([directionId, minLevel, maxLevel]) => [
    directionId,
    { tenantId, typeId, directionId, minLevel, maxLevel, schemaVersion: 2, revision: 1,
      updatedAt: now, updatedBy: { id: 'wire-fixture' }, lastEventId: 'wire-fixture' }
  ])
);

@Module({
  controllers: [TrainingEligibilityController],
  providers: [
    TrainingRestrictionsService,
    TrainingTypeCatalogService,
    {
      provide: TrainingRestrictionsRepository,
      useValue: {
        connect: async () => {},
        latestCatalog: async (id: string) => id === tenantId ? snapshot : null,
        directionRule: async (key: TrainingDirectionKey) => {
          ruleReads += 1;
          assert.equal(key.tenantId, tenantId);
          assert.equal(key.typeId, typeId);
          return rules.get(key.directionId) ?? null;
        }
      }
    },
    {
      provide: PlayerRatingsService,
      useValue: {
        resolveCanonicalLevelByIdentity: async ({ clientId }: { clientId?: string }) => {
          assert.equal(clientId, 'wire-actor');
          return { ratingNumeric: 3 };
        }
      }
    }
  ]
})
class WireTestModule {}

function post(url: string, body: Record<string, unknown>, headers: Record<string, string>): Promise<Response> {
  return fetch(url, { method: 'POST', headers, body: JSON.stringify(body), redirect: 'manual' });
}

async function main(): Promise<void> {
  const lkPath = process.argv[2];
  assert.ok(lkPath, 'pass the exact LK scripts/nodered_level_group_nodes/eligibility.js');
  const lkSource = readFileSync(lkPath, 'utf8');
  process.env.VIVA_TENANT_ID = tenantId;
  process.env.TRAINING_ELIGIBILITY_INTEGRATION_TOKEN = token;
  process.env.TRAINING_LEVEL_GUARD_ENABLED = 'true';
  process.env.TRAINING_LEVEL_GUARD_SHADOW = 'false';
  process.env.TRAINING_RESTRICTIONS_ADMIN_ENABLED = 'false';
  process.env.TRAINING_TYPE_CATALOG_MAX_STALENESS_MS = '86400000';
  const app = await NestFactory.create(WireTestModule, { logger: false, abortOnError: false });
  try {
    app.setGlobalPrefix('api');
    // Match the global pipe in the production CUP bootstrap.
    app.useGlobalPipes(new ValidationPipe({ transform: true, whitelist: true, forbidNonWhitelisted: true }));
    await app.listen(0, '127.0.0.1');
    const origin = 'http://127.0.0.1:' + (app.getHttpServer().address() as AddressInfo).port;
    const url = origin + '/api/internal/training-eligibility/evaluate';
    const lkEnv = new Map([
      ['LK_TRAINING_LEVEL_MODE', 'enforce'],
      ['LK_TRAINING_LEVEL_CUP_ORIGIN', origin],
      ['LK_TRAINING_LEVEL_CUP_TOKEN', token],
      ['LK_TRAINING_LEVEL_VIVA_TENANT', tenantId],
      ['LK_TRAINING_LEVEL_GROUP_TYPE_IDS', String(typeId)]
    ]);
    const createConsumer = new Function(
      'env', 'node', 'msg', lkSource + '\nreturn { levelGroupBegin, levelGroupReadResult };'
    );
    const headers = { 'Content-Type': 'application/json', 'x-cup-training-eligibility-token': token };
    const legacyBody = { vivaTypeId: typeId, directionId: 3107, clientId: 'wire-actor', requestId: 'wire-3107' };
    const body = { ...legacyBody, targetScope: 'DIRECTION' };
    const scenarios = [
      { directionId: 3107, cupCode: 'ELIGIBLE', status: 200, outcomeCode: undefined },
      { directionId: 3137, cupCode: 'OUT_OF_RANGE', status: 409, outcomeCode: 'LEVEL_NOT_ALLOWED' },
      { directionId: 3686, cupCode: 'UNRESTRICTED', status: 200, outcomeCode: undefined }
    ] as const;
    for (const { directionId, cupCode, status, outcomeCode } of scenarios) {
      const requestId = 'wire-' + directionId;
      const msg = { payload: {}, statusCode: 0, method: 'POST', url, followRedirects: false, maxRedirects: 0 };
      const consumer = createConsumer({ get: (name: string) => lkEnv.get(name) }, { warn() {} }, msg);
      const ctx = { tenantKey: tenantId, actorClientId: 'wire-actor', actorPhone: 'fixture-phone', exerciseId: 'fixture-exercise' };
      const response: Response = await consumer.levelGroupBegin(ctx, { typeId, directionId }, requestId, 'fixture', post);
      assert.equal(response.status, 200);
      assert.equal(response.headers.get('Cache-Control'), 'no-store');
      const result = await response.json() as TrainingEligibilityResult;
      assert.deepEqual(
        [result.schemaVersion, result.targetScope, result.tenantId, result.typeId, result.directionId, result.requestId, result.code],
        [2, 'DIRECTION', tenantId, typeId, directionId, requestId, cupCode]
      );
      Object.assign(msg, { payload: result, statusCode: response.status, responseUrl: response.url });
      const outcome = consumer.levelGroupReadResult(ctx);
      assert.equal(outcome.status, status);
      assert.equal(outcome.code, outcomeCode);
      if (directionId === 3107) {
        const legacy = await post(url, legacyBody, headers);
        assert.equal(legacy.status, 200);
        const legacyResult = await legacy.json() as TrainingEligibilityResult;
        assert.equal(legacyResult.schemaVersion, 1);
        assert.equal('targetScope' in legacyResult, false);
        assert.equal(legacyResult.code, 'ELIGIBLE');
        msg.payload = legacyResult;
        assert.equal(consumer.levelGroupReadResult(ctx).status, 503);
        // The exact LK consumer fences the bound identity fields it reads; it does
        // not consume the producer's targetScope echo, so do not assert that here.
        for (const patch of [{ requestId: 'other' }, { tenantId: 'other' }, { typeId: 839 },
          { directionId: 3137 }]) {
          msg.payload = { ...result, ...patch };
          assert.equal(consumer.levelGroupReadResult(ctx).status, 503);
        }
      }
      console.log('CUP v2/DIRECTION ' + cupCode + ' -> LK ' + status);
    }
    const beforeInvalid = ruleReads;
    for (const invalid of [{ targetScope: 'TYPE' }, { targetScope: null }, { directionId: undefined },
      { directionId: null }, { directionId: 0 }, { directionId: 1.5 }, { directionId: '3107' },
      { schemaVersion: 2 }, { tenantId }]) {
      const response = await post(url, { ...body, ...invalid }, headers);
      assert.equal(response.status, 400, JSON.stringify(invalid));
    }
    assert.equal((await post(url, { ...body, directionId: 9999 }, headers)).status, 404);
    assert.equal((await post(url, body, { ...headers, 'x-cup-training-eligibility-token': 'invalid' })).status, 401);
    assert.equal(ruleReads, beforeInvalid);
    console.log('PASS: strict DTO/token, exact target, v1 compatibility, and LK version/scope/echo fencing');
  } finally {
    await app.close();
  }
}

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
