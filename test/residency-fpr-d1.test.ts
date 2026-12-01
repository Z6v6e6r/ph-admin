import 'reflect-metadata';
import * as assert from 'node:assert/strict';
import { plainToInstance } from 'class-transformer';
import { validateSync } from 'class-validator';
import { CreatePolicyVersionDto } from '../src/subscriptions/dto/create-policy-version.dto';
import { SubscriptionsService } from '../src/subscriptions/subscriptions.service';
import { compileSubscriptionRuntimeProjection } from '../src/subscriptions/subscription-runtime-projection';
import {
  buildResidencyPolicyCandidate, RESIDENCY_BOOKING_COMPATIBILITY, RESIDENCY_FPR_EVENT_TYPES,
  RESIDENCY_PRODUCT_ID, RESIDENCY_TOURNAMENT_COMPATIBILITY, RESIDENCY_VARIANT_B_TOURNAMENT_EVENT_TYPES,
  residencyBookingPolicyBlockers, residencyPublicationBlockers
} from '../src/subscriptions/residency-booking-policy';
import { parseResidencyFprAdmission } from '../src/tournaments/residency-fpr-booking-gate';
import { existingFprBenefit } from '../src/subscriptions/residency-provider-sync.service';
import { buildSubscriptionProjectionFence } from '../src/subscriptions/subscription-projection-fence';
import { computeSubscriptionRuntimeProjectionDigest } from '../src/subscriptions/subscription-runtime-contracts';

const service: any = Object.create(SubscriptionsService.prototype);
const subscriptionTypeId = 'type:residency-d1-fixture';
const scope = {
  gameEventTypeIds: ['viva:direction:4588:type:1613'],
  groupTrainingEventTypeIds: ['viva:direction:6307:type:2349']
};
const effectiveAt = '2026-12-07T21:00:00.000Z';
const createDto = buildResidencyPolicyCandidate({
  ...scope, effectiveAt, tournamentEventTypeIds: [...RESIDENCY_FPR_EVENT_TYPES]
});
const legacyProjection = compileSubscriptionRuntimeProjection({
  ...service.normalizePolicy(buildResidencyPolicyCandidate({
    ...scope, effectiveAt: '2026-11-01T00:00:00.000Z'
  })), subscriptionTypeId, version: 2, status: 'PUBLISHED'
});
const base = {
  subscriptionTypeId, mappingId: 'mapping:residency-d1-fixture', publicationId: 'publication:v2-fixture',
  policyVersion: 2, runtimeProjection: legacyProjection, runtimeCompatibility: RESIDENCY_BOOKING_COMPATIBILITY,
  policyDigest: computeSubscriptionRuntimeProjectionDigest(legacyProjection)
};
const v3Projection = compileSubscriptionRuntimeProjection({
  ...service.normalizePolicy(createDto), subscriptionTypeId, version: 3, status: 'PUBLISHED'
});
const candidate = {
  createDto, runtimeProjection: v3Projection,
  target: { policyDigest: computeSubscriptionRuntimeProjectionDigest(v3Projection) }
};
const mapping: any = { mappingId: base.mappingId, revision: 235, subscriptionTypeId: base.subscriptionTypeId };
const publication = (): any => ({
  schemaVersion: 3, publicationId: 'publication:v3-fixture', subscriptionTypeId: base.subscriptionTypeId,
  policyVersion: 3, policyDigest: candidate.target.policyDigest, mappingId: base.mappingId,
  dictionaryRevision: 'dictionary:fixture', runtimeProjection: structuredClone(candidate.runtimeProjection),
  runtimeCompatibility: RESIDENCY_TOURNAMENT_COMPATIBILITY, state: 'PUBLISHED',
  effectiveAt: '2026-12-07T21:00:00.000Z', publishedAt: '2026-12-08T00:00:00.000Z',
  publishedBy: 'admin:fixture', supersededAt: null, supersededBy: null,
  impactPreviewRef: 'impact:fixture', approvalAuditRef: 'audit:fixture',
  idempotency: { actorId: 'admin:fixture', key: 'fixture', requestHash: 'a'.repeat(64), correlationId: 'corr:fixture' }
});
const source: any = {
  publicationId: base.publicationId, policyVersion: 2, policyDigest: base.policyDigest,
  mappingId: base.mappingId, subscriptionTypeId: base.subscriptionTypeId,
  runtimeProjection: base.runtimeProjection, runtimeCompatibility: base.runtimeCompatibility
};
const observation: any = { subscriptionInstanceId: 'residency_instance:fixture', facts: { purchasedAt: '2026-12-01T00:00:00.000Z' } };
const snapshot = (current: any) => ({ mapping, publications: [source, current], fence: buildSubscriptionProjectionFence({ mapping, publication: current, previous: null }) });

assert.equal(computeSubscriptionRuntimeProjectionDigest(base.runtimeProjection), base.policyDigest);
assert.deepEqual(residencyBookingPolicyBlockers(candidate.runtimeProjection), []);
assert.equal(candidate.target.policyDigest, computeSubscriptionRuntimeProjectionDigest(candidate.runtimeProjection));
const dto = plainToInstance(CreatePolicyVersionDto, candidate.createDto);
assert.deepEqual(validateSync(dto), []);
service.validateRawPolicyControls(dto);
const normalized = service.normalizePolicy(dto);
service.validatePolicy(normalized);
const compiled = compileSubscriptionRuntimeProjection({
  ...normalized, subscriptionTypeId: base.subscriptionTypeId, version: 3, status: 'PUBLISHED'
});
assert.equal(computeSubscriptionRuntimeProjectionDigest(compiled), candidate.target.policyDigest);
assert.deepEqual(candidate.runtimeProjection.benefitRules[2].externalEventTypeIds, [...RESIDENCY_FPR_EVENT_TYPES]);
assert.deepEqual(candidate.runtimeProjection.benefitRules.slice(0, 2), base.runtimeProjection.benefitRules);
assert.equal(base.runtimeProjection.lifecycle.validityDays, 30);
assert.equal(candidate.runtimeProjection.lifecycle.validityDays, 30);
assert.deepEqual(residencyPublicationBlockers({ providerProductId: RESIDENCY_PRODUCT_ID, policyVersion: 3, effectiveAt: '2026-12-07T21:00:00.000Z', now: Date.parse('2026-12-08T00:00:00.000Z') }), ['RESIDENCY_V3_EFFECTIVE_AT_MUST_BE_FUTURE']);
assert.deepEqual(residencyPublicationBlockers({ providerProductId: RESIDENCY_PRODUCT_ID, policyVersion: 3, effectiveAt: '2026-12-09T21:00:00.000Z', now: Date.parse('2026-12-08T00:00:00.000Z') }), []);
assert.deepEqual(residencyPublicationBlockers({ providerProductId: 'other', policyVersion: 3, effectiveAt: '2026-12-07T21:00:00.000Z', now: Date.parse('2026-12-08T00:00:00.000Z') }), []);

for (const selector of ['viva:direction:5279:type:839', 'viva:direction:5278:type:1013']) {
  const invalid = structuredClone(candidate.runtimeProjection);
  invalid.benefitRules[2].externalEventTypeIds = [selector];
  assert.ok(residencyBookingPolicyBlockers(invalid).includes('FPR_SCOPE_UNSUPPORTED'), selector);
}
const mixedScope = structuredClone(candidate.runtimeProjection);
mixedScope.benefitRules[2].externalEventTypeIds.push('viva:direction:7291:type:839');
assert.ok(residencyBookingPolicyBlockers(mixedScope).includes('FPR_SCOPE_UNSUPPORTED'));
const noTournament = structuredClone(candidate.runtimeProjection);
noTournament.benefitRules = noTournament.benefitRules.filter((rule: any) => rule.category !== 'TOURNAMENT');
assert.ok(residencyBookingPolicyBlockers(noTournament).includes('FPR_SCOPE_UNSUPPORTED'));

const previous = process.env.SUBSCRIPTIONS_RESIDENCY_EXISTING_FPR_ENABLED;
process.env.SUBSCRIPTIONS_RESIDENCY_EXISTING_FPR_ENABLED = 'true';
const current = publication();
const now = Date.parse('2026-12-09T00:00:00.000Z');
const benefit = existingFprBenefit(snapshot(current) as any, source, observation, now);
assert.equal(benefit?.policyVersion, 3);
assert.equal(benefit?.percentage, 50);
assert.equal(benefit?.publicationId, 'publication:v3-fixture');
assert.deepEqual(benefit?.externalEventTypeIds, [...RESIDENCY_FPR_EVENT_TYPES]);
assert.equal(existingFprBenefit(snapshot(current) as any, source, { ...observation, facts: { purchasedAt: '2026-12-08T00:00:00.000Z' } }, now), undefined);
assert.equal(existingFprBenefit(snapshot(current) as any, { ...source, policyVersion: 3 }, observation, now), undefined);
const variantB = publication();
variantB.runtimeProjection.benefitRules[2].externalEventTypeIds = [...RESIDENCY_VARIANT_B_TOURNAMENT_EVENT_TYPES];
variantB.policyDigest = computeSubscriptionRuntimeProjectionDigest(variantB.runtimeProjection);
assert.deepEqual(residencyBookingPolicyBlockers(variantB.runtimeProjection), []);
const benefitB = existingFprBenefit(snapshot(variantB) as any, source, observation, now);
assert.equal(benefitB?.policyVersion, 3);
assert.equal(benefitB?.percentage, 50);
assert.deepEqual(benefitB?.externalEventTypeIds, [...RESIDENCY_VARIANT_B_TOURNAMENT_EVENT_TYPES]);
assert.deepEqual(benefitB?.durationMinutes, [60, 90, 120]);
const mixedVariantB = publication();
mixedVariantB.runtimeProjection.benefitRules[2].externalEventTypeIds = [
  ...RESIDENCY_VARIANT_B_TOURNAMENT_EVENT_TYPES, ...RESIDENCY_FPR_EVENT_TYPES
];
mixedVariantB.policyDigest = computeSubscriptionRuntimeProjectionDigest(mixedVariantB.runtimeProjection);
assert.ok(residencyBookingPolicyBlockers(mixedVariantB.runtimeProjection).includes('FPR_SCOPE_UNSUPPORTED'));
assert.equal(existingFprBenefit(snapshot(mixedVariantB) as any, source, observation, now), undefined);
const foreignVariant = publication();
foreignVariant.runtimeProjection.benefitRules[2].externalEventTypeIds = ['viva:direction:5279:type:839'];
foreignVariant.policyDigest = computeSubscriptionRuntimeProjectionDigest(foreignVariant.runtimeProjection);
assert.equal(existingFprBenefit(snapshot(foreignVariant) as any, source, observation, now), undefined);
for (const selector of [...RESIDENCY_FPR_EVENT_TYPES, ...RESIDENCY_VARIANT_B_TOURNAMENT_EVENT_TYPES]) {
  assert.deepEqual(parseResidencyFprAdmission({ revision: 1, selector, baseMinor: 100000, priceMinor: 50000 }),
    { revision: 1, selector, baseMinor: 100000, priceMinor: 50000 });
}
for (const selector of ['viva:direction:5279:type:839', 'viva:direction:5278:type:1013', 'viva:direction:7291:type:2572']) {
  assert.equal(parseResidencyFprAdmission({ revision: 1, selector, baseMinor: 100000, priceMinor: 50000 }), null, selector);
}
assert.equal(parseResidencyFprAdmission({ revision: 1, selector: 'viva:direction:7291:type:839', baseMinor: 100000, priceMinor: 49999 }), null);
assert.equal(parseResidencyFprAdmission({ revision: 1, selector: 'viva:direction:7291:type:839', baseMinor: 100000, priceMinor: 50000, extra: true } as any), null);
assert.equal(existingFprBenefit(snapshot(current) as any, source, observation, Date.parse('2026-12-07T00:00:00.000Z')), undefined);
process.env.SUBSCRIPTIONS_RESIDENCY_EXISTING_FPR_ENABLED = 'false';
assert.equal(existingFprBenefit(snapshot(current) as any, source, observation, now), undefined);
if (previous === undefined) delete process.env.SUBSCRIPTIONS_RESIDENCY_EXISTING_FPR_ENABLED;
else process.env.SUBSCRIPTIONS_RESIDENCY_EXISTING_FPR_ENABLED = previous;

console.log('Residency FPR D0/D1 contract checks passed');
