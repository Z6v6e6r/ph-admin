import 'reflect-metadata';
import assert = require('node:assert/strict');
import { createHmac } from 'node:crypto';
import { test } from 'node:test';
import { BadRequestException } from '@nestjs/common';
import { EvaluateGameEligibilityDto } from '../src/training-restrictions/dto/evaluate-game-eligibility.dto';
import { GameRestrictionsService } from '../src/game-restrictions/game-restrictions.service';
import { GameEligibilityController } from '../src/training-restrictions/game-eligibility.controller';
import { PlayerRatingsService } from '../src/player-ratings/player-ratings.service';
import {
  LEVEL_GAME_POLICY_CONTRACT,
  GameAdmissionKind,
  GameLevelCorridor,
  GameRestrictionMode
} from '../src/game-restrictions/game-restrictions.types';

const token = 'synthetic-d05-admission-token-for-unit-test';
const tenantId = 'fixture-tenant';
const verifiedAt = '2026-12-03T10:00:00.000Z';
const inviteReference = 'invite:fixture';
const promotionReference = 'waitlist:fixture-operation';
const oneStep: GameLevelCorridor = { lowerOffset: 1, upperOffset: 1 };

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

function command(overrides: Partial<EvaluateGameEligibilityDto> = {}): EvaluateGameEligibilityDto {
  return {
    tenantId,
    clientId: 'participant-client',
    requestId: 'd05-attempt',
    activityId: 'fixture-game',
    action: 'JOIN_GAME',
    phone: '79990000000',
    minLevel: 2,
    maxLevel: 3,
    policyContract: LEVEL_GAME_POLICY_CONTRACT,
    gameContext: {
      revision: '2',
      individualRuleState: 'RESOLVED'
    },
    ...overrides
  } as EvaluateGameEligibilityDto;
}

function proofFor(
  body: EvaluateGameEligibilityDto,
  kind: GameAdmissionKind,
  reference: string,
  at = verifiedAt
): string {
  return createHmac('sha256', token).update(JSON.stringify([
    'level-game-admission-v1',
    body.tenantId,
    body.activityId,
    body.action,
    body.clientId,
    body.phone ?? '',
    body.minLevel,
    body.maxLevel,
    body.gameContext!.revision,
    kind,
    reference,
    at,
    body.requestId
  ])).digest('hex');
}

function admitted(
  kind: GameAdmissionKind,
  overrides: Partial<EvaluateGameEligibilityDto> = {}
): EvaluateGameEligibilityDto {
  const body = command(overrides);
  const reference = kind === 'PERSONAL_INVITE' ? inviteReference : promotionReference;
  body.admissionContext = {
    kind,
    reference,
    verifiedAt,
    proof: proofFor(body, kind, reference)
  };
  return body;
}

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

void test('D05: a proved personal invitation admits outside the range without a level read', async () => {
  await withEnvironment(async () => {
    const calls: string[] = [];
    const body = admitted('PERSONAL_INVITE');
    const result = await controllerFor('ENFORCE', oneStep, { participant: 7 }, calls)
      .evaluate(token, body);

    assert.equal(result.code, 'ELIGIBLE');
    assert.equal(result.decision, 'ALLOW');
    assert.equal(result.enforced, true);
    assert.equal(result.player, null);
    assert.deepEqual(result.rule, { minLevel: 1, maxLevel: 4 });
    assert.deepEqual(result.effectiveRange, { minLevel: 1, maxLevel: 4 });
    assert.equal(result.corridorApplied, true);
    assert.equal(result.reason, 'PERSONAL_INVITE_LEVEL_EXEMPT');
    assert.deepEqual(result.admission, {
      kind: 'PERSONAL_INVITE',
      reference: inviteReference,
      verifiedAt
    });
    assert.deepEqual(calls, [], 'the invitation exception must not read the participant level');
    assert.equal(
      JSON.stringify(result).includes(body.admissionContext!.proof),
      false,
      'the HMAC proof must never be echoed'
    );
  });
});

void test('D05: a normal link or private game still checks the current level', async () => {
  await withEnvironment(async () => {
    const calls: string[] = [];
    const body = command({ phone: '79990000000' });
    const result = await controllerFor('ENFORCE', oneStep, { participant: 7 }, calls)
      .evaluate(token, body);

    assert.equal(result.code, 'OUT_OF_RANGE');
    assert.equal(result.decision, 'DENY');
    assert.equal(result.player?.level, 7);
    assert.equal(result.admission, undefined);
    assert.deepEqual(calls, ['participant-client']);
  });
});

void test('D05: WAITLIST admission checks the level of the new record', async () => {
  await withEnvironment(async () => {
    const calls: string[] = [];
    const controller = controllerFor('ENFORCE', oneStep, { participant: 5 }, calls);

    // A new JOIN is the admission into the queue and is level-checked.
    const denied = await controller.evaluate(token, command());
    assert.equal(denied.code, 'OUT_OF_RANGE');
    assert.equal(denied.decision, 'DENY');
    assert.deepEqual(calls, ['participant-client']);

    const inside = await controllerFor('ENFORCE', oneStep, { participant: 3 }, calls)
      .evaluate(token, command());
    assert.equal(inside.code, 'ELIGIBLE');
    assert.deepEqual(inside.player, { level: 3, grade: 'C' });
  });
});

void test('D05: promotion of the accepted record continues without a repeat level veto', async () => {
  await withEnvironment(async () => {
    const calls: string[] = [];
    const body = admitted('ACCEPTED_WAITLIST_PROMOTION', {
      action: 'PROMOTE_GAME_WAITLIST',
      // The participant is now outside the range; continuity must not re-check it.
      clientId: 'accepted-waitlist-record'
    });
    const result = await controllerFor('ENFORCE', oneStep, { participant: 7 }, calls)
      .evaluate(token, body);

    assert.equal(result.code, 'ELIGIBLE');
    assert.equal(result.decision, 'ALLOW');
    assert.equal(result.player, null);
    assert.equal(result.reason, 'ACCEPTED_WAITLIST_CONTINUITY');
    assert.deepEqual(result.admission, {
      kind: 'ACCEPTED_WAITLIST_PROMOTION',
      reference: promotionReference,
      verifiedAt
    });
    assert.deepEqual(result.rule, { minLevel: 1, maxLevel: 4 });
    assert.deepEqual(calls, [], 'accepted promotion must not read the level again');
  });
});

void test('D05: accepted promotion continues even when the range became unreadable', async () => {
  await withEnvironment(async () => {
    const calls: string[] = [];
    const body = command({
      action: 'PROMOTE_GAME_WAITLIST',
      minLevel: null,
      maxLevel: null,
      gameContext: { revision: '2', individualRuleState: 'UNRESOLVED' }
    });
    body.admissionContext = {
      kind: 'ACCEPTED_WAITLIST_PROMOTION',
      reference: promotionReference,
      verifiedAt,
      proof: proofFor(body, 'ACCEPTED_WAITLIST_PROMOTION', promotionReference)
    };

    const result = await controllerFor('ENFORCE', oneStep, { participant: 1 }, calls)
      .evaluate(token, body);
    assert.equal(result.code, 'ELIGIBLE');
    assert.equal(result.decision, 'ALLOW');
    assert.equal(result.player, null);
    assert.equal(result.rule, null);
    assert.equal(result.corridorApplied, false);
    assert.equal(result.reason, 'ACCEPTED_WAITLIST_CONTINUITY');
    assert.deepEqual(calls, []);
  });
});

void test('D05: action=PROMOTE alone is not an accepted record', async () => {
  await withEnvironment(async () => {
    const calls: string[] = [];
    const code = await rejectedCode(
      controllerFor('ENFORCE', oneStep, { participant: 3 }, calls)
        .evaluate(token, command({ action: 'PROMOTE_GAME_WAITLIST' }))
    );
    assert.equal(code, 'ADMISSION_CONTEXT_REQUIRED');
    assert.deepEqual(calls, [], 'a bare PROMOTE must not be silently re-evaluated');
  });
});

void test('D05: a forged, replayed or cross-attempt proof is refused', async () => {
  await withEnvironment(async () => {
    const controller = controllerFor('ENFORCE', oneStep, { participant: 7 });
    const valid = admitted('PERSONAL_INVITE');

    const forged = admitted('PERSONAL_INVITE');
    forged.admissionContext!.proof = '0'.repeat(64);
    assert.equal(await rejectedCode(controller.evaluate(token, forged)), 'ADMISSION_PROOF_INVALID');

    const otherClient = admitted('PERSONAL_INVITE', { clientId: 'other-client' });
    otherClient.clientId = 'participant-client';
    assert.equal(await rejectedCode(controller.evaluate(token, otherClient)), 'ADMISSION_PROOF_INVALID');

    const otherGame = admitted('PERSONAL_INVITE', { activityId: 'other-game' });
    otherGame.activityId = 'fixture-game';
    assert.equal(await rejectedCode(controller.evaluate(token, otherGame)), 'ADMISSION_PROOF_INVALID');

    const otherPhone = admitted('PERSONAL_INVITE', { phone: '79991111111' });
    otherPhone.phone = '79990000000';
    assert.equal(await rejectedCode(controller.evaluate(token, otherPhone)), 'ADMISSION_PROOF_INVALID');

    const otherRange = admitted('PERSONAL_INVITE', { minLevel: 3, maxLevel: 4 });
    otherRange.minLevel = 2;
    assert.equal(await rejectedCode(controller.evaluate(token, otherRange)), 'ADMISSION_PROOF_INVALID');

    const otherAttempt = admitted('PERSONAL_INVITE', { requestId: 'other-attempt' });
    otherAttempt.requestId = valid.requestId;
    assert.equal(await rejectedCode(controller.evaluate(token, otherAttempt)), 'ADMISSION_PROOF_INVALID');
  });
});

void test('D05: the proof is bound to the opaque reference and the game revision', async () => {
  await withEnvironment(async () => {
    const controller = controllerFor('ENFORCE', oneStep, { participant: 7 });

    const otherReference = admitted('PERSONAL_INVITE');
    otherReference.admissionContext!.reference = 'invite:different';
    assert.equal(
      await rejectedCode(controller.evaluate(token, otherReference)),
      'ADMISSION_PROOF_INVALID'
    );

    const otherRevision = admitted('PERSONAL_INVITE');
    otherRevision.gameContext!.revision = '3';
    assert.equal(
      await rejectedCode(controller.evaluate(token, otherRevision)),
      'ADMISSION_PROOF_INVALID'
    );

    // Same body twice is a replay of one bound attempt, not a reusable capability. The
    // evaluator is stateless and the writer owns operation idempotency.
    const replay = admitted('PERSONAL_INVITE');
    const first = await controller.evaluate(token, replay);
    const second = await controller.evaluate(token, replay);
    assert.equal(first.code, 'ELIGIBLE');
    assert.equal(second.code, 'ELIGIBLE');
    assert.deepEqual(first.admission, second.admission);
  });
});

void test('D05: verifiedAt must be the single canonical millisecond form', async () => {
  await withEnvironment(async () => {
    const body = command();
    body.admissionContext = {
      kind: 'PERSONAL_INVITE',
      reference: inviteReference,
      // A 20-character timestamp is the same instant but a different signed string.
      verifiedAt: '2026-12-03T10:00:00Z',
      proof: ''
    };
    body.admissionContext.proof = proofFor(
      body,
      'PERSONAL_INVITE',
      inviteReference,
      '2026-12-03T10:00:00Z'
    );
    assert.equal(
      await rejectedCode(controllerFor('ENFORCE', oneStep, { participant: 7 }).evaluate(token, body)),
      'ADMISSION_CONTEXT_INVALID'
    );
  });
});

void test('D05: a proved exception still works with an unreadable range or missing corridor', async () => {
  await withEnvironment(async () => {
    const inviteUnresolved = command({
      minLevel: null,
      maxLevel: null,
      gameContext: { revision: '2', individualRuleState: 'UNRESOLVED' }
    });
    inviteUnresolved.admissionContext = {
      kind: 'PERSONAL_INVITE',
      reference: inviteReference,
      verifiedAt,
      proof: proofFor(inviteUnresolved, 'PERSONAL_INVITE', inviteReference)
    };
    const unresolvedCalls: string[] = [];
    const unresolved = await controllerFor('ENFORCE', oneStep, { participant: 7 }, unresolvedCalls)
      .evaluate(token, inviteUnresolved);
    assert.equal(unresolved.code, 'ELIGIBLE');
    assert.equal(unresolved.rule, null);
    assert.equal(unresolved.reason, 'PERSONAL_INVITE_LEVEL_EXEMPT');
    assert.deepEqual(unresolvedCalls, []);

    const inviteNoCorridor = admitted('PERSONAL_INVITE');
    const corridorCalls: string[] = [];
    const noCorridor = await controllerFor('ENFORCE', null, { participant: 7 }, corridorCalls)
      .evaluate(token, inviteNoCorridor);
    assert.equal(noCorridor.code, 'ELIGIBLE');
    assert.equal(noCorridor.rule, null);
    assert.equal(noCorridor.corridorApplied, false);
    assert.deepEqual(corridorCalls, []);

    // The same missing corridor is still a fail-closed error for a normal JOIN.
    const normal = await controllerFor('ENFORCE', null, { participant: 3 })
      .evaluate(token, command());
    assert.equal(normal.code, 'SOURCE_UNAVAILABLE');
    assert.equal(normal.reason, 'GAME_CONTEXT_UNRESOLVED');
  });
});

void test('D05: a bare PROMOTE remains refused under OFF and G02', async () => {
  await withEnvironment(async () => {
    const offCalls: string[] = [];
    const off = await rejectedCode(
      controllerFor('OFF', oneStep, { participant: 7 }, offCalls)
        .evaluate(token, command({ action: 'PROMOTE_GAME_WAITLIST' }))
    );
    assert.equal(off, 'ADMISSION_CONTEXT_REQUIRED');
    assert.deepEqual(offCalls, []);

    const g02Calls: string[] = [];
    const g02 = await rejectedCode(
      controllerFor('ENFORCE', oneStep, { participant: 7 }, g02Calls)
        .evaluate(token, command({
          action: 'PROMOTE_GAME_WAITLIST',
          minLevel: null,
          maxLevel: null
        }))
    );
    assert.equal(g02, 'ADMISSION_CONTEXT_REQUIRED');
    assert.deepEqual(g02Calls, []);
  });
});

void test('D05: admission kind must match the action and the invite must bind a phone', async () => {
  await withEnvironment(async () => {
    const controller = controllerFor('ENFORCE', oneStep, { participant: 3 });

    const promoteInvite = admitted('PERSONAL_INVITE', { action: 'PROMOTE_GAME_WAITLIST' });
    assert.equal(
      await rejectedCode(controller.evaluate(token, promoteInvite)),
      'ADMISSION_CONTEXT_INVALID'
    );

    const joinPromotion = admitted('ACCEPTED_WAITLIST_PROMOTION', { action: 'JOIN_GAME' });
    assert.equal(
      await rejectedCode(controller.evaluate(token, joinPromotion)),
      'ADMISSION_CONTEXT_INVALID'
    );

    const createAdmission = admitted('PERSONAL_INVITE', { action: 'CREATE_GAME' });
    assert.equal(
      await rejectedCode(controller.evaluate(token, createAdmission)),
      'ADMISSION_CONTEXT_INVALID'
    );

    const noPhone = admitted('PERSONAL_INVITE');
    delete noPhone.phone;
    noPhone.admissionContext!.proof = proofFor(noPhone, 'PERSONAL_INVITE', inviteReference);
    assert.equal(
      await rejectedCode(controller.evaluate(token, noPhone)),
      'ADMISSION_CONTEXT_INVALID'
    );
  });
});

void test('D05: an admission context without the v2 marker never reaches the legacy branch', async () => {
  await withEnvironment(async () => {
    const body = admitted('PERSONAL_INVITE');
    const legacy = { ...body, policyContract: undefined, gameContext: undefined };
    assert.equal(
      await rejectedCode(
        controllerFor('ENFORCE', oneStep, { participant: 7 }).evaluate(token, legacy as EvaluateGameEligibilityDto)
      ),
      'POLICY_CONTRACT_REQUIRED'
    );
  });
});

void test('D05: explicit null or malformed context fails closed, not with a runtime error', async () => {
  await withEnvironment(async () => {
    const controller = controllerFor('ENFORCE', oneStep, { participant: 3 });

    const joinWithoutContext = command();
    (joinWithoutContext as { admissionContext?: unknown }).admissionContext = null;
    const join = await controller.evaluate(token, joinWithoutContext);
    assert.equal(join.code, 'ELIGIBLE');
    assert.equal(join.admission, undefined);

    const promoteWithoutContext = command({ action: 'PROMOTE_GAME_WAITLIST' });
    (promoteWithoutContext as { admissionContext?: unknown }).admissionContext = null;
    assert.equal(
      await rejectedCode(controller.evaluate(token, promoteWithoutContext)),
      'ADMISSION_CONTEXT_REQUIRED'
    );

    const badReference = admitted('PERSONAL_INVITE');
    (badReference.admissionContext as { reference: unknown }).reference = null;
    assert.equal(
      await rejectedCode(controller.evaluate(token, badReference)),
      'ADMISSION_CONTEXT_INVALID'
    );

    const badVerifiedAt = admitted('PERSONAL_INVITE');
    (badVerifiedAt.admissionContext as { verifiedAt: unknown }).verifiedAt = 123;
    assert.equal(
      await rejectedCode(controller.evaluate(token, badVerifiedAt)),
      'ADMISSION_CONTEXT_INVALID'
    );
  });
});

void test('D05: OFF and G02 keep their accepted semantics with a valid admission context', async () => {
  await withEnvironment(async () => {
    const offCalls: string[] = [];
    const off = await controllerFor('OFF', oneStep, { participant: 7 }, offCalls)
      .evaluate(token, admitted('PERSONAL_INVITE'));
    assert.equal(off.code, 'GUARD_DISABLED');
    assert.equal(off.decision, 'ALLOW');
    assert.equal(off.admission, undefined);
    assert.deepEqual(offCalls, []);

    const g02Calls: string[] = [];
    const g02Body = admitted('PERSONAL_INVITE', { minLevel: null, maxLevel: null });
    const g02 = await controllerFor('ENFORCE', oneStep, { participant: 7 }, g02Calls)
      .evaluate(token, g02Body);
    assert.equal(g02.code, 'UNRESTRICTED');
    assert.equal(g02.decision, 'ALLOW');
    assert.equal(g02.admission, undefined);
    assert.deepEqual(g02Calls, []);
  });
});

void test('D05: SHADOW observes the exception without vetoing', async () => {
  await withEnvironment(async () => {
    const calls: string[] = [];
    const result = await controllerFor('SHADOW', oneStep, { participant: 7 }, calls)
      .evaluate(token, admitted('PERSONAL_INVITE'));
    assert.equal(result.decision, 'ALLOW');
    assert.equal(result.shadow, true);
    assert.equal(result.enforced, false);
    assert.equal(result.reason, 'PERSONAL_INVITE_LEVEL_EXEMPT');
    assert.deepEqual(calls, []);
  });
});
