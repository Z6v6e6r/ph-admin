import 'reflect-metadata';
import assert = require('node:assert/strict');
import { test } from 'node:test';
import { BadRequestException, ConflictException } from '@nestjs/common';
import { EvaluateGameEligibilityDto } from '../src/training-restrictions/dto/evaluate-game-eligibility.dto';
import { GameRestrictionsService } from '../src/game-restrictions/game-restrictions.service';
import { GameEligibilityController } from '../src/training-restrictions/game-eligibility.controller';
import { PlayerRatingsService } from '../src/player-ratings/player-ratings.service';
import {
  LEVEL_GAME_POLICY_CONTRACT,
  LEVEL_GAME_POLICY_CONTRACT_V1,
  GameLevelCorridor,
  GameRestrictionMode,
  expandGameRange
} from '../src/game-restrictions/game-restrictions.types';

const token = 'synthetic-range-v2-token-for-unit-test';
const tenantId = 'fixture-tenant';

type Fixture = { participant?: number | Error | null };

function settingsService(
  mode: GameRestrictionMode,
  corridor: GameLevelCorridor | null
): GameRestrictionsService {
  return {
    async resolveGuardSettings() {
      return { mode, corridor, revision: 7, source: 'SETTINGS' as const };
    }
  } as unknown as GameRestrictionsService;
}

function ratingsService(fixture: Fixture, calls: string[] = []): PlayerRatingsService {
  return {
    async resolveCanonicalLevelByIdentity(input: { clientId?: string; phone: string }) {
      calls.push(String(input.clientId ?? ''));
      const value = fixture.participant;
      if (value instanceof Error) throw value;
      return value === null || value === undefined ? null : { ratingNumeric: value };
    }
  } as unknown as PlayerRatingsService;
}

function command(overrides: Partial<EvaluateGameEligibilityDto> = {}): EvaluateGameEligibilityDto {
  return {
    tenantId,
    clientId: 'participant-client',
    requestId: 'range-v2-attempt',
    activityId: 'fixture-game',
    action: 'JOIN_GAME',
    minLevel: null,
    maxLevel: null,
    policyContract: LEVEL_GAME_POLICY_CONTRACT,
    gameContext: {
      revision: '2',
      rangeState: 'RESOLVED',
      gameMin: 2,
      gameMax: 3
    },
    ...overrides
  } as EvaluateGameEligibilityDto;
}

function withRange(
  range: Record<string, unknown>,
  overrides: Partial<EvaluateGameEligibilityDto> = {}
): EvaluateGameEligibilityDto {
  const body = command(overrides);
  body.gameContext = { ...body.gameContext, ...range } as EvaluateGameEligibilityDto['gameContext'];
  return body;
}

function controllerFor(
  mode: GameRestrictionMode,
  corridor: GameLevelCorridor | null,
  fixture: Fixture,
  calls: string[] = []
): GameEligibilityController {
  return new GameEligibilityController(
    ratingsService(fixture, calls),
    settingsService(mode, corridor)
  );
}

const oneStep: GameLevelCorridor = { lowerOffset: 1, upperOffset: 1 };

const fixtureEnvironment = {
  VIVA_TENANT_ID: tenantId,
  GAME_ELIGIBILITY_INTEGRATION_TOKEN: token
};

async function withEnvironment<T>(run: () => Promise<T>): Promise<T> {
  const previous = Object.fromEntries(
    Object.keys(fixtureEnvironment).map((key) => [key, process.env[key]])
  );
  Object.assign(process.env, fixtureEnvironment);
  try {
    return await run();
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

async function rejectedCode(promise: Promise<unknown>): Promise<string | undefined> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof BadRequestException) {
      const response = error.getResponse();
      if (response && typeof response === 'object') return (response as { code?: string }).code;
    }
    throw error;
  }
  assert.fail('expected the evaluator to reject the request');
}

void test('v2 expands the saved game range by both offsets and clamps to the canonical scale', () => {
  // Owner example: game 2..3 with one canonical step each side -> 1..4.
  const downwardClamp = expandGameRange(2, 3, { lowerOffset: 1, upperOffset: 1 });
  assert.deepEqual(downwardClamp, {
    gameMin: 2,
    gameMax: 3,
    minLevel: 1,
    maxLevel: 4,
    minGrade: 'D',
    maxGrade: 'B',
    // 2 - 1 = 1 is exactly the canonical minimum: the range touches the edge but is
    // not clipped, so clampedLower is false. The next case proves a real clip.
    clampedLower: false,
    clampedUpper: false,
    corridor: { lowerOffset: 1, upperOffset: 1 }
  });

  const upperClamp = expandGameRange(6, 7, { lowerOffset: 1, upperOffset: 1 });
  assert.equal(upperClamp?.minLevel, 5);
  assert.equal(upperClamp?.maxLevel, 7);
  assert.equal(upperClamp?.clampedLower, false);
  assert.equal(upperClamp?.clampedUpper, true);

  // A real fifth-decimal clip, not just a boundary touch.
  const precisionClip = expandGameRange(1.00001, 6.99999, {
    lowerOffset: 0.00002,
    upperOffset: 0.00002
  });
  assert.equal(precisionClip?.minLevel, 1);
  assert.equal(precisionClip?.maxLevel, 7);
  assert.equal(precisionClip?.clampedLower, true);
  assert.equal(precisionClip?.clampedUpper, true);

  // A single-point range is valid and remains a single point with zero offsets.
  const point = expandGameRange(3, 3, { lowerOffset: 0, upperOffset: 0 });
  assert.deepEqual(point && { minLevel: point.minLevel, maxLevel: point.maxLevel }, {
    minLevel: 3,
    maxLevel: 3
  });

  assert.equal(expandGameRange(3, 4, null), null);
  assert.equal(expandGameRange(4, 3, { lowerOffset: 1, upperOffset: 1 }), null);
  assert.equal(expandGameRange(3, 4, { lowerOffset: -0.5, upperOffset: 1 }), null);
  assert.equal(expandGameRange(null, 4, { lowerOffset: 1, upperOffset: 1 }), null);
});

void test('v2 uses asymmetric lower and upper offsets', async () => {
  await withEnvironment(async () => {
    const corridor = { lowerOffset: 0.25, upperOffset: 1.5 };
    const body = withRange({ gameMin: 3, gameMax: 4 });
    const insideLow = controllerFor('ENFORCE', corridor, { participant: 2.75 });
    const low = await insideLow.evaluate(token, body);
    assert.equal(low.code, 'ELIGIBLE');
    assert.deepEqual(low.effectiveRange, { minLevel: 2.75, maxLevel: 5.5 });
    assert.deepEqual(low.gameRange, { minLevel: 3, maxLevel: 4 });
    assert.deepEqual(low.corridor, corridor);

    const high = await controllerFor('ENFORCE', corridor, { participant: 5.5 })
      .evaluate(token, body);
    assert.equal(high.code, 'ELIGIBLE');

    const below = await controllerFor('ENFORCE', corridor, { participant: 2.74999 })
      .evaluate(token, body);
    assert.equal(below.code, 'OUT_OF_RANGE');

    const above = await controllerFor('ENFORCE', corridor, { participant: 5.50001 })
      .evaluate(token, body);
    assert.equal(above.code, 'OUT_OF_RANGE');
  });
});

void test('v2 treats both expanded boundaries as inclusive and the scale edges as hard limits', async () => {
  await withEnvironment(async () => {
    const lowerEdge = controllerFor('ENFORCE', { lowerOffset: 2, upperOffset: 0.25 }, { participant: 1 });
    const atMin = await lowerEdge.evaluate(token, command());
    assert.equal(atMin.code, 'ELIGIBLE');
    assert.deepEqual(atMin.effectiveRange, { minLevel: 1, maxLevel: 3.25 });
    assert.equal(atMin.clampedLower, true);
    assert.equal(atMin.clampedUpper, false);

    const justBelow = await controllerFor('ENFORCE', { lowerOffset: 0.25, upperOffset: 0.25 }, { participant: 1.74999 })
      .evaluate(token, command());
    assert.equal(justBelow.code, 'OUT_OF_RANGE');

    const upperEdge = controllerFor('ENFORCE', oneStep, { participant: 7 });
    const atMax = await upperEdge.evaluate(token, withRange({ gameMin: 6, gameMax: 7 }));
    assert.equal(atMax.code, 'ELIGIBLE');
    assert.deepEqual(atMax.effectiveRange, { minLevel: 5, maxLevel: 7 });
    assert.equal(atMax.clampedUpper, true);
  });
});

void test('v2 validates CREATE_GAME without reading the creator or organizer level', async () => {
  await withEnvironment(async () => {
    const calls: string[] = [];
    const created = await controllerFor('ENFORCE', oneStep, { participant: 6.5 }, calls)
      .evaluate(token, command({ action: 'CREATE_GAME', clientId: 'organizer-client' } as any));
    assert.equal(created.code, 'RANGE_VALIDATED');
    assert.equal(created.decision, 'ALLOW');
    assert.equal(created.player, null);
    assert.deepEqual(created.gameRange, { minLevel: 2, maxLevel: 3 });
    assert.deepEqual(created.effectiveRange, { minLevel: 1, maxLevel: 4 });
    assert.deepEqual(calls, [], 'CREATE must not read the creator/organizer personal rating');

    const promotedCalls: string[] = [];
    const promoted = await controllerFor('ENFORCE', oneStep, { participant: 6.5 }, promotedCalls)
      .evaluate(token, command({ action: 'PROMOTE_GAME_WAITLIST' }));
    assert.equal(promoted.code, 'OUT_OF_RANGE');
    assert.equal(promoted.decision, 'DENY');
    assert.deepEqual(promotedCalls, ['participant-client'], 'promotion still evaluates the participant');
  });
});

void test('v2 evaluates the current level of the joining participant on every attempt', async () => {
  await withEnvironment(async () => {
    const calls: string[] = [];
    const fixture: Fixture = { participant: 3.5 };
    const controller = controllerFor('ENFORCE', oneStep, fixture, calls);

    const first = await controller.evaluate(token, command());
    assert.equal(first.code, 'ELIGIBLE');
    assert.deepEqual(first.player, { level: 3.5, grade: 'C+' });

    // The same game range, a later JOIN and a changed participant level.
    fixture.participant = 4.5;
    const second = await controller.evaluate(token, command());
    assert.equal(second.code, 'OUT_OF_RANGE');
    assert.deepEqual(second.player, { level: 4.5, grade: 'B' });
    assert.deepEqual(calls, ['participant-client', 'participant-client']);
  });
});

void test('v2 never reads an organizer identity or requires a historical anchor', async () => {
  await withEnvironment(async () => {
    const calls: string[] = [];
    const controller = controllerFor('ENFORCE', oneStep, { participant: 3.25 }, calls);
    const result = await controller.evaluate(token, command());

    assert.equal(result.code, 'ELIGIBLE');
    assert.equal((result as unknown as { anchor?: unknown }).anchor, undefined);
    assert.equal(result.networkRange, null);
    assert.equal(result.rule, null);
    assert.deepEqual(calls, ['participant-client'], 'only the joining participant is read');
    assert.equal(result.policyContract, LEVEL_GAME_POLICY_CONTRACT);
    assert.equal(result.gameContextRevision, '2');
    assert.equal(result.policyRevision, 7);
    assert.equal(result.revision, 7);
    assert.equal(result.mode, 'ENFORCE');
    assert.equal(result.policySource, 'SETTINGS');
    assert.equal(result.corridorApplied, true);
  });
});

void test('v2 keeps the existing G02 behaviour when the saved range is absent', async () => {
  await withEnvironment(async () => {
    for (const mode of ['ENFORCE', 'SHADOW'] as const) {
      const calls: string[] = [];
      const result = await controllerFor(mode, oneStep, { participant: 7 }, calls)
        .evaluate(token, withRange({ gameMin: null, gameMax: null }));
      assert.equal(result.code, 'UNRESTRICTED');
      assert.equal(result.decision, 'ALLOW');
      assert.equal(result.gameRange, null);
      assert.equal(result.effectiveRange, null);
      assert.equal(result.corridorApplied, false);
      assert.equal(result.enforced, mode === 'ENFORCE');
      assert.deepEqual(calls, [], 'an unrestricted game never reads the participant level');
    }

    // A missing corridor must not turn an unrestricted game into an error: G02 does not
    // need offsets because there is no range to expand.
    const noCorridorCalls: string[] = [];
    const noCorridor = await controllerFor('SHADOW', null, { participant: 7 }, noCorridorCalls)
      .evaluate(token, withRange({ gameMin: null, gameMax: null }));
    assert.equal(noCorridor.code, 'UNRESTRICTED');
    assert.equal(noCorridor.decision, 'ALLOW');
    assert.deepEqual(noCorridorCalls, []);
  });
});

void test('v2 honours OFF, SHADOW and ENFORCE semantics', async () => {
  await withEnvironment(async () => {
    const offCalls: string[] = [];
    const off = await controllerFor('OFF', oneStep, { participant: 7 }, offCalls)
      .evaluate(token, command());
    assert.equal(off.code, 'GUARD_DISABLED');
    assert.equal(off.decision, 'ALLOW');
    assert.equal(off.enforced, false);
    assert.equal(off.shadow, false);
    assert.equal(off.corridorApplied, false);
    assert.deepEqual(offCalls, []);

    const shadow = await controllerFor('SHADOW', oneStep, { participant: 6.5 })
      .evaluate(token, command());
    assert.equal(shadow.code, 'OUT_OF_RANGE');
    assert.equal(shadow.decision, 'DENY');
    assert.equal(shadow.shadow, true);
    assert.equal(shadow.enforced, false);
    assert.equal(shadow.corridorApplied, true);

    const enforce = await controllerFor('ENFORCE', oneStep, { participant: 6.5 })
      .evaluate(token, command());
    assert.equal(enforce.code, 'OUT_OF_RANGE');
    assert.equal(enforce.decision, 'DENY');
    assert.equal(enforce.shadow, false);
    assert.equal(enforce.enforced, true);
  });
});

void test('v2 fails closed for an unreadable range and for a missing corridor', async () => {
  await withEnvironment(async () => {
    const unresolvedCalls: string[] = [];
    const unresolved = await controllerFor('ENFORCE', oneStep, { participant: 3 }, unresolvedCalls)
      .evaluate(token, withRange({ rangeState: 'UNRESOLVED', gameMin: null, gameMax: null }));
    assert.equal(unresolved.code, 'SOURCE_UNAVAILABLE');
    assert.equal(unresolved.retryable, true);
    assert.equal(unresolved.decision, 'DENY');
    assert.equal(unresolved.reason, 'GAME_RANGE_UNRESOLVED');
    assert.deepEqual(unresolvedCalls, []);

    const noCorridor = await controllerFor('SHADOW', null, { participant: 3 })
      .evaluate(token, command());
    assert.equal(noCorridor.code, 'SOURCE_UNAVAILABLE');
    assert.equal(noCorridor.reason, 'GAME_CONTEXT_UNRESOLVED');
    assert.equal(noCorridor.retryable, true);
  });
});

void test('v2 reports participant source states without becoming unrestricted', async () => {
  await withEnvironment(async () => {
    const missing = await controllerFor('ENFORCE', oneStep, { participant: null })
      .evaluate(token, command());
    assert.equal(missing.code, 'LEVEL_UNKNOWN');
    assert.equal(missing.decision, 'DENY');
    assert.equal(missing.effectiveRange ? true : false, true);

    const conflict = await controllerFor('ENFORCE', oneStep, { participant: new ConflictException() })
      .evaluate(token, command());
    assert.equal(conflict.code, 'LEVEL_IDENTITY_CONFLICT');
    assert.equal(conflict.decision, 'DENY');

    const unavailable = await controllerFor('ENFORCE', oneStep, { participant: new Error('fixture') })
      .evaluate(token, command());
    assert.equal(unavailable.code, 'SOURCE_UNAVAILABLE');
    assert.equal(unavailable.retryable, true);
    assert.equal(unavailable.decision, 'DENY');
  });
});

void test('the retired v1 anchor contract is rejected explicitly and is never evaluated', async () => {
  await withEnvironment(async () => {
    const calls: string[] = [];
    const controller = controllerFor('ENFORCE', oneStep, { participant: 3 }, calls);
    const v1 = command({
      policyContract: LEVEL_GAME_POLICY_CONTRACT_V1,
      gameContext: {
        revision: '2',
        organizerClientId: 'organizer-client',
        anchor: { ratingNumeric: 4, scale: 'padel-rating-grade-v1', capturedAt: '2026-01-01T10:00:00.000Z' },
        individualRuleState: 'RESOLVED'
      } as any
    });
    assert.equal(await rejectedCode(controller.evaluate(token, v1)), 'POLICY_CONTRACT_RETIRED');
    assert.deepEqual(calls, []);
  });
});

void test('v2 rejects any residual v1 anchor fields and a top-level individual rule', async () => {
  await withEnvironment(async () => {
    const controller = controllerFor('ENFORCE', oneStep, { participant: 3 });
    const withLegacyAnchor = withRange({
      anchor: { ratingNumeric: 4, scale: 'padel-rating-grade-v1', capturedAt: '2026-01-01T10:00:00.000Z' }
    });
    assert.equal(await rejectedCode(controller.evaluate(token, withLegacyAnchor)), 'GAME_CONTEXT_INVALID');

    const withOrganizer = withRange({ organizerClientId: 'organizer-client' });
    assert.equal(await rejectedCode(controller.evaluate(token, withOrganizer)), 'GAME_CONTEXT_INVALID');

    const withLegacyRuleState = withRange({ individualRuleState: 'RESOLVED' });
    assert.equal(await rejectedCode(controller.evaluate(token, withLegacyRuleState)), 'GAME_CONTEXT_INVALID');

    const withTopLevelRule = command({ minLevel: 2, maxLevel: 3 } as any);
    assert.equal(await rejectedCode(controller.evaluate(token, withTopLevelRule)), 'GAME_CONTEXT_INVALID');

    const withTopLevelOrganizer = command({
      organizerClientId: 'organizer-client',
      organizerPhone: '79990000000'
    } as any);
    assert.equal(await rejectedCode(controller.evaluate(token, withTopLevelOrganizer)), 'GAME_CONTEXT_INVALID');
  });
});

void test('v2 rejects partial, inverted and ambiguous range payloads', async () => {
  await withEnvironment(async () => {
    const controller = controllerFor('ENFORCE', oneStep, { participant: 3 });
    assert.equal(await rejectedCode(controller.evaluate(token, withRange({ gameMin: 2, gameMax: null }))), 'GAME_RANGE_INVALID');
    assert.equal(await rejectedCode(controller.evaluate(token, withRange({ gameMin: null, gameMax: 3 }))), 'GAME_RANGE_INVALID');
    assert.equal(await rejectedCode(controller.evaluate(token, withRange({ gameMin: 4, gameMax: 3 }))), 'GAME_RANGE_INVALID');
    assert.equal(await rejectedCode(controller.evaluate(token, withRange({ gameMin: undefined }))), 'GAME_RANGE_INVALID');
    assert.equal(
      await rejectedCode(controller.evaluate(token, withRange({ rangeState: 'UNRESOLVED', gameMin: 2, gameMax: 3 }))),
      'GAME_CONTEXT_INVALID'
    );
    assert.equal(
      await rejectedCode(controller.evaluate(token, withRange({ rangeState: undefined }))),
      'GAME_CONTEXT_INVALID'
    );
  });
});
