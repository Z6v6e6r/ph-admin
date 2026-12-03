import 'reflect-metadata';
import assert = require('node:assert/strict');
import { beforeEach, test } from 'node:test';
import { ConflictException, Module, ValidationPipe } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { GameRestrictionsService } from '../src/game-restrictions/game-restrictions.service';
import { GameRestrictionsRepository } from '../src/game-restrictions/game-restrictions.repository';
import { GAME_RESTRICTIONS_SETTINGS_ID } from '../src/game-restrictions/game-restrictions.types';
import { GameEligibilityController } from '../src/training-restrictions/game-eligibility.controller';
import { PlayerRatingsService } from '../src/player-ratings/player-ratings.service';

const token = 'synthetic-d04-token-for-unit-test';
const tenant = 'fixture-tenant';
const organizer = 'organizer-client';
const participant = 'participant-client';
const capturedAt = '2026-01-01T10:00:00.000Z';

type StoredSettings = {
  _id: typeof GAME_RESTRICTIONS_SETTINGS_ID;
  schemaVersion: number;
  mode: 'OFF' | 'SHADOW' | 'ENFORCE';
  corridor: { lowerOffset: number; upperOffset: number } | null;
  revision: number;
  updatedAt: string;
  updatedBy: { id: string };
  lastEventId: string;
};

function storedSettings(
  mode: StoredSettings['mode'],
  corridor: StoredSettings['corridor'],
  revision: number
): StoredSettings {
  return {
    _id: GAME_RESTRICTIONS_SETTINGS_ID,
    schemaVersion: 1,
    mode,
    corridor,
    revision,
    updatedAt: '2026-12-02T10:00:00.000Z',
    updatedBy: { id: 'admin-1' },
    lastEventId: 'event-' + revision
  };
}

const corridor = { lowerOffset: 0.5, upperOffset: 0.5 };
const state = {
  settings: storedSettings('ENFORCE', corridor, 7) as StoredSettings | null,
  failReads: false,
  organizerLevel: 4 as number | 'missing' | 'error' | 'conflict',
  participantLevel: 4.2 as number | 'missing' | 'error' | 'conflict'
};
const ratingCalls: string[] = [];

function reset(): void {
  state.settings = storedSettings('ENFORCE', corridor, 7);
  state.failReads = false;
  state.organizerLevel = 4;
  state.participantLevel = 4.2;
  ratingCalls.length = 0;
}

const repository = {
  async connect() {},
  async getSettings() {
    if (state.failReads) throw new Error('synthetic settings store unavailable');
    return state.settings;
  }
} as unknown as GameRestrictionsRepository;

const ratings = {
  async resolveCanonicalLevelByIdentity(input: { clientId?: string; phone: string }) {
    const clientId = String(input.clientId ?? '');
    ratingCalls.push(clientId);
    const value = clientId === organizer ? state.organizerLevel : state.participantLevel;
    if (value === 'missing') return null;
    if (value === 'error') throw new Error('synthetic rating source unavailable');
    if (value === 'conflict') throw new ConflictException();
    return { ratingNumeric: value };
  }
} as unknown as PlayerRatingsService;

let evaluate: (body: unknown) => Promise<{ status: number; data: any }>;
let close: () => Promise<void>;

function d04(extra: Record<string, unknown> = {}) {
  return {
    requestId: 'request-1',
    activityId: 'game-1',
    action: 'JOIN_GAME',
    tenantId: tenant,
    clientId: participant,
    phone: '79999999999',
    minLevel: null,
    maxLevel: null,
    policyContract: 'level-game-corridor-v1',
    gameContext: {
      revision: '2',
      organizerClientId: organizer,
      anchor: { ratingNumeric: 4, scale: 'padel-rating-grade-v1', capturedAt },
      individualRuleState: 'RESOLVED'
    },
    ...extra
  } as any;
}

function legacy(extra: Record<string, unknown> = {}) {
  return {
    requestId: 'request-legacy',
    activityId: 'game-1',
    action: 'JOIN_GAME',
    tenantId: tenant,
    clientId: participant,
    phone: '79999999999',
    organizerClientId: organizer,
    minLevel: null,
    maxLevel: null,
    ...extra
  } as any;
}

function withContext(context: Record<string, unknown>) {
  const body = d04();
  body.gameContext = { ...body.gameContext, ...context };
  return body;
}

beforeEach(reset);

test('boots the real controller, DTO and validation pipe on loopback', async () => {
  const old = {
    token: process.env.GAME_ELIGIBILITY_INTEGRATION_TOKEN,
    tenant: process.env.VIVA_TENANT_ID,
    mode: process.env.GAME_LEVEL_GUARD_MODE
  };
  process.env.GAME_ELIGIBILITY_INTEGRATION_TOKEN = token;
  process.env.VIVA_TENANT_ID = tenant;
  process.env.GAME_LEVEL_GUARD_MODE = 'off';
  const service = new GameRestrictionsService(repository);
  class TestModule {}
  Module({
    controllers: [GameEligibilityController],
    providers: [
      { provide: PlayerRatingsService, useValue: ratings },
      { provide: GameRestrictionsService, useValue: service }
    ]
  })(TestModule);
  const app = await NestFactory.create(TestModule, { logger: false, abortOnError: false });
  app.setGlobalPrefix('api');
  app.useGlobalPipes(new ValidationPipe({ transform: true, whitelist: true, forbidNonWhitelisted: true }));
  await app.listen(0, '127.0.0.1');
  const origin = await app.getUrl();
  evaluate = async (body: unknown) => {
    const response = await fetch(origin + '/api/internal/game-eligibility/evaluate', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-cup-game-eligibility-token': token },
      body: JSON.stringify(body)
    });
    return { status: response.status, data: await response.json() };
  };
  close = async () => {
    await app.close();
    for (const [key, value] of Object.entries(old)) {
      if (key === 'token') {
        if (value === undefined) delete process.env.GAME_ELIGIBILITY_INTEGRATION_TOKEN;
        else process.env.GAME_ELIGIBILITY_INTEGRATION_TOKEN = value;
      }
      if (key === 'tenant') {
        if (value === undefined) delete process.env.VIVA_TENANT_ID;
        else process.env.VIVA_TENANT_ID = value;
      }
      if (key === 'mode') {
        if (value === undefined) delete process.env.GAME_LEVEL_GUARD_MODE;
        else process.env.GAME_LEVEL_GUARD_MODE = value;
      }
    }
  };
});

test.after(async () => {
  await close?.();
});

void test('D04 echoes the participant binding and uses the immutable snapshot on JOIN', async () => {
  const first = await evaluate(d04());
  assert.equal(first.status, 200);
  assert.equal(first.data.policyContract, 'level-game-corridor-v1');
  assert.equal(first.data.clientId, participant);
  assert.equal(first.data.gameContextRevision, '2');
  assert.equal(first.data.policyRevision, 7);
  assert.equal(first.data.revision, 7);
  assert.equal(first.data.mode, 'ENFORCE');
  assert.equal(first.data.policySource, 'SETTINGS');
  assert.equal(first.data.corridorApplied, true);
  assert.equal(first.data.individualRuleState, 'RESOLVED');
  assert.equal(first.data.individualRange, null);
  assert.deepEqual(first.data.anchor, {
    organizerClientId: organizer,
    ratingNumeric: 4,
    scale: 'padel-rating-grade-v1',
    capturedAt,
    source: 'CUP_CANONICAL'
  });
  assert.deepEqual(first.data.networkRange, {
    organizerLevel: 4,
    minLevel: 3.5,
    maxLevel: 4.5,
    clampedLower: false,
    clampedUpper: false
  });
  assert.deepEqual(first.data.rule, { minLevel: 3.5, maxLevel: 4.5 });
  assert.deepEqual(first.data.effectiveRange, { minLevel: 3.5, maxLevel: 4.5 });
  assert.equal(first.data.decision, 'ALLOW');
  assert.equal(first.data.code, 'ELIGIBLE');
  assert.equal(first.data.player.level, 4.2);
  assert.deepEqual(ratingCalls, [participant], 'the organizer is never re-read on JOIN');

  // The organizer was promoted to 5 after CREATE. The D04 JOIN must not re-anchor.
  state.organizerLevel = 5;
  const second = await evaluate(d04());
  assert.equal(second.status, 200);
  assert.equal(second.data.decision, 'ALLOW');
  assert.equal(second.data.code, 'ELIGIBLE');
  assert.deepEqual(second.data.networkRange, first.data.networkRange);
  assert.deepEqual(second.data.anchor, first.data.anchor);
  assert.deepEqual(ratingCalls, [participant, participant]);
});

test('CREATE without a stored anchor captures the first trusted snapshot under ENFORCE', async () => {
  state.organizerLevel = 5;
  state.participantLevel = 5;
  const created = await evaluate(d04({
    action: 'CREATE_GAME',
    gameContext: {
      revision: '3',
      organizerClientId: organizer,
      anchor: null,
      individualRuleState: 'RESOLVED'
    }
  }));
  assert.equal(created.status, 200);
  assert.equal(created.data.decision, 'ALLOW');
  assert.equal(created.data.code, 'ELIGIBLE');
  assert.equal(created.data.anchor.source, 'CUP_CANONICAL');
  assert.equal(created.data.anchor.organizerClientId, organizer);
  assert.equal(created.data.anchor.ratingNumeric, 5);
  assert.equal(created.data.anchor.scale, 'padel-rating-grade-v1');
  assert.ok(Date.parse(created.data.anchor.capturedAt) >= Date.parse(created.data.evaluatedAt) - 5000);
  assert.deepEqual(created.data.networkRange, {
    organizerLevel: 5,
    minLevel: 4.5,
    maxLevel: 5.5,
    clampedLower: false,
    clampedUpper: false
  });
  assert.deepEqual(ratingCalls, [organizer, participant]);
});

test('a historical JOIN with a null anchor fails closed instead of reading the organizer now', async () => {
  state.organizerLevel = 4;
  const result = await evaluate(withContext({ anchor: null }));
  assert.equal(result.status, 200);
  assert.equal(result.data.decision, 'DENY');
  assert.equal(result.data.code, 'SOURCE_UNAVAILABLE');
  assert.equal(result.data.retryable, true);
  assert.equal(result.data.reason, 'GAME_ANCHOR_UNRESOLVED');
  assert.equal(result.data.anchor, null);
  assert.deepEqual(ratingCalls, [], 'no live organizer lookup is allowed for a historical JOIN');
});

test('CREATE under SHADOW without an anchor observes a would-error without reading the organizer', async () => {
  state.settings = storedSettings('SHADOW', corridor, 8);
  const result = await evaluate(d04({
    action: 'CREATE_GAME',
    gameContext: {
      revision: '4',
      organizerClientId: organizer,
      anchor: null,
      individualRuleState: 'RESOLVED'
    }
  }));
  assert.equal(result.status, 200);
  assert.equal(result.data.decision, 'DENY');
  assert.equal(result.data.code, 'SOURCE_UNAVAILABLE');
  assert.equal(result.data.shadow, true);
  assert.equal(result.data.enforced, false);
  assert.equal(result.data.reason, 'GAME_ANCHOR_UNRESOLVED');
  assert.deepEqual(ratingCalls, []);
});

void test('UNRESOLVED individual rule is never treated as unrestricted', async () => {
  const enforce = await evaluate(withContext({ individualRuleState: 'UNRESOLVED' }));
  assert.equal(enforce.status, 200);
  assert.equal(enforce.data.decision, 'DENY');
  assert.equal(enforce.data.code, 'SOURCE_UNAVAILABLE');
  assert.equal(enforce.data.retryable, true);
  assert.equal(enforce.data.reason, 'GAME_CONTEXT_UNRESOLVED');
  assert.equal(enforce.data.individualRuleState, 'UNRESOLVED');
  assert.equal(enforce.data.individualRange, null);
  assert.deepEqual(ratingCalls, [], 'an unresolved rule is refused before any participant read');

  state.settings = storedSettings('OFF', corridor, 9);
  const off = await evaluate(withContext({ individualRuleState: 'UNRESOLVED', anchor: null }));
  assert.equal(off.status, 200);
  assert.equal(off.data.decision, 'ALLOW');
  assert.equal(off.data.code, 'GUARD_DISABLED');
  assert.equal(off.data.corridorApplied, false);
  assert.equal(off.data.rule, null);
  assert.equal(off.data.networkRange, null);
  assert.equal(off.data.individualRuleState, 'UNRESOLVED');
  assert.deepEqual(ratingCalls, []);

  state.settings = storedSettings('SHADOW', corridor, 10);
  const shadow = await evaluate(withContext({ individualRuleState: 'UNRESOLVED' }));
  assert.equal(shadow.status, 200);
  assert.equal(shadow.data.decision, 'DENY');
  assert.equal(shadow.data.code, 'SOURCE_UNAVAILABLE');
  assert.equal(shadow.data.shadow, true);
  assert.deepEqual(ratingCalls, []);
});

void test('ENFORCE, SHADOW, OFF, missing level and empty intersection keep the agreed semantics', async () => {
  const eligible = await evaluate(d04());
  assert.equal(eligible.data.code, 'ELIGIBLE');

  state.settings = storedSettings('SHADOW', corridor, 11);
  state.participantLevel = 6;
  const shadow = await evaluate(d04());
  assert.equal(shadow.status, 200);
  assert.equal(shadow.data.decision, 'DENY');
  assert.equal(shadow.data.code, 'OUT_OF_RANGE');
  assert.equal(shadow.data.retryable, false);
  assert.equal(shadow.data.shadow, true);
  assert.equal(shadow.data.enforced, false);
  assert.equal(shadow.data.corridorApplied, true);

  state.settings = storedSettings('ENFORCE', corridor, 12);
  state.participantLevel = 'missing';
  const missing = await evaluate(d04());
  assert.equal(missing.status, 200);
  assert.equal(missing.data.decision, 'DENY');
  assert.equal(missing.data.code, 'LEVEL_UNKNOWN');
  assert.equal(missing.data.retryable, false);

  state.participantLevel = 3;
  const disjoint = await evaluate(d04({ minLevel: 6, maxLevel: 7 }));
  assert.equal(disjoint.status, 200);
  assert.equal(disjoint.data.decision, 'DENY');
  assert.equal(disjoint.data.code, 'OUT_OF_RANGE');
  assert.equal(disjoint.data.reason, 'EMPTY_INTERSECTION');
  assert.deepEqual(disjoint.data.individualRange, { minLevel: 6, maxLevel: 7 });
  assert.deepEqual(disjoint.data.rule, { minLevel: 6, maxLevel: 4.5 });
});

void test('OFF performs no LEVEL reads and still returns the D04 binding', async () => {
  state.settings = storedSettings('OFF', corridor, 13);
  state.organizerLevel = 'missing';
  state.participantLevel = 'missing';
  const result = await evaluate(d04());
  assert.equal(result.status, 200);
  assert.equal(result.data.decision, 'ALLOW');
  assert.equal(result.data.code, 'GUARD_DISABLED');
  assert.equal(result.data.mode, 'OFF');
  assert.equal(result.data.policyRevision, 13);
  assert.equal(result.data.corridorApplied, false);
  assert.equal(result.data.rule, null);
  assert.equal(result.data.networkRange, null);
  assert.equal(result.data.anchor.ratingNumeric, 4);
  assert.deepEqual(ratingCalls, []);
});

void test('a missing persisted setting or a storage outage is HTTP 503, never a stale OFF', async () => {
  state.settings = storedSettings('OFF', corridor, 14);
  const primed = await evaluate(d04());
  assert.equal(primed.status, 200);
  assert.equal(primed.data.code, 'GUARD_DISABLED');

  state.settings = storedSettings('ENFORCE', corridor, 15);
  state.failReads = true;
  const outage = await evaluate(d04());
  assert.equal(outage.status, 503);
  assert.notEqual(outage.data.code, 'GUARD_DISABLED');
  assert.equal(outage.data.code, 'GAME_RESTRICTIONS_MODE_UNAVAILABLE');

  state.failReads = false;
  state.settings = null;
  const missing = await evaluate(d04());
  assert.equal(missing.status, 503);
  assert.equal(missing.data.code, 'GAME_RESTRICTIONS_SETTINGS_UNAVAILABLE');
});

void test('legacy callers keep the old envelope and also fail closed on a settings outage', async () => {
  const first = await evaluate(legacy());
  assert.equal(first.status, 200);
  assert.equal(first.data.code, 'ELIGIBLE');
  assert.equal(first.data.networkRange.organizerLevel, 4);
  assert.equal(first.data.policyContract, undefined);
  assert.equal(first.data.clientId, undefined);
  assert.equal(first.data.policySource, undefined);
  assert.equal(first.data.gameContextRevision, undefined);

  // The legacy branch keeps its documented live lookup; that is precisely why it is not
  // a D04 binding and never carries the marker.
  state.organizerLevel = 5;
  const later = await evaluate(legacy());
  assert.equal(later.status, 200);
  assert.equal(later.data.networkRange.organizerLevel, 5);
  assert.equal(later.data.revision, first.data.revision);

  state.settings = storedSettings('OFF', corridor, 16);
  assert.equal((await evaluate(legacy())).data.code, 'GUARD_DISABLED');
  state.settings = storedSettings('ENFORCE', corridor, 17);
  state.failReads = true;
  const outage = await evaluate(legacy());
  assert.equal(outage.status, 503);
  assert.equal(outage.data.code, 'GAME_RESTRICTIONS_MODE_UNAVAILABLE');
});

function savedRange(extra: Record<string, unknown> = {}) {
  return d04({
    policyContract: 'level-game-corridor-v2',
    minLevel: 1.5,
    maxLevel: 2.5,
    gameContext: { revision: '2', individualRuleState: 'RESOLVED' },
    ...extra
  });
}

void test('saved range D04 applies asymmetric offsets, clamps to the scale and includes both boundaries', async () => {
  state.settings = storedSettings('ENFORCE', { lowerOffset: 0.6, upperOffset: 0.25 }, 8);
  for (const [level, code] of [[1, 'ELIGIBLE'], [2, 'ELIGIBLE'], [2.75, 'ELIGIBLE'], [2.75001, 'OUT_OF_RANGE']] as const) {
    state.participantLevel = level;
    const { status, data } = await evaluate(savedRange());
    assert.equal(status, 200);
    assert.equal(data.code, code);
    assert.equal(data.policyContract, 'level-game-corridor-v2');
    assert.deepEqual(data.individualRange, { minLevel: 1.5, maxLevel: 2.5 });
    assert.deepEqual(data.effectiveRange, { minLevel: 1, maxLevel: 2.75 });
    assert.equal(data.policyRevision, 8);
  }
  assert.deepEqual(ratingCalls, [participant, participant, participant, participant]);
});

void test('saved range D04 reads the current joiner and ignores changes to the organizer', async () => {
  state.participantLevel = 2.75;
  assert.equal((await evaluate(savedRange())).data.code, 'ELIGIBLE');
  state.organizerLevel = 'error';
  assert.equal((await evaluate(savedRange())).data.code, 'ELIGIBLE');
  state.participantLevel = 3.00001;
  assert.equal((await evaluate(savedRange({ action: 'PROMOTE_GAME_WAITLIST' }))).data.code, 'OUT_OF_RANGE');
  assert.deepEqual(ratingCalls, [participant, participant, participant]);
});

void test('saved range D04 CREATE, G02 and trusted OFF skip rating lookup', async () => {
  state.participantLevel = 'error';
  const create = await evaluate(savedRange({ action: 'CREATE_GAME' }));
  assert.equal(create.data.code, 'UNRESTRICTED');
  assert.deepEqual(create.data.individualRange, { minLevel: 1.5, maxLevel: 2.5 });
  const unrestricted = await evaluate(savedRange({ minLevel: null, maxLevel: null }));
  assert.equal(unrestricted.data.code, 'UNRESTRICTED');
  assert.equal(unrestricted.data.effectiveRange, null);
  const unreadable = { minLevel: null, maxLevel: null, gameContext: { revision: '2', individualRuleState: 'UNRESOLVED' } };
  assert.equal((await evaluate(savedRange(unreadable))).data.code, 'SOURCE_UNAVAILABLE');
  state.settings = storedSettings('OFF', corridor, 10);
  const off = await evaluate(savedRange(unreadable));
  assert.equal(off.data.code, 'GUARD_DISABLED');
  assert.equal(off.data.policyRevision, 10);
  assert.deepEqual(ratingCalls, []);
});

void test('saved range D04 rejects old-context fields and reports SHADOW with no enforcement', async () => {
  assert.equal((await evaluate(savedRange({ gameContext: d04().gameContext }))).status, 400);
  state.settings = storedSettings('SHADOW', corridor, 9);
  state.participantLevel = 4;
  const { data } = await evaluate(savedRange());
  assert.equal(data.code, 'OUT_OF_RANGE');
  assert.equal(data.enforced, false);
  assert.equal(data.shadow, true);
});

void test('malformed D04 wire is rejected instead of downgraded to the legacy branch', async () => {
  const cases: Array<[string, unknown]> = [];
  cases.push(['unknown top-level property', { ...d04(), unexpected: true }]);
  const noContract = d04();
  delete noContract.policyContract;
  cases.push(['gameContext without policyContract', noContract]);
  cases.push(['null gameContext without policyContract', { ...legacy(), gameContext: null }]);
  cases.push(['policyContract with null gameContext', { ...d04(), gameContext: null }]);
  cases.push(['CREATE without organizer', d04({
    action: 'CREATE_GAME',
    gameContext: {
      revision: '5',
      organizerClientId: null,
      anchor: null,
      individualRuleState: 'RESOLVED'
    }
  })]);
  cases.push(['anchor without organizer', withContext({ organizerClientId: null })]);
  cases.push(['UNRESOLVED with a numeric pair', d04({
    minLevel: 3,
    maxLevel: 4,
    gameContext: {
      revision: '6',
      organizerClientId: organizer,
      anchor: { ratingNumeric: 4, scale: 'padel-rating-grade-v1', capturedAt },
      individualRuleState: 'UNRESOLVED'
    }
  })]);
  cases.push(['wrong scale', withContext({ anchor: { ratingNumeric: 4, scale: 'rating-v2', capturedAt } })]);
  cases.push(['non-canonical timestamp', withContext({
    anchor: { ratingNumeric: 4, scale: 'padel-rating-grade-v1', capturedAt: '2026-01-01T10:00:00.000+00:00' }
  })]);
  cases.push(['unknown nested property', withContext({ unexpected: true })]);
  cases.push(['string bound', d04({ minLevel: '3.5' })]);

  for (const [label, body] of cases) {
    const result = await evaluate(body);
    assert.equal(result.status, 400, label + ': ' + JSON.stringify(result.data));
  }
});
