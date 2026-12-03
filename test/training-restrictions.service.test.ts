import * as assert from 'node:assert/strict';
import { ConflictException } from '@nestjs/common';
import { TrainingRestrictionsService } from '../src/training-restrictions/training-restrictions.service';
import { TrainingTypeCatalogService } from '../src/training-restrictions/training-type-catalog.service';
import {
  TrainingLevelRuleDocument,
  TrainingLevelRuleEventDocument,
  TrainingTypeCatalogEntry,
  readTrainingRestrictionsFlags
} from '../src/training-restrictions/training-restrictions.types';

const actor = { id: 'admin-1', login: 'chief', roles: ['SUPER_ADMIN'] as never[], stationIds: [], connectorRoutes: [] };

function restoreEnv(snapshot: NodeJS.ProcessEnv): void {
  for (const key of Object.keys(process.env)) {
    if (!(key in snapshot)) delete process.env[key];
  }
  Object.assign(process.env, snapshot);
}

async function withEnv<T>(values: Record<string, string | undefined>, fn: () => Promise<T> | T): Promise<T> {
  const snapshot = { ...process.env };
  for (const [key, value] of Object.entries(values)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  try {
    return await fn();
  } finally {
    restoreEnv(snapshot);
  }
}

type Harness = {
  service: TrainingRestrictionsService;
  catalog: TrainingTypeCatalogService;
  repo: any;
  rules: Map<number, TrainingLevelRuleDocument>;
  events: TrainingLevelRuleEventDocument[];
  getRevision: () => number;
  setLevel: (level: number | null) => void;
  setTypes: (types: TrainingTypeCatalogEntry[]) => void;
  failRulesRead: boolean;
  failLevelRead: boolean;
  duplicateWrites: boolean;
};

async function makeHarness(): Promise<Harness> {
  const rules = new Map<number, TrainingLevelRuleDocument>();
  const events: TrainingLevelRuleEventDocument[] = [];
  let revision = 0;
  let level: number | null = 3;
  let types: TrainingTypeCatalogEntry[] = [
    { typeId: 605, name: 'Падел групповая тренировка', format: 'GROUP', deleted: false, showToUser: true, directionCount: 24 },
    { typeId: 847, name: 'Игра+Тренер', format: 'GROUP', deleted: false, showToUser: true, directionCount: 10 },
    { typeId: 599, name: 'Игра в падел', format: 'PERSONAL', deleted: false, showToUser: true, directionCount: 0 },
    { typeId: 491, name: 'Футбольная Академия', format: 'GROUP', deleted: true, showToUser: true, directionCount: 3 }
  ];
  let failRulesRead = false;
  let failLevelRead = false;
  let duplicateWrites = false;
  const snapshots = new Map<string, any>();

  const repo: any = {
    connect: async () => undefined,
    close: async () => undefined,
    listRules: async () => Array.from(rules.values()),
    ruleByTypeId: async (typeId: number) => {
      if (failRulesRead) throw new Error('rules read failed');
      return rules.get(typeId) ?? null;
    },
    meta: async () => ({ _id: 'ruleset', revision, updatedAt: new Date(0).toISOString() }),
    eventByIdempotencyKey: async (key: string) => events.find((event) => event.idempotencyKey === key) ?? null,
    listEvents: async (filter: { typeId?: number; before?: { at: string; id?: string }; limit: number }) => {
      let rows = events.slice();
      if (filter.typeId !== undefined) rows = rows.filter((event) => event.typeId === filter.typeId);
      if (filter.before?.at) {
        const at = filter.before.at;
        const id = filter.before.id;
        rows = rows.filter((event) => event.occurredAt < at || (event.occurredAt === at && Boolean(id) && event.id < String(id)));
      }
      rows.sort((left, right) => right.occurredAt.localeCompare(left.occurredAt) || right.id.localeCompare(left.id));
      return rows.slice(0, filter.limit);
    },
    applyRuleChange: async (input: {
      event: TrainingLevelRuleEventDocument;
      nextRule: TrainingLevelRuleDocument | null;
      typeId: number;
      expectedRevision: number;
    }) => {
      if (revision !== input.expectedRevision) return 'conflict';
      events.push(input.event);
      if (input.nextRule) rules.set(input.typeId, input.nextRule);
      else rules.delete(input.typeId);
      revision = input.event.revisionAfter;
      return duplicateWrites ? 'duplicate' : 'ok';
    },
    saveCatalog: async (snapshot: any) => {
      snapshots.set(snapshot.tenantId, snapshot);
    },
    markCatalogRefreshFailed: async (tenantId: string, failure: any) => {
      const snapshot = snapshots.get(tenantId);
      if (snapshot) snapshots.set(tenantId, { ...snapshot, refreshFailure: failure });
    },
    latestCatalog: async (tenantId: string) => snapshots.get(tenantId) ?? null,
    isDuplicateKey: () => false
  };

  const viva: any = {
    listExerciseTypes: async () => ({
      observedAt: new Date().toISOString(),
      request: { method: 'GET', path: '/api/v1/exercises/types', query: '?page=0&size=500' },
      types
    })
  };

  const playerRatings: any = {
    resolveCanonicalLevelByIdentity: async () => {
      if (failLevelRead) throw new Error('rating store down');
      if (level === null) return null;
      return { playerKey: 'player:1', clientId: 'client-1', levelLabel: String(level), ratingNumeric: level };
    }
  };

  const catalog = new TrainingTypeCatalogService(repo, viva);
  const service = new TrainingRestrictionsService(repo, catalog, playerRatings);
  await catalog.refreshCatalog();
  return {
    service,
    catalog,
    repo,
    rules,
    events,
    getRevision: () => revision,
    setLevel: (value) => { level = value; },
    setTypes: (value) => { types = value; },
    get failRulesRead() { return failRulesRead; },
    set failRulesRead(value) { failRulesRead = value; },
    get failLevelRead() { return failLevelRead; },
    set failLevelRead(value) { failLevelRead = value; },
    get duplicateWrites() { return duplicateWrites; },
    set duplicateWrites(value) { duplicateWrites = value; }
  };
}

function baseRange(idempotencyKey: string, expectedRevision: number) {
  return { minLevel: 2, maxLevel: 4, expectedRevision, idempotencyKey, reason: 'Ограничение по уровню для группы D+..B' };
}

async function main(): Promise<void> {
  await withEnv({ TRAINING_LEVEL_GUARD_ENABLED: undefined, TRAINING_LEVEL_GUARD_SHADOW: undefined }, async () => {
    const h = await makeHarness();
    const result = await h.service.evaluate({ vivaTypeId: 605, clientId: 'client-1' });
    assert.equal(result.decision, 'ALLOW');
    assert.equal(result.code, 'GUARD_DISABLED');
    assert.equal(result.enforced, false);
  });

  await withEnv({ TRAINING_LEVEL_GUARD_ENABLED: 'true', TRAINING_LEVEL_GUARD_SHADOW: undefined }, async () => {
    const h = await makeHarness();
    const unrestricted = await h.service.evaluate({ vivaTypeId: 605, clientId: 'client-1' });
    assert.equal(unrestricted.decision, 'ALLOW');
    assert.equal(unrestricted.code, 'UNRESTRICTED', 'new Viva type without a rule stays unrestricted');
    assert.equal(unrestricted.enforced, true);

    const changed = await h.service.setRange(605, baseRange('set-key-0001', 0), actor as any);
    assert.equal(changed.changed, true);
    assert.equal(changed.revision, 1);
    assert.equal(changed.rule?.minGrade, 'D+');
    assert.equal(changed.rule?.maxGrade, 'B');
    assert.equal(changed.event?.actor.id, 'admin-1', 'actor comes from the authenticated user');
    assert.equal(h.events.length, 1);
    assert.equal(h.getRevision(), 1);

    const atMin = await h.service.evaluate({ vivaTypeId: 605, clientId: 'client-1' });
    assert.equal(atMin.decision, 'ALLOW');
    assert.equal(atMin.code, 'ELIGIBLE');

    h.setLevel(4);
    assert.equal((await h.service.evaluate({ vivaTypeId: 605, clientId: 'client-1' })).decision, 'ALLOW');

    h.setLevel(1.99);
    const below = await h.service.evaluate({ vivaTypeId: 605, clientId: 'client-1' });
    assert.equal(below.decision, 'DENY');
    assert.equal(below.code, 'OUT_OF_RANGE');
    assert.deepEqual(below.rule, { minLevel: 2, maxLevel: 4 });

    h.setLevel(4.01);
    assert.equal((await h.service.evaluate({ vivaTypeId: 605, clientId: 'client-1' })).code, 'OUT_OF_RANGE');

    h.setLevel(3);
    assert.equal((await h.service.evaluate({ vivaTypeId: 605, phone: '+7 999 000-00-00' })).code, 'ELIGIBLE');

    h.setLevel(null);
    assert.equal((await h.service.evaluate({ vivaTypeId: 605, clientId: 'client-1' })).code, 'LEVEL_UNKNOWN');

    h.repo.ruleByTypeId = async () => { throw new Error('rules read failed'); };
    const unavailable = await h.service.evaluate({ vivaTypeId: 605, clientId: 'client-1' });
    assert.equal(unavailable.decision, 'DENY');
    assert.equal(unavailable.code, 'SOURCE_UNAVAILABLE');
    assert.equal(unavailable.retryable, true);
    h.repo.ruleByTypeId = async (typeId: number) => h.rules.get(typeId) ?? null;

    const conflict = await withEnv({ TRAINING_LEVEL_GUARD_ENABLED: 'true' }, async () => {
      h.setLevel(3);
      return h.service.setRange(605, { ...baseRange('set-key-0002', 0), minLevel: 1, maxLevel: 2 }, actor as any)
        .then(() => null)
        .catch((error) => error);
    });
    assert.ok(conflict instanceof ConflictException);
    assert.equal((conflict as any).getStatus(), 409);
    assert.equal(h.events.length, 1, 'revision conflict does not write an event');

    const replay = await h.service.setRange(605, baseRange('set-key-0001', 0), actor as any);
    assert.equal(replay.replayed, true);
    assert.equal(replay.changed, false);
    assert.equal(h.events.length, 1, 'idempotent replay does not duplicate the event');

    const reused = await h.service.setRange(605, { ...baseRange('set-key-0001', 1), minLevel: 1, maxLevel: 1 }, actor as any);
    assert.equal(reused.replayed, true, 'a repeated idempotency key returns the original result');
    assert.equal(reused.rule?.minLevel, 2, 'the original range is never overwritten by a replay');
    assert.equal(h.events.length, 1);
    const reusedOtherType = await h.service.setRange(847, baseRange('set-key-0001', 1), actor as any)
      .then(() => null)
      .catch((error) => error);
    assert.ok(reusedOtherType instanceof ConflictException, 'an idempotency key cannot be reused for another type');

    const overview = await h.service.overview();
    assert.equal(overview.revision, 1);
    assert.equal(overview.scale.min, 1);
    assert.equal(overview.scale.max, 7);
    assert.deepEqual(overview.scale.grades, ['D', 'D+', 'C', 'C+', 'B', 'B+', 'A']);
    const trainingType = overview.types.find((type) => type.typeId === 605);
    assert.equal(trainingType?.restricted, true);
    assert.equal(trainingType?.rule?.minLevel, 2);
    assert.equal(overview.catalog.source, 'LIVE');

    const reset = await h.service.resetRange(605, {
      expectedRevision: 1,
      idempotencyKey: 'reset-key-0001',
      reason: 'Снятие ограничения после согласования'
    }, actor as any);
    assert.equal(reset.changed, true);
    assert.equal(reset.rule, null);
    assert.equal(h.rules.size, 0);
    assert.equal((await h.service.evaluate({ vivaTypeId: 605, clientId: 'client-1' })).code, 'UNRESTRICTED');

    h.rules.set(605, {
      typeId: 605,
      minLevel: 2,
      maxLevel: 4,
      revision: 1,
      schemaVersion: 99,
      updatedAt: new Date().toISOString(),
      updatedBy: { id: 'admin-1' },
      lastEventId: 'invalid-rule-event'
    });
    const invalidRule = await h.service.evaluate({ vivaTypeId: 605, clientId: 'client-1' });
    assert.equal(invalidRule.code, 'SOURCE_UNAVAILABLE');
    assert.equal(invalidRule.retryable, true, 'a malformed stored rule is not a valid admission source');
    h.rules.delete(605);

    const resetReplay = await h.service.resetRange(605, {
      expectedRevision: 1,
      idempotencyKey: 'reset-key-0001',
      reason: 'Снятие ограничения после согласования'
    }, actor as any);
    assert.equal(resetReplay.replayed, true);

    const missing = await h.service.resetRange(605, {
      expectedRevision: 2,
      idempotencyKey: 'reset-key-0002',
      reason: 'Повторное снятие отсутствующего правила'
    }, actor as any).then(() => null).catch((error) => error);
    assert.equal((missing as any)?.getStatus?.(), 404);

    await assert.rejects(
      () => h.service.setRange(605, { ...baseRange('set-key-0003', 2), minLevel: 5, maxLevel: 2 }, actor as any),
      (error: any) => error?.getStatus?.() === 400
    );
    await assert.rejects(
      () => h.service.setRange(605, { ...baseRange('set-key-0004', 2), minLevel: 1, maxLevel: 8 }, actor as any),
      (error: any) => error?.getStatus?.() === 400
    );
    await assert.rejects(
      () => h.service.setRange(605, { ...baseRange('set-key-0005', 2), reason: 'short' }, actor as any),
      (error: any) => error?.getStatus?.() === 400
    );

    await assert.rejects(
      () => h.service.setRange(599, baseRange('set-key-0006', 2), actor as any),
      (error: any) => error?.getStatus?.() === 400
    );
    await assert.rejects(
      () => h.service.setRange(491, baseRange('set-key-0007', 2), actor as any),
      (error: any) => error?.getStatus?.() === 409
    );
    await assert.rejects(
      () => h.service.setRange(999, baseRange('set-key-0008', 2), actor as any),
      (error: any) => error?.getStatus?.() === 404
    );

    h.setTypes([
      { typeId: 605, name: 'Падел групповая тренировка (новое имя)', format: 'GROUP', deleted: false, showToUser: true, directionCount: 24 }
    ]);
    await h.service.setRange(605, baseRange('set-key-0009', 2), actor as any);
    const renamed = await h.service.refreshCatalog();
    const renamedType = renamed.types.find((type) => type.typeId === 605);
    assert.equal(renamedType?.name, 'Падел групповая тренировка (новое имя)');
    assert.equal(renamedType?.restricted, true, 'renaming keeps the rule bound to the type id');

    h.setTypes([
      { typeId: 847, name: 'Игра+Тренер', format: 'GROUP', deleted: false, showToUser: true, directionCount: 10 },
      { typeId: 599, name: 'Игра в падел', format: 'PERSONAL', deleted: false, showToUser: true, directionCount: 0 },
      { typeId: 491, name: 'Футбольная Академия', format: 'GROUP', deleted: true, showToUser: true, directionCount: 3 }
    ]);
    const orphaned = await h.service.refreshCatalog();
    const orphan = orphaned.types.find((type) => type.typeId === 605);
    assert.equal(orphan?.restricted, true, 'a rule stays visible when the Viva type leaves the catalog');
    assert.equal(orphan?.deleted, true);
    await assert.rejects(
      () => h.service.evaluate({ vivaTypeId: 605, clientId: 'client-1' }),
      (error: any) => error?.getStatus?.() === 404,
      'a rule for a type that left the catalog never admits a booking'
    );

    // LEVEL-02: an empty provider answer is an invalid catalogue, not a catalogue in
    // which every type was deleted. It must never become a LIVE snapshot and it must
    // not erase the last accepted snapshot (which keeps the visible rules intact).
    h.setTypes([]);
    const emptyRefresh = await h.catalog.refreshCatalog();
    assert.notEqual(emptyRefresh.view.source, 'LIVE');
    assert.equal(emptyRefresh.view.errorCode, 'VIVA_CATALOG_EMPTY');
    assert.ok(
      emptyRefresh.types.some((type) => type.typeId === 847),
      'the last accepted snapshot survives an empty provider answer'
    );
    assert.equal(h.rules.size, 1, 'an empty provider answer does not touch stored ranges');

    h.setTypes([
      { typeId: 605, name: 'Падел групповая тренировка', format: 'GROUP', deleted: false, showToUser: true, directionCount: 24 },
      { typeId: 599, name: 'Игра в падел', format: 'PERSONAL', deleted: false, showToUser: true, directionCount: 0 },
      { typeId: 491, name: 'Футбольная Академия', format: 'GROUP', deleted: true, showToUser: true, directionCount: 3 }
    ]);
    await h.service.refreshCatalog();

    await assert.rejects(
      () => h.service.evaluate({ vivaTypeId: 999, clientId: 'client-1' }),
      (error: any) => error?.getStatus?.() === 404,
      'an unknown Viva type is not treated as unrestricted'
    );
    await assert.rejects(
      () => h.service.evaluate({ vivaTypeId: 599, clientId: 'client-1' }),
      (error: any) => error?.getStatus?.() === 400,
      'a personal-format type never uses training restrictions'
    );
    await assert.rejects(
      () => h.service.evaluate({ vivaTypeId: 491, clientId: 'client-1' }),
      (error: any) => error?.getStatus?.() === 409,
      'a deleted Viva type fails closed'
    );

    const eventsPage = await h.service.listEvents({ typeId: 605, limit: 2 });
    assert.equal(eventsPage.items.length, 2);
    assert.ok(eventsPage.nextBefore);
    const older = await h.service.listEvents({ typeId: 605, limit: 10, before: eventsPage.nextBefore! });
    assert.ok(older.items.length > 0, 'cursor pagination returns the next page');
    assert.ok(
      older.items.every((event) => !eventsPage.items.some((first) => first.id === event.id)),
      'cursor pagination does not repeat events with identical timestamps'
    );

    h.failLevelRead = true;
    const levelDown = await h.service.evaluate({ vivaTypeId: 605, clientId: 'client-1' });
    assert.equal(levelDown.code, 'SOURCE_UNAVAILABLE');
    assert.equal(levelDown.retryable, true);
    h.failLevelRead = false;

    const originalResolve = (h.service as any).playerRatings.resolveCanonicalLevelByIdentity;
    (h.service as any).playerRatings.resolveCanonicalLevelByIdentity = async () => {
      throw new ConflictException({ code: 'RATING_IDENTITY_CONFLICT' });
    };
    const identity = await h.service.evaluate({ vivaTypeId: 605, clientId: 'client-1' });
    assert.equal(identity.code, 'LEVEL_IDENTITY_CONFLICT');
    assert.equal(identity.retryable, false);
    (h.service as any).playerRatings.resolveCanonicalLevelByIdentity = originalResolve;

    const originalCatalog = (h.service as any).catalog.getCatalog;
    (h.service as any).catalog.getCatalog = async () => ({
      view: {
        source: 'UNAVAILABLE',
        tenantId: 'iSkq6G',
        observedAt: null,
        fetchedAt: null,
        stale: true,
        errorCode: 'VIVA_UNAVAILABLE'
      },
      types: [],
      snapshot: null
    });
    const catalogDown = await h.service.evaluate({ vivaTypeId: 605, clientId: 'client-1' });
    assert.equal(catalogDown.decision, 'DENY');
    assert.equal(catalogDown.code, 'SOURCE_UNAVAILABLE');
    assert.equal(catalogDown.retryable, true, 'an unavailable catalog is retryable, not unrestricted');
    (h.service as any).catalog.getCatalog = originalCatalog;
  });

  await withEnv({ TRAINING_LEVEL_GUARD_ENABLED: undefined, TRAINING_LEVEL_GUARD_SHADOW: 'true' }, async () => {
    const h = await makeHarness();
    await withEnv({ TRAINING_LEVEL_GUARD_ENABLED: undefined }, async () => {
      await h.service.setRange(605, baseRange('shadow-key-0001', 0), actor as any);
    });
    h.setLevel(1);
    const shadowed = await h.service.evaluate({ vivaTypeId: 605, clientId: 'client-1' });
    assert.equal(shadowed.decision, 'DENY');
    assert.equal(shadowed.code, 'OUT_OF_RANGE');
    assert.equal(shadowed.enforced, false, 'shadow mode never enforces');
    assert.equal(shadowed.shadow, true);

    h.setLevel(3);
    const shadowEligible = await h.service.evaluate({ vivaTypeId: 605, clientId: 'client-1' });
    assert.equal(shadowEligible.code, 'ELIGIBLE');
    assert.equal(shadowEligible.enforced, false);

    // F3/C08: a rejected target must stay non-blocking in shadow instead of a 4xx.
    const shadowDeleted = await h.service.evaluate({ vivaTypeId: 491, clientId: 'client-1' });
    assert.equal(shadowDeleted.decision, 'DENY');
    assert.equal(shadowDeleted.code, 'SOURCE_UNAVAILABLE');
    assert.equal(shadowDeleted.enforced, false);
    assert.equal(shadowDeleted.shadow, true);
    assert.equal(shadowDeleted.retryable, false, 'a deleted target is not retryable');

    // A non-live catalogue source is a transient source outage, so shadow keeps retryable.
    const originalGetCatalog = (h.service as any).catalog.getCatalog;
    (h.service as any).catalog.getCatalog = async () => ({
      view: {
        source: 'CACHED',
        tenantId: 'iSkq6G',
        observedAt: new Date(0).toISOString(),
        fetchedAt: new Date(0).toISOString(),
        stale: true,
        errorCode: 'VIVA_HTTP_503'
      },
      types: [
        { typeId: 605, name: 'Падел групповая тренировка', format: 'GROUP', deleted: false, showToUser: true, directionCount: 24 }
      ],
      snapshot: null
    });
    const shadowCached = await h.service.evaluate({ vivaTypeId: 605, clientId: 'client-1' });
    assert.equal(shadowCached.decision, 'DENY');
    assert.equal(shadowCached.code, 'SOURCE_UNAVAILABLE');
    assert.equal(shadowCached.enforced, false);
    assert.equal(shadowCached.shadow, true);
    assert.equal(shadowCached.retryable, true, 'a cached/outage source is retryable in shadow');
    (h.service as any).catalog.getCatalog = originalGetCatalog;
  });

  await withEnv({ TRAINING_ELIGIBILITY_INTEGRATION_TOKEN: undefined }, async () => {
    const h = await makeHarness();
    await assert.rejects(
      () => h.service.assertIntegrationToken('anything'),
      (error: any) => error?.getStatus?.() === 503
    );
  });

  await withEnv({ TRAINING_ELIGIBILITY_INTEGRATION_TOKEN: 'x'.repeat(32) }, async () => {
    const h = await makeHarness();
    await h.service.assertIntegrationToken('x'.repeat(32));
    await assert.rejects(
      () => h.service.assertIntegrationToken('y'.repeat(32)),
      (error: any) => error?.getStatus?.() === 401
    );
    await assert.rejects(
      () => h.service.assertIntegrationToken(undefined),
      (error: any) => error?.getStatus?.() === 401
    );
  });

  await withEnv({ TRAINING_LEVEL_GUARD_ENABLED: 'true' }, async () => {
    const h = await makeHarness();
    await assert.rejects(
      () => h.service.evaluate({ vivaTypeId: 605 }),
      (error: any) => error?.getStatus?.() === 400
    );
    await assert.rejects(
      () => h.service.evaluate({ vivaTypeId: 0, clientId: 'client-1' }),
      (error: any) => error?.getStatus?.() === 400
    );
    const unknownDirection = await h.service.evaluate({ vivaTypeId: 605, directionId: 3935, clientId: 'client-1' });
    assert.equal(unknownDirection.directionId, 3935);
  });

  await withEnv({ TRAINING_LEVEL_GUARD_ENABLED: '1', TRAINING_LEVEL_GUARD_SHADOW: 'on', TRAINING_RESTRICTIONS_ADMIN_ENABLED: 'yes' }, async () => {
    const flags = readTrainingRestrictionsFlags();
    assert.deepEqual(flags, { adminEnabled: true, guardEnabled: true, shadow: true });
  });
  await withEnv({ TRAINING_LEVEL_GUARD_ENABLED: 'maybe' }, async () => {
    assert.throws(() => readTrainingRestrictionsFlags(), /TRAINING_LEVEL_GUARD_ENABLED_INVALID/);
  });
  await withEnv({ TRAINING_LEVEL_GUARD_ENABLED: 'true' }, async () => {
    const h = await makeHarness();
    h.duplicateWrites = true;
    const replay = await h.service.setRange(847, baseRange('dup-key-0001', 0), actor as any);
    assert.equal(replay.replayed, true, 'a duplicate-key race is resolved as an idempotent replay');
    assert.equal(h.events.length, 1);
    assert.equal(h.rules.get(847)?.minLevel, 2);
  });

  console.log('Training restrictions service test passed');
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
