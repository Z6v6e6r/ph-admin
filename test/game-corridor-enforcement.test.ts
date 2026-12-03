import 'reflect-metadata';
import assert = require('node:assert/strict');
import { test } from 'node:test';
import { ValidationPipe } from '@nestjs/common';
import { EvaluateGameEligibilityDto } from '../src/training-restrictions/dto/evaluate-game-eligibility.dto';
import { GameRestrictionsService } from '../src/game-restrictions/game-restrictions.service';
import { GameEligibilityController } from '../src/training-restrictions/game-eligibility.controller';
import { PlayerRatingsService } from '../src/player-ratings/player-ratings.service';
import {
  GameGuardSettingsResolution,
  GameLevelCorridor,
  GameRestrictionMode
} from '../src/game-restrictions/game-restrictions.types';

const token = 'synthetic-corridor-token-for-unit-test';
const tenantId = 'fixture-tenant';

type LevelFixture = { player?: number | Error | null; organizer?: number | Error | null };

function settingsService(
  mode: GameRestrictionMode,
  corridor: GameLevelCorridor | null
): GameRestrictionsService {
  const resolution: GameGuardSettingsResolution = {
    mode,
    corridor,
    revision: 7,
    source: 'SETTINGS'
  };
  return { async resolveGuardSettings() { return resolution; } } as unknown as GameRestrictionsService;
}

function ratingsService(fixture: LevelFixture, calls: string[] = []): PlayerRatingsService {
  return {
    async resolveCanonicalLevelByIdentity(input: { clientId?: string; phone: string }) {
      const who = input.clientId === 'organizer-client' ? 'organizer' : 'player';
      calls.push(who);
      const value = who === 'organizer' ? fixture.organizer : fixture.player;
      if (value instanceof Error) throw value;
      return value === null || value === undefined ? null : { ratingNumeric: value };
    }
  } as unknown as PlayerRatingsService;
}

function command(extra: Partial<EvaluateGameEligibilityDto> = {}): EvaluateGameEligibilityDto {
  return {
    tenantId,
    clientId: 'player-client',
    requestId: 'fixture-attempt',
    activityId: 'fixture-game',
    action: 'JOIN_GAME',
    organizerClientId: 'organizer-client',
    minLevel: null,
    maxLevel: null,
    ...extra
  } as EvaluateGameEligibilityDto;
}

function controllerFor(
  mode: GameRestrictionMode,
  corridor: GameLevelCorridor | null,
  fixture: LevelFixture,
  calls: string[] = []
): GameEligibilityController {
  return new GameEligibilityController(
    ratingsService(fixture, calls),
    settingsService(mode, corridor)
  );
}

const corridor: GameLevelCorridor = { lowerOffset: 0.5, upperOffset: 0.5 };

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

void test('ENFORCE applies the network corridor even when the game has no individual rule', async () => {
  await withEnvironment(async () => {
    // Organizer level 4.0 with a ±0.5 corridor admits 3.5–4.5. The absence of an
    // individual game rule must not cancel the mandatory network rule.
    const inside = await controllerFor('ENFORCE', corridor, { player: 4.2, organizer: 4 })
      .evaluate(token, command());
    assert.equal(inside.code, 'ELIGIBLE');
    assert.equal(inside.networkScope, 'ALL_STATIONS');
    assert.deepEqual(inside.networkRange, {
      organizerLevel: 4, minLevel: 3.5, maxLevel: 4.5, clampedLower: false, clampedUpper: false
    });
    assert.equal(inside.revision, 7);
    assert.equal(inside.enforced, true);

    const outside = await controllerFor('ENFORCE', corridor, { player: 3.4, organizer: 4 })
      .evaluate(token, command());
    assert.equal(outside.code, 'OUT_OF_RANGE');
    assert.equal(outside.decision, 'DENY');
  });
});

void test('an individual rule can only narrow the network corridor, never widen it', async () => {
  await withEnvironment(async () => {
    // A wider individual rule (1–7) cannot escape the network corridor.
    const wider = await controllerFor('ENFORCE', corridor, { player: 6, organizer: 4 })
      .evaluate(token, command({ minLevel: 1, maxLevel: 7 }));
    assert.equal(wider.code, 'OUT_OF_RANGE');
    assert.deepEqual(wider.effectiveRange, { minLevel: 3.5, maxLevel: 4.5 });

    // A narrower individual rule binds inside the corridor.
    const narrower = await controllerFor('ENFORCE', corridor, { player: 4, organizer: 4 })
      .evaluate(token, command({ minLevel: 4, maxLevel: 4.5 }));
    assert.equal(narrower.code, 'ELIGIBLE');
    assert.deepEqual(narrower.effectiveRange, { minLevel: 4, maxLevel: 4.5 });

    const outsideNarrower = await controllerFor('ENFORCE', corridor, { player: 3.8, organizer: 4 })
      .evaluate(token, command({ minLevel: 4, maxLevel: 4.5 }));
    assert.equal(outsideNarrower.code, 'OUT_OF_RANGE');
  });
});

void test('a rule that does not intersect the corridor admits nobody', async () => {
  await withEnvironment(async () => {
    const disjoint = await controllerFor('ENFORCE', corridor, { player: 3, organizer: 4 })
      .evaluate(token, command({ minLevel: 6, maxLevel: 7 }));
    assert.equal(disjoint.code, 'RULE_OUTSIDE_CORRIDOR');
    assert.equal(disjoint.decision, 'DENY');
  });
});

void test('the corridor anchor is resolved by CUP, and a missing anchor fails closed', async () => {
  await withEnvironment(async () => {
    const calls: string[] = [];
    await controllerFor('ENFORCE', corridor, { player: 5, organizer: 5 }, calls)
      .evaluate(token, command());
    assert.deepEqual(calls, ['organizer', 'player'], 'the organizer level is read from CUP');

    const missing = await controllerFor('ENFORCE', corridor, { player: 5, organizer: null })
      .evaluate(token, command());
    assert.equal(missing.code, 'LEVEL_ANCHOR_UNAVAILABLE');
    assert.equal(missing.decision, 'DENY');
    assert.equal(missing.retryable, false);

    // A historical game without any organizer identity is not a silent ALLOW either.
    const anonymous = await controllerFor('ENFORCE', corridor, { player: 5, organizer: 5 })
      .evaluate(token, command({ organizerClientId: undefined, organizerPhone: undefined }));
    assert.equal(anonymous.code, 'LEVEL_ANCHOR_UNAVAILABLE');
    assert.equal(anonymous.decision, 'DENY');
  });
});

void test('a caller cannot move the corridor with its own numeric anchor', async () => {
  await withEnvironment(async () => {
    const pipe = new ValidationPipe({ transform: true, whitelist: true, forbidNonWhitelisted: true });
    await assert.rejects(
      pipe.transform(
        { ...command(), organizerLevel: 7 },
        { type: 'body', metatype: EvaluateGameEligibilityDto }
      ),
      /Bad Request/
    );
    await pipe.transform(command(), { type: 'body', metatype: EvaluateGameEligibilityDto });
  });
});

void test('OFF disables the new LEVEL veto and SHADOW never blocks', async () => {
  await withEnvironment(async () => {
    const off = await controllerFor('OFF', corridor, { player: 1, organizer: 4 })
      .evaluate(token, command());
    assert.equal(off.code, 'GUARD_DISABLED');
    assert.equal(off.decision, 'ALLOW');

    const shadow = await controllerFor('SHADOW', corridor, { player: 6, organizer: 4 })
      .evaluate(token, command());
    assert.equal(shadow.code, 'OUT_OF_RANGE');
    assert.equal(shadow.shadow, true);
    assert.equal(shadow.enforced, false);
  });
});

void test('without a stored corridor the previous individual-rule behaviour is preserved', async () => {
  await withEnvironment(async () => {
    const unscoped = await controllerFor('ENFORCE', null, { player: 6 })
      .evaluate(token, command());
    assert.equal(unscoped.code, 'UNRESTRICTED');
    assert.equal(unscoped.networkRange, null);
    assert.equal(unscoped.effectiveRange, null);
  });
});
