import * as assert from 'node:assert/strict';
import { VivaAdminService, VivaExerciseTypeCatalogError } from '../src/integrations/viva/viva-admin.service';

const service = new VivaAdminService();
const parse = (service as any).parseExerciseDirections.bind(service) as (
  record: Record<string, unknown>,
  path: string,
  pageIndex: number
) => { directions?: Array<{ directionId: number; name: string; deleted: boolean }>; directionCount: number };

function throwsCode(fn: () => unknown, code: string): void {
  assert.throws(fn, (error: any) => error instanceof VivaExerciseTypeCatalogError && error.code === code);
}

const first = parse({
  directions: [
    { id: 3107, name: 'Старое имя', deleted: false },
    { directionId: 3137, name: 'Сплит D+', deleted: false },
    { id: 3107, name: 'Новое имя', deleted: false }
  ],
  directionCount: 2
}, '/api/v1/exercises/types', 0);
assert.equal(first.directionCount, 2);
assert.equal(first.directions?.length, 2);
assert.equal(first.directions?.find((direction) => direction.directionId === 3107)?.name, 'Новое имя');
assert.equal(first.directions?.find((direction) => direction.directionId === 3137)?.name, 'Сплит D+');

const missing = parse({ directionCount: 24 }, '/api/v1/exercises/types', 0);
assert.equal(missing.directions, undefined, 'an absent direction array stays distinguishable from an empty one');
assert.equal(missing.directionCount, 24);

const empty = parse({ directions: [], directionCount: 0 }, '/api/v1/exercises/types', 0);
assert.deepEqual(empty.directions, []);
assert.equal(empty.directionCount, 0);

throwsCode(
  () => parse({ directions: 'not-an-array' }, '/api/v1/exercises/types', 0),
  'VIVA_CATALOG_INVALID'
);
throwsCode(
  () => parse({ directions: [{ name: 'No id' }] }, '/api/v1/exercises/types', 0),
  'VIVA_CATALOG_INVALID'
);
throwsCode(
  () => parse({ directions: [{ id: 0, name: 'Zero' }] }, '/api/v1/exercises/types', 0),
  'VIVA_CATALOG_INVALID'
);
throwsCode(
  () => parse({
    directions: [{ id: 3107, name: 'Only one' }],
    directionCount: 2
  }, '/api/v1/exercises/types', 0),
  'VIVA_CATALOG_INCOMPLETE'
);

console.log('Viva exercise direction parser test passed');
