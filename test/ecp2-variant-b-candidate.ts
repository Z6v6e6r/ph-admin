import 'reflect-metadata';
import * as fs from 'node:fs';
import {execFileSync} from 'node:child_process';
import {plainToInstance} from 'class-transformer';
import {validate} from 'class-validator';
import {
  buildResidencyPolicyCandidate, residencyBookingPolicyBlockers, residencyBookingCompatibilityMatches,
  RESIDENCY_TOURNAMENT_COMPATIBILITY, LK_NODE_RED_RESIDENCY_BOOKING_V2, RESIDENCY_PRODUCT_ID
} from '../src/subscriptions/residency-booking-policy';
import {assertPolicySupportedByPublicationAdapter, publicationAdapterRuntimeCompatibility} from '../src/subscriptions/subscription-publication-enforcement-adapter';
import {CreatePolicyVersionDto} from '../src/subscriptions/dto/create-policy-version.dto';
import {SubscriptionsService} from '../src/subscriptions/subscriptions.service';
import {compileSubscriptionRuntimeProjection} from '../src/subscriptions/subscription-runtime-projection';
import {computeSubscriptionRuntimeProjectionDigest} from '../src/subscriptions/subscription-runtime-contracts';
import {evaluateSubscriptionShadowQuote} from '../src/subscriptions/subscription-shadow-quote';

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
  const tournament = quotes.find(q => q.action === 'BOOK_TOURNAMENT');
  result.checks.push({name: 'BOOK_TOURNAMENT 50% priced', pass: Boolean(tournament && tournament.eligible && tournament.finalPriceMinor === 50000 && tournament.usageUnits === 0), tournament});
  const group = quotes.find(q => q.action === 'BOOK_GROUP_TRAINING');
  result.checks.push({name: 'BOOK_GROUP_TRAINING 50% unchanged', pass: Boolean(group && group.finalPriceMinor === 50000)});
  const game = quotes.find(q => q.action === 'CREATE_GAME');
  result.checks.push({name: 'CREATE_GAME 30% unchanged', pass: Boolean(game && game.finalPriceMinor === 70000)});

  if (OUT_DIR) {
    fs.mkdirSync(OUT_DIR, {recursive: true});
    fs.writeFileSync(OUT_DIR + '/cup-policy-candidate-v3.json', JSON.stringify({policy: dto, projection, publication}, null, 2));
    fs.writeFileSync(OUT_DIR + '/cup-policy-candidate-validation.json', JSON.stringify(result, null, 2));
  }
  console.log(JSON.stringify({sourceCommit, pass: result.checks.every((c: any) => c.pass), checks: result.checks, tournamentRule: result.tournamentRule, quotes: result.quotes, projectionDigest: result.projectionDigest}, null, 1));
  process.exit(result.checks.every((c: any) => c.pass) ? 0 : 1);
}
main().catch(e => { console.error('FATAL', e && e.message, e && e.stack); process.exit(2); });
