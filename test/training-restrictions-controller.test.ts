import * as assert from 'node:assert/strict';
import { TrainingRestrictionsController } from '../src/training-restrictions/training-restrictions.controller';

const controller = new TrainingRestrictionsController({} as any);

for (const method of ['legacySet', 'legacyReset'] as const) {
  assert.throws(
    () => (controller as any)[method](),
    (error: any) => error?.getStatus?.() === 409 &&
      error?.getResponse?.().code === 'DIRECTION_SCOPE_REQUIRED',
    method + ' must reject category-wide writes explicitly'
  );
}

console.log('Training restrictions controller tombstone test passed');
