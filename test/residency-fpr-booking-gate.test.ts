import * as assert from 'node:assert/strict';
import { parseResidencyFprAdmission, RESIDENCY_FPR_BOOKING_GATE } from '../src/tournaments/residency-fpr-booking-gate';
import { RESIDENCY_FPR_EVENT_TYPES } from '../src/subscriptions/residency-booking-policy';

/**
 * Variant B admission boundary. The only accepted selector is viva:direction:7291:type:839;
 * Variant A (5278:839, 5280:1013), the unconfirmed 7291:2572, mixed strings and near misses
 * must parse to null. Offline check only: no flag, publication or provider call is touched.
 */

const B_SELECTOR = 'viva:direction:7291:type:839';
const FPR_ADMISSION = { revision: 1, selector: B_SELECTOR, baseMinor: 100000, priceMinor: 50000 };
const admission = (patch: Record<string, unknown> = {}) => ({ ...FPR_ADMISSION, ...patch });
let cases = 0;

assert.equal(RESIDENCY_FPR_BOOKING_GATE, 'SUBSCRIPTIONS_RESIDENCY_FPR_BOOKING_ENABLED'); cases += 1;
assert.deepEqual([...RESIDENCY_FPR_EVENT_TYPES], [B_SELECTOR]); cases += 1;

// Exact four-field Variant B admission, including a non-round half price.
assert.deepEqual(parseResidencyFprAdmission(admission()), FPR_ADMISSION); cases += 1;
assert.deepEqual(parseResidencyFprAdmission({ revision: 1, selector: B_SELECTOR, baseMinor: 123456, priceMinor: 61728 }),
  { revision: 1, selector: B_SELECTOR, baseMinor: 123456, priceMinor: 61728 }); cases += 1;

// Variant A, mixed, foreign, unconfirmed 2572 and near misses never bind.
for (const selector of [
  'viva:direction:5278:type:839',
  'viva:direction:5280:type:1013',
  'viva:direction:7291:type:2572',
  'viva:direction:5279:type:839',
  'viva:direction:5278:type:1013',
  'viva:direction:4588:type:1613',
  'viva:direction:6307:type:2349',
  'VIVA:DIRECTION:7291:TYPE:839',
  'viva:direction:7291:type:839,viva:direction:5278:type:839',
  'viva:direction:7291:type:839 ',
  'viva:direction:7291:type:839\n',
]) {
  assert.equal(parseResidencyFprAdmission(admission({ selector })), null, selector); cases += 1;
}

// Revision, half price and the exact shape remain mandatory.
for (const patch of [
  { revision: 0 },
  { revision: -1 },
  { revision: 2 },
  { revision: 1.5 },
  { revision: '1' },
  { revision: undefined },
  { priceMinor: 50001 },
  { priceMinor: 49999 },
  { priceMinor: 0 },
  { priceMinor: 100000 },
  { priceMinor: 51728 },
  { baseMinor: 0 },
  { baseMinor: -100000 },
  { baseMinor: 100001, priceMinor: 50001 },
  { baseMinor: 2_000_001 },
  { baseMinor: 100000.5 },
  { baseMinor: '100000' },
  { baseMinor: undefined },
  { selector: undefined },
  { selector: '' },
  { extra: true },
  { price: 50000 }
]) {
  assert.equal(parseResidencyFprAdmission(admission(patch as Record<string, unknown>)), null,
    JSON.stringify(patch)); cases += 1;
}
for (const value of [null, undefined, 0, 1, 'fpr', [], [FPR_ADMISSION], true]) {
  assert.equal(parseResidencyFprAdmission(value), null, String(value)); cases += 1;
}

console.log(`residency FPR Variant B admission: ${cases} cases PASS`);
