import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { isAbsolute } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { parseCanonicalTargetIntakeBody } from '../src/subscriptions/canonical-target-intake.service';
import { RESIDENCY_PRODUCT_ID } from '../src/subscriptions/residency-booking-policy';
import {
  buildSubscriptionInstanceProjectionPlan, SubscriptionInstanceProjectionPlan,
  SubscriptionProviderInstanceProjectorService
} from '../src/subscriptions/subscription-provider-instance-projector.service';
import {
  validateStoredSubscriptionEntitlementAggregate, validateStoredSubscriptionPolicyPublication
} from '../src/subscriptions/subscription-runtime-contracts';
import { SubscriptionsRepository } from '../src/subscriptions/subscriptions.repository';
import type {
  StoredSubscriptionEntitlementAggregate, StoredSubscriptionPolicyPublication
} from '../src/subscriptions/subscriptions.types';

type Publication = StoredSubscriptionPolicyPublication;
type Aggregate = StoredSubscriptionEntitlementAggregate;
const digest = (data: Buffer | string) => 'sha256:' + createHash('sha256').update(data).digest('hex');
const evidence = (v: unknown) => typeof v === 'string' && /^[a-z][a-z0-9_]{2,63}:sha256:[a-f0-9]{64}$/.test(v);
function check(ok: unknown, code: string): asserts ok {
  if (!ok) throw new Error('TRAINING_PRELOAD_' + code);
}
function exact(v: unknown, keys: string): asserts v is Record<string, unknown> {
  check(v && typeof v === 'object' && !Array.isArray(v)
    && isDeepStrictEqual(Object.keys(v).sort(), keys.split(' ').sort()), 'SHAPE');
}
function list(v: unknown): asserts v is unknown[] {
  check(Array.isArray(v) && v.length > 0 && v.length <= 500, 'COUNT');
}

// A dictionary selector is not a class. Only an observed exercise and its
// server price can become a target. This phase never infers an entitlement.
export function checkTrainingTargets(input: unknown, publication: Publication, now: number) {
  validateStoredSubscriptionPolicyPublication(publication);
  check(publication.state === 'PUBLISHED' && Date.parse(publication.effectiveAt) <= now, 'PUBLICATION');
  const maxAge = Number(process.env.SUBSCRIPTIONS_SHADOW_QUOTE_MAX_STALENESS_SECONDS);
  check(Number.isSafeInteger(maxAge) && maxAge >= 30 && maxAge <= 3600, 'TARGET_FRESHNESS');
  list(input);
  const seen = new Set<string>();
  return input.map(value => {
    const t = parseCanonicalTargetIntakeBody(value);
    const key = t.targetId.toLowerCase();
    check(!seen.has(key), 'DUPLICATE_TARGET');
    seen.add(key);
    check(t.state === 'ACTIVE' && t.action === 'BOOK_GROUP_TRAINING' && t.category === 'GROUP_TRAINING'
      && t.revision === 1 && /^viva:direction:[1-9]\d*:type:[1-9]\d*$/.test(t.externalEventTypeId)
      && t.dictionaryRevision === publication.dictionaryRevision
      && t.basePriceMinor > 0 && evidence(t.evidenceRef) && evidence(t.priceEvidenceRef)
      && Date.parse(t.observedAt) <= now && now - Date.parse(t.observedAt) <= maxAge * 1000 && now < Date.parse(t.expiresAt)
      && now < Date.parse(t.startsAt) && [60, 90, 120].includes(t.durationMinutes), 'TARGET');
    const rules = publication.runtimeProjection.benefitRules.filter(r => r.enabled
      && r.category === t.category && r.actions.includes(t.action)
      && (r.allStations === true || r.stationIds.includes(t.stationId))
      && r.durationMinutes.includes(t.durationMinutes) && r.externalEventTypeIds.includes(t.externalEventTypeId));
    const top = Math.max(...rules.map(r => r.priority));
    check(rules.filter(r => r.priority === top).length === 1, 'RULE');
    return t;
  });
}

export function checkStation(publication: Publication, homeStationId: string, stationId: string) {
  const matches = publication.runtimeProjection.stationAccessRules.filter(r => r.enabled
    && (r.selector.kind === 'HOME_STATION' ? homeStationId === stationId
      : r.selector.kind === 'ALL_STATIONS' || r.selector.stationIds.includes(stationId)));
  const top = Math.max(...matches.map(r => r.priority));
  const selected = matches.filter(r => r.priority === top);
  check(selected.length === 1 && selected[0].surcharge.kind === 'NONE', 'STATION');
}

function permitsGame(publication: Publication) {
  const policy = publication.runtimeProjection;
  return policy.benefitRules.some(r => r.enabled && r.category === 'GAME' && r.externalEventTypeIds.length
    && r.durationMinutes.some(d => [60, 90, 120].includes(d)
      && policy.usageUnitsByDuration[String(d) as '60' | '90' | '120'] > 0
      && ((r.actions.includes('CREATE_GAME') && policy.createGame.enabled
        && policy.createGame.durationsMinutes.includes(d as 60 | 90 | 120))
        || (r.actions.includes('JOIN_GAME') && policy.joinGame.enabled
          && d >= policy.joinGame.minDurationMinutes && d <= policy.joinGame.maxDurationMinutes))));
}

// Initial balances only. A non-empty original booking queue needs its own
// operation/receipt handoff. Never drop those entries to satisfy this check.
export function planTrainingBalances(input: unknown, plan: SubscriptionInstanceProjectionPlan,
  history: readonly Publication[]) {
  check(!plan.reconciliation && plan.checkpoint.providerProductId.toLowerCase() !== RESIDENCY_PRODUCT_ID, 'PRODUCT');
  exact(input, 'asOf sourceEvidenceRef rows');
  const at = input.asOf;
  check(typeof at === 'string' && at === plan.checkpoint.coverage.coverageThrough
    && evidence(input.sourceEvidenceRef), 'BALANCE_CUTOFF');
  list(input.rows);
  check(input.rows.length === plan.instances.length, 'BALANCE_COUNT');
  const pending = new Map(plan.instances.map(i => [JSON.stringify([i.providerClientId, i.clientSubscriptionId]), i]));
  const rows = input.rows.map(row => {
    exact(row, 'providerClientId clientSubscriptionId remainingUnits activeServices futureServiceStartsAt dailyUsage weeklyUsage monthlyUsage evidenceRef');
    const identity = JSON.stringify([row.providerClientId, row.clientSubscriptionId]);
    const i = pending.get(identity);
    check(i && pending.delete(identity) && i.reconciliation.asOf === at, 'BALANCE_OWNER');
    const p = history.find(v => v.policyDigest === i.policyDigest && v.policyVersion === i.policyVersion
      && v.mappingId === i.mappingId && v.subscriptionTypeId === i.subscriptionTypeId);
    check(p && p.state !== 'DISABLED_FOR_NEW_OPERATIONS'
      && permitsGame(p), 'BALANCE_POLICY');
    check(typeof row.evidenceRef === 'string' && evidence(row.evidenceRef)
      && typeof row.remainingUnits === 'number' && Number.isSafeInteger(row.remainingUnits)
      && row.remainingUnits >= 0, 'BALANCE_EVIDENCE');
    check(Array.isArray(row.activeServices) && !row.activeServices.length
      && Array.isArray(row.futureServiceStartsAt) && !row.futureServiceStartsAt.length, 'EXISTING_BOOKING_HANDOFF');
    const usage = (v: unknown) => {
      check(v && typeof v === 'object' && !Array.isArray(v)
        && Object.values(v).every(n => Number.isSafeInteger(n) && n >= 0), 'USAGE');
      return v as Record<string, number>;
    };
    const aggregate: Aggregate = {
      schemaVersion: 1, subscriptionInstanceId: i.subscriptionInstanceId, revision: 1,
      activeServiceScope: p.runtimeProjection.activeServicesLimit.scope, activeServiceCount: 0, activeServices: [],
      dailyUsage: usage(row.dailyUsage), weeklyUsage: usage(row.weeklyUsage), monthlyUsage: usage(row.monthlyUsage),
      futureBookingCount: 0, futureServiceStartsAt: [], remainingUnits: row.remainingUnits,
      reconciliation: { state: 'CURRENT', asOf: at, evidenceRef: row.evidenceRef }, createdAt: at, updatedAt: at
    };
    validateStoredSubscriptionEntitlementAggregate(aggregate);
    return aggregate;
  });
  check(!pending.size, 'BALANCE_COUNT');
  return rows.sort((a, b) => a.subscriptionInstanceId.localeCompare(b.subscriptionInstanceId));
}

export async function checkTrainingPreload(bundle: unknown, repository: SubscriptionsRepository, balancesOnly = false) {
  exact(bundle, balancesOnly ? 'schemaVersion manifest balances' : 'schemaVersion manifest balances targets');
  check(bundle.schemaVersion === 1, 'VERSION');
  const raw = bundle.manifest as { schemaVersion?: number; providerProductId?: string; binding?: { subscriptionTypeId?: string } };
  check(raw?.schemaVersion === 2 && raw.providerProductId?.toLowerCase() !== RESIDENCY_PRODUCT_ID
    && typeof raw.binding?.subscriptionTypeId === 'string', 'PRODUCT');
  const projector = new SubscriptionProviderInstanceProjectorService(repository);
  const first = await projector.check(raw);
  check(first.status === 'READY_TO_INSERT' && !first.write, 'NOT_EMPTY');
  const history = await repository.runtimePolicyPublicationHistoryByType(raw.binding.subscriptionTypeId);
  const plan = buildSubscriptionInstanceProjectionPlan(raw, process.env.SUBSCRIPTIONS_RUNTIME_HASH_PEPPER, history);
  check(plan.planSha256 === first.planSha256, 'PLAN_DRIFT');
  const balances = planTrainingBalances(bundle.balances, plan, history);
  const publication = history.find(p => p.publicationId === plan.checkpoint.binding.publicationId);
  check(publication, 'PUBLICATION');
  const targets = balancesOnly ? [] : checkTrainingTargets(bundle.targets, publication, Date.now());
  for (const i of plan.instances) {
    const bound = history.find(p => p.policyDigest === i.policyDigest && p.policyVersion === i.policyVersion);
    check(bound, 'BALANCE_POLICY');
    if (targets.length) check(bound.publicationId === publication.publicationId, 'HISTORICAL_TARGET_HANDOFF');
    for (const t of targets) {
      checkStation(bound, i.homeStationId, t.stationId);
      const units = bound.runtimeProjection.usageUnitsByDuration[String(t.durationMinutes) as '60' | '90' | '120'];
      check(Number.isSafeInteger(units) && units > 0, 'NON_CONSUMING_POLICY');
    }
    check(!await repository.runtimeEntitlementAggregateByInstance(i.subscriptionInstanceId), 'EXISTING_BALANCE');
  }
  for (const t of targets) {
    check(!await repository.runtimeLatestCanonicalTargetSnapshot({
      tenantId: plan.checkpoint.tenantId, targetId: t.targetId, action: t.action
    }), 'EXISTING_TARGET');
  }
  const last = await projector.check(raw);
  check(isDeepStrictEqual(first, last), 'PLAN_DRIFT');
  if (targets.length) checkTrainingTargets(targets, publication, Date.now());
  return { status: balancesOnly ? 'BALANCES_ONLY' : 'CHECK_ONLY', write: false, instances: plan.instances.length, balances: balances.length,
    targets: targets.length, planSha256: first.planSha256, balancesSha256: digest(JSON.stringify(balances)),
    targetsSha256: digest(JSON.stringify(targets)) };
}

async function main() {
  check(process.argv.length === 4 && ['--check', '--targets', '--balances'].includes(process.argv[2]), 'MODE');
  const path = process.argv[3];
  check(isAbsolute(path), 'FILE');
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  const bytes = await (async () => {
    try {
      const stat = await file.stat();
      check(stat.isFile() && stat.uid === process.getuid?.() && !(stat.mode & 0o077)
        && stat.size > 0 && stat.size <= 4 * 1024 * 1024, 'FILE');
      return await file.readFile();
    } finally { await file.close(); }
  })();
  const sha256 = digest(bytes);
  check(sha256 === process.env.SUBSCRIPTIONS_TRAINING_PRELOAD_SHA256, 'INPUT_DIGEST');
  const data: unknown = JSON.parse(bytes.toString('utf8'));
  if (process.argv[2] === '--targets') {
    exact(data, 'schemaVersion publication targets');
    check(data.schemaVersion === 1, 'VERSION');
    const targets = checkTrainingTargets(data.targets, data.publication as Publication, Date.now());
    return { status: 'TARGETS_ONLY', write: false, targets: targets.length, sha256 };
  }
  const repository = new SubscriptionsRepository();
  try { return { ...await checkTrainingPreload(data, repository, process.argv[2] === '--balances'), sha256 }; }
  finally { await repository.close(); }
}

if (require.main === module) {
  main().then(result => console.log(JSON.stringify(result))).catch(error => {
    const code = error instanceof Error && /^(TRAINING_PRELOAD|SUBSCRIPTIONS_INSTANCE_PROJECTOR)_[A-Z_]+$/.test(error.message)
      ? error.message : 'TRAINING_PRELOAD_REJECTED';
    console.error(JSON.stringify({ code, write: false }));
    process.exitCode = 1;
  });
}
