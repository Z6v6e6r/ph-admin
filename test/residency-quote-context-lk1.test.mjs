import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';

const require = createRequire(import.meta.url);
require('ts-node/register');
const { quoteFixture, quoteHarness } = require('./residency-quote-context.test.ts');

test('CUP read-only quote context in LK1 for Skolkovo and mixed Residency + RA', async () => {
  assert.ok(process.env.LK1_QUOTE_CONTRACT_DIR, 'Supply an isolated checkout of the pinned LK1 consumer');
  const testsDir = path.resolve(process.env.LK1_QUOTE_CONTRACT_DIR, 'scripts/tests');
  // Expose the pinned suite's real router driver. Keep the consumer source and its tests intact.
  const harnessPath = path.join(testsDir, `.cup-contract-${randomUUID()}.mjs`);
  const original = await readFile(path.join(testsDir, 'lk1PlanRulesPreview.test.mjs'), 'utf8');
  await writeFile(harnessPath, original + '\nexport { preview, subscription, residencyEvent, residencyComposition, residencyGlobals, RA };\n',
    { flag: 'wx' });
  try {
    const { preview, subscription, residencyEvent, residencyComposition, residencyGlobals, RA } =
      await import(pathToFileURL(harnessPath).href);

    const resident = subscription('4037a3a3-e551-4f9a-a9db-1410e46b8635', { visitsLeft: 0 });
    const other = subscription(RA, { subscriptionId: '00000000-0000-4000-8000-000000000021' });
    process.env.SUBSCRIPTIONS_RESIDENCY_QUOTE_CONTEXT_STUDIO_ID = 'studio:fixture';
    const now = new Date();
    const cup = quoteHarness(quoteFixture(now, resident.subscriptionId), now);
    const evidence = await cup.read();
    assert.deepEqual(cup.counts(), { bindings: 2, observations: 2, provider: 1 });
    const startsAt = new Date(now.getTime() + 86400000).toISOString().slice(0, 10) + 'T20:30:00+03:00';
    const settings = {
      composition: residencyComposition, globals: residencyGlobals, ids: null, planProducts: [RA],
      residencyContext: ({ id }) => {
        assert.equal(id, resident.subscriptionId, 'Only Residency is sent to the CUP adapter');
        return evidence;
      }
    };
    const usage = ['activeBookings', 'historyBookings', 'operations'];
    const price = (result, row) => result.quotes.find(quote => quote.subscriptionId === row.subscriptionId);
    const economicResult = ({ evaluatedAt, expiresAt, ...quote }) => quote;
    const countCupReads = result => result.findings.filter(step => step.residencyRead).length;
    // Server target attributes from the Skolkovo card: 839, 90 minutes, 20:30 Moscow.
    const tournament = residencyEvent({ startsAt, tournament: true });
    const tournamentSettings = {
      ...settings, groupExercise: tournament, eventTarget: { targetKind: 'TOURNAMENT', exerciseId: tournament.id }
    };
    const single = preview({ ...tournamentSettings, subscriptions: [resident] });
    assert.equal(countCupReads(single), 1);
    assert.deepEqual(single.steps.filter(step => usage.includes(step)), []);
    assert.equal(price(single, resident).kind, 'TOURNAMENT_SUBSCRIPTION_DISCOUNT_V1');
    assert.equal(price(single, resident).status, 'UNAVAILABLE');
    assert.equal(price(single, resident).reasonCode, 'RESIDENCY_BOOKING_CONTEXT_INVALID');
    const raOnly = price(preview({ ...tournamentSettings, subscriptions: [other] }), other);
    assert.equal(raOnly.status, 'AVAILABLE');

    const training = { ...residencyEvent({ startsAt }), direction: { id: 3108 }, type: { id: 605 } };
    const priorRaBooking = {
      id: '00000000-0000-4000-8000-000000000081', clientId: '00000000-0000-4000-8000-000000000001',
      clientSubscriptionId: other.subscriptionId, paymentType: 'SUBSCRIPTION', isCancelled: false,
      exercise: { ...training, id: '00000000-0000-4000-8000-000000000082', timeFrom: startsAt.replace('20:30', '08:00'),
        timeTo: new Date(Date.parse(startsAt.replace('20:30', '09:30'))).toISOString() }
    };
    for (const subscriptions of [[resident, other], [other, resident]]) {
      const mixed = preview({ ...tournamentSettings, subscriptions });
      assert.equal(countCupReads(mixed), 1);
      assert.equal(mixed.quotes.length, 2);
      assert.deepEqual(economicResult(price(mixed, other)), economicResult(raOnly));
      assert.equal(price(mixed, resident).reasonCode, 'RESIDENCY_BOOKING_CONTEXT_INVALID');
      assert.deepEqual(mixed.steps.filter(step => usage.includes(step)), usage);

      const trainingSettings = { ...settings, subscriptions, groupExercise: training };
      const used = preview({ ...trainingSettings, active: [priorRaBooking], history: [priorRaBooking] });
      assert.equal(countCupReads(used), 1);
      assert.deepEqual(used.steps.filter(step => usage.includes(step)), usage);
      assert.equal(price(used, resident).amountMinor, 275000);
      assert.equal(price(used, other).amountMinor, 275000);
      assert.equal(price(preview(trainingSettings), other).amountMinor, 0);
    }
  } finally {
    await rm(harnessPath);
  }
});
