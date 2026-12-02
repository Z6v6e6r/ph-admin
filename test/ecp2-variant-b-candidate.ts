import 'reflect-metadata';
import * as fs from 'node:fs';
import {execFileSync} from 'node:child_process';
import {plainToInstance} from 'class-transformer';
import {validate} from 'class-validator';
import {
  buildResidencyPolicyCandidate, residencyBookingPolicyBlockers, residencyBookingCompatibilityMatches, residencyPublicationBlockers,
  RESIDENCY_TOURNAMENT_COMPATIBILITY, LK_NODE_RED_RESIDENCY_BOOKING_V2, RESIDENCY_PRODUCT_ID
} from '../src/subscriptions/residency-booking-policy';
import {assertPolicySupportedByPublicationAdapter, publicationAdapterRuntimeCompatibility} from '../src/subscriptions/subscription-publication-enforcement-adapter';
import {CreatePolicyVersionDto} from '../src/subscriptions/dto/create-policy-version.dto';
import {SubscriptionsService} from '../src/subscriptions/subscriptions.service';
import {compileSubscriptionRuntimeProjection} from '../src/subscriptions/subscription-runtime-projection';
import {computeSubscriptionRuntimeProjectionDigest} from '../src/subscriptions/subscription-runtime-contracts';
import {evaluateSubscriptionShadowQuote} from '../src/subscriptions/subscription-shadow-quote';
import {resolveSubscriptionSalePeriod} from '../src/subscriptions/subscription-sale-period-resolver';

const OUT_DIR = process.env.ECP2_OUT;
const sourceCommit = execFileSync('git', ['rev-parse', 'HEAD'], {encoding: 'utf8'}).trim();
const effectiveAt = '2026-12-01T11:30:00.000Z';
const result: any = {candidateAt: new Date().toISOString(), repository: 'Z6v6e6r/ph-admin', sourceCommit,
  variant: 'B', productId: RESIDENCY_PRODUCT_ID, productScope: {types: [839, 2572], directions: [7291], entry: '/sub_hab'},
  tournamentEventTypeIds: ['viva:direction:7291:type:839'], checks: []};
const check = (name: string, fn: () => void) => { try { fn(); result.checks.push({name, pass: true}); } catch (e: any) { result.checks.push({name, pass: false, error: String(e && e.message || e)}); } };

async function main() {
  if (process.env.EXPECT_SOURCE_COMMIT && process.env.EXPECT_SOURCE_COMMIT !== sourceCommit) {
    throw new Error('SOURCE_COMMIT_MISMATCH');
  }
  const dto = buildResidencyPolicyCandidate({effectiveAt,
    gameEventTypeIds: ['viva:direction:4588:type:1613'],
    groupTrainingEventTypeIds: ['viva:direction:6307:type:2349'],
    tournamentEventTypeIds: ['viva:direction:7291:type:839']});
  result.dto = dto;

  const dtoErrors = await validate(plainToInstance(CreatePolicyVersionDto, dto));
  result.checks.push({name: 'CreatePolicyVersionDto validation', pass: dtoErrors.length === 0, errors: dtoErrors.length});
  if (dtoErrors.length) throw new Error('DTO_INVALID');

  const service = Object.create(SubscriptionsService.prototype) as any;
  service.validateRawPolicyControls(dto);
  const normalized = service.normalizePolicy(dto);
  service.validatePolicy(normalized);
  result.checks.push({name: 'normalizePolicy + validatePolicy', pass: true});
  result.tournamentRule = (normalized as any).benefitRules.find((r: any) => r.category === 'TOURNAMENT');
  result.normalizedDigest = computeSubscriptionRuntimeProjectionDigest(compileSubscriptionRuntimeProjection({...normalized, subscriptionTypeId: 'type:residency', version: 3, status: 'PUBLISHED'}));

  const projection = compileSubscriptionRuntimeProjection({...normalized, subscriptionTypeId: 'type:residency', version: 3, status: 'PUBLISHED'});
  const blockers = residencyBookingPolicyBlockers(projection);
  result.checks.push({name: 'residencyBookingPolicyBlockers empty', pass: blockers.length === 0, blockers});
  result.projectionDigest = computeSubscriptionRuntimeProjectionDigest(projection);

  const publication: any = {schemaVersion: 3, publicationId: 'publication:residency', subscriptionTypeId: 'type:residency', policyVersion: 3,
    policyDigest: result.projectionDigest, mappingId: 'mapping:residency', dictionaryRevision: 'dictionary:ecp2-variant-b-candidate',
    runtimeProjection: projection, state: 'PUBLISHED', effectiveAt, publishedAt: effectiveAt, publishedBy: 'admin:candidate',
    supersededAt: null, supersededBy: null, impactPreviewRef: 'impact:ecp2-variant-b-candidate', approvalAuditRef: 'audit:ecp2-variant-b-candidate',
    runtimeCompatibility: {adapterId: 'LK1_RESIDENCY_BOOKING', contractVersion: 2, capabilityDigest: RESIDENCY_TOURNAMENT_COMPATIBILITY.capabilityDigest},
    idempotency: {actorId: 'admin:candidate', key: 'ecp2-variant-b-candidate', requestHash: 'b'.repeat(64), correlationId: 'corr:ecp2-variant-b'}};
  result.compatibility = {expected: RESIDENCY_TOURNAMENT_COMPATIBILITY, matches: residencyBookingCompatibilityMatches(projection, publication.runtimeCompatibility),
    adapterV2: publicationAdapterRuntimeCompatibility(LK_NODE_RED_RESIDENCY_BOOKING_V2)};
  assertPolicySupportedByPublicationAdapter(LK_NODE_RED_RESIDENCY_BOOKING_V2, {...normalized, subscriptionTypeId: 'type:residency', version: 3, providerBinding: dto.providerBinding} as any);
  result.checks.push({name: 'publication adapter V2 accepts policy', pass: true});

  const instance: any = {subscriptionInstanceId: 'instance:ecp2-candidate', subscriptionTypeId: 'type:residency', policyVersion: 3, state: 'ACTIVE', activeFrom: effectiveAt, activeTo: '2026-12-31T00:00:00.000Z'};
  const aggregate: any = {subscriptionInstanceId: 'instance:ecp2-candidate', revision: 1, activeServiceCount: 0, activeServices: [], remainingUnits: 0, dailyUsage: {}, weeklyUsage: {}, monthlyUsage: {}, futureBookingCount: 0};
  const quotes: any[] = [];
  for (const [action, category, eventId, base] of [
    ['CREATE_GAME', 'GAME', 'viva:direction:4588:type:1613', 100000],
    ['JOIN_GAME', 'GAME', 'viva:direction:4588:type:1613', 100000],
    ['BOOK_GROUP_TRAINING', 'GROUP_TRAINING', 'viva:direction:6307:type:2349', 100000],
    ['BOOK_TOURNAMENT', 'TOURNAMENT', 'viva:direction:7291:type:839', 100000],
  ] as const) {
    const quote = evaluateSubscriptionShadowQuote({evaluatedAt: '2026-12-01T12:00:00.000Z', publication, instance, aggregate, action: action as any,
      target: {resolutionSource: 'SERVER', targetId: 'target:ecp2', stationId: 'station:ecp2', category: category as any, externalEventTypeId: eventId,
        productTypeId: null, durationMinutes: 60, startsAt: '2026-12-02T10:00:00.000Z', basePriceMinor: base, currency: 'RUB',
        dictionaryRevision: 'dictionary:ecp2-variant-b-candidate', evidenceRef: 'evidence:ecp2', priceEvidenceRef: 'evidence:price', resolvedAt: '2026-12-01T12:00:00.000Z'} as any});
    quotes.push({action, eligible: quote.eligible, blockers: quote.blockers, finalPriceMinor: quote.benefit && quote.benefit.finalPriceMinor, usageUnits: quote.usageUnits});
  }
  result.quotes = quotes;
  result.checks.push({ name: 'compiled B policy matches adapter V2', pass: result.compatibility.matches });
  const candidatePublication = { providerProductId: RESIDENCY_PRODUCT_ID, policyVersion: 3, effectiveAt,
    now: Date.parse(effectiveAt) - 1, tournamentEventTypeIds: ['viva:direction:7291:type:839'], existingFprEnabled: false };
  check('future B publication with historical supplement isolated or off', () => {
    if (residencyPublicationBlockers(candidatePublication).length) throw new Error('B_FUTURE_REFUSED');
  });
  check('same-instant publication is refused', () => {
    const blockers = residencyPublicationBlockers({ ...candidatePublication, now: Date.parse(effectiveAt) });
    if (blockers.join(',') !== 'RESIDENCY_V3_EFFECTIVE_AT_MUST_BE_FUTURE') throw new Error('B_RETROACTIVE_ADMITTED');
  });
  check('active historical FPR supplement blocks switching the shared fence', () => {
    const blockers = residencyPublicationBlockers({ ...candidatePublication, existingFprEnabled: true });
    if (blockers.join(',') !== 'RESIDENCY_VARIANT_B_REQUIRES_FPR_SEPARATION') throw new Error('B_UNSAFE_FPR_SWITCH');
  });
  check('purchases keep their source policy at the prospective boundary', () => {
    const boundary = Date.parse(effectiveAt);
    const previous = { ...publication, publicationId: 'publication:v2', policyVersion: 2,
      effectiveAt: new Date(boundary - 86400000).toISOString(),
      state: 'SUPERSEDED', supersededAt: publication.publishedAt, supersededBy: publication.publicationId };
    for (const [offset, expected] of [[-1, previous.publicationId], [0, publication.publicationId], [1, publication.publicationId]]) {
      const resolved = resolveSubscriptionSalePeriod({ purchasedAt: new Date(boundary + Number(offset)).toISOString(),
        publications: [previous, publication] });
      if (resolved.kind !== 'MATCH' || resolved.publication.publicationId !== expected) throw new Error('B_SALE_PERIOD_MISMATCH');
    }
  });
  check('mixed scope and pre-v3 B are refused', () => {
    const mixed = structuredClone(projection);
    mixed.benefitRules.find(rule => rule.category === 'TOURNAMENT')!.externalEventTypeIds.push('viva:direction:5278:type:839');
    const nearMiss = structuredClone(projection);
    nearMiss.benefitRules.find(rule => rule.category === 'TOURNAMENT')!.externalEventTypeIds = ['viva:direction:7291:type:1013'];
    if (!residencyBookingPolicyBlockers(mixed).includes('FPR_SCOPE_UNSUPPORTED')
      || !residencyBookingPolicyBlockers(nearMiss).includes('FPR_SCOPE_UNSUPPORTED')
      || !residencyBookingPolicyBlockers({ ...projection, policyVersion: 2 }).includes('FPR_SCOPE_UNSUPPORTED')) {
      throw new Error('B_WRONG_SCOPE_ADMITTED');
    }
  });

  const expectedPrices: Record<string, number> = {
    CREATE_GAME: 70000, JOIN_GAME: 70000, BOOK_GROUP_TRAINING: 50000, BOOK_TOURNAMENT: 50000,
  };
  for (const quote of quotes) {
    result.checks.push({
      name: quote.action + ' applies the expected price without consuming a visit',
      pass: quote.eligible === true && quote.finalPriceMinor === expectedPrices[quote.action] && quote.usageUnits === 0,
    });
  }

  if (OUT_DIR) {
    fs.mkdirSync(OUT_DIR, {recursive: true});
    fs.writeFileSync(OUT_DIR + '/cup-policy-candidate-v3.json', JSON.stringify({policy: dto, projection, publication}, null, 2));
    fs.writeFileSync(OUT_DIR + '/cup-policy-candidate-validation.json', JSON.stringify(result, null, 2));
  }
  console.log(JSON.stringify({sourceCommit, pass: result.checks.every((c: any) => c.pass), checks: result.checks, tournamentRule: result.tournamentRule, quotes: result.quotes, projectionDigest: result.projectionDigest}, null, 1));
  process.exit(result.checks.every((c: any) => c.pass) ? 0 : 1);
}
main().catch(e => { console.error('FATAL', e && e.message, e && e.stack); process.exit(2); });
