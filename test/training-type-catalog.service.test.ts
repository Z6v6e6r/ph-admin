import * as assert from 'node:assert/strict';
import { TrainingTypeCatalogService } from '../src/training-restrictions/training-type-catalog.service';
import { TrainingTypeCatalogEntry } from '../src/training-restrictions/training-restrictions.types';

const types: TrainingTypeCatalogEntry[] = [
  { typeId: 605, name: 'Падел групповая тренировка', format: 'GROUP', deleted: false, showToUser: true, directionCount: 24 },
  { typeId: 599, name: 'Игра в падел', format: 'PERSONAL', deleted: false, showToUser: true, directionCount: 0 },
  { typeId: 491, name: 'Футбольная Академия', format: 'GROUP', deleted: true, showToUser: true, directionCount: 3 }
];

function makeHarness() {
  const state = {
    stored: null as any,
    saveCalls: 0,
    vivaCalls: 0,
    failViva: false,
    failStore: false
  };
  const repository: any = {
    connect: async () => undefined,
    saveCatalog: async (snapshot: any) => {
      if (state.failStore) throw new Error('store down');
      state.stored = snapshot;
      state.saveCalls += 1;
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
        observedAt: '2026-11-10T10:55:22.157Z',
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
    const first = await service.getCatalog(false);
    assert.equal(first.view.source, 'LIVE');
    assert.equal(first.view.stale, false);
    assert.equal(first.types.length, 3);
    assert.equal(state.saveCalls, 1, 'a live catalog is persisted as the trusted snapshot');
    const second = await service.getCatalog(false);
    assert.equal(second.view.source, 'LIVE');
    assert.equal(state.vivaCalls, 1, 'the in-memory TTL cache prevents duplicate Viva calls');
    const forced = await service.getCatalog(true);
    assert.equal(forced.view.source, 'LIVE');
    assert.equal(state.vivaCalls, 2, 'explicit refresh bypasses the cache');
  }

  {
    const { state, repository, viva } = makeHarness();
    const service = new TrainingTypeCatalogService(repository, viva);
    await service.getCatalog(false);
    state.failViva = true;
    const cached = await new TrainingTypeCatalogService(repository, viva).getCatalog(false);
    assert.equal(cached.view.source, 'CACHED');
    assert.equal(cached.view.stale, true);
    assert.equal(cached.view.errorCode, 'VIVA_HTTP_503');
    assert.equal(cached.view.observedAt, '2026-11-10T10:55:22.157Z');
    assert.equal(cached.types.length, 3);
    await assert.rejects(
      () => new TrainingTypeCatalogService(repository, viva).requireGroupType(605, { forAdmission: true }),
      (error: any) => error?.getStatus?.() === 503
    );
  }

  {
    const { repository, viva } = makeHarness();
    const catalog = new TrainingTypeCatalogService(repository, viva);
    await assert.rejects(() => catalog.requireGroupType(605, { forAdmission: true }),
      (error: any) => error?.getStatus?.() === 503);
    const list = viva.listExerciseTypes;
    viva.listExerciseTypes = async () => ({ ...await list(), observedAt: new Date().toISOString() });
    await catalog.getCatalog(true);
    assert.equal((await catalog.requireGroupType(605, { forAdmission: true })).typeId, 605);
  }

  {
    const { state, repository, viva } = makeHarness();
    const service = new TrainingTypeCatalogService(repository, viva);
    state.failViva = true;
    const unavailable = await service.getCatalog(false);
    assert.equal(unavailable.view.source, 'UNAVAILABLE');
    assert.equal(unavailable.types.length, 0);
    assert.equal(unavailable.view.errorCode, 'VIVA_HTTP_503');
  }

  {
    const { state, repository } = makeHarness();
    const service = new TrainingTypeCatalogService(repository, undefined);
    const unavailable = await service.getCatalog(false);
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
    const cached = await new TrainingTypeCatalogService(repository, undefined).getCatalog(false);
    assert.equal(cached.view.source, 'CACHED');
    assert.equal(cached.types.length, 3);
  }

  {
    const { repository, viva } = makeHarness();
    const service = new TrainingTypeCatalogService(repository, viva);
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
    state.failStore = true;
    const live = await service.getCatalog(false);
    assert.equal(live.view.source, 'LIVE', 'a snapshot store failure must not hide the live catalog');
    assert.equal(live.types.length, 3);
  }

  console.log('Training type catalog service test passed');
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
