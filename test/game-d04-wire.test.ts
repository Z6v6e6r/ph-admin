import 'reflect-metadata';
import assert = require('node:assert/strict');
import { createHmac } from 'node:crypto';
import { beforeEach, test } from 'node:test';
import { ConflictException, Module, ValidationPipe } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { GameRestrictionsService } from '../src/game-restrictions/game-restrictions.service';
import { GameRestrictionsRepository } from '../src/game-restrictions/game-restrictions.repository';
import {
  GAME_RESTRICTIONS_SETTINGS_ID,
  LEVEL_GAME_POLICY_CONTRACT,
  LEVEL_GAME_POLICY_CONTRACT_V1
} from '../src/game-restrictions/game-restrictions.types';
import { GameEligibilityController } from '../src/training-restrictions/game-eligibility.controller';
import { PlayerRatingsService } from '../src/player-ratings/player-ratings.service';

const token = 'synthetic-d04-v2-token-for-unit-test';
const tenant = 'fixture-tenant';
const organizer = 'organizer-client';
const participant = 'participant-client';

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
    updatedAt: '2026-12-03T10:00:00.000Z',
    updatedBy: { id: 'admin-1' },
    lastEventId: 'event-' + revision
  };
}

const corridor = { lowerOffset: 1, upperOffset: 1 };
const state = {
  settings: storedSettings('ENFORCE', corridor, 7) as StoredSettings | null,
  failReads: false,
  organizerLevel: 4 as number | 'missing' | 'error' | 'conflict',
  participantLevel: 3.25 as number | 'missing' | 'error' | 'conflict'
};
const ratingCalls: string[] = [];

function reset(): void {
  state.settings = storedSettings('ENFORCE', corridor, 7);
  state.failReads = false;
  state.organizerLevel = 4;
  state.participantLevel = 3.25;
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

function v2(extra: Record<string, unknown> = {}) {
  return {
    requestId: 'request-1',
    activityId: 'game-1',
    action: 'JOIN_GAME',
    tenantId: tenant,
    clientId: participant,
    phone: '79999999999',
    minLevel: 2,
    maxLevel: 3,
    policyContract: LEVEL_GAME_POLICY_CONTRACT,
    gameContext: {
      revision: '2',
      individualRuleState: 'RESOLVED'
    },
    ...extra
  } as any;
}

function withContext(context: Record<string, unknown>, extra: Record<string, unknown> = {}) {
  const body = v2(extra);
  body.gameContext = { ...body.gameContext, ...context };
  return body;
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

const admissionVerifiedAt = '2026-12-03T10:00:00.000Z';

function admission(
  body: any,
  kind: 'PERSONAL_INVITE' | 'ACCEPTED_WAITLIST_PROMOTION',
  reference: string
) {
  body.admissionContext = { kind, reference, verifiedAt: admissionVerifiedAt, proof: '' };
  body.admissionContext.proof = createHmac('sha256', token).update(JSON.stringify([
    'level-game-admission-v1',
    body.tenantId,
    body.activityId,
    body.action,
    body.clientId,
    body.phone ?? '',
    body.minLevel,
    body.maxLevel,
    body.gameContext.revision,
    kind,
    reference,
    body.admissionContext.verifiedAt,
    body.requestId
  ])).digest('hex');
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

void test('v2 expands the saved range, echoes the contract and never reads the organizer', async () => {
  const first = await evaluate(v2());
  assert.equal(first.status, 200);
  assert.equal(first.data.policyContract, LEVEL_GAME_POLICY_CONTRACT);
  assert.equal(first.data.clientId, participant);
  assert.equal(first.data.gameContextRevision, '2');
  assert.equal(first.data.policyRevision, 7);
  assert.equal(first.data.revision, 7);
  assert.equal(first.data.mode, 'ENFORCE');
  assert.equal(first.data.policySource, 'SETTINGS');
  assert.equal(first.data.corridorApplied, true);
  assert.deepEqual(first.data.individualRange, { minLevel: 2, maxLevel: 3 });
  assert.equal(first.data.individualRuleState, 'RESOLVED');
  assert.deepEqual(first.data.rule, { minLevel: 1, maxLevel: 4 });
  assert.deepEqual(first.data.effectiveRange, { minLevel: 1, maxLevel: 4 });
  assert.deepEqual(first.data.networkRange, {
    organizerLevel: null,
    minLevel: 1,
    maxLevel: 4,
    clampedLower: false,
    clampedUpper: false
  });
  assert.equal(first.data.anchor, null);
  assert.equal(first.data.gameRange, undefined);
  assert.equal(first.data.corridor, undefined);
  assert.equal(first.data.rangeState, undefined);
  assert.equal(first.data.decision, 'ALLOW');
  assert.equal(first.data.code, 'ELIGIBLE');
  assert.deepEqual(first.data.player, { level: 3.25, grade: 'C' });
  assert.deepEqual(ratingCalls, [participant], 'only the joining participant is read');

  // The organizer rating is irrelevant in v2: changing it cannot move the range.
  state.organizerLevel = 5;
  const second = await evaluate(v2());
  assert.equal(second.status, 200);
  assert.deepEqual(second.data.rule, first.data.rule);
  assert.deepEqual(second.data.networkRange, first.data.networkRange);
  assert.deepEqual(ratingCalls, [participant, participant]);
});

void test('v2 ignores legacy anchor/organizer metadata instead of re-anchoring', async () => {
  const result = await evaluate(withContext({
    organizerClientId: organizer,
    anchor: {
      ratingNumeric: 7,
      scale: 'padel-rating-grade-v1',
      capturedAt: '2026-01-01T10:00:00.000Z'
    }
  }));
  assert.equal(result.status, 200);
  assert.equal(result.data.code, 'ELIGIBLE');
  assert.equal(result.data.anchor, null);
  assert.equal(result.data.networkRange.organizerLevel, null);
  assert.deepEqual(result.data.rule, { minLevel: 1, maxLevel: 4 });
  assert.deepEqual(ratingCalls, [participant]);
});

void test('v2 accepts asymmetric offsets and clamps only at the canonical edge', async () => {
  state.settings = storedSettings('ENFORCE', { lowerOffset: 0.25, upperOffset: 1.5 }, 8);
  state.participantLevel = 5.5;
  const asymmetric = await evaluate(v2({ minLevel: 3, maxLevel: 4 }));
  assert.equal(asymmetric.status, 200);
  assert.deepEqual(asymmetric.data.rule, { minLevel: 2.75, maxLevel: 5.5 });

  state.settings = storedSettings('ENFORCE', corridor, 9);
  state.participantLevel = 7;
  const clipped = await evaluate(v2({ minLevel: 6, maxLevel: 7 }));
  assert.equal(clipped.status, 200);
  assert.deepEqual(clipped.data.rule, { minLevel: 5, maxLevel: 7 });
  assert.equal(clipped.data.networkRange.clampedUpper, true);
  assert.equal(clipped.data.networkRange.clampedLower, false);
});

void test('v2 keeps the agreed G02 behaviour when the saved range is absent', async () => {
  state.participantLevel = 'missing';
  const unrestricted = await evaluate(v2({ minLevel: null, maxLevel: null }));
  assert.equal(unrestricted.status, 200);
  assert.equal(unrestricted.data.decision, 'ALLOW');
  assert.equal(unrestricted.data.code, 'UNRESTRICTED');
  assert.equal(unrestricted.data.individualRange, null);
  assert.equal(unrestricted.data.rule, null);
  assert.equal(unrestricted.data.networkRange, null);
  assert.equal(unrestricted.data.corridorApplied, false);
  assert.deepEqual(ratingCalls, [], 'an unrestricted game is not denied by a missing level');
});

void test('v2 refuses an unreadable range and honours OFF without a participant read', async () => {
  const unresolved = await evaluate(withContext(
    { individualRuleState: 'UNRESOLVED' },
    { minLevel: null, maxLevel: null }
  ));
  assert.equal(unresolved.status, 200);
  assert.equal(unresolved.data.decision, 'DENY');
  assert.equal(unresolved.data.code, 'SOURCE_UNAVAILABLE');
  assert.equal(unresolved.data.retryable, true);
  assert.equal(unresolved.data.reason, 'GAME_RANGE_UNRESOLVED');
  assert.equal(unresolved.data.individualRuleState, 'UNRESOLVED');
  assert.deepEqual(ratingCalls, []);

  state.settings = storedSettings('OFF', corridor, 10);
  state.participantLevel = 'missing';
  const off = await evaluate(withContext(
    { individualRuleState: 'UNRESOLVED' },
    { minLevel: null, maxLevel: null }
  ));
  assert.equal(off.status, 200);
  assert.equal(off.data.decision, 'ALLOW');
  assert.equal(off.data.code, 'GUARD_DISABLED');
  assert.equal(off.data.corridorApplied, false);
  assert.deepEqual(ratingCalls, []);
});

void test('v2 CREATE validates the saved range without reading the creator level', async () => {
  state.participantLevel = 6.5;
  const created = await evaluate(v2({ action: 'CREATE_GAME', clientId: organizer }));
  assert.equal(created.status, 200);
  assert.equal(created.data.decision, 'ALLOW');
  assert.equal(created.data.code, 'ELIGIBLE');
  assert.equal(created.data.player, null);
  assert.deepEqual(created.data.individualRange, { minLevel: 2, maxLevel: 3 });
  assert.deepEqual(created.data.rule, { minLevel: 1, maxLevel: 4 });
  assert.deepEqual(ratingCalls, [], 'CREATE never reads the creator/organizer level');
});

void test('v2 keeps SHADOW as would-deny and ENFORCE as the veto', async () => {
  state.participantLevel = 6.5;
  state.settings = storedSettings('SHADOW', corridor, 11);
  const shadow = await evaluate(v2());
  assert.equal(shadow.status, 200);
  assert.equal(shadow.data.code, 'OUT_OF_RANGE');
  assert.equal(shadow.data.decision, 'DENY');
  assert.equal(shadow.data.shadow, true);
  assert.equal(shadow.data.enforced, false);
  assert.equal(shadow.data.corridorApplied, true);

  state.settings = storedSettings('ENFORCE', corridor, 12);
  const enforce = await evaluate(v2());
  assert.equal(enforce.status, 200);
  assert.equal(enforce.data.code, 'OUT_OF_RANGE');
  assert.equal(enforce.data.decision, 'DENY');
  assert.equal(enforce.data.shadow, false);
  assert.equal(enforce.data.enforced, true);
});

void test('v1 and unknown markers are refused explicitly and never answered by v2', async () => {
  const v1 = await evaluate({
    ...v2(),
    policyContract: LEVEL_GAME_POLICY_CONTRACT_V1,
    gameContext: {
      revision: '2',
      organizerClientId: organizer,
      anchor: { ratingNumeric: 4, scale: 'padel-rating-grade-v1', capturedAt: '2026-01-01T10:00:00.000Z' },
      individualRuleState: 'RESOLVED'
    }
  });
  assert.equal(v1.status, 400);
  assert.equal(v1.data.code, 'POLICY_CONTRACT_RETIRED');

  const unknown = await evaluate({
    ...v2(),
    policyContract: 'level-game-range-expansion-v3'
  });
  assert.equal(unknown.status, 400);
  assert.equal(unknown.data.code, 'POLICY_CONTRACT_UNSUPPORTED');
  assert.deepEqual(ratingCalls, []);
});

void test('v2 rejects top-level legacy organizer fields and malformed saved ranges', async () => {
  const cases: Array<[string, unknown, string]> = [
    ['top-level organizer', v2({ organizerClientId: organizer, organizerPhone: '79990000000' }), 'GAME_CONTEXT_INVALID'],
    ['missing individualRuleState', (() => { const b = v2(); delete b.gameContext.individualRuleState; return b; })(), 'GAME_CONTEXT_INVALID'],
    ['UNRESOLVED with numbers', withContext({ individualRuleState: 'UNRESOLVED' }), 'GAME_CONTEXT_INVALID'],
    ['inverted', v2({ minLevel: 4, maxLevel: 3 }), 'GAME_RANGE_INVALID'],
    ['unresolved numeric', withContext({ individualRuleState: 'UNRESOLVED' }), 'GAME_CONTEXT_INVALID']
  ];
  for (const [label, body, code] of cases) {
    const result = await evaluate(body);
    assert.equal(result.status, 400, label + ': ' + JSON.stringify(result.data));
    assert.equal(result.data.code, code, label + ': ' + JSON.stringify(result.data));
  }

  // One-sided or omitted bounds fail the flat DTO before the controller can emit the
  // typed GAME_RANGE_INVALID code. The contract requires both bounds to be present.
  for (const [label, body] of [
    ['one-sided lower', v2({ maxLevel: null })],
    ['one-sided upper', v2({ minLevel: null })],
    ['missing bound', (() => { const b = v2(); delete b.minLevel; return b; })()]
  ] as Array<[string, unknown]>) {
    const result = await evaluate(body);
    assert.equal(result.status, 400, label + ': ' + JSON.stringify(result.data));
  }
});

void test('malformed v2 wire is rejected by the DTO instead of downgraded', async () => {
  const cases: Array<[string, unknown]> = [
    ['unknown top-level property', { ...v2(), unexpected: true }],
    ['unknown nested property', withContext({ unexpected: true })],
    ['gameContext without policyContract', (() => { const b = v2(); delete b.policyContract; return b; })()],
    ['policyContract with null gameContext', { ...v2(), gameContext: null }],
    ['explicitly null policyContract', (() => { const b = v2(); b.policyContract = null; delete b.gameContext; return b; })()],
    ['string minLevel', v2({ minLevel: '2' })],
    ['too many decimals', v2({ minLevel: 2.123456 })],
    ['out of scale', v2({ maxLevel: 8 })]
  ];
  for (const [label, body] of cases) {
    const result = await evaluate(body);
    assert.equal(result.status, 400, label + ': ' + JSON.stringify(result.data));
  }
});

void test('a missing persisted setting or a storage outage stays HTTP 503, never a stale OFF', async () => {
  state.settings = storedSettings('OFF', corridor, 14);
  assert.equal((await evaluate(v2())).data.code, 'GUARD_DISABLED');

  state.settings = storedSettings('ENFORCE', corridor, 15);
  state.failReads = true;
  const outage = await evaluate(v2());
  assert.equal(outage.status, 503);
  assert.equal(outage.data.code, 'GAME_RESTRICTIONS_MODE_UNAVAILABLE');

  state.failReads = false;
  state.settings = null;
  const missing = await evaluate(v2());
  assert.equal(missing.status, 503);
  assert.equal(missing.data.code, 'GAME_RESTRICTIONS_SETTINGS_UNAVAILABLE');
});

void test('the legacy envelope remains explicitly non-D04 and keeps its documented behaviour', async () => {
  const first = await evaluate(legacy());
  assert.equal(first.status, 200);
  assert.equal(first.data.code, 'ELIGIBLE');
  assert.equal(first.data.networkRange.organizerLevel, 4);
  assert.equal(first.data.policyContract, undefined);
  assert.equal(first.data.clientId, undefined);
  assert.equal(first.data.policySource, undefined);
  assert.equal(first.data.gameContextRevision, undefined);

  // The legacy branch still resolves the organizer live; that is exactly why it is not a
  // D04 binding and must not be presented as the v2 saved-range policy.
  state.organizerLevel = 5;
  const later = await evaluate(legacy());
  assert.equal(later.status, 200);
  assert.equal(later.data.networkRange.organizerLevel, 5);
  assert.equal(later.data.revision, first.data.revision);
});

void test('D05 wire: a proved personal invitation admits outside the range without a level read', async () => {
  state.participantLevel = 7;
  ratingCalls.length = 0;
  const result = await evaluate(admission(v2(), 'PERSONAL_INVITE', 'invite:wire'));
  assert.equal(result.status, 200, JSON.stringify(result.data));
  assert.equal(result.data.code, 'ELIGIBLE');
  assert.equal(result.data.decision, 'ALLOW');
  assert.equal(result.data.player, null);
  assert.equal(result.data.reason, 'PERSONAL_INVITE_LEVEL_EXEMPT');
  assert.deepEqual(result.data.admission, {
    kind: 'PERSONAL_INVITE',
    reference: 'invite:wire',
    verifiedAt: admissionVerifiedAt
  });
  assert.deepEqual(ratingCalls, []);
});

void test('D05 wire: accepted WAITLIST promotion continues without a level read', async () => {
  state.participantLevel = 7;
  ratingCalls.length = 0;
  const body = admission(
    v2({ action: 'PROMOTE_GAME_WAITLIST' }),
    'ACCEPTED_WAITLIST_PROMOTION',
    'waitlist:wire-record'
  );
  const result = await evaluate(body);
  assert.equal(result.status, 200, JSON.stringify(result.data));
  assert.equal(result.data.code, 'ELIGIBLE');
  assert.equal(result.data.player, null);
  assert.equal(result.data.reason, 'ACCEPTED_WAITLIST_CONTINUITY');
  assert.deepEqual(ratingCalls, []);
});

void test('D05 wire: a bare PROMOTE and malformed admission payloads are typed 400s', async () => {
  const bare = await evaluate(v2({ action: 'PROMOTE_GAME_WAITLIST' }));
  assert.equal(bare.status, 400);
  assert.equal(bare.data.code, 'ADMISSION_CONTEXT_REQUIRED');

  const unknownField = await evaluate(v2({
    admissionContext: {
      kind: 'PERSONAL_INVITE',
      reference: 'invite:wire',
      verifiedAt: admissionVerifiedAt,
      proof: '0'.repeat(64),
      clientFlag: true
    }
  }));
  assert.equal(unknownField.status, 400);

  const body = admission(v2(), 'PERSONAL_INVITE', 'invite:wire');
  body.admissionContext.verifiedAt = '2026-12-03T10:00:00Z';
  const short = await evaluate(body);
  assert.equal(short.status, 400);

  const forged = admission(v2(), 'PERSONAL_INVITE', 'invite:wire');
  forged.admissionContext.proof = 'f'.repeat(64);
  const wrongProof = await evaluate(forged);
  assert.equal(wrongProof.status, 400);
  assert.equal(wrongProof.data.code, 'ADMISSION_PROOF_INVALID');

  const nullJoin = await evaluate(v2({ admissionContext: null }));
  assert.equal(nullJoin.status, 200);
  assert.equal(nullJoin.data.code, 'ELIGIBLE');
  assert.equal(nullJoin.data.admission, undefined);

  const nullPromote = await evaluate(v2({ action: 'PROMOTE_GAME_WAITLIST', admissionContext: null }));
  assert.equal(nullPromote.status, 400);
  assert.equal(nullPromote.data.code, 'ADMISSION_CONTEXT_REQUIRED');
});
