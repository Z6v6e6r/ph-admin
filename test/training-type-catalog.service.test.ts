import * as assert from 'node:assert/strict';
import { TrainingTypeCatalogService } from '../src/training-restrictions/training-type-catalog.service';
import { TrainingTypeCatalogEntry } from '../src/training-restrictions/training-restrictions.types';

const types: TrainingTypeCatalogEntry[] = [
  {
    typeId: 605, name: 'Падел групповая тренировка', format: 'GROUP', deleted: false, showToUser: true,
    directionCount: 3,
    directions: [
      { directionId: 3107, name: 'Тренировка D', deleted: false },
      { directionId: 3137, name: 'Сплит D+', deleted: false },
      { directionId: 3686, name: 'Групповая тренировка D+', deleted: false }
    ]
  },
  { typeId: 599, name: 'Игра в падел', format: 'PERSONAL', deleted: false, showToUser: true, directionCount: 0, directions: [] },
  {
    typeId: 491, name: 'Футбольная Академия', format: 'GROUP', deleted: true, showToUser: true,
    directionCount: 1, directions: [{ directionId: 2556, name: 'Футбол 2014-2015', deleted: false }]
  }
];

function makeHarness(observedAt = new Date().toISOString()) {
  const state = {
    stored: null as any,
    saveCalls: 0,
    vivaCalls: 0,
    failViva: false,
    failStore: false,
    failWrite: false
  };
  const repository: any = {
    connect: async () => undefined,
    saveCatalog: async (snapshot: any) => {
      if (state.failStore || state.failWrite) throw new Error('store down');
      state.stored = snapshot;
      state.saveCalls += 1;
    },
    markCatalogRefreshFailed: async (_tenantId: string, failure: any) => {
      if (state.stored) state.stored = { ...state.stored, refreshFailure: failure };
    },
    latestCatalog: async () => (state.failStore ? Promise.reject(new Error('store down')) : state.stored)
  };
  const viva: any = {
    listExerciseTypes: async () => {
      state.vivaCalls += 1;
      if (state.failViva) {
        const error: any = new Error('Viva CRM request failed with status 503');
        error.status = 503;
        throw error;
      }
      return {
        observedAt,
        request: { method: 'GET', path: '/api/v1/exercises/types', query: '?page=0&size=500' },
        types
      };
    }
  };
  return { state, repository, viva };
}

async function main(): Promise<void> {
  {
    const { state, repository, viva } = makeHarness();
    const service = new TrainingTypeCatalogService(repository, viva);
    const before = await service.getCatalog();
    assert.equal(before.view.source, 'UNAVAILABLE');
    assert.equal(before.view.errorCode, 'TRAINING_CATALOG_NOT_REFRESHED');
    await assert.rejects(() => service.requireAdmissionGroupType(605), (e: any) => e?.getStatus?.() === 503);
    assert.equal(state.vivaCalls, 0, 'page reads and admission never fetch Viva');
    assert.equal(state.saveCalls, 0);

    const pending = service.refreshCatalog();
    assert.equal(service.refreshCatalog(), pending, 'overlapping operator clicks share one refresh');
    const first = await pending;
    assert.equal(first.view.source, 'LIVE');
    assert.equal(first.view.stale, false);
    assert.equal(first.types.length, 3);
    assert.equal(state.saveCalls, 1, 'a successful refresh persists a complete snapshot once');
    const second = await new TrainingTypeCatalogService(repository, viva).getCatalog();
    assert.equal(second.view.source, 'LIVE', 'the persisted observation remains fresh after restart');
    assert.equal(state.vivaCalls, 1);
    const forced = await service.refreshCatalog();
    assert.equal(forced.view.source, 'LIVE');
    assert.equal(state.vivaCalls, 2, 'the next button click fetches again while the snapshot is still fresh');
  }

  {
    // The provider may repeat a type id while paging; the CUP keeps one row per id.
    const { repository } = makeHarness();
    const repeated: TrainingTypeCatalogEntry[] = [
      ...types,
      { typeId: 605, name: 'Падел групповая тренировка (новое имя)', format: 'GROUP', deleted: false, showToUser: true, directionCount: 3, directions: types[0].directions }
    ];
    const viva: any = {
      listExerciseTypes: async () => ({
        observedAt: new Date().toISOString(),
        request: { method: 'GET', path: '/api/v1/exercises/types', query: '?page=0&size=500' },
        types: repeated
      })
    };
    const service = new TrainingTypeCatalogService(repository, viva);
    const result = await service.refreshCatalog();
    assert.equal(result.types.length, 3, 'a repeated provider id never duplicates a CUP row');
    const entries = result.types.filter((type) => type.typeId === 605);
    assert.equal(entries.length, 1);
    assert.equal(entries[0].name, 'Падел групповая тренировка (новое имя)', 'the newest provider record wins');
  }

  {
    const { state, repository, viva } = makeHarness();
    const service = new TrainingTypeCatalogService(repository, viva);
    await service.refreshCatalog();
    state.failViva = true;
    const cached = await new TrainingTypeCatalogService(repository, viva).refreshCatalog();
    assert.equal(cached.view.source, 'CACHED');
    assert.equal(cached.view.stale, true);
    assert.equal(cached.view.errorCode, 'VIVA_HTTP_503');
    assert.ok(Number.isFinite(Date.parse(String(cached.view.observedAt))));
    assert.equal(cached.types.length, 3);
  }

  {
    const { state, repository, viva } = makeHarness();
    const service = new TrainingTypeCatalogService(repository, viva);
    state.failViva = true;
    const unavailable = await service.refreshCatalog();
    assert.equal(unavailable.view.source, 'UNAVAILABLE');
    assert.equal(unavailable.types.length, 0);
    assert.equal(unavailable.view.errorCode, 'VIVA_HTTP_503');
  }

  {
    const { state, repository } = makeHarness();
    const service = new TrainingTypeCatalogService(repository, undefined);
    const unavailable = await service.refreshCatalog();
    assert.equal(unavailable.view.source, 'UNAVAILABLE');
    assert.equal(unavailable.view.errorCode, 'VIVA_NOT_CONFIGURED');
    state.stored = {
      tenantId: 'iSkq6G',
      observedAt: '2026-11-10T10:55:22.157Z',
      fetchedAt: '2026-11-10T10:55:23.000Z',
      source: 'VIVA',
      providerRequest: { method: 'GET', path: '/api/v1/exercises/types', query: '?page=0&size=500' },
      types
    };
    const cached = await new TrainingTypeCatalogService(repository, undefined).getCatalog();
    assert.equal(cached.view.source, 'CACHED');
    assert.equal(cached.types.length, 3);
  }

  {
    const { repository, viva } = makeHarness();
    const service = new TrainingTypeCatalogService(repository, viva);
    await service.refreshCatalog();
    const group = await service.requireGroupType(605);
    assert.equal(group.name, 'Падел групповая тренировка');
    await assert.rejects(() => service.requireGroupType(599), (error: any) => error?.getStatus?.() === 400);
    await assert.rejects(() => service.requireGroupType(491), (error: any) => error?.getStatus?.() === 409);
    await assert.rejects(() => service.requireGroupType(999), (error: any) => error?.getStatus?.() === 404);
  }

  {
    const { state, repository, viva } = makeHarness();
    const service = new TrainingTypeCatalogService(repository, viva);
    state.failViva = true;
    await assert.rejects(() => service.requireGroupType(605), (error: any) => error?.getStatus?.() === 503);
  }

  {
    const { state, repository, viva } = makeHarness();
    const service = new TrainingTypeCatalogService(repository, viva);
    await service.refreshCatalog();
    const previous = state.stored;
    state.failWrite = true;
    const failed = await service.refreshCatalog();
    assert.equal(failed.view.source, 'CACHED', 'an uncommitted fetch is not a successful refresh');
    assert.equal(failed.view.errorCode, 'TRAINING_CATALOG_STORE_UNAVAILABLE');
    assert.equal(failed.view.fetchedAt, previous.fetchedAt);
    assert.equal(state.saveCalls, 1);
  }

  {
    // F1/C06: a cached snapshot is never admission authority, even when it is fresh.
    const { state, repository, viva } = makeHarness();
    const warm = new TrainingTypeCatalogService(repository, viva);
    await warm.refreshCatalog();
    state.failViva = true;
    const failed = await warm.refreshCatalog();
    assert.equal(failed.view.source, 'CACHED');
    const service = new TrainingTypeCatalogService(repository, viva);
    await assert.rejects(
      () => service.requireAdmissionGroupType(605),
      (error: any) => error?.getStatus?.() === 503,
      'a cached snapshot must fail the admission path closed'
    );
    const adminRead = await service.requireGroupType(605);
    assert.equal(adminRead.typeId, 605, 'the admin read keeps the cached display fallback');
    assert.equal(state.vivaCalls, 2, 'passive reads do not retry an unsuccessful refresh');
    state.failViva = false;
    assert.equal((await service.refreshCatalog()).view.source, 'LIVE');
    assert.equal((await service.requireAdmissionGroupType(605)).typeId, 605);
  }

  {
    // F1/C06 positive control: a fresh LIVE observation still resolves the target.
    const { repository, viva } = makeHarness();
    const live = new TrainingTypeCatalogService(repository, viva);
    await live.refreshCatalog();
    assert.equal((await live.requireAdmissionGroupType(605)).typeId, 605);
  }

  {
    // The LIVE observation age bound is configurable.
    const previous = process.env.TRAINING_TYPE_CATALOG_MAX_STALENESS_MS;
    try {
      const twoHoursAgo = new Date(Date.now() - 2 * 3_600_000).toISOString();
      const stale = makeHarness(twoHoursAgo);
      process.env.TRAINING_TYPE_CATALOG_MAX_STALENESS_MS = '10800000';
      await new TrainingTypeCatalogService(stale.repository, stale.viva).refreshCatalog();
      process.env.TRAINING_TYPE_CATALOG_MAX_STALENESS_MS = '3600000';
      const service = new TrainingTypeCatalogService(stale.repository, stale.viva);
      await assert.rejects(
        () => service.requireAdmissionGroupType(605),
        (error: any) => error?.getStatus?.() === 503,
        'a LIVE response observed outside the bound is not authority'
      );
      const adminRead = await service.requireGroupType(605);
      assert.equal(adminRead.typeId, 605);

      process.env.TRAINING_TYPE_CATALOG_MAX_STALENESS_MS = '10800000';
      const wider = new TrainingTypeCatalogService(stale.repository, stale.viva);
      assert.equal((await wider.requireAdmissionGroupType(605)).typeId, 605);
    } finally {
      if (previous === undefined) delete process.env.TRAINING_TYPE_CATALOG_MAX_STALENESS_MS;
      else process.env.TRAINING_TYPE_CATALOG_MAX_STALENESS_MS = previous;
    }
  }

  {
    // LEVEL-02: an empty provider answer is not a successful LIVE refresh.
    const { repository } = makeHarness();
    const emptyViva: any = {
      listExerciseTypes: async () => ({
        observedAt: new Date().toISOString(),
        request: { method: 'GET', path: '/api/v1/exercises/types', query: '?page=0&size=500' },
        types: []
      })
    };
    const service = new TrainingTypeCatalogService(repository, emptyViva);
    const result = await service.refreshCatalog();
    assert.equal(result.view.source, 'UNAVAILABLE');
    assert.equal(result.view.errorCode, 'VIVA_CATALOG_EMPTY');
    assert.equal(result.types.length, 0);
  }

  {
    // A malformed provider record must not be dropped into a smaller LIVE catalogue.
    const { repository } = makeHarness();
    const malformedViva: any = {
      listExerciseTypes: async () => ({
        observedAt: new Date().toISOString(),
        request: { method: 'GET', path: '/api/v1/exercises/types', query: '?page=0&size=500' },
        types: [
          ...types,
          { typeId: Number.NaN, name: 'Битый тип', format: 'GROUP', deleted: false, showToUser: true, directionCount: 0 }
        ]
      })
    };
    const service = new TrainingTypeCatalogService(repository, malformedViva);
    const result = await service.refreshCatalog();
    assert.notEqual(result.view.source, 'LIVE');
    assert.equal(result.view.errorCode, 'VIVA_CATALOG_INVALID');
  }

  {
    // The catalogue read is GET-only (LEVEL-D03); another verb is not a catalogue.
    const { repository } = makeHarness();
    const postViva: any = {
      listExerciseTypes: async () => ({
        observedAt: new Date().toISOString(),
        request: { method: 'POST', path: '/api/v1/exercises/types', query: '?page=0&size=500' },
        types
      })
    };
    const service = new TrainingTypeCatalogService(repository, postViva);
    const result = await service.refreshCatalog();
    assert.notEqual(result.view.source, 'LIVE');
    assert.equal(result.view.errorCode, 'VIVA_CATALOG_INVALID');
  }

  {
    // A LIVE claim without a usable observation time is not admissible evidence.
    const { repository } = makeHarness();
    const unstampedViva: any = {
      listExerciseTypes: async () => ({
        observedAt: 'not-a-timestamp',
        request: { method: 'GET', path: '/api/v1/exercises/types', query: '?page=0&size=500' },
        types
      })
    };
    const service = new TrainingTypeCatalogService(repository, unstampedViva);
    const result = await service.refreshCatalog();
    assert.notEqual(result.view.source, 'LIVE');
    assert.equal(result.view.errorCode, 'VIVA_CATALOG_INVALID');
  }

  {
    // A broken answer with a stored snapshot falls back to CACHED, never to LIVE.
    const { repository } = makeHarness();
    const warm = new TrainingTypeCatalogService(repository, makeHarness().viva);
    await warm.refreshCatalog();
    const emptyViva: any = {
      listExerciseTypes: async () => ({
        observedAt: new Date().toISOString(),
        request: { method: 'GET', path: '/api/v1/exercises/types', query: '?page=0&size=500' },
        types: []
      })
    };
    const service = new TrainingTypeCatalogService(repository, emptyViva);
    const result = await service.refreshCatalog();
    assert.equal(result.view.source, 'CACHED');
    assert.equal(result.view.stale, true);
    assert.equal(result.view.errorCode, 'VIVA_CATALOG_EMPTY');
    assert.equal(result.types.length, 3, 'the last accepted snapshot is preserved');
  }

  {
    const { repository, viva } = makeHarness();
    const service = new TrainingTypeCatalogService(repository, viva);
    await service.refreshCatalog();
    const type = await service.requireGroupDirection(605, 3107);
    assert.equal(type.typeId, 605);
    await assert.rejects(
      () => service.requireGroupDirection(605, 2617),
      (error: any) => error?.getStatus?.() === 404,
      'a direction id from another category is not accepted'
    );
    await assert.rejects(
      () => service.requireGroupDirection(605, 491),
      (error: any) => error?.getStatus?.() === 404
    );
  }

  {
    const { repository } = makeHarness();
    const viva: any = {
      listExerciseTypes: async () => ({
        observedAt: new Date().toISOString(),
        request: { method: 'GET', path: '/api/v1/exercises/types', query: '?page=0&size=500' },
        types: types.map((type) => type.typeId === 605
          ? {
              ...type,
              directions: (type.directions || []).map((direction) => direction.directionId === 3107
                ? { ...direction, deleted: true }
                : direction)
            }
          : type)
      })
    };
    const service = new TrainingTypeCatalogService(repository, viva);
    await service.refreshCatalog();
    await assert.rejects(
      () => service.requireGroupDirection(605, 3107),
      (error: any) => error?.getStatus?.() === 409
    );
  }

  {
    // A provider answer without direction lists is not a valid direction catalogue.
    const { repository } = makeHarness();
    const viva: any = {
      listExerciseTypes: async () => ({
        observedAt: new Date().toISOString(),
        request: { method: 'GET', path: '/api/v1/exercises/types', query: '?page=0&size=500' },
        types: [{ typeId: 605, name: 'Падел групповая тренировка', format: 'GROUP', deleted: false, showToUser: true, directionCount: 24 }]
      })
    };
    const service = new TrainingTypeCatalogService(repository, viva);
    const result = await service.refreshCatalog();
    assert.notEqual(result.view.source, 'LIVE');
    assert.equal(result.view.errorCode, 'VIVA_CATALOG_INCOMPLETE');
  }

  {
    // A reported direction count larger than the delivered list is a truncated list.
    const { repository } = makeHarness();
    const viva: any = {
      listExerciseTypes: async () => ({
        observedAt: new Date().toISOString(),
        request: { method: 'GET', path: '/api/v1/exercises/types', query: '?page=0&size=500' },
        types: [{ ...types[0], directionCount: 4 }]
      })
    };
    const service = new TrainingTypeCatalogService(repository, viva);
    const result = await service.refreshCatalog();
    assert.notEqual(result.view.source, 'LIVE');
    assert.equal(result.view.errorCode, 'VIVA_CATALOG_INCOMPLETE');
  }

  {
    // An old stored snapshot remains readable, but is not direction-admission authority.
    const { state, repository } = makeHarness();
    state.stored = {
      tenantId: 'iSkq6G',
      observedAt: new Date().toISOString(),
      fetchedAt: new Date().toISOString(),
      source: 'VIVA',
      providerRequest: { method: 'GET', path: '/api/v1/exercises/types', query: '?page=0&size=500' },
      types: [{
        typeId: 605, name: 'Падел групповая тренировка', format: 'GROUP', deleted: false, showToUser: true, directionCount: 24
      }]
    };
    const service = new TrainingTypeCatalogService(repository, makeHarness().viva);
    const result = await service.getCatalog();
    assert.equal(result.view.source, 'LIVE');
    assert.equal(result.view.directionsReady, false);
    await assert.rejects(
      () => service.requireGroupDirection(605, 3107),
      (error: any) => error?.getStatus?.() === 503
    );
  }

  console.log('Training type catalog service test passed');
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
