import * as assert from 'node:assert/strict';
import { ConflictException } from '@nestjs/common';
import { TrainingRestrictionsService } from '../src/training-restrictions/training-restrictions.service';
import { TrainingTypeCatalogService } from '../src/training-restrictions/training-type-catalog.service';
import {
  TrainingDirectionRuleDocument,
  TrainingDirectionRuleEventDocument,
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

function keyOf(tenantId: string, typeId: number, directionId: number): string {
  return tenantId + ':' + typeId + ':' + directionId;
}

function baseTypes(): TrainingTypeCatalogEntry[] {
  return [
    {
      typeId: 605, name: 'Падел групповая тренировка', format: 'GROUP', deleted: false, showToUser: true,
      directionCount: 3,
      directions: [
        { directionId: 3107, name: 'Тренировка D', deleted: false },
        { directionId: 3137, name: 'Сплит D+', deleted: false },
        { directionId: 3686, name: 'Групповая тренировка D+', deleted: false }
      ]
    },
    {
      typeId: 839, name: 'Падел Турнир', format: 'GROUP', deleted: false, showToUser: true,
      directionCount: 1, directions: [{ directionId: 2617, name: 'Турнир от ПадлхАБ', deleted: false }]
    },
    {
      typeId: 840, name: 'Закрытые категории', format: 'GROUP', deleted: false, showToUser: true,
      directionCount: 1, directions: [{ directionId: 2617, name: 'Турнир от ПадлхАБ', deleted: false }]
    },
    {
      typeId: 847, name: 'Игра+Тренер', format: 'GROUP', deleted: false, showToUser: true,
      directionCount: 1, directions: [{ directionId: 2680, name: 'Игра+Тренер D+', deleted: false }]
    },
    { typeId: 599, name: 'Игра в падел', format: 'PERSONAL', deleted: false, showToUser: true, directionCount: 0, directions: [] },
    {
      typeId: 491, name: 'Футбольная Академия', format: 'GROUP', deleted: true, showToUser: true,
      directionCount: 1, directions: [{ directionId: 2556, name: 'Футбол 2014-2015', deleted: false }]
    }
  ];
}

type Harness = {
  service: TrainingRestrictionsService;
  catalog: TrainingTypeCatalogService;
  repo: any;
  directionRules: Map<string, TrainingDirectionRuleDocument>;
  legacyRules: Map<number, TrainingLevelRuleDocument>;
  directionEvents: TrainingDirectionRuleEventDocument[];
  legacyEvents: TrainingLevelRuleEventDocument[];
  getRevision: () => number;
  getLevelCalls: () => number;
  setLevel: (level: number | null) => void;
  setTypes: (types: TrainingTypeCatalogEntry[]) => void;
  failViva: () => void;
  duplicateWrites: boolean;
  stored: any;
};

async function makeHarness(tenantId = 'iSkq6G'): Promise<Harness> {
  const directionRules = new Map<string, TrainingDirectionRuleDocument>();
  const legacyRules = new Map<number, TrainingLevelRuleDocument>();
  const directionEvents: TrainingDirectionRuleEventDocument[] = [];
  const legacyEvents: TrainingLevelRuleEventDocument[] = [];
  let revision = 0;
  let level: number | null = 3;
  let levelCalls = 0;
  let types = baseTypes();
  let fail = false;
  let stored: any = null;
  const duplicateWrites = false;

  const repo: any = {
    connect: async () => undefined,
    close: async () => undefined,
    listRules: async () => Array.from(legacyRules.values()),
    ruleByTypeId: async (typeId: number) => legacyRules.get(typeId) ?? null,
    listDirectionRules: async (tenant: string) =>
      Array.from(directionRules.values()).filter((rule) => rule.tenantId === tenant),
    directionRule: async (key: { tenantId: string; typeId: number; directionId: number }) =>
      directionRules.get(keyOf(key.tenantId, key.typeId, key.directionId)) ?? null,
    meta: async () => ({ _id: 'ruleset', revision, updatedAt: new Date(0).toISOString() }),
    eventByIdempotencyKey: async (key: string) =>
      legacyEvents.find((event) => event.idempotencyKey === key) ?? null,
    directionEventByIdempotencyKey: async (tenant: string, key: string) =>
      directionEvents.find((event) => event.tenantId === tenant && event.idempotencyKey === key) ?? null,
    listEvents: async (filter: { typeId?: number; before?: { at: string; id?: string }; limit: number }) => {
      let rows = legacyEvents.slice();
      if (filter.typeId !== undefined) rows = rows.filter((event) => event.typeId === filter.typeId);
      if (filter.before?.at) {
        const at = filter.before.at;
        const id = filter.before.id;
        rows = rows.filter((event) => event.occurredAt < at || (event.occurredAt === at && Boolean(id) && event.id < String(id)));
      }
      rows.sort((left, right) => right.occurredAt.localeCompare(left.occurredAt) || right.id.localeCompare(left.id));
      return rows.slice(0, filter.limit);
    },
    listDirectionEvents: async (filter: {
      tenantId?: string;
      typeId?: number;
      directionId?: number;
      before?: { at: string; id?: string };
      limit: number;
    }) => {
      let rows = directionEvents.slice();
      if (filter.tenantId !== undefined) rows = rows.filter((event) => event.tenantId === filter.tenantId);
      if (filter.typeId !== undefined) rows = rows.filter((event) => event.typeId === filter.typeId);
      if (filter.directionId !== undefined) rows = rows.filter((event) => event.directionId === filter.directionId);
      if (filter.before?.at) {
        const at = filter.before.at;
        const id = filter.before.id;
        rows = rows.filter((event) => event.occurredAt < at || (event.occurredAt === at && Boolean(id) && event.id < String(id)));
      }
      rows.sort((left, right) => right.occurredAt.localeCompare(left.occurredAt) || right.id.localeCompare(left.id));
      return rows.slice(0, filter.limit);
    },
    applyDirectionRuleChange: async (input: {
      event: TrainingDirectionRuleEventDocument;
      nextRule: TrainingDirectionRuleDocument | null;
      key: { tenantId: string; typeId: number; directionId: number };
      expectedRevision: number;
    }) => {
      if (revision !== input.expectedRevision) return 'conflict';
      directionEvents.push(input.event);
      const mapKey = keyOf(input.key.tenantId, input.key.typeId, input.key.directionId);
      if (input.nextRule) directionRules.set(mapKey, input.nextRule);
      else directionRules.delete(mapKey);
      revision = input.event.revisionAfter;
      return duplicateWrites ? 'duplicate' : 'ok';
    },
    applyRuleChange: async (input: {
      event: TrainingLevelRuleEventDocument;
      nextRule: TrainingLevelRuleDocument | null;
      typeId: number;
      expectedRevision: number;
    }) => {
      if (revision !== input.expectedRevision) return 'conflict';
      legacyEvents.push(input.event);
      if (input.nextRule) legacyRules.set(input.typeId, input.nextRule);
      else legacyRules.delete(input.typeId);
      revision = input.event.revisionAfter;
      return 'ok';
    },
    saveCatalog: async (snapshot: any) => { stored = snapshot; },
    markCatalogRefreshFailed: async (_tenantId: string, failure: any) => {
      if (stored) stored = { ...stored, refreshFailure: failure };
    },
    latestCatalog: async () => stored,
    isDuplicateKey: () => false
  };

  const viva: any = {
    listExerciseTypes: async () => {
      if (fail) {
        const error: any = new Error('Viva CRM request failed with status 503');
        error.status = 503;
        throw error;
      }
      return {
        observedAt: new Date().toISOString(),
        request: { method: 'GET', path: '/api/v1/exercises/types', query: '?page=0&size=500' },
        types: types.map((type) => ({
          ...type,
          ...(type.directions ? { directions: type.directions.map((direction) => ({ ...direction })) } : {})
        }))
      };
    }
  };

  const playerRatings: any = {
    resolveCanonicalLevelByIdentity: async () => {
      levelCalls += 1;
      if (level === null) return null;
      return { playerKey: 'player:1', clientId: 'client-1', levelLabel: String(level), ratingNumeric: level };
    }
  };

  const catalog = new TrainingTypeCatalogService(repo, viva);
  const service = new TrainingRestrictionsService(repo, catalog, playerRatings);
  await withEnv({ VIVA_TENANT_ID: tenantId }, async () => {
    // Service captures the tenant in its constructor; the harness tenant is set
    // through the environment before the service is constructed in real runtime.
  });
  await catalog.refreshCatalog();
  return {
    service,
    catalog,
    repo,
    directionRules,
    legacyRules,
    directionEvents,
    legacyEvents,
    getRevision: () => revision,
    getLevelCalls: () => levelCalls,
    setLevel: (value) => { level = value; },
    setTypes: (value) => { types = value; },
    failViva: () => { fail = true; },
    duplicateWrites,
    get stored() { return stored; },
    set stored(value: any) { stored = value; }
  };
}

function range(key: string, expectedRevision: number) {
  return {
    minLevel: 2,
    maxLevel: 4,
    expectedRevision,
    idempotencyKey: key,
    reason: 'Ограничение по уровню для выбранного направления'
  };
}

async function main(): Promise<void> {
  await withEnv({ TRAINING_LEVEL_GUARD_ENABLED: undefined, TRAINING_LEVEL_GUARD_SHADOW: undefined }, async () => {
    const h = await makeHarness();
    const result = await h.service.evaluate({ vivaTypeId: 605, directionId: 3107, clientId: 'client-1' });
    assert.equal(result.decision, 'ALLOW');
    assert.equal(result.code, 'GUARD_DISABLED');
    assert.equal(result.enforced, false);
  });

  await withEnv({ TRAINING_LEVEL_GUARD_ENABLED: 'true', TRAINING_LEVEL_GUARD_SHADOW: undefined }, async () => {
    const h = await makeHarness();

    const missingDirection = await h.service.evaluate({ vivaTypeId: 605, clientId: 'client-1' });
    assert.equal(missingDirection.decision, 'DENY');
    assert.equal(missingDirection.code, 'DIRECTION_REQUIRED', 'a category rule is never inferred from a missing direction');

    const first = await h.service.setDirectionRange(605, 3107, range('dir-key-0001', 0), actor as any);
    assert.equal(first.changed, true);
    assert.equal(first.typeId, 605);
    assert.equal(first.directionId, 3107);
    assert.equal(first.rule?.minGrade, 'D+');

    const second = await h.service.setDirectionRange(605, 3137, {
      ...range('dir-key-0002', 1),
      minLevel: 5,
      maxLevel: 7
    }, actor as any);
    assert.equal(second.changed, true);
    assert.equal(second.directionId, 3137);

    const overview = await h.service.overview();
    const type605 = overview.types.find((type) => type.typeId === 605);
    assert.equal(type605?.restrictedDirectionCount, 2);
    assert.equal(type605?.directions.length, 3);
    assert.equal(type605?.directions.find((d) => d.directionId === 3107)?.rule?.minLevel, 2);
    assert.equal(type605?.directions.find((d) => d.directionId === 3137)?.rule?.minLevel, 5);
    assert.equal(type605?.directions.find((d) => d.directionId === 3686)?.restricted, false);

    h.setLevel(3);
    assert.equal((await h.service.evaluate({ vivaTypeId: 605, directionId: 3107, clientId: 'client-1' })).code, 'ELIGIBLE');
    assert.equal((await h.service.evaluate({ vivaTypeId: 605, directionId: 3137, clientId: 'client-1' })).code, 'OUT_OF_RANGE');
    h.setLevel(6);
    assert.equal((await h.service.evaluate({ vivaTypeId: 605, directionId: 3137, clientId: 'client-1' })).code, 'ELIGIBLE');
    assert.equal((await h.service.evaluate({ vivaTypeId: 605, directionId: 3107, clientId: 'client-1' })).code, 'OUT_OF_RANGE');

    const levelCalls = h.getLevelCalls();
    const unrestricted = await h.service.evaluate({ vivaTypeId: 605, directionId: 3686, clientId: 'client-1' });
    assert.equal(unrestricted.code, 'UNRESTRICTED');
    assert.equal(h.getLevelCalls(), levelCalls, 'an unrestricted direction never reads the player level');

    // Same direction id in two categories: the rules are independent.
    await h.service.setDirectionRange(839, 2617, { ...range('dir-key-0003', 2), minLevel: 1, maxLevel: 2 }, actor as any);
    await h.service.setDirectionRange(840, 2617, { ...range('dir-key-0004', 3), minLevel: 6, maxLevel: 7 }, actor as any);
    h.setLevel(1.5);
    assert.equal((await h.service.evaluate({ vivaTypeId: 839, directionId: 2617, clientId: 'client-1' })).code, 'ELIGIBLE');
    assert.equal((await h.service.evaluate({ vivaTypeId: 840, directionId: 2617, clientId: 'client-1' })).code, 'OUT_OF_RANGE');
    h.setLevel(6.5);
    assert.equal((await h.service.evaluate({ vivaTypeId: 839, directionId: 2617, clientId: 'client-1' })).code, 'OUT_OF_RANGE');
    assert.equal((await h.service.evaluate({ vivaTypeId: 840, directionId: 2617, clientId: 'client-1' })).code, 'ELIGIBLE');

    // Renaming the category or the direction keeps the rule bound to the ids.
    h.setTypes(baseTypes().map((type) => type.typeId === 605
      ? {
          ...type,
          name: 'Падел групповая тренировка (новое имя)',
          directions: (type.directions || []).map((direction) => direction.directionId === 3107
            ? { ...direction, name: 'Переименованное направление D' }
            : direction)
        }
      : type));
    const renamed = await h.service.refreshCatalog();
    const renamedType = renamed.types.find((type) => type.typeId === 605);
    assert.equal(renamedType?.name, 'Падел групповая тренировка (новое имя)');
    assert.equal(renamedType?.directions.find((d) => d.directionId === 3107)?.name, 'Переименованное направление D');
    assert.equal(renamedType?.directions.find((d) => d.directionId === 3107)?.rule?.minLevel, 2);

    // A new direction defaults to unrestricted and never inherits a neighbour.
    h.setTypes(baseTypes().map((type) => type.typeId === 605
      ? {
          ...type,
          directionCount: 4,
          directions: [...(type.directions || []), { directionId: 9999, name: 'Новое направление', deleted: false }]
        }
      : type));
    const withNewDirection = await h.service.refreshCatalog();
    const fresh = withNewDirection.types.find((type) => type.typeId === 605)?.directions.find((d) => d.directionId === 9999);
    assert.ok(fresh);
    assert.equal(fresh?.restricted, false);
    assert.equal((await h.service.evaluate({ vivaTypeId: 605, directionId: 9999, clientId: 'client-1' })).code, 'UNRESTRICTED');

    // A legacy category rule is preserved for display but is not applied.
    const legacyNow = new Date().toISOString();
    h.legacyRules.set(605, {
      typeId: 605,
      minLevel: 2,
      maxLevel: 4,
      revision: 4,
      schemaVersion: 1,
      updatedAt: legacyNow,
      updatedBy: { id: 'legacy-admin' },
      lastEventId: 'legacy-event'
    });
    h.legacyEvents.push({
      id: 'legacy-event',
      schemaVersion: 1,
      typeId: 605,
      action: 'SET',
      before: null,
      after: { minLevel: 2, maxLevel: 4 },
      revisionBefore: 3,
      revisionAfter: 4,
      occurredAt: legacyNow,
      actor: { id: 'legacy-admin' },
      reason: 'Старое правило категории',
      idempotencyKey: 'legacy-key-0001'
    });
    const legacyOverview = await h.service.overview();
    const legacyType = legacyOverview.types.find((type) => type.typeId === 605);
    assert.equal(legacyType?.legacyRule?.minLevel, 2, 'the old category setting is not lost');
    assert.equal(
      (await h.service.evaluate({ vivaTypeId: 605, directionId: 3686, clientId: 'client-1' })).code,
      'UNRESTRICTED',
      'a category rule is never applied to a direction without an explicit rule'
    );

    const events = await h.service.listEvents({ typeId: 605, limit: 100 });
    assert.ok(events.items.some((event) => event.scope === 'TYPE' && event.directionId === null));
    assert.ok(events.items.some((event) => event.scope === 'DIRECTION' && event.directionId === 3107));

    // Reset removes only the selected direction.
    h.setLevel(3);
    const reset = await h.service.resetDirectionRange(605, 3107, {
      expectedRevision: h.getRevision(),
      idempotencyKey: 'dir-reset-0001',
      reason: 'Снятие ограничения только для направления D'
    }, actor as any);
    assert.equal(reset.changed, true);
    assert.equal(reset.rule, null);
    assert.equal((await h.service.evaluate({ vivaTypeId: 605, directionId: 3107, clientId: 'client-1' })).code, 'UNRESTRICTED');
    assert.equal((await h.service.evaluate({ vivaTypeId: 605, directionId: 3137, clientId: 'client-1' })).code, 'OUT_OF_RANGE');

    // Idempotent replay and revision conflict.
    const replay = await h.service.setDirectionRange(605, 3137, {
      ...range('dir-key-0002', 1),
      minLevel: 5,
      maxLevel: 7
    }, actor as any);
    assert.equal(replay.replayed, true);
    assert.equal(replay.changed, false);
    const conflict = await h.service.setDirectionRange(605, 3137, {
      ...range('dir-conflict-0001', 0),
      minLevel: 1,
      maxLevel: 2
    }, actor as any).then(() => null).catch((error) => error);
    assert.ok(conflict instanceof ConflictException);
    const reused = await h.service.setDirectionRange(605, 3686, {
      ...range('dir-key-0002', h.getRevision()),
      minLevel: 1,
      maxLevel: 2
    }, actor as any).then(() => null).catch((error) => error);
    assert.ok(reused instanceof ConflictException, 'an idempotency key is scoped to one direction');

    // Invalid and deleted targets.
    await assert.rejects(
      () => h.service.setDirectionRange(599, 599, range('dir-bad-0001', h.getRevision()), actor as any),
      (error: any) => error?.getStatus?.() === 400,
      'a personal format is not a training target'
    );
    await assert.rejects(
      () => h.service.setDirectionRange(491, 2556, range('dir-bad-0002', h.getRevision()), actor as any),
      (error: any) => error?.getStatus?.() === 409
    );
    const wrongDirection = await h.service.setDirectionRange(605, 2617, range('dir-bad-0003', h.getRevision()), actor as any)
      .then(() => null).catch((error) => error);
    assert.equal((wrongDirection as any)?.getStatus?.(), 404, 'a direction id from another category is not accepted');

    // A direction marked deleted fails closed.
    h.setTypes(baseTypes().map((type) => type.typeId === 605
      ? {
          ...type,
          directions: (type.directions || []).map((direction) => direction.directionId === 3686
            ? { ...direction, deleted: true }
            : direction)
        }
      : type));
    await h.service.refreshCatalog();
    await assert.rejects(
      () => h.service.setDirectionRange(605, 3686, range('dir-bad-0004', h.getRevision()), actor as any),
      (error: any) => error?.getStatus?.() === 409
    );
    await assert.rejects(
      () => h.service.evaluate({ vivaTypeId: 605, directionId: 3686, clientId: 'client-1' }),
      (error: any) => error?.getStatus?.() === 409
    );

    // A failed catalogue refresh never removes persisted direction rules.
    h.failViva();
    const cached = await h.service.refreshCatalog();
    assert.equal(cached.catalog.source, 'CACHED');
    const cachedType = cached.types.find((type) => type.typeId === 605);
    assert.equal(cachedType?.directions.find((d) => d.directionId === 3137)?.rule?.minLevel, 5);
    const cachedDecision = await h.service.evaluate({ vivaTypeId: 605, directionId: 3137, clientId: 'client-1' });
    assert.equal(cachedDecision.code, 'SOURCE_UNAVAILABLE');
    assert.equal(cachedDecision.retryable, true);

    // Orphan direction rules stay visible when the direction leaves the catalogue.
    h.setTypes(baseTypes().map((type) => type.typeId === 605
      ? { ...type, directions: (type.directions || []).filter((direction) => direction.directionId !== 3137), directionCount: 2 }
      : type));
    // The harness Viva remains failed, so keep the stored snapshot and edit it directly.
    h.stored.types = h.stored.types.map((type: any) => type.typeId === 605
      ? { ...type, directions: (type.directions || []).filter((d: any) => d.directionId !== 3137), directionCount: 2 }
      : type);
    const orphaned = await h.service.overview();
    const orphanType = orphaned.types.find((type) => type.typeId === 605);
    const orphan = orphanType?.directions.find((d) => d.directionId === 3137);
    assert.ok(orphan);
    assert.equal(orphan?.catalogued, false);
    assert.equal(orphan?.restricted, true);

    // A stored snapshot without direction lists is readable but not admission authority.
    h.stored = {
      tenantId: 'iSkq6G',
      observedAt: new Date().toISOString(),
      fetchedAt: new Date().toISOString(),
      source: 'VIVA',
      providerRequest: { method: 'GET', path: '/api/v1/exercises/types', query: '?page=0&size=500' },
      types: [{
        typeId: 605, name: 'Падел групповая тренировка', format: 'GROUP', deleted: false, showToUser: true, directionCount: 3
      }]
    };
    const legacySnapshot = await h.service.overview();
    assert.equal(legacySnapshot.catalog.directionsReady, false);
    const orphanDirections = legacySnapshot.types.find((type) => type.typeId === 605)?.directions || [];
    assert.ok(
      orphanDirections.some((direction) => direction.directionId === 3137 && !direction.catalogued && direction.restricted),
      'a persisted direction rule stays visible when the old snapshot has no direction list'
    );
    const noDirections = await h.service.evaluate({ vivaTypeId: 605, directionId: 3107, clientId: 'client-1' });
    assert.equal(noDirections.code, 'SOURCE_UNAVAILABLE');
    assert.equal(noDirections.retryable, true);

    // Cross-tenant rules never leak into this tenant's overview or decisions.
    h.directionRules.set(keyOf('other-tenant', 605, 3107), {
      tenantId: 'other-tenant', typeId: 605, directionId: 3107,
      minLevel: 1, maxLevel: 1, revision: 99, schemaVersion: 2,
      updatedAt: new Date().toISOString(), updatedBy: { id: 'other' }, lastEventId: 'other-event'
    });
    const tenantOverview = await h.service.overview();
    const tenantType = tenantOverview.types.find((type) => type.typeId === 605);
    assert.notEqual(tenantType?.directions.find((d) => d.directionId === 3107)?.rule?.minLevel, 1);
  });

  await withEnv({ TRAINING_LEVEL_GUARD_ENABLED: undefined, TRAINING_LEVEL_GUARD_SHADOW: 'true' }, async () => {
    const h = await makeHarness();
    await withEnv({ TRAINING_LEVEL_GUARD_ENABLED: undefined }, async () => {
      await h.service.setDirectionRange(605, 3107, range('shadow-dir-0001', 0), actor as any);
    });
    h.setLevel(1);
    const shadowed = await h.service.evaluate({ vivaTypeId: 605, directionId: 3107, clientId: 'client-1' });
    assert.equal(shadowed.decision, 'DENY');
    assert.equal(shadowed.code, 'OUT_OF_RANGE');
    assert.equal(shadowed.enforced, false);
    assert.equal(shadowed.shadow, true);

    const deletedTarget = await h.service.evaluate({ vivaTypeId: 491, directionId: 2556, clientId: 'client-1' });
    assert.equal(deletedTarget.code, 'SOURCE_UNAVAILABLE');
    assert.equal(deletedTarget.enforced, false);
    assert.equal(deletedTarget.retryable, false);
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
  });

  await withEnv({ TRAINING_LEVEL_GUARD_ENABLED: '1', TRAINING_LEVEL_GUARD_SHADOW: 'on', TRAINING_RESTRICTIONS_ADMIN_ENABLED: 'yes' }, async () => {
    const flags = readTrainingRestrictionsFlags();
    assert.deepEqual(flags, { adminEnabled: true, guardEnabled: true, shadow: true });
  });
  await withEnv({ TRAINING_LEVEL_GUARD_ENABLED: 'maybe' }, async () => {
    assert.throws(() => readTrainingRestrictionsFlags(), /TRAINING_LEVEL_GUARD_ENABLED_INVALID/);
  });

  console.log('Training restrictions service test passed');
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
