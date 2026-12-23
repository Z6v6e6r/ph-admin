import 'reflect-metadata';
import * as assert from 'node:assert/strict';
import { plainToInstance } from 'class-transformer';
import { validateSync } from 'class-validator';
import { CreatePolicyVersionDto } from '../src/subscriptions/dto/create-policy-version.dto';
import { SubscriptionsService } from '../src/subscriptions/subscriptions.service';
import { compileSubscriptionRuntimeProjection } from '../src/subscriptions/subscription-runtime-projection';
import {
  RESIDENCY_BOOKING_COMPATIBILITY, RESIDENCY_FPR_EVENT_TYPES, RESIDENCY_PRODUCT_ID,
  RESIDENCY_TOURNAMENT_COMPATIBILITY, buildResidencyPolicyCandidate,
  residencyBookingPolicyBlockers, residencyPublicationBlockers
} from '../src/subscriptions/residency-booking-policy';
import { existingFprBenefit } from '../src/subscriptions/residency-provider-sync.service';
import { buildSubscriptionProjectionFence } from '../src/subscriptions/subscription-projection-fence';
import { computeSubscriptionRuntimeProjectionDigest } from '../src/subscriptions/subscription-runtime-contracts';

/**
 * Variant B historical FPR boundary. The candidate is offline: no publication, no flag change and
 * no provider call is performed here. Fixtures are synthesized through the real catalog compiler.
 */

const SUBSCRIPTION_TYPE_ID = 'subscription_type:fixture-fpr-b';
const MAPPING_ID = 'mapping:fixture-fpr-b';
const B_SELECTOR = 'viva:direction:7291:type:839';
const A_SELECTORS = ['viva:direction:5278:type:839', 'viva:direction:5280:type:1013'];
const V3_EFFECTIVE_AT = '2026-12-14T21:00:00.000Z';
const GAME_SELECTOR = 'viva:direction:4588:type:1613';
const GROUP_SELECTORS = ['viva:direction:3685:type:605', 'viva:direction:3687:type:605'];

const service: any = Object.create(SubscriptionsService.prototype);
const compile = (dto: any, version: number) => {
  assert.deepEqual(validateSync(plainToInstance(CreatePolicyVersionDto, dto)), []);
  service.validateRawPolicyControls(dto);
  const normalized = service.normalizePolicy(dto);
  service.validatePolicy(normalized);
  return compileSubscriptionRuntimeProjection({
    ...normalized, subscriptionTypeId: SUBSCRIPTION_TYPE_ID, version, status: 'PUBLISHED'
  });
};

const v2Dto = buildResidencyPolicyCandidate({
  effectiveAt: '2026-11-09T21:00:00.000Z', gameEventTypeIds: [GAME_SELECTOR],
  groupTrainingEventTypeIds: GROUP_SELECTORS
});
const v2 = compile(v2Dto, 2);
const v3Dto = buildResidencyPolicyCandidate({
  effectiveAt: V3_EFFECTIVE_AT, gameEventTypeIds: [GAME_SELECTOR], groupTrainingEventTypeIds: GROUP_SELECTORS,
  tournamentEventTypeIds: [B_SELECTOR]
});
const v3 = compile(v3Dto, 3);

// Approved Variant B composition.
assert.deepEqual(residencyBookingPolicyBlockers(v3), []);
const tournament = (p: any) => p.benefitRules.find((rule: any) => rule.category === 'TOURNAMENT');
assert.deepEqual(tournament(v3).externalEventTypeIds, [B_SELECTOR]);
assert.equal(tournament(v3).percentage, 50);
assert.deepEqual(tournament(v3).actions, ['BOOK_TOURNAMENT']);
assert.equal(tournament(v3).allStations, true);
assert.equal(tournament(v3).stationIds.length, 0);
assert.equal(v3.benefitRules.find((rule: any) => rule.category === 'GAME')!.percentage, 30);
assert.equal(v3.benefitRules.find((rule: any) => rule.category === 'GROUP_TRAINING')!.percentage, 50);
assert.equal(v3.lifecycle.validityDays, 30);
assert.equal(v3.lifecycle.activationMode, 'PURCHASE');
assert.equal(v3.usage.weeklyUsageLimit, null);
assert.deepEqual(v3.stationAccessRules.map((rule: any) => rule.selector.kind), ['ALL_STATIONS']);
assert.equal(v3Dto.applyTo, 'NEW_ONLY');

// v2 stays historically valid, including an already-published Variant A tournament rule.
assert.deepEqual(residencyBookingPolicyBlockers(v2), []);
assert.deepEqual(v2.benefitRules.find((rule: any) => rule.category === 'TOURNAMENT'), undefined);
const legacyA = compile(buildResidencyPolicyCandidate({
  effectiveAt: '2026-11-09T21:00:00.000Z', gameEventTypeIds: [GAME_SELECTOR], groupTrainingEventTypeIds: GROUP_SELECTORS,
  tournamentEventTypeIds: [...A_SELECTORS]
}), 2);
assert.deepEqual(residencyBookingPolicyBlockers(legacyA), []);
assert.deepEqual(tournament(legacyA).externalEventTypeIds, [...A_SELECTORS]);

// Variant B cannot extend a historical or future policy version.
for (const policyVersion of [1, 2, 4]) {
  const wrongVersion = { ...v3, policyVersion };
  assert.deepEqual(residencyBookingPolicyBlockers(wrongVersion), ['FPR_SCOPE_UNSUPPORTED']);
}
assert.deepEqual(residencyBookingPolicyBlockers({ ...legacyA, policyVersion: 1 }), []);

// The FPR variant-B selector remains exclusive when it is present: mixed, duplicate,
// foreign or 7291:2572 selectors are unsupported.
for (const selectors of [
  [B_SELECTOR, B_SELECTOR],
  ['viva:direction:5278:type:839', B_SELECTOR],
  ['viva:direction:7291:type:839', 'viva:direction:7291:type:2572']
]) {
  const invalid = structuredClone(v3);
  tournament(invalid).externalEventTypeIds = selectors;
  assert.ok(residencyBookingPolicyBlockers(invalid).includes('FPR_SCOPE_UNSUPPORTED'), selectors.join(','));
}
const noTournament = structuredClone(v3);
noTournament.benefitRules = noTournament.benefitRules.filter((rule: any) => rule.category !== 'TOURNAMENT');
assert.ok(residencyBookingPolicyBlockers(noTournament).includes('FPR_SCOPE_UNSUPPORTED'));

// The 2026-12-23 owner decision allows v3 to carry the full approved tournament scope.
const allTournamentsWithoutFpr = structuredClone(v3);
tournament(allTournamentsWithoutFpr).externalEventTypeIds = [
  'viva:direction:2617:type:839', 'viva:direction:5278:type:839',
  'viva:direction:5280:type:1013', 'viva:direction:7583:type:839'
];
assert.deepEqual(residencyBookingPolicyBlockers(allTournamentsWithoutFpr), []);

// Publication guard: v3 effectiveAt must be strictly in the future, v1/v2 and other products exempt.
const publicationNow = Date.parse('2026-12-04T00:00:00.000Z');
assert.deepEqual(residencyPublicationBlockers({
  providerProductId: RESIDENCY_PRODUCT_ID, policyVersion: 3, effectiveAt: V3_EFFECTIVE_AT, now: publicationNow
}), []);
for (const effectiveAt of ['2026-12-04T00:00:00.000Z', '2026-12-03T21:00:00.000Z', 'not-an-instant']) {
  assert.deepEqual(residencyPublicationBlockers({
    providerProductId: RESIDENCY_PRODUCT_ID, policyVersion: 3, effectiveAt, now: publicationNow
  }), ['RESIDENCY_V3_EFFECTIVE_AT_MUST_BE_FUTURE'], effectiveAt);
}
assert.deepEqual(residencyPublicationBlockers({
  providerProductId: RESIDENCY_PRODUCT_ID, policyVersion: 2, effectiveAt: '2026-11-09T21:00:00.000Z', now: publicationNow
}), []);
assert.deepEqual(residencyPublicationBlockers({
  providerProductId: 'other-product', policyVersion: 3, effectiveAt: '2026-12-03T21:00:00.000Z', now: publicationNow
}), []);

// Historical benefit fixtures.
const mapping: any = { mappingId: MAPPING_ID, revision: 7, subscriptionTypeId: SUBSCRIPTION_TYPE_ID };
const source: any = {
  schemaVersion: 3, publicationId: 'publication:v2-fixture', subscriptionTypeId: SUBSCRIPTION_TYPE_ID,
  policyVersion: 2, policyDigest: computeSubscriptionRuntimeProjectionDigest(v2), mappingId: MAPPING_ID,
  dictionaryRevision: 'dictionary:v2-fixture', runtimeProjection: v2, runtimeCompatibility: RESIDENCY_BOOKING_COMPATIBILITY,
  state: 'PUBLISHED', effectiveAt: '2026-11-09T21:00:00.000Z', publishedAt: '2026-11-09T21:00:00.000Z'
};
const current = (): any => ({
  schemaVersion: 3, publicationId: 'publication:v3-fixture', subscriptionTypeId: SUBSCRIPTION_TYPE_ID,
  policyVersion: 3, policyDigest: computeSubscriptionRuntimeProjectionDigest(v3), mappingId: MAPPING_ID,
  dictionaryRevision: 'dictionary:v3-fixture', runtimeProjection: structuredClone(v3),
  runtimeCompatibility: RESIDENCY_TOURNAMENT_COMPATIBILITY, state: 'PUBLISHED',
  effectiveAt: V3_EFFECTIVE_AT, publishedAt: '2026-12-04T00:00:00.000Z'
});
const snapshot = (publication: any) => ({
  mapping, publications: [source, publication],
  fence: buildSubscriptionProjectionFence({ mapping, publication, previous: null })
});
const observation: any = {
  subscriptionInstanceId: 'residency_instance:fixture', facts: { purchasedAt: '2026-12-01T00:00:00.000Z' }
};
const now = Date.parse('2026-12-15T00:00:00.000Z');
const previousFlag = process.env.SUBSCRIPTIONS_RESIDENCY_EXISTING_FPR_ENABLED;
process.env.SUBSCRIPTIONS_RESIDENCY_EXISTING_FPR_ENABLED = 'true';

const benefit = existingFprBenefit(snapshot(current()) as any, source, observation, now);
assert.ok(benefit);
assert.equal(benefit?.schemaVersion, 1);
assert.equal(benefit?.policyVersion, 3);
assert.equal(benefit?.percentage, 50);
assert.deepEqual(benefit?.durationMinutes, [60, 90, 120]);
assert.deepEqual(benefit?.externalEventTypeIds, [B_SELECTOR]);
assert.deepEqual(benefit?.externalEventTypeIds, [...RESIDENCY_FPR_EVENT_TYPES]);
assert.equal(benefit?.publicationId, 'publication:v3-fixture');
assert.equal(benefit?.sourcePublicationId, 'publication:v2-fixture');
assert.equal(benefit?.mappingId, MAPPING_ID);
assert.equal(benefit?.effectiveAt, V3_EFFECTIVE_AT);
assert.equal(benefit?.ruleId, tournament(v3).ruleId);

// A, mixed, foreign and 2572 never receive the historical right.
for (const selectors of [
  ['viva:direction:5278:type:839'],
  [...A_SELECTORS],
  ['viva:direction:5278:type:839', B_SELECTOR],
  ['viva:direction:7291:type:2572'],
  ['viva:direction:5279:type:839'],
  ['viva:direction:4588:type:1613']
]) {
  const publication = current();
  tournament(publication.runtimeProjection).externalEventTypeIds = selectors;
  assert.equal(existingFprBenefit(snapshot(publication) as any, source, observation, now), undefined, selectors.join(','));
}
// Timing, publication state, source version and binding negatives.
assert.equal(existingFprBenefit(snapshot(current()) as any, source,
  { ...observation, facts: { purchasedAt: V3_EFFECTIVE_AT } }, now), undefined);
assert.equal(existingFprBenefit(snapshot(current()) as any, source, observation, Date.parse('2026-12-14T20:59:59.999Z')), undefined);
assert.equal(existingFprBenefit(snapshot(current()) as any, { ...source, policyVersion: 3 }, observation, now), undefined);
assert.equal(existingFprBenefit(snapshot(current()) as any,
  { ...source, runtimeProjection: { ...v2, benefitRules: [...v2.benefitRules, tournament(v3)] } }, observation, now), undefined);
assert.equal(existingFprBenefit(snapshot({ ...current(), state: 'SUPERSEDED' }) as any, source, observation, now), undefined);
assert.equal(existingFprBenefit(snapshot(current()) as any, source, observation, Date.parse('2026-12-04T00:00:00.000Z')), undefined);
const futurePublished = current();
futurePublished.publishedAt = '2026-12-20T00:00:00.000Z';
assert.equal(existingFprBenefit(snapshot(futurePublished) as any, source, observation, now), undefined);
const mismatchedSource = { ...source, mappingId: 'mapping:other' };
assert.equal(existingFprBenefit(snapshot(current()) as any, mismatchedSource, observation, now), undefined);
const tamperedFence = snapshot(current());
tamperedFence.fence = { ...tamperedFence.fence, bindingDigest: `sha256:${'a'.repeat(64)}` as `sha256:${string}` };
assert.equal(existingFprBenefit(tamperedFence as any, source, observation, now), undefined);

// Env gate stays default-off.
process.env.SUBSCRIPTIONS_RESIDENCY_EXISTING_FPR_ENABLED = 'false';
assert.equal(existingFprBenefit(snapshot(current()) as any, source, observation, now), undefined);
if (previousFlag === undefined) delete process.env.SUBSCRIPTIONS_RESIDENCY_EXISTING_FPR_ENABLED;
else process.env.SUBSCRIPTIONS_RESIDENCY_EXISTING_FPR_ENABLED = previousFlag;

console.log('Residency FPR Variant B D0/D1 contract checks passed');
