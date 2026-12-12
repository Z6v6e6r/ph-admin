import * as assert from 'node:assert/strict';
import { checkStation, checkTrainingTargets, planTrainingBalances, checkTrainingPreload } from '../scripts/managed-subscriptions-training-preload';
import { computeSubscriptionRuntimeProjectionDigest } from '../src/subscriptions/subscription-runtime-contracts';
import { buildSubscriptionInstanceProjectionPlan } from '../src/subscriptions/subscription-provider-instance-projector.service';
import { RESIDENCY_PRODUCT_ID } from '../src/subscriptions/residency-booking-policy';
import { SubscriptionsRepository } from '../src/subscriptions/subscriptions.repository';
import { PEPPER, manifestForHistory, record, twoPublicationHistory } from './subscriptions-provider-instance-projector.test';

const now = Date.parse('2026-08-28T09:00:00.000Z');
const at = new Date(now - 10000).toISOString();
const evidence = (kind: string) => kind + ':sha256:' + 'b'.repeat(64);
const history = twoPublicationHistory();
const [before, current] = history;
const records = [record(), { ...record(), providerClientId: 'client-other', clientSubscriptionId: 'pass-other' }];
const manifest = manifestForHistory(records, history);
const plan = buildSubscriptionInstanceProjectionPlan(manifest, PEPPER, history);
const balances = {
  sourceEvidenceRef: evidence('provider_balances'), asOf: at,
  rows: records.map((r, i) => ({ providerClientId: r.providerClientId, clientSubscriptionId: r.clientSubscriptionId,
    remainingUnits: i ? 0 : 7, dailyUsage: { '2026-08-28': 1 }, weeklyUsage: { '2026-W35': 2 },
    monthlyUsage: { '2026-08': 3 }, activeServices: [], futureServiceStartsAt: [], evidenceRef: evidence('usage') }))
};
const original = structuredClone(balances);
const rows = planTrainingBalances(balances, plan, history);
assert.deepEqual(balances, original);
assert.deepEqual(planTrainingBalances({ ...balances, rows: [...balances.rows].reverse() }, plan, history), rows);
for (const [index, raw] of records.entries()) {
  const instance = plan.instances.find(i => i.clientSubscriptionId === raw.clientSubscriptionId)!;
  const row = rows.find(a => a.subscriptionInstanceId === instance.subscriptionInstanceId)!;
  assert.equal(row.remainingUnits, index ? 0 : 7);
  assert.deepEqual(row.monthlyUsage, { '2026-08': 3 });
  assert.equal(instance.policyDigest, before.policyDigest);
}
const [one, two] = balances.rows;
for (const patch of [
  { remainingUnits: null }, { remainingUnits: -1 }, { remainingUnits: '7' }, { remainingUnits: 1.5 },
  { providerClientId: two.providerClientId }, { activeServices: [{}] }, { futureServiceStartsAt: [at] },
  { evidenceRef: null }, { monthlyUsage: { '2026-08': -1 } }, { comment: 'extra' }
]) assert.throws(() => planTrainingBalances({ ...balances, rows: [{ ...one, ...patch }, two] }, plan, history));
for (const patch of [{ asOf: new Date(now).toISOString() }, { rows: [one, one] }, { rows: [one] }])
  assert.throws(() => planTrainingBalances({ ...balances, ...patch }, plan, history));
assert.throws(() => planTrainingBalances(balances, { ...plan, checkpoint: {
  ...plan.checkpoint, providerProductId: RESIDENCY_PRODUCT_ID } }, history), /PRODUCT/);

const target = { action: 'BOOK_GROUP_TRAINING', revision: 1, state: 'ACTIVE', targetId: 'exercise-1',
  stationId: 'station:piter', category: 'GROUP_TRAINING', externalEventTypeId: 'viva:direction:4588:type:1613',
  productTypeId: null, startsAt: new Date(now + 3600000).toISOString(), durationMinutes: 60,
  basePriceMinor: 550000, currency: 'RUB', dictionaryRevision: current.dictionaryRevision,
  evidenceRef: evidence('target'), priceEvidenceRef: evidence('price'),
  observedAt: at, expiresAt: new Date(now + 90000).toISOString() };
const training = structuredClone(current);
const rule = training.runtimeProjection.benefitRules[0];
rule.actions = ['BOOK_GROUP_TRAINING'];
rule.category = 'GROUP_TRAINING';
training.policyDigest = computeSubscriptionRuntimeProjectionDigest(training.runtimeProjection);
const noGame = structuredClone(history);
noGame[0].runtimeProjection.benefitRules[0].category = 'GROUP_TRAINING';
assert.throws(() => planTrainingBalances(balances, plan, noGame), /BALANCE_POLICY/);
const home = structuredClone(training);
home.runtimeProjection.stationAccessRules[0].selector = { kind: 'HOME_STATION', stationIds: [] };
checkStation(home, 'station:piter', 'station:piter');
assert.throws(() => checkStation(home, 'station:piter', 'station:other'), /STATION/);
home.runtimeProjection.stationAccessRules.push(structuredClone(home.runtimeProjection.stationAccessRules[0]));
assert.throws(() => checkStation(home, 'station:piter', 'station:piter'), /STATION/);
const age = process.env.SUBSCRIPTIONS_SHADOW_QUOTE_MAX_STALENESS_SECONDS;
try {
  process.env.SUBSCRIPTIONS_SHADOW_QUOTE_MAX_STALENESS_SECONDS = '60';
  assert.throws(() => checkTrainingTargets([target], current, now), /RULE/);
  assert.deepEqual(checkTrainingTargets([target], training, now), [target]);
  assert.throws(() => checkTrainingTargets([target, target], training, now), /DUPLICATE/);
  for (const patch of [{ action: 'JOIN_GAME' }, { externalEventTypeId: 'viva:direction:4588:type:1614' },
    { stationId: 'station:other' }, { state: 'REVOKED' }, { revision: 2 }, { dictionaryRevision: 'other' },
    { expiresAt: at }, { observedAt: new Date(now - 61000).toISOString() }, { basePriceMinor: 0 },
    { priceEvidenceRef: '' }, { currency: 'USD' }, { tenantId: 'other' }])
    assert.throws(() => checkTrainingTargets([{ ...target, ...patch }], training, now));
} finally {
  if (age === undefined) delete process.env.SUBSCRIPTIONS_SHADOW_QUOTE_MAX_STALENESS_SECONDS;
  else process.env.SUBSCRIPTIONS_SHADOW_QUOTE_MAX_STALENESS_SECONDS = age;
}
async function denyBeforeConnect() {
  const db = {} as SubscriptionsRepository;
  await assert.rejects(checkTrainingPreload({ schemaVersion: 1, manifest: {
    schemaVersion: 2, providerProductId: RESIDENCY_PRODUCT_ID.toUpperCase() }, balances, targets: [target] }, db), /PRODUCT/);
  await assert.rejects(checkTrainingPreload({ schemaVersion: 1, manifest, balances, targets: [target] }, db, true), /SHAPE/);
}
denyBeforeConnect().then(() => console.log('Training preload checks passed')).catch(error => {
  console.error(error);
  process.exitCode = 1;
});
