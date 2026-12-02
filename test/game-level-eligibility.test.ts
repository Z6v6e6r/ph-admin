import 'reflect-metadata';
import assert = require('node:assert/strict');
import { test } from 'node:test';
import { ConflictException, ValidationPipe } from '@nestjs/common';
import { EvaluateGameEligibilityDto } from '../src/training-restrictions/dto/evaluate-game-eligibility.dto';
import { GameRestrictionsService } from '../src/game-restrictions/game-restrictions.service';
import { GameEligibilityController } from '../src/training-restrictions/game-eligibility.controller';
import { PlayerRatingsService } from '../src/player-ratings/player-ratings.service';

const fixtureToken = 'synthetic-game-token-for-unit-test';
const command: EvaluateGameEligibilityDto = {
  tenantId: 'fixture-tenant', clientId: 'fixture-client', requestId: 'fixture-attempt', activityId: 'fixture-game',
  action: 'JOIN_GAME', minLevel: 5.5, maxLevel: 7,
};

function environmentModeService(): GameRestrictionsService {
  return {
    async resolveGuardSettings() {
      const raw = (process.env.GAME_LEVEL_GUARD_MODE || 'off').toLowerCase();
      if (!['off', 'shadow', 'enforce'].includes(raw)) throw new Error('GAME_LEVEL_MODE_INVALID');
      // No stored CUP setting: the bootstrap mode applies and no network corridor exists.
      return {
        mode: raw.toUpperCase() as 'OFF' | 'SHADOW' | 'ENFORCE',
        corridor: null,
        revision: 0,
        source: 'ENVIRONMENT' as const
      };
    },
  } as unknown as GameRestrictionsService;
}

void test('game adapter reuses the canonical reader and distinguishes refusal, failure and both modes', async () => {
  const fixtures = { VIVA_TENANT_ID: command.tenantId, GAME_ELIGIBILITY_INTEGRATION_TOKEN: fixtureToken,
    GAME_LEVEL_GUARD_MODE: 'enforce' };
  const old = Object.fromEntries(Object.keys(fixtures).map(key => [key, process.env[key]]));
  Object.assign(process.env, fixtures);
  try {
    let value: number | Error | null = 5.5;
    let reads = 0;
    const controller = new GameEligibilityController({
      async resolveCanonicalLevelByIdentity(input: { clientId?: string; phone: string }) {
        reads += 1;
        assert.equal(input.clientId, command.clientId);
        if (value instanceof Error) throw value;
        return value === null ? null : { ratingNumeric: value };
      },
    } as PlayerRatingsService, environmentModeService());
    await assert.rejects(controller.evaluate('wrong-token', command), /Unauthorized/);
    await assert.rejects(controller.evaluate(fixtureToken, { ...command, tenantId: 'foreign-tenant' }), /Forbidden/);
    assert.equal(reads, 0);
    for (const boundary of [5.5, 6.8, 7]) {
      value = boundary;
      const result = await controller.evaluate(fixtureToken, command);
      assert.equal(result.code, 'ELIGIBLE');
      assert.equal(result.activityId, command.activityId);
      assert.equal(result.player?.grade, 'A');
    }
    value = 5.49999;
    assert.equal((await controller.evaluate(fixtureToken, command)).code, 'OUT_OF_RANGE');
    value = null;
    assert.equal((await controller.evaluate(fixtureToken, command)).code, 'LEVEL_UNKNOWN');
    value = new Error('fixture reader failure');
    assert.equal((await controller.evaluate(fixtureToken, command)).code, 'SOURCE_UNAVAILABLE');
    value = new ConflictException();
    assert.equal((await controller.evaluate(fixtureToken, command)).code, 'LEVEL_IDENTITY_CONFLICT');
    const before = reads;
    assert.equal((await controller.evaluate(fixtureToken, { ...command, minLevel: null, maxLevel: null })).code,
      'UNRESTRICTED');
    assert.equal(reads, before);
    process.env.GAME_LEVEL_GUARD_MODE = 'shadow';
    const shadow = await controller.evaluate(fixtureToken, command);
    assert.equal(shadow.enforced, false);
    assert.equal(shadow.shadow, true);
    process.env.GAME_LEVEL_GUARD_MODE = 'off';
    assert.equal((await controller.evaluate(fixtureToken, command)).code, 'GUARD_DISABLED');
    assert.equal(reads, before + 1);
  } finally {
    for (const [key, previous] of Object.entries(old)) {
      if (previous === undefined) delete process.env[key];
      else process.env[key] = previous;
    }
  }
});

void test('the persisted CUP mode overrides the environment mode without changing the transport contract', async () => {
  const old = {
    token: process.env.GAME_ELIGIBILITY_INTEGRATION_TOKEN,
    tenant: process.env.VIVA_TENANT_ID,
    guardMode: process.env.GAME_LEVEL_GUARD_MODE
  };
  process.env.GAME_ELIGIBILITY_INTEGRATION_TOKEN = fixtureToken;
  process.env.VIVA_TENANT_ID = command.tenantId;
  process.env.GAME_LEVEL_GUARD_MODE = 'enforce';
  try {
    const controller = new GameEligibilityController(
      { async resolveCanonicalLevelByIdentity() { return { ratingNumeric: 5.5 }; } } as unknown as PlayerRatingsService,
      { async resolveGuardSettings() { return { mode: 'SHADOW' as const, corridor: null, revision: 3, source: 'SETTINGS' as const }; } } as unknown as GameRestrictionsService
    );
    const result = await controller.evaluate(fixtureToken, command);
    assert.equal(result.decision, 'ALLOW');
    assert.equal(result.enforced, false);
    assert.equal(result.shadow, true);
    assert.equal(result.code, 'ELIGIBLE');
  } finally {
    if (old.token === undefined) delete process.env.GAME_ELIGIBILITY_INTEGRATION_TOKEN;
    else process.env.GAME_ELIGIBILITY_INTEGRATION_TOKEN = old.token;
    if (old.tenant === undefined) delete process.env.VIVA_TENANT_ID;
    else process.env.VIVA_TENANT_ID = old.tenant;
    if (old.guardMode === undefined) delete process.env.GAME_LEVEL_GUARD_MODE;
    else process.env.GAME_LEVEL_GUARD_MODE = old.guardMode;
  }
});

void test('transport rejects missing, one-sided, noncanonical and additional bounds', async () => {
  const pipe = new ValidationPipe({ transform: true, whitelist: true, forbidNonWhitelisted: true });
  const transform = (body: object) => pipe.transform(body, { type: 'body', metatype: EvaluateGameEligibilityDto });
  await transform(command);
  await transform({ ...command, minLevel: null, maxLevel: null });
  for (const malformed of [{ minLevel: undefined }, { minLevel: null }, { minLevel: '5.5' },
    { minLevel: 5.500001 }, { maxLevel: 8 }, { allowed: true }]) {
    await assert.rejects(transform({ ...command, ...malformed }), /Bad Request/);
  }
});
