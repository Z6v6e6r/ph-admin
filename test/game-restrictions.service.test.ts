import 'reflect-metadata';
import assert = require('node:assert/strict');
import { test } from 'node:test';
import { BadRequestException, ConflictException, ServiceUnavailableException, UnauthorizedException } from '@nestjs/common';
import { Role } from '../src/common/rbac/role.enum';
import { GameRestrictionsRepository } from '../src/game-restrictions/game-restrictions.repository';
import { GameRestrictionsService } from '../src/game-restrictions/game-restrictions.service';
import {
  GAME_RESTRICTIONS_SETTINGS_ID,
  GameRestrictionsEventDocument,
  GameRestrictionsSettingsDocument,
  gameCorridorRange
} from '../src/game-restrictions/game-restrictions.types';

class FakeRepository {
  settings: GameRestrictionsSettingsDocument | null = null;
  events: GameRestrictionsEventDocument[] = [];
  failReads = false;
  failWrites = false;

  async connect(): Promise<void> {}

  async getSettings(): Promise<GameRestrictionsSettingsDocument | null> {
    if (this.failReads) throw new Error('fixture read failure');
    return this.settings ? JSON.parse(JSON.stringify(this.settings)) : null;
  }

  async eventByIdempotencyKey(key: string): Promise<GameRestrictionsEventDocument | null> {
    const value = this.events.find((event) => event.idempotencyKey === key);
    return value ? JSON.parse(JSON.stringify(value)) : null;
  }

  async listEvents(input: { before?: { at: string; id?: string }; limit: number }) {
    let rows = [...this.events].sort((left, right) =>
      right.occurredAt.localeCompare(left.occurredAt) || right.id.localeCompare(left.id)
    );
    if (input.before?.at) {
      const at = input.before.at;
      const id = input.before.id;
      rows = rows.filter((event) =>
        event.occurredAt < at || (event.occurredAt === at && (!id || event.id < id))
      );
    }
    return rows.slice(0, input.limit).map((event) => JSON.parse(JSON.stringify(event)));
  }

  async applyChange(input: {
    event: GameRestrictionsEventDocument;
    nextSettings: GameRestrictionsSettingsDocument;
    expectedRevision: number;
  }): Promise<'ok' | 'conflict' | 'duplicate'> {
    if (this.failWrites) throw new Error('fixture write failure');
    if (this.events.some((event) => event.idempotencyKey === input.event.idempotencyKey)) {
      return 'duplicate';
    }
    const currentRevision = this.settings?.revision ?? 0;
    if (currentRevision !== input.expectedRevision) return 'conflict';
    this.events.push(JSON.parse(JSON.stringify(input.event)));
    this.settings = JSON.parse(JSON.stringify(input.nextSettings));
    return 'ok';
  }
}

function serviceWith(repository: FakeRepository): GameRestrictionsService {
  return new GameRestrictionsService(repository as unknown as GameRestrictionsRepository);
}

function command(overrides: Partial<{ mode: string; corridor: any; expectedRevision: number; idempotencyKey: string; reason: string }> = {}) {
  return {
    mode: 'SHADOW',
    corridor: { lowerOffset: 0.5, upperOffset: 0.5 },
    expectedRevision: 0,
    idempotencyKey: 'game-test-key-0001',
    reason: 'Согласование коридора для пилота',
    ...overrides
  } as any;
}

function withEnv(values: Record<string, string | undefined>, run: () => Promise<void>): Promise<void> {
  const old = Object.fromEntries(Object.keys(values).map((key) => [key, process.env[key]]));
  for (const [key, value] of Object.entries(values)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  return run().finally(() => {
    for (const [key, previous] of Object.entries(old)) {
      if (previous === undefined) delete process.env[key];
      else process.env[key] = previous;
    }
  });
}

void test('corridor preview clamps at the canonical 1..7 scale and keeps inclusive bounds', () => {
  const lower = gameCorridorRange(1, { lowerOffset: 0.5, upperOffset: 0.5 });
  assert.ok(lower);
  assert.equal(lower?.minLevel, 1);
  assert.equal(lower?.maxLevel, 1.5);
  assert.equal(lower?.minGrade, 'D');
  assert.equal(lower?.clampedLower, true);
  const upper = gameCorridorRange(7, { lowerOffset: 0.5, upperOffset: 0.5 });
  assert.ok(upper);
  assert.equal(upper?.minLevel, 6.5);
  assert.equal(upper?.maxLevel, 7);
  assert.equal(upper?.clampedUpper, true);
  const inside = gameCorridorRange(4, { lowerOffset: 0.5, upperOffset: 1 });
  assert.ok(inside);
  assert.equal(inside?.minLevel, 3.5);
  assert.equal(inside?.maxLevel, 5);
  assert.equal(inside?.minGrade, 'C+');
  assert.equal(inside?.maxGrade, 'B+');
  assert.equal(inside?.clampedLower, false);
  assert.equal(gameCorridorRange(4, null), null);
  assert.equal(gameCorridorRange(0.99, { lowerOffset: 0.5, upperOffset: 0.5 }), null);
  assert.equal(gameCorridorRange(4, { lowerOffset: 7, upperOffset: 0.5 }), null);
});

void test('save persists the mode and corridor with revision, actor and an immutable event', async () => {
  await withEnv({ VIVA_TENANT_ID: 'iSkq6G', GAME_LEVEL_GUARD_MODE: 'off', GAME_RESTRICTIONS_ADMIN_ENABLED: 'true' }, async () => {
    const repository = new FakeRepository();
    const service = serviceWith(repository);
    const result = await service.save(command(), { id: 'admin-1', login: 'chief', roles: [Role.SUPER_ADMIN], stationIds: [], connectorRoutes: [] });
    assert.equal(result.changed, true);
    assert.equal(result.replayed, false);
    assert.equal(result.revision, 1);
    assert.equal(result.settings.mode, 'SHADOW');
    assert.deepEqual(result.settings.corridor, { lowerOffset: 0.5, upperOffset: 0.5 });
    assert.equal(result.settings.modeSource, 'SETTINGS');
    assert.equal(repository.settings?.mode, 'SHADOW');
    assert.equal(repository.settings?.revision, 1);
    assert.equal(repository.events.length, 1);
    assert.equal(repository.events[0].before, null);
    assert.equal(repository.events[0].after.mode, 'SHADOW');
    assert.equal(repository.events[0].actor.id, 'admin-1');
    assert.equal(repository.events[0].reason, 'Согласование коридора для пилота');
  });
});

void test('idempotent replay returns the original result and a reused key with different data conflicts', async () => {
  await withEnv({ VIVA_TENANT_ID: 'iSkq6G', GAME_LEVEL_GUARD_MODE: 'off' }, async () => {
    const repository = new FakeRepository();
    const service = serviceWith(repository);
    const first = await service.save(command());
    const replay = await service.save(command());
    assert.equal(replay.changed, false);
    assert.equal(replay.replayed, true);
    assert.equal(replay.revision, first.revision);
    assert.equal(repository.events.length, 1);
    await assert.rejects(
      () => service.save(command({ mode: 'ENFORCE' })),
      (error: unknown) => error instanceof ConflictException && (error.getResponse() as any).code === 'IDEMPOTENCY_KEY_REUSED'
    );
  });
});

void test('a replayed command returns the current settings, not the historical event snapshot', async () => {
  await withEnv({ VIVA_TENANT_ID: 'iSkq6G', GAME_LEVEL_GUARD_MODE: 'off' }, async () => {
    const repository = new FakeRepository();
    const service = serviceWith(repository);
    const first = await service.save(command());
    assert.equal(first.revision, 1);
    repository.settings = {
      _id: GAME_RESTRICTIONS_SETTINGS_ID,
      schemaVersion: 1,
      mode: 'ENFORCE',
      corridor: null,
      revision: 2,
      updatedAt: new Date().toISOString(),
      updatedBy: { id: 'another-admin' },
      lastEventId: 'another-event'
    };
    const replay = await service.save(command());
    assert.equal(replay.replayed, true);
    assert.equal(replay.changed, false);
    assert.equal(replay.revision, 2);
    assert.equal(replay.settings.mode, 'ENFORCE');
    assert.equal(replay.settings.corridor, null);
    assert.equal(replay.event?.after.mode, 'SHADOW');
  });
});

void test('a stale revision conflicts and an unchanged setting does not create an event', async () => {
  await withEnv({ VIVA_TENANT_ID: 'iSkq6G', GAME_LEVEL_GUARD_MODE: 'off' }, async () => {
    const repository = new FakeRepository();
    repository.settings = {
      _id: GAME_RESTRICTIONS_SETTINGS_ID,
      schemaVersion: 1,
      mode: 'SHADOW',
      corridor: { lowerOffset: 0.5, upperOffset: 0.5 },
      revision: 2,
      updatedAt: new Date().toISOString(),
      updatedBy: { id: 'previous' },
      lastEventId: 'previous-event'
    };
    const service = serviceWith(repository);
    await assert.rejects(
      () => service.save(command({ expectedRevision: 1, idempotencyKey: 'game-test-key-stale' })),
      (error: unknown) => error instanceof ConflictException && (error.getResponse() as any).code === 'GAME_RESTRICTIONS_REVISION_CONFLICT'
    );
    const unchanged = await service.save(command({ expectedRevision: 2, idempotencyKey: 'game-test-key-same' }));
    assert.equal(unchanged.changed, false);
    assert.equal(repository.events.length, 0);
  });
});

void test('validation rejects unauthorised modes, one-sided or out-of-scale corridors and short reasons', async () => {
  await withEnv({ VIVA_TENANT_ID: 'iSkq6G', GAME_LEVEL_GUARD_MODE: 'off' }, async () => {
    const service = serviceWith(new FakeRepository());
    for (const invalid of [
      command({ mode: 'ON' }),
      command({ corridor: { lowerOffset: 0.5 } }),
      command({ corridor: { lowerOffset: -0.1, upperOffset: 0.5 } }),
      command({ corridor: { lowerOffset: 0, upperOffset: 6.5 } }),
      command({ reason: 'short' }),
      command({ idempotencyKey: 'short' }),
      command({ expectedRevision: -1 }),
      // LEVEL-D04: ENFORCE without the network corridor would advertise an enforced
      // restriction while admitting everyone.
      command({ mode: 'ENFORCE', corridor: null })
    ]) {
      await assert.rejects(() => service.save(invalid), /Bad Request|must contain|must be|lowerOffset|upperOffset|ENFORCE/);
    }
    // OFF may keep or drop the corridor; ENFORCE with a corridor is accepted.
    await service.save(command({ mode: 'SHADOW', corridor: null, idempotencyKey: 'level-d04-shadow-key-01' }));
    await service.save(command({
      mode: 'ENFORCE',
      corridor: { lowerOffset: 0.5, upperOffset: 0.5 },
      expectedRevision: 1,
      idempotencyKey: 'level-d04-enforce-key-01',
      reason: 'LEVEL-D04 enforce with the network corridor'
    }));
  });
});

void test('rules expose the current mode and a preview for a personal cabinet without applying it to writes', async () => {
  await withEnv({ VIVA_TENANT_ID: 'iSkq6G', GAME_LEVEL_GUARD_MODE: 'off' }, async () => {
    const repository = new FakeRepository();
    repository.settings = {
      _id: GAME_RESTRICTIONS_SETTINGS_ID,
      schemaVersion: 1,
      mode: 'ENFORCE',
      corridor: { lowerOffset: 0.5, upperOffset: 0.5 },
      revision: 3,
      updatedAt: '2026-12-02T10:00:00.000Z',
      updatedBy: { id: 'admin-1' },
      lastEventId: 'event-3'
    };
    const service = serviceWith(repository);
    const rules = await service.rules('4');
    assert.equal(rules.mode, 'ENFORCE');
    assert.equal(rules.modeSource, 'SETTINGS');
    assert.equal(rules.enforced, true);
    assert.equal(rules.shadow, false);
    // LEVEL-D04: a configured corridor under ENFORCE now participates in the decision.
    assert.equal(rules.corridorApplied, true);
    assert.equal(rules.corridorEnforced, true);
    assert.equal(rules.networkScope, 'ALL_STATIONS');
    assert.deepEqual(rules.effectiveRange, {
      organizerLevel: 4,
      minLevel: 3.5,
      maxLevel: 4.5,
      minGrade: 'C+',
      maxGrade: 'B',
      clampedLower: false,
      clampedUpper: false
    });
    assert.equal((await service.rules()).effectiveRange, null);
    await assert.rejects(() => service.rules('7.1'), /organizerLevel/);
  });
});

void test('guard mode uses the CUP setting when present and environment otherwise, always reading it fresh', async () => {
  await withEnv({ VIVA_TENANT_ID: 'iSkq6G', GAME_LEVEL_GUARD_MODE: 'enforce' }, async () => {
    const repository = new FakeRepository();
    const service = serviceWith(repository);
    assert.deepEqual(await service.resolveGuardMode(), { mode: 'ENFORCE', source: 'ENVIRONMENT' });
    repository.settings = {
      _id: GAME_RESTRICTIONS_SETTINGS_ID,
      schemaVersion: 1,
      mode: 'SHADOW',
      corridor: null,
      revision: 1,
      updatedAt: new Date().toISOString(),
      updatedBy: { id: 'admin-1' },
      lastEventId: 'event-1'
    };
    assert.deepEqual(await service.resolveGuardMode(), { mode: 'SHADOW', source: 'SETTINGS' });
    repository.failReads = true;
    // LEVEL-D04: a previous read (even a fresh OFF) must not authorize an admission.
    await assert.rejects(
      () => service.resolveGuardMode(),
      (error: unknown) => error instanceof ServiceUnavailableException &&
        (error.getResponse() as any).code === 'GAME_RESTRICTIONS_MODE_UNAVAILABLE'
    );
  });
});

void test('an unreadable persisted setting fails closed even after a prior successful read', async () => {
  await withEnv({ VIVA_TENANT_ID: 'iSkq6G', GAME_LEVEL_GUARD_MODE: 'off' }, async () => {
    const repository = new FakeRepository();
    repository.settings = {
      _id: GAME_RESTRICTIONS_SETTINGS_ID,
      schemaVersion: 1,
      mode: 'ENFORCE',
      corridor: { lowerOffset: 0.5, upperOffset: 0.5 },
      revision: 1,
      updatedAt: new Date().toISOString(),
      updatedBy: { id: 'admin-1' },
      lastEventId: 'event-1'
    };
    repository.failReads = true;
    const service = serviceWith(repository);
    await assert.rejects(
      () => service.resolveGuardMode(),
      (error: unknown) => error instanceof ServiceUnavailableException &&
        (error.getResponse() as any).code === 'GAME_RESTRICTIONS_MODE_UNAVAILABLE'
    );
  });
  await withEnv({ VIVA_TENANT_ID: 'iSkq6G', GAME_LEVEL_GUARD_MODE: 'off' }, async () => {
    const repository = new FakeRepository();
    repository.settings = {
      _id: GAME_RESTRICTIONS_SETTINGS_ID,
      schemaVersion: 1,
      mode: 'ENFORCE',
      corridor: null,
      revision: 1,
      updatedAt: new Date().toISOString(),
      updatedBy: { id: 'admin-1' },
      lastEventId: 'event-1'
    };
    const service = serviceWith(repository);
    assert.deepEqual(await service.resolveGuardMode(), { mode: 'ENFORCE', source: 'SETTINGS' });
    repository.failReads = true;
    await assert.rejects(
      () => service.resolveGuardMode(),
      (error: unknown) => error instanceof ServiceUnavailableException &&
        (error.getResponse() as any).code === 'GAME_RESTRICTIONS_MODE_UNAVAILABLE'
    );
  });
});

void test('a stored CUP setting stays authoritative when the bootstrap environment value is invalid', async () => {
  await withEnv({ VIVA_TENANT_ID: 'iSkq6G', GAME_LEVEL_GUARD_MODE: 'maybe' }, async () => {
    const repository = new FakeRepository();
    repository.settings = {
      _id: GAME_RESTRICTIONS_SETTINGS_ID,
      schemaVersion: 1,
      mode: 'SHADOW',
      corridor: { lowerOffset: 0.5, upperOffset: 0.5 },
      revision: 1,
      updatedAt: new Date().toISOString(),
      updatedBy: { id: 'admin-1' },
      lastEventId: 'event-1'
    };
    const service = serviceWith(repository);
    const overview = await service.overview();
    assert.equal(overview.mode, 'SHADOW');
    assert.equal(overview.modeSource, 'SETTINGS');
    assert.equal(overview.flags.environmentModeValid, false);
    assert.equal((await service.rules('4')).mode, 'SHADOW');
    assert.deepEqual(await service.resolveGuardMode(), { mode: 'SHADOW', source: 'SETTINGS' });
  });
});

void test('invalid environment mode and an invalid stored mode fail closed', async () => {
  await withEnv({ VIVA_TENANT_ID: 'iSkq6G', GAME_LEVEL_GUARD_MODE: 'maybe' }, async () => {
    const service = serviceWith(new FakeRepository());
    await assert.rejects(
      () => service.resolveGuardMode(),
      (error: unknown) => error instanceof ServiceUnavailableException && (error.getResponse() as any).code === 'GAME_LEVEL_MODE_INVALID'
    );
  });
  await withEnv({ VIVA_TENANT_ID: 'iSkq6G', GAME_LEVEL_GUARD_MODE: 'off' }, async () => {
    const repository = new FakeRepository();
    repository.settings = {
      _id: GAME_RESTRICTIONS_SETTINGS_ID,
      schemaVersion: 1,
      mode: 'BROKEN' as any,
      corridor: null,
      revision: 1,
      updatedAt: new Date().toISOString(),
      updatedBy: { id: 'admin-1' },
      lastEventId: 'event-1'
    };
    const service = serviceWith(repository);
    await assert.rejects(
      () => service.resolveGuardMode(),
      (error: unknown) => error instanceof ServiceUnavailableException && (error.getResponse() as any).code === 'GAME_RESTRICTIONS_SETTINGS_INVALID'
    );
  });
});

void test('a corrupt stored corridor fails closed instead of being echoed', async () => {
  await withEnv({ VIVA_TENANT_ID: 'iSkq6G', GAME_LEVEL_GUARD_MODE: 'off' }, async () => {
    const repository = new FakeRepository();
    repository.settings = {
      _id: GAME_RESTRICTIONS_SETTINGS_ID,
      schemaVersion: 1,
      mode: 'SHADOW',
      corridor: { lowerOffset: '0.5', upperOffset: 0.5 } as any,
      revision: 1,
      updatedAt: new Date().toISOString(),
      updatedBy: { id: 'admin-1' },
      lastEventId: 'event-1'
    };
    const service = serviceWith(repository);
    for (const action of [
      () => service.overview(),
      () => service.rules('4'),
      () => service.resolveGuardMode()
    ]) {
      await assert.rejects(
        action,
        (error: unknown) => error instanceof ServiceUnavailableException &&
          (error.getResponse() as any).code === 'GAME_RESTRICTIONS_SETTINGS_INVALID'
      );
    }
  });
});

void test('integration token is server-only and protects the cabinet rules endpoint', async () => {
  await withEnv({
    VIVA_TENANT_ID: 'iSkq6G',
    GAME_LEVEL_GUARD_MODE: 'off',
    GAME_RESTRICTIONS_INTEGRATION_TOKEN: 'game-restrictions-test-token-0123456789'
  }, async () => {
    const service = serviceWith(new FakeRepository());
    await assert.rejects(() => service.assertIntegrationToken(undefined), UnauthorizedException);
    await assert.rejects(() => service.assertIntegrationToken('wrong-token'), UnauthorizedException);
    await service.assertIntegrationToken('game-restrictions-test-token-0123456789');
  });
  await withEnv({
    VIVA_TENANT_ID: 'iSkq6G',
    GAME_LEVEL_GUARD_MODE: 'off',
    GAME_RESTRICTIONS_INTEGRATION_TOKEN: 'short'
  }, async () => {
    const service = serviceWith(new FakeRepository());
    await assert.rejects(
      () => service.assertIntegrationToken('short'),
      (error: unknown) => error instanceof ServiceUnavailableException && (error.getResponse() as any).code === 'GAME_RESTRICTIONS_TOKEN_NOT_CONFIGURED'
    );
  });
});

void test('overview exposes the environment source until CUP saves the setting', async () => {
  await withEnv({
    VIVA_TENANT_ID: 'iSkq6G',
    GAME_LEVEL_GUARD_MODE: 'shadow',
    GAME_RESTRICTIONS_ADMIN_ENABLED: 'true'
  }, async () => {
    const repository = new FakeRepository();
    const service = serviceWith(repository);
    const initial = await service.overview();
    assert.equal(initial.mode, 'SHADOW');
    assert.equal(initial.modeSource, 'ENVIRONMENT');
    assert.equal(initial.revision, 0);
    assert.equal(initial.flags.adminEnabled, true);
    assert.equal(initial.flags.environmentMode, 'SHADOW');
    assert.equal(initial.scale.precision, 5);
    await service.save(command({ mode: 'OFF', corridor: null, idempotencyKey: 'game-test-key-overview' }));
    const saved = await service.overview();
    assert.equal(saved.mode, 'OFF');
    assert.equal(saved.modeSource, 'SETTINGS');
    assert.equal(saved.revision, 1);
    assert.equal(saved.corridor, null);
  });
});
