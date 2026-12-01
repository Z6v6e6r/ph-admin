import * as assert from 'node:assert/strict';
import { parseResidencyFprAdmission, RESIDENCY_FPR_BOOKING_GATE } from '../src/tournaments/residency-fpr-booking-gate';
import { RESIDENCY_FPR_EVENT_TYPES } from '../src/subscriptions/residency-booking-policy';

/**
 * Narrow Variant B compatibility at the admission boundary (#36/7319352887).
 *
 * The historical FPR gate admits only the two reviewed FPR tournament selectors. The
 * approved Variant B tournament selector must never pass this admission, so a B booking
 * cannot consume the historical FPR right. The B profile keeps its own publication and
 * consumer path; its policy acceptance and the "historical benefit is not extended to B"
 * boundary are asserted in test/residency-fpr-d1.test.ts.
 */

const VARIANT_B_TOURNAMENT_SELECTOR = 'viva:direction:7291:type:839';
const FPR_ADMISSION = { revision: 1, selector: RESIDENCY_FPR_EVENT_TYPES[0], baseMinor: 100000, priceMinor: 50000 };
const admission = (patch: Record<string, unknown> = {}) => ({ ...FPR_ADMISSION, ...patch });
let cases = 0;

assert.equal(RESIDENCY_FPR_BOOKING_GATE, 'SUBSCRIPTIONS_RESIDENCY_FPR_BOOKING_ENABLED'); cases += 1;

// Positive admission for each agreed historical FPR selector.
for (const selector of RESIDENCY_FPR_EVENT_TYPES) {
  assert.deepEqual(parseResidencyFprAdmission(admission({ selector })), { ...FPR_ADMISSION, selector }); cases += 1;
}

// The approved Variant B tournament selector is not a historical FPR admission.
assert.equal(parseResidencyFprAdmission(admission({ selector: VARIANT_B_TOURNAMENT_SELECTOR })), null); cases += 1;
assert.equal(parseResidencyFprAdmission(admission({ selector: 'viva:direction:7291:type:2572' })), null); cases += 1;
// Mixed, foreign and near-miss selectors never bind to the historical profile.
for (const selector of [
  'viva:direction:5278:type:7291',
  'viva:direction:4588:type:1613',
  'viva:direction:6307:type:2349',
  'VIVA:DIRECTION:5278:TYPE:839',
  'viva:direction:5278:type:839,viva:direction:7291:type:839',
  'viva:direction:5278:type:839 ',
]) {
  assert.equal(parseResidencyFprAdmission(admission({ selector })), null, selector); cases += 1;
}

// Revision, half price and exact shape stay mandatory for both approved profiles.
for (const patch of [
  { revision: 0 },
  { revision: -1 },
  { revision: 1.5 },
  { revision: '1' },
  { revision: undefined },
  { priceMinor: 50001 },
  { priceMinor: 49999 },
  { priceMinor: 0 },
  { priceMinor: 100000 },
  { baseMinor: 0 },
  { baseMinor: -100000 },
  { baseMinor: 2_000_001 },
  { baseMinor: 100000.5 },
  { baseMinor: '100000' },
  { extra: true },
]) {
  assert.equal(parseResidencyFprAdmission(admission(patch as Record<string, unknown>)), null,
    JSON.stringify(patch)); cases += 1;
}
for (const value of [null, undefined, 0, 1, 'fpr', [], [FPR_ADMISSION], { ...FPR_ADMISSION, selector: undefined }]) {
  assert.equal(parseResidencyFprAdmission(value), null, String(value)); cases += 1;
}

console.log(`residency FPR admission scope vs Variant B: ${cases} cases PASS`);
