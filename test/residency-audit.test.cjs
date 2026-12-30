'use strict';
const assert = require('node:assert/strict');
const { test } = require('node:test');
const vm = require('node:vm');
const crypto = require('node:crypto');
const file = require('node:fs').readFileSync('deploy/server-147/residency/audit.cjs', 'utf8');

async function run({ version = 2, discover = 90000, finish = 210000, stopped = false, fail = false } = {}) {
  const gate = { version, tenantId: 'fixture', mode: 'autoactivate-paid', policyDigest: 'policy', paidFrom: 'cutoff' };
  const manifest = JSON.stringify({ sourceCommit: 'source' });
  const scope = { source: 'source', paidFrom: gate.paidFrom, approvedRefs: [],
    manifest: crypto.createHash('sha256').update(manifest).digest('hex'), stoppedSeed: stopped && gate };
  let now = 0, pending = 0, peak = 0, scanDeadline, detailDeadline, output, error;
  const seen = new Set(), checked = new Set();
  class Service {
    async connect() {}
    async close() {}
    async onModuleDestroy() {}
    db() { return {}; }
    async binding() { return { publications: [gate] }; }
    async scanResidencyTransactions(n, studio, deadline) {
      assert.equal(n, 28);
      assert.equal(studio, 'fixture');
      scanDeadline = deadline;
      now = discover;
      return Array.from({ length: 508 }, (_, i) => ({ transactionId: 'tx-' + i, clientId: 'client-' + i }));
    }
    async readResidencyPaymentCandidate({ transactionId }, deadline) {
      detailDeadline = deadline;
      assert(!seen.has(transactionId));
      seen.add(transactionId);
      peak = Math.max(peak, ++pending);
      await Promise.resolve();
      pending--;
      if (fail && transactionId === 'tx-1') throw Error('READ_FAILED');
      return { eligible: true, clientSubscriptionId: transactionId, paidAt: 1, until: 2 };
    }
    async reconcilePublicPayment(dto, activate) {
      assert.equal(activate, false);
      checked.add(dto.providerTransactionId);
      if (checked.size === 508) now = finish;
      return { active: true, activated: false };
    }
  }
  const modules = { MongoClient: Service, VivaAdminService: Service, SubscriptionsRepository: Service,
    SubscriptionRuntimeContextService: Service, ResidencyProviderSyncService: Service,
    ResidencyObservationRepository: Service, Logger: { overrideLogger() {} } };
  const env = { SUBSCRIPTIONS_RUNTIME_TENANT_ID: gate.tenantId, SUBSCRIPTIONS_RESIDENCY_SYNC_STUDIO_ID: 'fixture',
    SUBSCRIPTIONS_RESIDENCY_PUBLIC_EXPECTED_STUDIOS: '28', SUBSCRIPTIONS_RESIDENCY_ADMISSION_CONTROL_FILE: 'control' };
  const mock = { 'node:crypto': crypto, 'node:module': { createRequire: () => () => modules },
    'node:fs': { readFileSync: path => path === 'control' ? (stopped ? 'stop' : JSON.stringify(gate)) : manifest } };
  const context = { scope, require: name => mock[name], process: { env, cwd: () => '/opt/ph-admin-releases/ph-admin-backend-source' },
    Date: class extends Date { static now() { return now; } },
    console: { log: data => { output = JSON.parse(data); }, error: data => { error = JSON.parse(data).code; } } };
  await vm.runInNewContext(file, context);
  return { scanDeadline, detailDeadline, output, error, peak, seen, checked };
}

test('continuous audit reads every payment once with three consumers and no activation', async () => {
  const result = await run();
  assert.equal(result.scanDeadline, 120000);
  assert.equal(result.detailDeadline, 235000);
  assert.equal(result.peak, 3);
  assert.equal(result.seen.size, 508);
  assert.deepEqual(result.checked, result.seen);
  assert.deepEqual(result.output.counts, { references: 508, confirmed: 508, active: 508, excluded: 0, errors: 0 });
  assert.equal((await run({ fail: true })).output.counts.errors, 1);
});

test('timed and stopped audits retain the shorter limits', async () => {
  for (const mode of [{ version: 1 }, { version: 1, stopped: true }]) {
    const result = await run({ ...mode, discover: 50000, finish: 139999 });
    assert.equal(result.scanDeadline, 65000);
    assert.equal(result.detailDeadline, 140000);
    assert.equal(result.output.counts.active, 508);
  }
});

test('late discovery or final payment cannot produce a receipt', async () => {
  for (const example of [{ discover: 120000 }, { finish: 235000 }, { version: 1, discover: 65000 },
    { version: 1, discover: 60000, finish: 140001 }]) {
    const result = await run(example);
    assert.equal(result.error, 'AUDIT_DEADLINE');
    assert.equal(result.output, undefined);
  }
});
