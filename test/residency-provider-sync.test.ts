import 'reflect-metadata';
import { matchesFreeMigration, legacyZeroBindingDigest } from '../src/subscriptions/residency-admission-control';
import { checkScanRecovery } from './residency-scan-recovery';
import { randomUUID } from 'node:crypto';
import { mock } from 'node:test';
import * as admission from '../src/subscriptions/residency-admission-control';
import { directInvoice, InvoiceJournal, residencyPromoAmount } from '../src/subscriptions/direct-invoice';
import * as assert from 'node:assert/strict';
import { mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { listedResidencyPayment, validateResidencyPublicPayment, normalizeResidencyProviderFacts, providerInstant, residencyDigest, residencyInstanceId, StoredResidencyObservation, withinResidencyDeadline } from '../src/subscriptions/residency-provider-observation';
import { RESIDENCY_PRODUCT_ID, buildResidencyPolicyCandidate, RESIDENCY_BOOKING_COMPATIBILITY, RESIDENCY_TOURNAMENT_COMPATIBILITY } from '../src/subscriptions/residency-booking-policy';
import { compileSubscriptionRuntimeProjection } from '../src/subscriptions/subscription-runtime-projection';
import { SubscriptionsService } from '../src/subscriptions/subscriptions.service';
import { computeSubscriptionRuntimeProjectionDigest } from '../src/subscriptions/subscription-runtime-contracts';
import { buildSubscriptionProjectionFence } from '../src/subscriptions/subscription-projection-fence';
import { ResidencyProviderSyncService } from '../src/subscriptions/residency-provider-sync.service';
import { ResidencyObservationRepository } from '../src/subscriptions/residency-observation.repository';
import { ServiceUnavailableException } from '@nestjs/common';
import { SubscriptionRuntimeContextService } from '../src/subscriptions/subscription-runtime-context.service';
import { ResidencyPublicPaymentWorker } from '../src/subscriptions/residency-public-payment.worker';
import { VivaAdminService } from '../src/integrations/viva/viva-admin.service';

function checkMigration() {
  const binding = { policyVersion: 3, publicationId: 'v3', policyDigest: residencyDigest('v3'),
    subscriptionTypeId: 'type', mappingId: 'mapping' };
  const old = { ...binding, policyVersion: 2, publicationId: 'v2', policyDigest: residencyDigest('v2') };
  const facts = { ...normalize(), activeFrom: new Date(Date.now() - 60000).toISOString(),
    activeTo: new Date(Date.now() + 60000).toISOString(), purchaseAmountMinor: 0 };
  const cases = Array.from({ length: 9 }, (_, i) => ({ ...actor, binding,
    facts: { ...facts, transactionId: 'tx-' + i, clientSubscriptionId: 'gift-' + i } }));
  const keys = (b: typeof binding) => cases.map(x => legacyZeroBindingDigest(x, x.facts, b));
  const previous = keys(old), current = keys(binding);
  const scope = { writable: false, from: Date.now() - 5000, purchases: previous.slice(0, 7) };
  const receipt = { version: 1, publicationId: old.publicationId, policyDigest: old.policyDigest,
    issued: current.slice(0, 7), legacy: current.slice(7) };
  const check = (x: typeof cases[number], file = receipt) =>
    matchesFreeMigration(JSON.stringify(file), x, scope, previous.slice(7));
  for (const x of cases) assert.ok(check(x));
  const x = cases[0];
  for (const other of [{ ...x, tenantId: 'foreign' }, { ...x, providerClientId: 'foreign' },
    { ...x, binding: { ...binding, publicationId: 'other' } },
    ...[{ transactionId: 'changed' }, { activeTo: new Date().toISOString() }, { providerStatus: 'REFUNDED' },
      { purchaseAmountMinor: 79000 }, { eligible: false }].map(change => ({ ...x, facts: { ...x.facts, ...change } }))]) {
    assert.equal(check(other), false);
  }
  assert.equal(check(x, { ...receipt, publicationId: 'different' }), false);
  assert.equal(check(x, { ...receipt, legacy: [current[0], current[8]] }), false);
  assert.equal(check(x, { ...receipt, issued: [current[7], ...current.slice(1, 7)], legacy: [current[0], current[8]] }), false);
  scope.purchases = [];
  assert.equal(check(x), false);
}

async function checkPriorityScan() {
  const originalNow = Date.now;
  let time = originalNow();
  Date.now = () => time;
  try {
    const row = (transactionId: string) => ({ transactionId, clientId: 'owner-' + transactionId });
    let rows = ['a', 'b', 'c', 'd'].map(row);
    const reads: string[] = [];
    let costs = 90_000, unavailable = false;
    const viva = {
      async scanResidencyTransactions() {
        if (unavailable) throw Error('provider timeout');
        return rows.slice();
      },
      async readResidencyPaymentCandidate({ transactionId }: { transactionId: string }) {
        reads.push(transactionId);
        return { paidAt: time, until: time + 86400000, eligible: true, clientSubscriptionId: transactionId };
      }
    };
    const owner = {
      async reconcilePublicPayment({ clientSubscriptionId }: { clientSubscriptionId: string }, activate: boolean) {
        assert.ok(activate);
        time += costs;
        return { active: clientSubscriptionId !== 'b', activated: false };
      }
    };
    const worker = new ResidencyPublicPaymentWorker(viva as unknown as VivaAdminService,
      owner as unknown as ResidencyProviderSyncService);
    const run = () => worker.runCycle({ studios: 1, studioId: 'fixture', graceMinutes: 5, activate: true });
    assert.equal((await run()).remainingPayments, 3);
    unavailable = true;
    assert.equal((await run()).state, 'INCOMPLETE_SCAN');
    assert.deepEqual(reads, ['a']);
    unavailable = false;
    rows.push(row('new'));
    costs = 0;
    assert.equal((await run()).unverified, 0);
    assert.deepEqual(reads, ['a', 'a', 'b', 'c', 'd', 'new']);
    rows.push(row('latest'));
    reads.length = 0;
    const completed = await run();
    assert.deepEqual(reads, ['b', 'latest', 'a', 'c', 'd', 'new']);
    assert.equal(completed.activeRights, 5);
    assert.equal(completed.withinGrace, 1);

    costs = 90_000;
    const discover = viva.scanResidencyTransactions;
    const transient = async (): Promise<never> => { throw new ServiceUnavailableException({ code: 'RESIDENCY_SYNC_SCAN_TRANSIENT' }); };
    await run();
    viva.scanResidencyTransactions = transient;
    const degraded = await run();
    assert.equal(degraded.sliceFailed, true);
    assert.equal(degraded.unverified, 1);
    viva.scanResidencyTransactions = discover;
    costs = 0;
    assert.equal((await run()).unverified, 0);
    costs = 90_000;
    await run();
    viva.scanResidencyTransactions = transient;
    costs = 0;
    const originalRows = rows.slice();
    const beforeFailure = reads.length;
    const finalPause = await run();
    assert.equal(finalPause.state, 'IN_PROGRESS');
    assert.equal((await run()).state, 'INCOMPLETE_SCAN');
    assert.equal(reads.length, beforeFailure);
    viva.scanResidencyTransactions = discover;
    for (const drift of ['removed', 'reassigned', 'overflow']) {
      rows = originalRows.slice();
      costs = 90_000;
      await run();
      const checkpoint = reads.length;
      viva.scanResidencyTransactions = transient;
      assert.equal((await run()).state, 'IN_PROGRESS');
      viva.scanResidencyTransactions = discover;
      if (drift === 'removed') rows.pop();
      if (drift === 'reassigned') rows[1] = { ...row('b'), clientId: 'other' };
      if (drift === 'overflow') rows.push(...Array.from({ length: 17 }, (_, i) => row('burst-' + i)));
      costs = 0;
      assert.equal((await run()).state, 'INCOMPLETE_SCAN', drift);
      assert.equal(reads.length, checkpoint);
    }
    rows = originalRows;
    costs = 90_000;
    await run();
    rows.push(...Array.from({ length: 17 }, (_, i) => row('extra-' + i)));
    costs = 0;
    const overflow = await run();
    assert.equal(overflow.state, 'INCOMPLETE');
    assert.equal(overflow.confirmedPayments, rows.length - 1);
    reads.length = 0;
    assert.equal((await run()).confirmedPayments, rows.length);
    assert.ok(reads.indexOf('extra-16') < reads.indexOf('a'));
    costs = 90_000;
    await run();
    rows[0] = { ...row('a'), clientId: 'different' };
    const before = reads.length;
    assert.equal((await run()).state, 'INCOMPLETE_SCAN');
    assert.equal(reads.length, before);
  } finally { Date.now = originalNow; }
}

export const NOW = '2026-11-10T13:00:00.000Z';
export const actor = { tenantId: 'tenant:residency-test', providerClientId: 'client:residency-test', clientRefHash: 'a'.repeat(64) };
export function providerFixture() {
  return {
    subscription: { subscriptionId: 'subscription:residency-test', product: { id: RESIDENCY_PRODUCT_ID },
      transactionId: 'transaction:residency-test', status: 'ACTIVE', purchaseDate: '2026-11-10T12:00:00.000Z',
      activationDate: '2026-11-10T12:00:00.000Z', expirationDate: '2026-12-10T12:00:00.000Z', cost: 79000 } as any,
    transaction: { id: 'transaction:residency-test', client: { id: actor.providerClientId },
      status: 'PAID', paymentDate: '2026-11-10T12:00:00.000Z', sum: 79000, discount: 0, toPay: 79000,
      products: [{ id: RESIDENCY_PRODUCT_ID, count: 1, cost: 79000, discount: 0 }] } as any,
    instanceObservedAt: '2026-11-10T12:59:59.000Z', productObservedAt: '2026-11-10T12:59:59.010Z',
    productEvidenceRef: 'evidence:residency-product:' + 'a'.repeat(64)
  };
}
export const normalize = (fixture = providerFixture()) => normalizeResidencyProviderFacts({
  ...fixture, providerClientId: actor.providerClientId, clientSubscriptionId: 'subscription:residency-test', observedAt: NOW
});
export function bindingFixture(tournaments=false, groupTrainingEventTypeIds = ['viva:direction:2468:type:605']) {
  const dto = buildResidencyPolicyCandidate({ effectiveAt: '2026-11-09T00:00:00.000Z',
    gameEventTypeIds: ['viva:direction:4588:type:1613'], groupTrainingEventTypeIds,
    ...(tournaments?{tournamentEventTypeIds:['viva:direction:5280:type:1013']}: {}) });
  const service = Object.create(SubscriptionsService.prototype) as any;
  const policy = service.normalizePolicy(dto);
  const projection = compileSubscriptionRuntimeProjection({ ...policy, subscriptionTypeId: 'type:residency-test', version: 2, status: 'PUBLISHED' });
  const publication: any = { schemaVersion: 3, publicationId: 'publication:residency-test', subscriptionTypeId: projection.subscriptionTypeId,
    policyVersion: 2, policyDigest: computeSubscriptionRuntimeProjectionDigest(projection), mappingId: 'mapping:residency-test',
    dictionaryRevision: 'dictionary:residency-test', runtimeProjection: projection, state: 'PUBLISHED', effectiveAt: dto.effectiveAt,
    publishedAt: dto.effectiveAt, publishedBy: 'admin:test', supersededAt: null, supersededBy: null,
    impactPreviewRef: 'impact:residency-test', approvalAuditRef: 'audit:residency-test', runtimeCompatibility: tournaments?RESIDENCY_TOURNAMENT_COMPATIBILITY:RESIDENCY_BOOKING_COMPATIBILITY,
    idempotency: { actorId: 'admin:test', key: 'test-key', requestHash: 'a'.repeat(64), correlationId: 'corr:test' } };
  const mapping: any = { schemaVersion: 1, mappingId: publication.mappingId, tenantId: actor.tenantId, provider: 'VIVA', providerProductId: RESIDENCY_PRODUCT_ID,
    providerScope: { kind: 'TENANT', scopeId: actor.tenantId }, subscriptionTypeId: publication.subscriptionTypeId, state: 'VERIFIED',
    evidenceRef: 'evidence:original', verifiedAt: dto.effectiveAt, verifiedBy: 'admin:test', revision: 1,
    createdAt: dto.effectiveAt, createdBy: 'admin:test', updatedAt: dto.effectiveAt, updatedBy: 'admin:test', idempotency: publication.idempotency };
  return { mapping, publications: [publication], fence: buildSubscriptionProjectionFence({ mapping, publication, previous: null }) };
}

export function newTournamentPurchase() {
  const source = providerFixture();
  Object.assign(source.subscription, { status: 'NEW', visitsLeft: 30, activationDate: null, expirationDate: null });
  Object.assign(source.transaction, { paymentMethod: 'SMS', createDate: source.transaction.paymentDate,
    paymentLegs: [{ source: 'CARD_ONLINE', amountKopecks: 79000 }], cardPaymentInfo: { status: 'CONFIRMED' } });
  source.transaction.products[0].type = 'SUBSCRIPTION';
  return source;
}

async function testPaidDisplay() {
  const id = '11111111-2222-4333-8444-555555555555';
  let source = newTournamentPurchase();
  source.subscription.subscriptionId = id;
  let reads = 0;
  let clock = NOW;
  class Display extends ResidencyProviderSyncService { protected now() { return new Date(clock); } }
  let saved: StoredResidencyObservation | null = null;
  let projected = false;
  const snapshot = bindingFixture();
  const service = new Display({
    residencyWorkerProjectionExists: async () => projected,
    authorizeResidencyDisplay: async (auth: string) => {
      if (auth !== 'Bearer fixture') throw new Error('unauthorized');
      return actor;
    }
  } as never, {
    binding: async () => snapshot, read: async () => saved,
    persist: async () => assert.fail('display must never activate')
  } as never, {
    readResidencySubscriptionEvidence: async (input: Record<string, unknown>) => {
      reads++;
      assert.equal(input.clientId, actor.providerClientId);
      assert.equal(input.requireUniqueTransaction, true);
      return structuredClone(source);
    }
  } as never);
  const read = () => service.readPaidDisplay('Bearer fixture', id);
  await assert.rejects(service.readPaidDisplay(undefined, id), /unauthorized/);
  assert.equal(reads, 0);
  const expected = { state: 'ACTIVE', productId: RESIDENCY_PRODUCT_ID, clientSubscriptionId: id,
    activeFrom: '2026-11-10T12:00:00.000Z', activeTo: '2026-12-10T12:00:00.000Z', checkedAt: NOW };
  assert.deepEqual(await read(), { state: 'UNCONFIRMED' });
  const mode = process.env.SUBSCRIPTIONS_RESIDENCY_PUBLIC_SCAN_MODE;
  const checkout = process.env.SUBSCRIPTION_CHECKOUT_RECOVERY;
  let attempts = 0;
  try {
    process.env.SUBSCRIPTION_CHECKOUT_RECOVERY = 'true';
    process.env.SUBSCRIPTIONS_RESIDENCY_PUBLIC_SCAN_MODE = 'activate';
    const schedule = async (owner: string, transaction: string) => {
      attempts++;
      assert.equal(owner, actor.providerClientId);
      assert.equal(transaction, source.transaction.id);
    };
    const recheck = () => service.recheckPaidDisplay('Bearer fixture', id, schedule);
    await assert.rejects(service.recheckPaidDisplay(undefined, id, schedule));
    assert.deepEqual(await read(), { state: 'UNCONFIRMED' });
    assert.equal(attempts, 0);
    assert.deepEqual(await recheck(), { state: 'UNCONFIRMED' }); // no durable readback
    assert.equal(attempts, 1);
    source.transaction.refundSum = 1;
    assert.deepEqual(await recheck(), { state: 'UNCONFIRMED' });
    delete source.transaction.refundSum;
    process.env.SUBSCRIPTIONS_RESIDENCY_PUBLIC_SCAN_MODE = 'monitor';
    assert.deepEqual(await recheck(), { state: 'UNCONFIRMED' });
    assert.equal(attempts, 1);
  } finally {
    if (mode === undefined) delete process.env.SUBSCRIPTIONS_RESIDENCY_PUBLIC_SCAN_MODE;
    else process.env.SUBSCRIPTIONS_RESIDENCY_PUBLIC_SCAN_MODE = mode;
    if (checkout === undefined) delete process.env.SUBSCRIPTION_CHECKOUT_RECOVERY;
    else process.env.SUBSCRIPTION_CHECKOUT_RECOVERY = checkout;
  }
  const facts = normalizeResidencyProviderFacts({ ...source, providerClientId: actor.providerClientId,
    clientSubscriptionId: id, observedAt: NOW });
  const { binding } = (service as any).bindPurchase(snapshot, facts);
  saved = (service as any).buildObservation(actor, { source, facts }, snapshot, binding);
  snapshot.mapping.revision++;
  projected = true;
  assert.deepEqual(await read(), { state: 'UNCONFIRMED' });
  projected = false;
  assert.deepEqual(await read(), expected);
  await assert.rejects(service.readPaidDisplay('Bearer fixture', 'another-instance'));
  source.transaction.paymentMethod = 'WIDGET';
  assert.deepEqual(await read(), expected);
  const original = structuredClone(source);
  for (const patch of [{ status: 'WAITING' }, { refundSum: 1 }, { transactionRefunds: [{ status: 'PENDING' }] },
    { cardPaymentInfo: { status: 'PENDING' } }, { paymentLegs: [] }]) {
    source.transaction = { ...original.transaction, ...patch };
    assert.deepEqual(await read(), { state: 'UNCONFIRMED' });
  }
  for (const patch of [{ status: 'UNPAID' }, { client: { id: 'foreign' } }, { id: 'wrong' },
    { products: [{ ...original.transaction.products[0], id: 'wrong' }] }]) {
    source.transaction = { ...original.transaction, ...patch };
    await assert.rejects(read, ServiceUnavailableException);
  }
  source.transaction = original.transaction;
  for (const patch of [{ status: 'EXPIRED' }, { status: 'HOLD' }, { status: 'REFUNDED' },
    { holdUntil: NOW }]) {
    source.subscription = { ...original.subscription, ...patch };
    assert.deepEqual(await read(), { state: 'UNCONFIRMED' });
  }
  source = structuredClone(original);
  source.subscription.isFrozen = true;
  await assert.rejects(read, ServiceUnavailableException);
  source = original;
  clock = expected.activeTo;
  source.productObservedAt = source.instanceObservedAt = clock;
  assert.deepEqual(await read(), { state: 'UNCONFIRMED' });
}

async function testImmediateFprDiscount() {
  const evidence = newTournamentPurchase();
  const { subscription, transaction } = evidence;
  const expected = { tenantId: actor.tenantId, clientId: actor.providerClientId,
    clientSubscriptionId: subscription.subscriptionId };
  let reads = 0;
  class Service extends ResidencyProviderSyncService { protected now() { return new Date(NOW); } }
  const service = new Service({ authorizeResidencyTournamentRead: async () => actor } as never,
    { binding: async () => bindingFixture(), read: async () => null,
      persist: async () => assert.fail('tournament quote cannot import a right') } as never,
    { readResidencySubscriptionEvidence: async (input: Record<string, unknown>) => {
      reads++;
      assert.equal(input.requireUniqueTransaction, true);
      assert.equal(input.clientId, expected.clientId);
      return structuredClone(evidence);
    } } as never);
  const read = () => service.readFprV5TournamentRight('Bearer fixture', expected);
  const start = Date.parse(transaction.paymentDate);
  const term = { purchasedAt: start, activeFrom: start, activeTo: start + 30 * 86400000, visits: 30 };
  await assert.rejects(service.readFprV5TournamentRight('Bearer fixture', { ...expected, clientId: 'other' }));
  await assert.rejects(service.readFprV5TournamentRight('Bearer fixture', { ...expected, tenantId: 'other' }));
  assert.equal(reads, 0);
  assert.deepEqual(await read(), term);
  await assert.rejects(service.readTournamentRight('Bearer fixture', expected), /Conflict/);
  delete subscription.visitsLeft;
  assert.equal((await read()).activeFrom, start);
  subscription.visitsLeft = null;
  assert.equal((await read()).activeTo, term.activeTo);
  await assert.rejects(service.readTournamentRight('Bearer fixture', expected), /Conflict/);
  subscription.visitsLeft = 30;
  transaction.paymentMethod = 'WIDGET';
  assert.deepEqual(await read(), term);
  const invalid = [
    { status: 'WAITING' }, { status: 'UNPAID' }, { refundSum: 1 },
    { transactionRefunds: [{ status: 'PENDING' }] }, { paymentDate: '2026-11-11T12:00:00.000Z' },
    { paymentMethod: 'NO_PAYMENT', toPay: 0, discount: 79000, paymentLegs: [], cardPaymentInfo: null,
      products: [{ ...transaction.products[0], discount: 79000 }] },
    { paymentLegs: [] }, { cardPaymentInfo: { status: 'PENDING' } },
    { paymentLegs: [{ source: 'CARD_ONLINE', amountKopecks: 78999 }] },
    { paymentMethod: 'NO_PAYMENT', toPay: 0, deposit: 79000, cardPaymentInfo: null,
      paymentLegs: [{ source: 'DEPOSIT', amountKopecks: 79000 }] },
    { client: { id: 'another-owner' } }, { id: 'other-payment' }, { currency: 'USD' },
    { products: [{ ...transaction.products[0], id: 'wrong-product' }] }
  ];
  for (const patch of invalid) {
    evidence.transaction = { ...transaction, ...patch };
    await assert.rejects(read);
  }
  evidence.transaction = transaction;
  for (const patch of [{ status: 'HOLD' }, { status: 'EXPIRED' }, { status: 'REFUNDED' },
    { status: 'FINISHED' }, { status: 'NO_VISITS' }, { frozenAt: NOW }, { visitsLeft: -1 }]) {
    evidence.subscription = { ...subscription, ...patch };
    await assert.rejects(read);
  }
  evidence.subscription = { ...subscription, status: 'ACTIVE', activationDate: NOW };
  assert.deepEqual(await read(), term, 'provider activation never restarts the paid period');
}

async function testFirstPaidActivation() {
  const clientSubscriptionId = 'subscription:residency-test';
  const providerTransactionId = 'transaction:residency-test';
  let evidence = providerFixture();
  let writes = 0;
  const identity = { authorizeResidencyRefresh: async (auth: string) => {
    if (auth !== 'Bearer owner') throw new Error('unauthorized');
    return actor;
  } };
  const repository = {
    binding: async (tenant: string) => {
      assert.equal(tenant, actor.tenantId);
      return bindingFixture();
    },
    persist: async (_: unknown, observation: StoredResidencyObservation) => {
      writes++;
      return observation;
    }
  };
  const viva = { readResidencySubscriptionEvidence: async (input: { clientId: string; clientSubscriptionId: string }) => {
    assert.equal(input.clientId, actor.providerClientId);
    assert.equal(input.clientSubscriptionId, clientSubscriptionId);
    return structuredClone(evidence);
  } };
  class Service extends ResidencyProviderSyncService { protected now() { return new Date(NOW); } }
  const service = new Service(identity as any, repository as any, viva as any);
  const activate = (transaction = providerTransactionId, auth = 'Bearer owner') =>
    service.activatePaidOrder(auth, 'synthetic', { clientSubscriptionId, providerTransactionId: transaction });

  // Viva says both transactions are paid. Only the order's exact transaction may be used.
  evidence.subscription.transactionId = evidence.transaction.id = 'transaction:other-paid';
  await assert.rejects(() => activate(), (error: any) => error.getResponse()?.code === 'RESIDENCY_ACTIVATION_TRANSACTION_MISMATCH');
  assert.equal(writes, 0);
  for (const patch of [
    (f: ReturnType<typeof providerFixture>) => { f.transaction.paymentStatus = f.transaction.status = 'PARTIALLY_PAID'; },
    (f: ReturnType<typeof providerFixture>) => { f.transaction.refundSum = 1; },
    (f: ReturnType<typeof providerFixture>) => { f.transaction.toPay = 78000; f.transaction.discount = f.transaction.products[0].discount = 1000; },
    (f: ReturnType<typeof providerFixture>) => { f.transaction.toPay = 0; f.transaction.discount = f.transaction.products[0].discount = 79000; },
    (f: ReturnType<typeof providerFixture>) => { f.transaction.client.id = 'client:other'; },
    (f: ReturnType<typeof providerFixture>) => { f.transaction.products[0].id = 'product:other'; },
    (f: ReturnType<typeof providerFixture>) => { f.subscription.subscriptionId = 'subscription:other'; },
  ]) {
    evidence = providerFixture();
    patch(evidence);
    await assert.rejects(() => activate());
    assert.equal(writes, 0);
  }
  evidence = providerFixture();
  await assert.rejects(() => activate(providerTransactionId, 'Bearer other'), /unauthorized/);
  const result = await activate();
  assert.equal(result.state, 'ACTIVE');
  assert.equal(result.clientSubscriptionId, clientSubscriptionId);
  assert.equal(result.providerTransactionId, providerTransactionId);
  assert.equal(result.activeTo, '2026-12-10T12:00:00.000Z');
  assert.equal(writes, 1);
  console.log('First paid activation refuses another paid transaction and other invalid payment evidence before persist');
}

async function testObservationPreview() {
  const subscriptionId = 'subscription:residency-test';
  const directory = await mkdtemp(join(tmpdir(), 'residency-preview-'));
  const control = join(directory, 'mode');
  const modeName = 'SUBSCRIPTIONS_RESIDENCY_PILOT_CONTROL_FILE';
  const idName = 'SUBSCRIPTIONS_RESIDENCY_PILOT_OBSERVATION_ID';
  const original = [process.env[modeName], process.env[idName]];
  let clock = new Date('2026-11-10T12:58:00.000Z');
  let stored: StoredResidencyObservation | null = null;
  let sourceReads = 0, writes = 0;
  let currentFixture = providerFixture();
  let snapshot = bindingFixture();
  let afterProvider: (() => Promise<void>) | undefined;
  const repository = {
    read: async (tenantId: string, instance: string) => {
      assert.equal(tenantId, actor.tenantId);
      assert.equal(instance, subscriptionId);
      return structuredClone(stored);
    },
    binding: async () => snapshot,
    persist: async (_: unknown, observation: StoredResidencyObservation) => {
      writes++;
      stored = structuredClone(observation);
      snapshot.mapping.revision = observation.evidence.mappingRevision;
      return structuredClone(observation);
    }
  };
  const viva = {
    readResidencySubscriptionEvidence: async (input: { clientId: string; clientSubscriptionId: string }) => {
      assert.equal(input.clientId, actor.providerClientId);
      assert.equal(input.clientSubscriptionId, subscriptionId);
      sourceReads++;
      await afterProvider?.();
      return structuredClone(currentFixture);
    }
  };
  class Preview extends ResidencyProviderSyncService { protected now() { return clock; } }
  let recoveryActor = actor;
  let canonicalExists = false;
  const service = new Preview({
    authorizeResidencyRefresh: async () => actor,
    authorizeResidencyActivationReadback: async (bearer: string, token: string, instance: string) => {
      assert.equal(instance, subscriptionId);
      if (bearer !== 'Bearer synthetic' || token !== 'test-token') throw new Error('unauthorized');
      return { actor: recoveryActor, projectionExists: async () => canonicalExists };
    }
  } as any, repository as any, viva as any);
  const noProjection = async () => false;
  const read = () => service.readPilotObservation(actor, subscriptionId, noProjection);
  try {
    await writeFile(control, 'preview\n', { mode: 0o600 });
    process.env[modeName] = control;
    delete process.env[idName];
    assert.equal(await read(), null);
    process.env[idName] = residencyInstanceId(actor.tenantId, subscriptionId);
    assert.equal(await read(), null);
    assert.equal(sourceReads, 0);
    currentFixture.instanceObservedAt = '2026-11-10T12:57:59.000Z';
    currentFixture.productObservedAt = '2026-11-10T12:57:59.010Z';
    await service.refresh('Bearer synthetic', 'test-token', { clientSubscriptionId: subscriptionId });
    assert.equal(writes, 1);
    const originalStored = structuredClone(stored) as unknown as StoredResidencyObservation;
    assert.ok(originalStored);

    clock = new Date(NOW);
    currentFixture = providerFixture();
    const result = await read();
    assert.equal(result?.context.instance.state, 'ACTIVE');
    assert.equal(result?.context.instance.activeTo, '2026-12-10T12:00:00.000Z');
    assert.equal(result?.context.instance.policyVersion, 2);
    assert.equal(result?.context.evidence.instanceAsOf, currentFixture.instanceObservedAt);
    assert.equal(result?.context.evidence.instanceRevision, originalStored.revision);
    assert.equal(result?.validUntil, '2026-11-10T13:00:29.000Z');
    assert.deepEqual(stored, originalStored);
    assert.equal(writes, 1);

    const successfulProviderReads = sourceReads;
    assert.equal(await service.readPilotObservation(actor, 'subscription:other', noProjection), null);
    assert.equal(await service.readPilotObservation({ ...actor, providerClientId: 'client:foreign' }, subscriptionId, noProjection), null);
    stored = { ...originalStored, clientRefHash: 'e'.repeat(64) };
    assert.equal(await read(), null);
    stored = { ...originalStored, refreshId: 'sha256:' + 'e'.repeat(64) };
    await assert.rejects(read());
    stored = originalStored;
    await writeFile(control, 'checkout\n');
    assert.equal(await read(), null);
    await writeFile(control, 'off\n');
    assert.equal(await read(), null);
    const link = join(directory, 'mode-link');
    await symlink(control, link);
    process.env[modeName] = link;
    await writeFile(control, 'preview\n');
    assert.equal(await read(), null);
    assert.equal(sourceReads, successfulProviderReads);
    process.env[modeName] = control;

    currentFixture.subscription.status = 'HOLD';
    await assert.rejects(read());
    currentFixture = providerFixture();
    currentFixture.transaction.refundSum = 1;
    await assert.rejects(read());
    currentFixture = providerFixture();
    currentFixture.subscription.transactionId = 'transaction:different';
    currentFixture.transaction.id = 'transaction:different';
    await assert.rejects(read());
    currentFixture = providerFixture();
    currentFixture.instanceObservedAt = '2026-11-10T12:59:01.000Z';
    await assert.rejects(read());
    currentFixture = providerFixture();
    snapshot = bindingFixture(true);
    await assert.rejects(read());
    snapshot = bindingFixture();
    snapshot.mapping.revision = originalStored.evidence.mappingRevision;
    afterProvider = async () => { stored = { ...originalStored, revision: originalStored.revision + 1 }; };
    await assert.rejects(read());
    stored = originalStored;
    afterProvider = undefined;
    assert.equal(await service.readPilotObservation(actor, subscriptionId, async () => true), null);
    assert.equal(await service.readPilotObservation(actor, subscriptionId, async () => {
      await writeFile(control, 'checkout\n');
      return false;
    }), null);
    await writeFile(control, 'preview\n');
    afterProvider = () => writeFile(control, 'checkout\n');
    assert.equal(await read(), null);
    assert.equal(writes, 1);
    assert.deepEqual(stored, originalStored);

    // A lost refresh ACK leaves the observation available even when pilot reading is off.
    afterProvider = undefined;
    delete process.env[idName];
    const transaction = 'transaction:residency-test';
    const proof = (providerTransactionId = transaction, bearer = 'Bearer synthetic') =>
      service.readActivationProof(bearer, 'test-token', { clientSubscriptionId: subscriptionId, providerTransactionId });
    assert.deepEqual(await proof(), {
      state: 'ACTIVE', clientSubscriptionId: subscriptionId, providerTransactionId: transaction,
      activeFrom: '2026-11-10T12:00:00.000Z', activeTo: '2026-12-10T12:00:00.000Z',
      observedAt: '2026-11-10T12:59:59.000Z', validUntil: '2026-11-10T13:00:29.000Z',
    });
    const recoveryReads = sourceReads;
    stored = { ...originalStored, facts: { ...originalStored.facts, purchaseAmountMinor: 0 } };
    await assert.rejects(() => proof());
    stored = originalStored;
    await assert.rejects(() => proof('transaction:different'));
    await assert.rejects(() => proof(''));
    await assert.rejects(() => proof(transaction, 'Bearer foreign'), /unauthorized/);
    stored = null;
    await assert.rejects(() => proof());
    stored = originalStored;
    recoveryActor = { ...actor, providerClientId: 'client:foreign' };
    await assert.rejects(() => proof());
    assert.equal(sourceReads, recoveryReads);
    recoveryActor = actor;
    canonicalExists = true;
    await assert.rejects(() => proof());
    canonicalExists = false;
    currentFixture.transaction.refundSum = 1;
    await assert.rejects(() => proof());
    currentFixture = providerFixture();
    currentFixture.productObservedAt = '2026-11-10T12:59:01.000Z';
    await assert.rejects(() => proof());
    currentFixture = providerFixture();
    currentFixture.subscription.transactionId = 'transaction:different';
    currentFixture.transaction.id = 'transaction:different';
    await assert.rejects(() => proof());
    assert.equal(writes, 1);
    assert.deepEqual(stored, originalStored);
  } finally {
    for (const [index, name] of [modeName, idName].entries()) {
      if (original[index] === undefined) delete process.env[name];
      else process.env[name] = original[index];
    }
    await rm(directory, { recursive: true, force: true });
  }
}

/**
 * Ordinary buyer refresh: the strict 790 RUB public-residency admission is default-off and,
 * once enabled, accepts only the confirmed public tuple. Every denial must happen before the
 * observation write, so no entitlement can be derived from a wrong, unpaid, refunded or
 * foreign payment. Replay of the same confirmed tuple stays idempotent.
 */
async function testExactPublicPaymentGuard() {
  const flag = 'SUBSCRIPTIONS_RESIDENCY_PUBLIC_EXACT_PAYMENT';
  const saved = process.env[flag];
  const legacyBindings = 'SUBSCRIPTIONS_RESIDENCY_LEGACY_ZERO_BINDINGS';
  const savedLegacyBindings = process.env[legacyBindings];
  let cases = 0;
  const publicFixture = (patch?: (f: any) => void) => {
    const fixture: any = providerFixture();
    fixture.subscription.visitsLeft = 30;
    fixture.transaction.paymentMethod = 'CARD';
    fixture.transaction.createDate = '2026-11-10T11:00:00.000Z';
    fixture.transaction.currency = 'RUB';
    fixture.transaction.products[0].type = 'SUBSCRIPTION';
    fixture.transaction.products[0].currency = 'RUB';
    patch?.(fixture);
    return fixture;
  };
  const run = async (evidence: any, activate?: string, observations: Array<StoredResidencyObservation | null> = []) => {
    const calls: any[][] = [];
    const identity: any = { authorizeResidencyRefresh: async () => actor, authorizeResidencyTournamentRead: async () => actor };
    const repository: any = {
      binding: async () => {
        const snapshot = bindingFixture();
        snapshot.mapping.revision = observations[0]?.evidence.mappingRevision ?? 1;
        return snapshot;
      },
      read: async () => structuredClone(observations.shift() ?? null),
      persist: async (...args: any[]) => { calls.push(args); return args[1]; }
    };
    const reads: any[] = [];
    const viva: any = { readResidencySubscriptionEvidence: async (input: any) => { reads.push(input); return structuredClone(evidence); } };
    class Service extends ResidencyProviderSyncService { protected now() { return new Date(NOW); } }
    const service = new Service(identity, repository, viva);
    const response = async (): Promise<{ result: any; code: string | null }> => { try {
      const result = activate === undefined
        ? await service.refresh('Bearer test', 'test-token', { clientSubscriptionId: evidence.subscription.subscriptionId })
        : await service.activatePaidOrder('Bearer test', 'test-token',
          { clientSubscriptionId: 'subscription:residency-test', providerTransactionId: activate });
      return { result, code: null };
    } catch (error: any) { return { result: null, code: error.getResponse?.().code ?? error.message }; } };
    const first = await response();
    const tournamentRead = (clientId = actor.providerClientId) => service.readTournamentRight('Bearer test', {
      tenantId: actor.tenantId, clientId, clientSubscriptionId: evidence.subscription.subscriptionId
    });
    return { ...first, calls, reads, replay: () => response(), tournamentRead };
  };

  try {
    delete process.env[flag];
    // Default-off keeps the installed behaviour exactly as shipped.
    const off = await run(publicFixture(f => { f.transaction.toPay = 69000;
      f.transaction.discount = f.transaction.products[0].discount = 10000; }));
    assert.equal(off.code, null); assert.equal(off.calls.length, 1);
    assert.equal(off.result.contextKind, 'RESIDENCY_BOOKING_CONTEXT'); cases += 1;

    const zeroPurchase = (suffix: string) => publicFixture(f => {
      f.subscription.subscriptionId += suffix;
      f.subscription.transactionId += suffix;
      f.transaction.id += suffix;
      f.transaction.paymentMethod = 'NO_PAYMENT';
      f.transaction.toPay = 0;
      f.transaction.discount = f.transaction.products[0].discount = 79000;
    });
    const purchases = ['-first', '-second'].map(zeroPurchase);
    const stored: StoredResidencyObservation[] = [];
    for (const purchase of purchases) {
      const earlier = structuredClone(purchase);
      earlier.instanceObservedAt = earlier.productObservedAt = '2026-11-10T12:59:47.000Z';
      const original = await run(earlier);
      assert.equal(original.code, null);
      stored.push(original.calls[0][1]);
    }

    process.env[flag] = 'true';
    process.env[legacyBindings] = stored.map(saved => {
      const { tenantId, providerClientId, clientSubscriptionId, binding } = saved;
      const { transactionId, acquisitionInstantNs, activeTo } = saved.facts;
      return residencyDigest({ tenantId, providerClientId, clientSubscriptionId, transactionId, acquisitionInstantNs, activeTo, binding });
    }).join(',');
    for (const [index, purchase] of purchases.entries()) {
      const original = stored[index];
      const grandfathered = await run(purchase, undefined, [original, original, original, original, original, original]);
      assert.equal(grandfathered.code, null);
      assert.equal(grandfathered.result.context.instance.activeTo, original.facts.activeTo);
      assert.equal(grandfathered.result.context.evidence.instanceRevision, original.revision);
      assert.equal(grandfathered.result.context.evidence.mappingVerifiedAt, purchase.productObservedAt);
      assert.equal(grandfathered.result.context.evidence.instanceAsOf, purchase.instanceObservedAt);
      assert.deepEqual((await grandfathered.replay()).result, grandfathered.result);
      assert.deepEqual(await grandfathered.tournamentRead(), {
        activeFrom: Date.parse(original.facts.activeFrom!), activeTo: Date.parse(original.facts.activeTo!), visits: 30
      });
      assert.equal(grandfathered.calls.length, 0);
      cases += 1;
    }

    const revoked = structuredClone(stored[0]);
    revoked.facts.eligible = false;
    const corrupt = { ...stored[0], refreshId: 'corrupt' };
    const unlisted = zeroPurchase('-unlisted');
    const paidTournament = await run(publicFixture());
    const paidWrites = paidTournament.calls.length;
    assert.equal((await paidTournament.tournamentRead()).visits, 30);
    const paidProviderReads = paidTournament.reads.length;
    await assert.rejects(() => paidTournament.tournamentRead('foreign-client'), (error: any) =>
      error.getResponse()?.code === 'RESIDENCY_7291_IDENTITY_MISMATCH');
    assert.equal(paidTournament.reads.length, paidProviderReads);
    assert.equal(paidTournament.calls.length, paidWrites);
    const unlistedTournament = await run(unlisted);
    await assert.rejects(() => unlistedTournament.tournamentRead(), (error: any) =>
      error.getResponse()?.code === 'RESIDENCY_EXACT_PAYMENT_AMOUNT_MISMATCH');
    assert.equal(unlistedTournament.calls.length, 0);
    const changedTransaction = structuredClone(purchases[0]);
    changedTransaction.transaction.id = changedTransaction.subscription.transactionId += '-replacement';
    for (const [purchase, observations] of [
      [unlisted, []],
      [purchases[0], []],
      [purchases[0], [corrupt, corrupt]],
      [purchases[0], [stored[0], revoked]],
      [changedTransaction, [stored[0], stored[0]]],
    ] as Array<[any, StoredResidencyObservation[]]>) {
      const denied = await run(purchase, undefined, observations);
      assert.equal(denied.code, 'RESIDENCY_EXACT_PAYMENT_AMOUNT_MISMATCH');
      assert.equal(denied.calls.length, 0);
      cases += 1;
    }
    const zeroRefund = structuredClone(purchases[0]);
    zeroRefund.transaction.refunded = true;
    const refundedZero = await run(zeroRefund, undefined, [stored[0], stored[0]]);
    assert.equal(refundedZero.code, 'RESIDENCY_SYNC_REFUND_OR_PENDING_REFUND');
    assert.equal(refundedZero.calls[0][1].facts.eligible, false);
    cases += 1;

    // Correct amount on the confirmed public tuple is admitted and writes an eligible observation.
    const exact = await run(publicFixture());
    assert.equal(exact.code, null); assert.equal(exact.calls.length, 1);
    assert.equal(exact.result.contextKind, 'RESIDENCY_BOOKING_CONTEXT');
    assert.equal(exact.result.context.policy.benefitRules.find((r: any) => r.category === 'GAME').percentage, 30);
    const [snapshot, observation, , paidOrder, publicPayment] = exact.calls[0];
    assert.ok(snapshot); assert.equal(observation.facts.purchaseAmountMinor, 79000);
    assert.equal(observation.facts.eligible, true);
    // The confirmed payment reuses the paid-order replay rules without the projector fence.
    assert.equal(paidOrder, true); assert.equal(publicPayment, false);
    // Strict admission also requires the transaction to be linked to exactly one owned
    // subscription; the default-off read stays byte-identical to the installed request.
    assert.equal(exact.reads[0].requireUniqueTransaction, true);
    assert.equal(off.reads[0].requireUniqueTransaction, undefined); cases += 1;

    const mode = process.env.SUBSCRIPTIONS_RESIDENCY_PUBLIC_SCAN_MODE;
    const gate = process.env.SUBSCRIPTIONS_RESIDENCY_ADMISSION_CONTROL_FILE;
    try {
      process.env.SUBSCRIPTIONS_RESIDENCY_PUBLIC_SCAN_MODE = 'activate';
      delete process.env.SUBSCRIPTIONS_RESIDENCY_ADMISSION_CONTROL_FILE;
      const fresh = newTournamentPurchase();
      const firstBooking = await run(fresh);
      assert.equal(firstBooking.code, null);
      assert.equal(firstBooking.reads[0].requireUniqueTransaction, true);
      assert.equal(firstBooking.calls[0][4], false, 'no continuous grant, ordinary admission only');
      assert.equal(firstBooking.result.context.instance.state, 'ACTIVE');
      assert.equal(firstBooking.result.context.policy.benefitRules.find((r: any) => r.category === 'GAME').percentage, 30);
      for (const patch of [{ possibleDoublePayment: true }, { processingStatus: 'PENDING' }]) {
        const blocked = structuredClone(fresh);
        Object.assign(blocked.transaction, patch);
        assert.equal((await run(blocked)).calls.length, 0);
      }
      process.env.SUBSCRIPTIONS_RESIDENCY_ADMISSION_CONTROL_FILE = '/nonexistent/stop-residency';
      const stopped = await run(fresh);
      assert.equal(stopped.calls[0][4], false, 'missing file cannot authorize worker funding');
      const replay = await run(fresh, undefined, [firstBooking.calls[0][1]]);
      assert.equal(replay.calls[0][4], false);
    } finally {
      if (mode === undefined) delete process.env.SUBSCRIPTIONS_RESIDENCY_PUBLIC_SCAN_MODE;
      else process.env.SUBSCRIPTIONS_RESIDENCY_PUBLIC_SCAN_MODE = mode;
      if (gate === undefined) delete process.env.SUBSCRIPTIONS_RESIDENCY_ADMISSION_CONTROL_FILE;
      else process.env.SUBSCRIPTIONS_RESIDENCY_ADMISSION_CONTROL_FILE = gate;
    }

    // Exact replay of the same confirmed tuple is idempotent: same refresh identity, no new
    // purchase intent and the identical context, so a retried read never re-issues the right.
    const replayRun = await run(publicFixture());
    const replayFirst = replayRun.calls[0][1];
    const replayed = await replayRun.replay();
    assert.equal(replayed.code, null);
    assert.deepEqual(replayed.result, replayRun.result);
    assert.equal(replayRun.calls.length, 2);
    assert.equal(replayRun.calls[1][1].refreshId, replayFirst.refreshId);
    assert.equal(replayRun.calls[1][1].facts.transactionId, replayRun.calls[0][1].facts.transactionId); cases += 1;

    // Wrong amounts are denied before any observation write. An internally inconsistent
    // transaction keeps its existing code; a consistent but non-790 RUB payment is refused
    // by the new exact admission, including one produced by an applied discount.
    const wrongAmounts: Array<[(f: any) => void, string]> = [
      [(f: any) => { f.transaction.toPay = 78000; }, 'RESIDENCY_SYNC_PAYMENT_AMOUNTS'],
      [(f: any) => { f.transaction.toPay = 78000; f.transaction.discount = f.transaction.products[0].discount = 1000; },
        'RESIDENCY_EXACT_PAYMENT_AMOUNT_MISMATCH'],
      [(f: any) => { f.transaction.toPay = 790000; f.transaction.sum = f.transaction.products[0].cost = 790000; },
        'RESIDENCY_EXACT_PAYMENT_AMOUNT_MISMATCH'],
      [(f: any) => { f.transaction.toPay = 0; f.transaction.discount = f.transaction.products[0].discount = 79000; },
        'RESIDENCY_EXACT_PAYMENT_AMOUNT_MISMATCH'],
    ];
    for (const [patch, code] of wrongAmounts) {
      const wrong = await run(publicFixture(patch));
      assert.equal(wrong.code, code);
      assert.equal(wrong.calls.length, 0); cases += 1;
    }

    // Unpaid evidence keeps its existing denial code and never yields a context.
    const unpaid = await run(publicFixture(f => { f.transaction.status = 'WAITING'; }));
    assert.equal(unpaid.code, 'RESIDENCY_SYNC_NOT_PAID');
    assert.equal(unpaid.result, null);
    assert.equal(unpaid.calls.length, 1);
    assert.equal(unpaid.calls[0][1].facts.eligible, false);
    assert.equal(unpaid.calls[0][1].facts.denialReason, 'NOT_PAID'); cases += 1;
    const explicitlyUnpaid = await run(publicFixture(f => { f.transaction.status = 'UNPAID'; }));
    assert.equal(explicitlyUnpaid.code, 'RESIDENCY_SYNC_PAYMENT_DATE');
    assert.equal(explicitlyUnpaid.calls.length, 0); cases += 1;

    // A foreign owner is rejected by the exact ownership check before persist.
    const foreign = await run(publicFixture(f => { f.transaction.client.id = 'client:foreign'; }));
    assert.equal(foreign.code, 'RESIDENCY_SYNC_PROVIDER_IDENTITY');
    assert.equal(foreign.calls.length, 0); cases += 1;

    // Confirmed refunds deny the buyer context.
    for (const patch of [
      (f: any) => { f.transaction.refundSum = 1; },
      (f: any) => { f.transaction.refunded = true; },
      (f: any) => { f.transaction.transactionRefunds = [{ status: 'COMPLETED' }]; },
    ]) {
      const refunded = await run(publicFixture(patch));
      assert.equal(refunded.code, 'RESIDENCY_SYNC_REFUND_OR_PENDING_REFUND');
      assert.equal(refunded.result, null);
      assert.equal(refunded.calls.length, 1);
      assert.equal(refunded.calls[0][1].facts.eligible, false);
      assert.equal(refunded.calls[0][3], false); cases += 1;
    }

    // Other currencies and a missing method are not the confirmed public tuple.
    const wrongTuples: Array<[(f: any) => void, string]> = [
      [(f: any) => { f.transaction.currency = 'USD'; }, 'RESIDENCY_SYNC_PAYMENT_AMOUNTS'],
      [(f: any) => { f.transaction.products[0].currency = 'USD'; }, 'RESIDENCY_SYNC_PAYMENT_AMOUNTS'],
      [(f: any) => { delete f.transaction.paymentMethod; }, 'RESIDENCY_SYNC_PAYMENT_AMOUNTS'],
      [(f: any) => { f.transaction.paymentMethod = 'NO_PAYMENT'; },
        'RESIDENCY_SYNC_NO_PAYMENT_AMOUNT_CONTRADICTION'],
      [(f: any) => { f.transaction.products[0].type = 'GAME'; }, 'RESIDENCY_SYNC_PAYMENT_LINES'],
    ];
    for (const [patch, code] of wrongTuples) {
      const tuple = await run(publicFixture(patch));
      assert.equal(tuple.code, code);
      assert.equal(tuple.calls.length, 0); cases += 1;
    }

    // The confirmed tuple also requires a provider creation instant before the payment.
    const noCreated = await run(publicFixture(f => { delete f.transaction.createDate; }));
    assert.equal(noCreated.code, 'RESIDENCY_SYNC_PROVIDER_TIMESTAMP');
    assert.equal(noCreated.calls.length, 0); cases += 1;

    // The paid-order activation path and its error contract are unchanged by the buyer guard.
    const activation = await run(publicFixture(f => { f.transaction.toPay = 78000;
      f.transaction.discount = f.transaction.products[0].discount = 1000; }), 'transaction:residency-test');
    assert.equal(activation.code, 'RESIDENCY_ACTIVATION_AMOUNT_MISMATCH');
    assert.equal(activation.calls.length, 0); cases += 1;
    const activationOk = await run(publicFixture(), 'transaction:residency-test');
    assert.equal(activationOk.code, null);
    assert.equal(activationOk.result.state, 'ACTIVE'); cases += 1;
  } finally {
    if (saved === undefined) delete process.env[flag]; else process.env[flag] = saved;
    if (savedLegacyBindings === undefined) delete process.env[legacyBindings]; else process.env[legacyBindings] = savedLegacyBindings;
  }
  console.log(`residency exact public 790 admission: ${cases} cases PASS`);
  return cases;
}

async function testExpiredEvidence() {
  const keys = ['SUBSCRIPTIONS_RESIDENCY_SYNC_STUDIO_ID', 'SUBSCRIPTIONS_RUNTIME_CONTEXT_MAX_STALENESS_SECONDS'];
  const old = keys.map(k => process.env[k]);
  process.env[keys[0]] = 'studio:test'; process.env[keys[1]] = '60';
  try {
    const at = '2026-11-17T13:00:00.000Z';
    const origin = newTournamentPurchase();
    const snapshot = bindingFixture();
    const id = origin.subscription.subscriptionId;
    const dto = { providerClientId: actor.providerClientId, providerTransactionId: origin.transaction.id,
      clientSubscriptionId: id };
    class Service extends ResidencyProviderSyncService { protected now() { return new Date(at); } }
    let duplicate = false, projected = false;
    const live = structuredClone(origin);
    Object.assign(live, { instanceObservedAt: at, productObservedAt: at });
    Object.assign(live.subscription, { status: 'EXPIRED', activationDate: '2026-11-10',
      expirationDate: '2026-11-14', visitsTotal: 30, bookings: [] });
    const owner = new Service({ residencyBackgroundIdentity: () => actor,
      residencyWorkerProjectionExists: async () => projected } as never, {
      read: async () => structuredClone(saved), binding: async () => snapshot,
      uniquePayment: async () => !duplicate, persist: () => assert.fail('review attempted a write')
    } as never, { readResidencySubscriptionEvidence: async (input: any) => {
      assert.equal(input.requireUniqueTransaction, true);
      return structuredClone(live);
    } } as never);
    const facts = normalize(origin);
    const { binding } = (owner as any).bindPurchase(snapshot, facts);
    const saved: StoredResidencyObservation = (owner as any).buildObservation(actor,
      { source: origin, facts }, snapshot, binding);
    snapshot.mapping.revision++;
    const candidate = () => ({ clientSubscriptionId: id, eligible: false, paidAt: Date.parse(facts.activeFrom!),
      until: Date.parse(facts.activeTo!), expiredDigest: normalize(live).sourceDigest });
    const check = (c = candidate()) => owner.expiredPaymentEvidence(dto, c, Date.now() + 5000);
    const first = await check();
    assert.match(first.proof, /^sha256:[0-9a-f]{64}$/);
    assert.deepEqual(Object.keys(first).sort(), ['proof','purchase','until']);
    assert.equal(first.until, facts.activeTo);
    await assert.rejects(owner.expiredPaymentEvidence(dto, candidate(), Date.now() + 5000, 'wrong-policy'));
    const before = candidate();
    live.subscription.expirationDate = '2026-11-13';
    await assert.rejects(check(before));
    assert.notEqual((await check()).proof, first.proof);
    live.subscription.expirationDate = '2026-11-14';
    for (const patch of [{ status: 'ACTIVE' }, { status: 'HOLD' }, { status: 'FINISHED' },
      { status: 'REFUNDED' }, { isFrozen: true }, { visitsLeft: 29 }, { visitsLeft: 0 }, { activationDate: null },
      { purchaseDate: '2026-11-08', activationDate: '2026-11-08', expirationDate: '2026-11-09' },
      { expirationDate: '2026-11-20' }, { frozenAt: at }]) {
      const original = live.subscription;
      live.subscription = { ...original, ...patch };
      await assert.rejects(async () => check());
      live.subscription = original;
    }
    for (const patch of [{ deposit: 79000 }, { cardPaymentInfo: { status: 'PENDING' } },
      { paymentLegs: [] }, { refundSum: 1 }, { toPay: 70000 }, { status: 'UNPAID' }]) {
      const original = live.transaction;
      live.transaction = { ...original, ...patch };
      await assert.rejects(async () => check());
      live.transaction = original;
    }
    duplicate = true; await assert.rejects(check()); duplicate = false;
    projected = true; await assert.rejects(check()); projected = false;
    saved.revision++; assert.notEqual((await check()).proof, first.proof); saved.revision--;
    saved.tenantId = 'other'; await assert.rejects(check()); saved.tenantId = actor.tenantId;
    const run = async (extra: boolean) => {
      const rows = [{ transactionId: dto.providerTransactionId, clientId: actor.providerClientId }];
      if (extra) rows.push({ transactionId: 'missing', clientId: 'another' });
      const worker = new ResidencyPublicPaymentWorker({ scanResidencyTransactions: async () => rows,
        readResidencyPaymentCandidate: async (row: typeof rows[number]) => row.transactionId === 'missing'
          ? { ...candidate(), clientSubscriptionId: null } : candidate() } as never, owner);
      return worker.runCycle({ studios: 1, studioId: 'fixture', graceMinutes: 5, activate: true });
    };
    const real = Date.now;
    try {
      Date.now = () => Date.parse(at);
      for (const extra of [false, true]) {
        const report = await run(extra);
        assert.ok('expiredSet' in report);
        assert.equal(report.expiredSet, residencyDigest([first.purchase + '/' + first.proof + '/' + first.until]));
        assert.equal(report.expiredCandidates, 1);
        assert.equal(report.paidWithoutRights, extra ? 2 : 1);
        assert.equal(report.activeRights, 0);
        assert.equal(report.activated, 0);
        assert.equal(report.state, 'ALERT');
        assert.ok(!JSON.stringify(report).includes(first.proof));
        assert.ok(!JSON.stringify(report).includes(first.purchase));
      }
    } finally { Date.now = real; }
    console.log('Expired evidence: exact scope, denial, changed facts, duplicates and no writes PASS');
  } finally { keys.forEach((k,i) => old[i] === undefined ? delete process.env[k] : process.env[k] = old[i]); }
}


async function testStorefrontPromo(fullPrice = false) {
  const clientId = randomUUID(), transactionId = randomUUID(), clientSubscriptionId = randomUUID();
  const customer = { ...actor, providerClientId: clientId };
  const ids = { providerClientId: clientId, providerTransactionId: transactionId, clientSubscriptionId };
  const input = { version: 1, action: 'create', offer: 'residency', amountMinor: 71100,
    paymentRef: 'zero-' + randomUUID(), returnUrl: 'https://padlhub.ru/sub_hab?phCheckoutReturn=residency',
    promoCode: 'TEST_ONLY' } as const;
  const source = newTournamentPurchase();
  Object.assign(source.subscription, { subscriptionId: clientSubscriptionId, transactionId, cost: input.amountMinor });
  const tx = source.transaction;
  Object.assign(tx, { id: transactionId, client: { id: clientId }, paymentMethod: 'WIDGET', transactionFormat: 'SUBSCRIPTION',
    deposit: 0, toPay: input.amountMinor, discount: 7900, possibleDoublePayment: false, promoUsageOverLimit: false,
    transactionRefunds: [], paymentLegs: [{ source: 'CARD_ONLINE', amountKopecks: input.amountMinor }] });
  tx.products[0].discount = tx.discount;
  const buyer = { id: clientId, phone: 'synthetic' };
  let journalRow: InvoiceJournal | undefined, posts = 0;
  const journal: any = {
    find: (filter: any) => ({ toArray: async () => journalRow && filter._id.$in.includes(journalRow._id)
      ? [structuredClone(journalRow)] : [] }),
    findOne: async (filter: any) => filter._id === journalRow?._id ? structuredClone(journalRow) : null,
    insertOne: async (value: InvoiceJournal) => {
      assert.equal(journalRow, undefined);
      journalRow = structuredClone(value);
      return { acknowledged: true, insertedId: value._id };
    },
    updateOne: async () => {
      journalRow!.attempts[0].transactionId = transactionId;
      journalRow!.revision++;
      return { acknowledged: true, matchedCount: 1, modifiedCount: 1 };
    }
  };
  const viva: any = new VivaAdminService();
  viva.storefrontQuote = async () => ({ productId: RESIDENCY_PRODUCT_ID, sum: 79000, amount: input.amountMinor,
    discount: tx.discount, at: Date.now() });
  viva.createStorefrontWidget = async (...args: any[]) => {
    assert.equal(args[4], input.promoCode);
    posts++;
    return { id: transactionId };
  };
  const denied = await directInvoice(journal, viva, buyer, '', { ...input, promoCode: undefined });
  assert.equal('code' in denied && denied.code, 'INVOICE_QUOTE_UNVERIFIED');
  assert.equal(posts, 0);
  const create = () => directInvoice(journal, viva, buyer, '', input);
  const invoice = await create();
  assert.equal('transactionId' in invoice && invoice.transactionId, transactionId);
  assert.deepEqual(await create(), invoice);
  assert.equal(posts, 1);
  assert.ok(!JSON.stringify(journalRow).includes(input.promoCode));
  const saved = structuredClone(journalRow!);
  const proof = (owner: string = clientId, id: string = transactionId, price: number = input.amountMinor) =>
    residencyPromoAmount(journal, owner, id, price, Date.now() + 2000);
  assert.equal(await proof(), input.amountMinor);
  assert.equal(await proof(randomUUID()), undefined);
  assert.equal(await proof(clientId, randomUUID()), undefined);
  assert.equal(await proof(clientId, transactionId, 71099), undefined);
  for (const change of [
    (r: InvoiceJournal) => { r.attempts[0].quoteHash = '0'.repeat(64); },
    (r: InvoiceJournal) => { r.attempts.push(r.attempts[0]); },
    (r: InvoiceJournal) => { r.attempts[0].transactionId = undefined; },
    (r: InvoiceJournal) => { r.attempts[0].amount--; },
    (r: InvoiceJournal) => { r.revision = 1; },
    (r: InvoiceJournal) => { r.tenant_id = 'foreign'; }
  ]) {
    journalRow = structuredClone(saved);
    change(journalRow);
    assert.equal(await proof(), undefined);
  }
  journalRow = structuredClone(saved);
  journalRow.attempts.push({ ...saved.attempts[0], transactionId: undefined });
  journalRow.revision++;
  assert.equal(await proof(), input.amountMinor);
  journalRow = saved;
  viva.db = { client: { db: (name: string) => {
    assert.equal(name, 'games');
    return { collection: (key: string) => { assert.equal(key, 'lk_storefront_invoice_v1'); return journal; } };
  } } };
  viva.residencyAdminReader = async () => async (path: string) => {
    if (path.startsWith('/api/v1/products/')) return { id: RESIDENCY_PRODUCT_ID, productType: 'SUBSCRIPTION',
      validityDays: 30, hasStudioLimitation: false, availableStudios: [] };
    assert.equal(path, '/api/v1/transactions/' + transactionId);
    return structuredClone(tx);
  };
  viva.residencyOwnedSubscriptions = async () => new Map([[clientSubscriptionId, structuredClone(source.subscription)]]);
  const candidate = () => viva.readResidencyPaymentCandidate({ clientId, transactionId }, Date.now() + 4000);
  const mode = process.env.SUBSCRIPTIONS_RESIDENCY_PUBLIC_SCAN_MODE;
  const gate = process.env.SUBSCRIPTIONS_RESIDENCY_ADMISSION_CONTROL_FILE;
  let disputed = false, projected = false;
  const checkout = { residencyDisputes: async () => new Set(disputed ? [transactionId] : []) };
  const sync = new ResidencyProviderSyncService({
    residencyBackgroundIdentity: () => customer, residencyWorkerProjectionExists: async () => false,
    residencyWorkerProjections: async () => new Set(projected ? [clientSubscriptionId] : []),
    authorizeResidencyActivationReadback: async () => ({ actor: customer, projectionExists: async () => false }),
    authorizeResidencyDisplay: async () => customer, authorizeResidencyTournamentRead: async () => customer
  } as any, {
    binding: async () => { const b = bindingFixture(); b.mapping.revision = stored ? 2 : 1; return b; },
    publicPaymentObservations: async () => stored ? [structuredClone(stored)] : [],
    read: async () => structuredClone(stored),
    persist: async (_: unknown, row: StoredResidencyObservation, __: number, paid: boolean, admission: unknown) => {
      assert.equal(paid, true);
      assert.deepEqual(admission, { funding: fullPrice ? 'card' : 'promo-card' });
      assert.equal(row.facts.purchaseAmountMinor, fullPrice ? 79000 : input.amountMinor);
      writes++;
      return stored = row;
    }
  } as any, viva);
  let stored: StoredResidencyObservation | undefined, writes = 0;
  try {
    const instant = new Date(Date.now() - (fullPrice ? 600_000 : 60_000)).toISOString();
    tx.paymentDate = tx.createDate = source.subscription.purchaseDate = instant;
    delete process.env.SUBSCRIPTIONS_RESIDENCY_ADMISSION_CONTROL_FILE;
    process.env.SUBSCRIPTIONS_RESIDENCY_PUBLIC_SCAN_MODE = 'monitor';
    assert.equal((await candidate()).eligible, true);
    const watched = () => viva.readWatchedResidencyPayment(transactionId, (id: string) => id === clientId, Date.now() + 4000);
    await assert.rejects(viva.readWatchedResidencyPayment(transactionId, () => false, Date.now() + 4000));
    assert.equal((await watched()).candidate?.clientSubscriptionId, clientSubscriptionId);
    tx.transactionUuid = clientId;
    await assert.rejects(watched());
    delete tx.transactionUuid;
    assert.equal((await sync.reconcilePublicPayment(ids, true)).active, false);
    assert.equal(writes, 0);
    process.env.SUBSCRIPTIONS_RESIDENCY_PUBLIC_SCAN_MODE = 'activate';
    const original = structuredClone(tx);
    for (const patch of [
      { possibleDoublePayment: true }, { promoUsageOverLimit: true }, { processingStatus: 'PENDING' },
      { paymentMethod: 'SMS' }, { deposit: 1 }, { cardPaymentInfo: { status: 'NEW' } },
      { paymentLegs: [{ source: 'CARD_ONLINE', amountKopecks: 79000 }] },
      { paymentLegs: [{ source: 'CARD_ONLINE', amountKopecks: 71000 }, { source: 'DEPOSIT', amountKopecks: 100 }] },
      { currency: 'USD' }, { discount: 7800 }, { client: { id: randomUUID() } }
    ]) {
      Object.assign(tx, patch);
      await assert.rejects(candidate());
      for (const k of Object.keys(patch)) delete tx[k];
      Object.assign(tx, original);
    }
    journalRow = undefined;
    await assert.rejects(candidate());
    await assert.rejects(sync.reconcilePublicPayment(ids, true));
    assert.equal(writes, 0);
    journalRow = saved;
    if (fullPrice) {
      // The regular card path uses the same provider fixture without the storefront discount.
      journalRow = undefined;
      Object.assign(tx, { discount: 0, toPay: 79000, paymentLegs: [{ source: 'CARD_ONLINE', amountKopecks: 79000 }] });
      tx.products[0].discount = 0;
      source.subscription.cost = 79000;
      let transactionReads = 0, ownedReads = 0, productReads = 0;
      const previous = viva.residencyAdminReader;
      const subscriptions = viva.residencyOwnedSubscriptions;
      viva.residencyAdminReader = async () => {
        const get = await previous();
        return async (url: string) => {
          if (url.startsWith('/api/v1/transactions/')) transactionReads++;
          else productReads++;
          return get(url);
        };
      };
      viva.residencyOwnedSubscriptions = async () => { ownedReads++; return subscriptions(); };
      viva.scanResidencyTransactions = async () => [{ clientId, transactionId, listed: listedResidencyPayment(tx, Date.now()) }];
      const worker = new ResidencyPublicPaymentWorker(viva, sync, checkout as never);
      const run = (scanner = worker) => scanner.runCycle({
        studios: 1, studioId: 'studio:test', graceMinutes: 5, activate: true
      });
      for (const change of [{ refundDate: instant }, { refundedAmount: 1 }, { refunds: [{}] },
        { possibleDoublePayment: undefined }, { possibleDoublePayment: 'false' }, { transactionRefunds: undefined },
        { transactionStatus: 'REFUNDED' }, { transactionUuid: randomUUID() }, { subscription: { status: 'HOLD' } },
        { currency: 'USD' }, { frozen: true }, { processingStatus: 'REVIEW' }, { chargeback: true },
        { paymentLegs: [{ ...tx.paymentLegs[0], chargeback: true }] }, { productsCount: 2 },
        { cardPaymentInfo: { ...tx.cardPaymentInfo, refundedAmount: 1 } },
        { cardPaymentInfo: { ...tx.cardPaymentInfo, amount: 1 } }]) {
        assert.equal(listedResidencyPayment({ ...tx, ...change }, Date.now()), undefined);
      }
      for (const change of [{ canceledAt: instant }, { disputed: true }, { chargeback: true }, { refundDate: instant }]) {
        assert.equal(listedResidencyPayment({ ...tx, products: [{ ...tx.products[0], ...change }] }, Date.now()), undefined);
      }
      const first = await run();
      assert.equal(first.activeRights, 1);
      assert.equal(first.activated, 1);
      assert.equal(writes, 1);
      transactionReads = ownedReads = productReads = 0;
      const cold = await run(new ResidencyPublicPaymentWorker(viva, sync, checkout as never));
      assert.equal(cold.activeRights, 1);
      assert.equal(cold.settledPayments, 1);
      assert.deepEqual([transactionReads, ownedReads, productReads, writes], [0, 0, 0, 1]);
      transactionReads = ownedReads = productReads = 0;
      const again = await run();
      assert.deepEqual(again, cold);
      assert.equal(again.activeRights, 1);
      assert.equal(again.confirmedPayments, 1);
      assert.equal(again.activated, 0);
      assert.deepEqual([transactionReads, ownedReads, productReads, writes], [0, 0, 0, 1]);
      // A late provider expiry can leave both the paid list and the local issuance unchanged.
      const shadow = Object.create(sync);
      const provider = Object.create(viva);
      const purchase = residencyDigest([customer.tenantId, RESIDENCY_PRODUCT_ID, clientId, transactionId, clientSubscriptionId]);
      const until = stored!.facts.activeTo!;
      const proof = residencyDigest('expired fixture');
      let details = 0;
      provider.readResidencyPaymentCandidate = async () => {
        details++;
        return { clientSubscriptionId, eligible: false, paidAt: Date.parse(instant), until: Date.parse(until), expiredDigest: proof };
      };
      shadow.expiredPaymentEvidence = async (input: unknown) => {
        assert.deepEqual(input, ids);
        return { purchase, proof, until };
      };
      shadow.reconcilePublicPayment = () => assert.fail('an expired purchase must never be issued');
      const scanner = () => new ResidencyPublicPaymentWorker(provider, shadow, checkout as never);
      process.env.SUBSCRIPTIONS_RESIDENCY_ADMISSION_CONTROL_FILE = '/nonexistent/stop-residency';
      try {
        const report = await run(scanner());
        assert.equal(report.settledPayments, 0, 'unavailable payment review list must force a fresh detail read');
        assert.equal(report.expiredCandidates, 1);
        assert.equal(details, 1);
      } finally { delete process.env.SUBSCRIPTIONS_RESIDENCY_ADMISSION_CONTROL_FILE; }
      // A new process and a subsequent scan must both veto the matching stored ACTIVE right.
      let checks = 0, changeDuringScan = false;
      const snapshot = mock.method(admission, 'residencyPaymentRechecks', async () =>
        changeDuringScan && ++checks > 1 ? [] : [purchase]);
      try {
        const restarted = scanner();
        for (const w of [restarted, restarted, scanner()]) {
          const result = await run(w);
          assert.deepEqual([result.confirmedPayments, result.settledPayments, result.activeRights,
            result.paidWithoutRights, result.expiredCandidates, result.unverified, result.activated],
          [1, 0, 0, 1, 1, 0, 0]);
          assert.equal(result.expiredSet, residencyDigest([purchase + '/' + proof + '/' + until]));
          assert.ok(!JSON.stringify(result).includes(purchase));
        }
        assert.equal(details, 4);
        changeDuringScan = true;
        const changed = await run(restarted);
        assert.equal(changed.state, 'INCOMPLETE_SCAN');
        assert.equal(changed.sliceFailed, true);
        assert.equal(writes, 1);
      } finally { snapshot.mock.restore(); }
      // A paid-review can open while the final operator file is being read.
      let reads = 0;
      const lateDispute = mock.method(admission, 'residencyPaymentRechecks', async () => {
        if (++reads === 2) disputed = true;
        return [];
      });
      try {
        const late = await run();
        assert.equal(late.state, 'INCOMPLETE_SCAN', 'late dispute must veto the final local shortcut');
        assert.equal(late.settledPayments, 0);
        assert.equal(late.activated, 0);
        assert.equal(writes, 1);
      } finally { lateDispute.mock.restore(); disputed = false; }
      const reference = { clientId, transactionId, listed: listedResidencyPayment(tx, Date.now())! };
      const settled = () => sync.settledPublicPayments([reference], Date.now() + 2000, new Set());
      assert.equal((await settled()).size, 1);
      assert.equal((await sync.settledPublicPayments([reference], Date.now() + 2000, new Set([purchase]))).size, 0);
      assert.equal((await sync.settledPublicPayments([reference], Date.now() + 2000, new Set([proof]))).size, 1);
      const issued = structuredClone(stored!);
      for (const corrupt of [
        { tenantId: 'other' }, { providerClientId: randomUUID() }, { clientRefHash: 'invalid' },
        { subscriptionInstanceId: 'invalid' }, { refreshId: 'invalid' },
        { binding: { ...issued.binding, policyVersion: 9999 } },
        ...[{ paymentStatus: 'REFUNDED' }, { providerStatus: 'HOLD' }, { eligible: false },
          { denialReason: 'FROZEN' }, { activeTo: instant }, { acquisitionInstantNs: '1' },
          { transactionId: randomUUID() }, { purchaseAmountMinor: 0 }].map(change => ({ facts: { ...issued.facts, ...change } }))
      ]) {
        stored = Object.assign(structuredClone(issued), corrupt);
        assert.equal((await settled()).size, 0);
      }
      stored = issued;
      projected = true;
      assert.equal((await settled()).size, 0);
      projected = false;
      disputed = true;
      assert.equal((await run()).settledPayments, 0);
      assert.deepEqual([transactionReads, ownedReads, productReads, writes], [2, 2, 1, 1]);
      disputed = false;
      source.subscription.frozen = true;
      await assert.rejects(sync.recheckPublicPayment(ids));
      delete source.subscription.frozen;
      tx.refunded = true;
      const reversed = await run();
      assert.equal(reversed.activeRights, 0);
      assert.equal(reversed.confirmedPayments, 0);
      assert.equal(writes, 1);
      return;
    }
    assert.deepEqual(await sync.reconcilePublicPayment(ids, true), { active: true, activated: true });
    assert.deepEqual(await sync.reconcilePublicPayment(ids, true), { active: true, activated: false });
    assert.equal(await sync.recheckPublicPayment(ids), null); // The card hint never certifies promo evidence.
    const promoRef = { transactionId, clientId, listed: listedResidencyPayment(tx, Date.now())! };
    assert.equal((await sync.settledPublicPayments([promoRef], Date.now() + 2000, new Set())).size, 1);
    journalRow = undefined;
    assert.equal((await sync.settledPublicPayments([promoRef], Date.now() + 2000, new Set())).size, 0);
    journalRow = saved;
    assert.equal(writes, 1);
    assert.equal((await sync.readPaidDisplay('Bearer fixture', clientSubscriptionId)).state, 'ACTIVE');
    source.subscription.frozen = true;
    await assert.rejects(sync.reconcilePublicPayment(ids, true));
    await assert.rejects(sync.readPaidDisplay('Bearer fixture', clientSubscriptionId));
    delete source.subscription.frozen;
    assert.equal((await sync.readActivationProof('Bearer fixture', 'fixture', ids)).state, 'ACTIVE');
    journalRow = undefined;
    await assert.rejects(sync.readActivationProof('Bearer fixture', 'fixture', ids));
    journalRow = saved;
    const term = await sync.readFprV5TournamentRight('Bearer fixture', { tenantId: actor.tenantId, clientId, clientSubscriptionId });
    assert.equal(term.activeFrom, Date.parse(instant));
    tx.refunded = true;
    assert.equal(await candidate(), null);
    await assert.rejects(sync.reconcilePublicPayment(ids, true));
    assert.equal(writes, 1);
  } finally {
    if (mode === undefined) delete process.env.SUBSCRIPTIONS_RESIDENCY_PUBLIC_SCAN_MODE;
    else process.env.SUBSCRIPTIONS_RESIDENCY_PUBLIC_SCAN_MODE = mode;
    if (gate === undefined) delete process.env.SUBSCRIPTIONS_RESIDENCY_ADMISSION_CONTROL_FILE;
    else process.env.SUBSCRIPTIONS_RESIDENCY_ADMISSION_CONTROL_FILE = gate;
  }
  console.log('Residency promo quote, issued card, activation, replay and refund PASS');
}

function checkSplitPayment() {
  const fixture = providerFixture();
  const debit = { source: 'DEPOSIT', amountKopecks: 50000 };
  const online = { source: 'CARD_ONLINE', amountKopecks: 29000 };
  const tx = { ...fixture.transaction, createDate: fixture.transaction.paymentDate, transactionFormat: 'SUBSCRIPTION',
    paymentMethod: 'SMS', deposit: 50000, toPay: 29000, paymentLegs: [debit, online],
    possibleDoublePayment: false, promoUsageOverLimit: false, transactionRefunds: [],
    products: [{ ...fixture.transaction.products[0], type: 'SUBSCRIPTION' }], cardPaymentInfo: { status: 'CONFIRMED' } };
  const verify = (transaction: any) => validateResidencyPublicPayment(transaction, Date.parse(NOW));
  const facts = (transaction: any) => normalize({ ...fixture, transaction });
  for (const paymentLegs of [[debit, online], [online, debit]]) {
    assert.ok(verify({ ...tx, paymentLegs }));
    assert.equal(facts({ ...tx, paymentLegs }).purchaseAmountMinor, 79000);
    assert.ok(facts({ ...tx, paymentLegs }).eligible);
  }
  for (const patch of [
    { deposit: 0 }, { deposit: 49999 }, { toPay: 79000 }, { deposit: 0, toPay: 79000 },
    { deposit: 49999.5, toPay: 29000.5 }, { paymentMethod: 'WIDGET' }, { paymentMethod: 'NO_PAYMENT' },
    { paymentLegs: [online] }, { paymentLegs: [debit, debit] }, { paymentLegs: [online, debit, online] },
    { paymentLegs: [{ ...debit, amountKopecks: 49000 }, { ...online, amountKopecks: 30000 }] },
    { paymentLegs: [debit, { ...online, status: 'WAITING' }] },
    { paymentLegs: [{ ...debit, currency: 'USD' }, online] }, { cardPaymentInfo: { status: 'PENDING' } },
    { cardPaymentInfo: { status: 'CONFIRMED', amountKopecks: 79000 } },
    { cardPaymentInfo: { status: 'CONFIRMED', declineMessage: 'declined' } },
    { cardPaymentInfo: { status: 'CONFIRMED', refunded: true } }, { processingStatus: 'PENDING' },
    { possibleDoublePayment: true }, { appliedPromotions: [{}] }, { promoUsageOverLimit: true },
    { productsCount: 2 }, { transactionRefunds: undefined }, { currency: 'USD' }
  ]) {
    assert.throws(() => verify({ ...tx, ...patch }));
    assert.throws(() => facts({ ...tx, ...patch }));
  }
  for (const patch of [{ refundSum: 1 }, { transactionRefunds: [{ status: 'PENDING' }] }, { cancelled: true }]) {
    assert.equal(verify({ ...tx, ...patch }), null);
    assert.equal(facts({ ...tx, ...patch }).eligible, false);
  }
  assert.throws(() => validateResidencyPublicPayment(tx, Date.parse(NOW), 29000));
}

async function main() {
  checkSplitPayment();
  await testExpiredEvidence();
  let cases = 0;
  assert.equal(normalize().eligible, true); assert.equal(normalize().purchaseAmountMinor, 79000); cases += 1;
  const discounted = providerFixture(); discounted.transaction.products[0].discount = 10000;
  discounted.transaction.discount = 10000; discounted.transaction.toPay = 69000;
  // Provider subscription.cost gross/net semantics are not used to invent a payment amount.
  assert.equal(normalize(discounted).purchaseAmountMinor, 69000); cases += 1;
  for (const mutate of [
    (f: any) => f.subscription.product.id = 'product:foreign',
    (f: any) => f.subscription.clientId = 'client:foreign',
    (f: any) => f.subscription.subscriptionId = 'subscription:foreign',
    (f: any) => f.subscription.transactionId = 'transaction:foreign',
    (f: any) => f.transaction.client.id = 'client:foreign',
    (f: any) => f.transaction.clientId = 'client:conflict',
    (f: any) => f.transaction.uuid = 'transaction:conflict',
    (f: any) => f.transaction.products[0].id = 'product:foreign',
    (f: any) => f.transaction.products.push({ ...f.transaction.products[0] }),
    (f: any) => f.transaction.products[0].count = 2,
    (f: any) => f.transaction.products[0].cost = -1,
    (f: any) => f.transaction.products[0].discount = 0.5,
    (f: any) => f.transaction.products[0].cost = Number.MAX_SAFE_INTEGER + 1,
    (f: any) => f.transaction.sum = 1,
    (f: any) => f.transaction.discount = 1,
    (f: any) => f.transaction.toPay = 0,
    (f: any) => delete f.transaction.paymentDate,
    (f: any) => { f.transaction.status = 'UNPAID'; f.transaction.paymentDate = null; },
    (f: any) => f.transaction.paymentDate = '2026-11-11T12:00:00Z',
    (f: any) => f.transaction.paymentDate = '2026-11-10T12:00:00',
    (f: any) => f.transaction.status = 'UNSUPPORTED',
    (f: any) => f.subscription.status = 'UNSUPPORTED',
    (f: any) => f.transaction.products[0].refundStatus = 'UNKNOWN',
    (f: any) => f.subscription.holdUntil = 'invalid',
    (f: any) => f.subscription.purchaseDate = '2026-02-30T12:00:00.000999'
  ]) {
    const fixture = providerFixture(); mutate(fixture); assert.throws(() => normalize(fixture)); cases += 1;
  }
  for (const mutate of [
    (f: any) => f.subscription.status = 'HOLD',
    (f: any) => f.subscription.status = 'EXPIRED',
    (f: any) => f.subscription.status = 'REFUNDED',
    (f: any) => f.subscription.status = 'NO_VISITS',
    (f: any) => f.transaction.status = 'WAITING',
    (f: any) => f.transaction.status = 'PARTIALLY_PAID',
    (f: any) => f.transaction.status = 'PARTIALLY_REFUNDED',
    (f: any) => f.transaction.status = 'REFUND',
    (f: any) => f.transaction.products[0].refundStatus = 'PARTIAL',
    (f: any) => f.transaction.products[0].refundStatus = 'FULL',
    (f: any) => f.transaction.products[0].refunded = true,
    (f: any) => f.transaction.refundSum = 1,
    (f: any) => f.subscription.refundedAt = NOW,
    (f: any) => f.transaction.transactionRefunds = [{ status: 'CREATED' }],
    (f: any) => f.transaction.transactionRefunds = [{ status: 'COMPLETED' }],
    (f: any) => f.transaction.transactionRefunds = [{ status: 'CANCELLED' }],
    (f: any) => f.subscription.frozenUntil = '2026-11-11T12:00:00Z',
    (f: any) => f.subscription.holdUntil = '2026-11-11T12:00:00Z',
  ]) {
    const fixture = providerFixture(); mutate(fixture); assert.equal(normalize(fixture).eligible, false); cases += 1;
  }
  for (const bad of ['2026-02-30T12:00:00Z', '2026-11-10T24:00:00Z', '2026-11-10T12:00:00.000001Z']) {
    assert.throws(() => providerInstant(bad)); cases += 1;
  }
  assert.equal(providerInstant('2026-11-10T15:00:00.123000000+03:00'), '2026-11-10T12:00:00.123Z'); cases += 1;

  const env = ['SUBSCRIPTIONS_RESIDENCY_SYNC_STUDIO_ID', 'SUBSCRIPTIONS_RUNTIME_CONTEXT_MAX_STALENESS_SECONDS',
    'SUBSCRIPTIONS_RUNTIME_CONTEXT_ENABLED', 'SUBSCRIPTIONS_RESIDENCY_BOOKING_CONTEXT_ENABLED', 'SUBSCRIPTIONS_RESIDENCY_SYNC_ENABLED',
    'SUBSCRIPTIONS_RUNTIME_CONTEXT_INTEGRATION_TOKEN', 'SUBSCRIPTIONS_RUNTIME_HASH_PEPPER', 'SUBSCRIPTIONS_RUNTIME_TENANT_ID'];
  const saved = env.map(k => process.env[k]);
  process.env.SUBSCRIPTIONS_RESIDENCY_SYNC_STUDIO_ID = 'studio:test';
  process.env.SUBSCRIPTIONS_RUNTIME_CONTEXT_MAX_STALENESS_SECONDS = '60';
  try {
    process.env.SUBSCRIPTIONS_RUNTIME_CONTEXT_ENABLED = 'true';
    process.env.SUBSCRIPTIONS_RESIDENCY_BOOKING_CONTEXT_ENABLED = 'true';
    process.env.SUBSCRIPTIONS_RESIDENCY_SYNC_ENABLED = 'true';
    process.env.SUBSCRIPTIONS_RUNTIME_CONTEXT_INTEGRATION_TOKEN = 'synthetic-integration-token-'.repeat(2);
    process.env.SUBSCRIPTIONS_RUNTIME_HASH_PEPPER = 'synthetic-client-hash-pepper-'.repeat(2);
    process.env.SUBSCRIPTIONS_RUNTIME_TENANT_ID = actor.tenantId;
    await testStorefrontPromo();
    await testStorefrontPromo(true);
    await testImmediateFprDiscount();
    await testPaidDisplay();
    await testFirstPaidActivation();
    await testObservationPreview();
    cases += await testExactPublicPaymentGuard();
    let verified = 0;
    const trusted: any = { verifyTrustedBearer: async () => { verified++; return { actor: { tenantKey: actor.tenantId, clientId: actor.providerClientId } }; } };
    const authentication = new SubscriptionRuntimeContextService(trusted, {} as any);
    const token = process.env.SUBSCRIPTIONS_RUNTIME_CONTEXT_INTEGRATION_TOKEN;
    const canonical = await authentication.authorizeResidencyRefresh('Bearer synthetic', token);
    assert.equal(canonical.providerClientId, actor.providerClientId); assert.match(canonical.clientRefHash, /^[a-f0-9]{64}$/); cases++;
    await assert.rejects(authentication.authorizeResidencyRefresh('Bearer synthetic', 'wrong')); assert.equal(verified, 1); cases++;
    for (const flag of ['SUBSCRIPTIONS_RUNTIME_CONTEXT_ENABLED', 'SUBSCRIPTIONS_RESIDENCY_BOOKING_CONTEXT_ENABLED', 'SUBSCRIPTIONS_RESIDENCY_SYNC_ENABLED']) {
      process.env[flag] = 'false'; await assert.rejects(authentication.authorizeResidencyRefresh('Bearer synthetic', token)); process.env[flag] = 'true'; cases++;
    }
    trusted.verifyTrustedBearer = async () => ({ actor: { tenantKey: 'tenant:foreign', clientId: actor.providerClientId } });
    await assert.rejects(authentication.authorizeResidencyRefresh('Bearer synthetic', token)); cases++;
    trusted.verifyTrustedBearer = async () => { throw Error('revoked bearer'); };
    await assert.rejects(authentication.authorizeResidencyRefresh('Bearer revoked', token)); cases++;
    for (const row of ['subscription', 'transaction'] as const) {
      const refunded = providerFixture(); refunded[row].refunded = true;
      assert.equal(normalize(refunded).eligible, false); cases++;
      refunded[row].refunded = 'false'; assert.throws(() => normalize(refunded)); cases++;
    }
    for (const phase of ['catalog', 'observation-index']) {
      const repo: any = new ResidencyObservationRepository(); let timeout = 0;
      repo.db = { collection: () => ({ listIndexes: (options: any) => {
        timeout = options.timeoutMS; return { toArray: () => new Promise(() => {}) };
      } }) };
      const started = Date.now();
      await assert.rejects(phase === 'catalog' ? repo.binding(actor.tenantId, started + 25) : repo.connect(true, started + 25));
      assert.ok(timeout > 0 && timeout <= 25); assert.ok(Date.now() - started < 500); cases++;
    }
    let lateWrites = 0;
    await assert.rejects(withinResidencyDeadline(() => new Promise(resolve => setTimeout(resolve, 40)), Date.now() + 10)
      .then(() => { lateWrites++; }));
    await new Promise(resolve => setTimeout(resolve, 50)); assert.equal(lateWrites, 0); cases++;
    let authCalls = 0, fetches = 0, writes = 0;
    const identity: any = { authorizeResidencyRefresh: async () => { authCalls++; return actor; } };
    const repository: any = { binding: async () => bindingFixture(), persist: async (_: any, observation: any) => { writes++; return observation; } };
    const viva: any = { readResidencySubscriptionEvidence: async (input: any) => { fetches++; assert.equal(input.clientId, actor.providerClientId); return providerFixture(); } };
    class Service extends ResidencyProviderSyncService { protected now() { return new Date(NOW); } }
    const service = new Service(identity, repository, viva);
    const result = await service.refresh('Bearer test', 'test-token', { clientSubscriptionId: 'subscription:residency-test' });
    assert.equal(result.contextKind, 'RESIDENCY_BOOKING_CONTEXT'); assert.equal(result.context.instance.homeStationId, null);
    assert.equal(result.observedAt, '2026-11-10T12:59:59.000Z'); assert.equal(result.validUntil, '2026-11-10T13:00:29.000Z');
    assert.equal(writes, 1); assert.equal(fetches, 1); assert.equal(authCalls, 1); cases += 1;
    // Real refresh path: selected publication, owned financial evidence and output proof.
    const tournamentSnapshot=bindingFixture(true);let tournamentWrites=0;
    const tournamentRepository:any={binding:async()=>tournamentSnapshot,persist:async(_:any,o:any)=>{tournamentWrites++;return o;}};
    const tournamentViva:any={readResidencySubscriptionEvidence:async(input:any)=>{assert.equal(input.clientId,actor.providerClientId);return providerFixture();}};
    const tournamentService=new Service(identity,tournamentRepository,tournamentViva);
    const tournamentResult=await tournamentService.refresh('Bearer test','test-token',{clientSubscriptionId:'subscription:residency-test'});
    assert.deepEqual(tournamentResult.runtimeCompatibility,RESIDENCY_TOURNAMENT_COMPATIBILITY);
    assert.equal(tournamentResult.context.policy.benefitRules.find(r=>r.category==='TOURNAMENT')!.percentage,50);
    assert.equal(tournamentResult.context.evidence.publicationId,tournamentSnapshot.publications[0].publicationId);
    assert.equal(tournamentWrites,1);cases++;
    tournamentSnapshot.publications[0].runtimeCompatibility=RESIDENCY_BOOKING_COMPATIBILITY;
    await assert.rejects(tournamentService.refresh('Bearer test','test-token',{clientSubscriptionId:'subscription:residency-test'}));
    assert.equal(tournamentWrites,1);cases++;
    tournamentSnapshot.publications[0].runtimeCompatibility=RESIDENCY_TOURNAMENT_COMPATIBILITY;
    tournamentViva.readResidencySubscriptionEvidence=async()=>{const f=providerFixture();f.subscription.clientId='client:foreign';return f;};
    await assert.rejects(tournamentService.refresh('Bearer test','test-token',{clientSubscriptionId:'subscription:residency-test'}));
    assert.equal(tournamentWrites,1);cases++;
    // A later V2 publication cannot silently upgrade a purchase in the V1 sale period.
    const history=bindingFixture();const old=history.publications[0],later=structuredClone(tournamentSnapshot.publications[0]);
    later.policyVersion=old.policyVersion+1;later.runtimeProjection.policyVersion=later.policyVersion;
    later.publicationId='publication:residency-later';later.effectiveAt=NOW;later.publishedAt=NOW;
    later.policyDigest=computeSubscriptionRuntimeProjectionDigest(later.runtimeProjection);
    old.state='SUPERSEDED';old.supersededAt=later.publishedAt;old.supersededBy=later.publicationId;
    history.publications.push(later);tournamentRepository.binding=async()=>history;
    tournamentViva.readResidencySubscriptionEvidence=async()=>providerFixture();
    const pinned=await tournamentService.refresh('Bearer test','test-token',{clientSubscriptionId:'subscription:residency-test'});
    assert.deepEqual(pinned.runtimeCompatibility,RESIDENCY_BOOKING_COMPATIBILITY);
    assert.equal(pinned.context.evidence.publicationId,old.publicationId);assert.equal(tournamentWrites,2);cases++;
    identity.authorizeResidencyRefresh = async () => { throw new Error('auth denied'); };
    await assert.rejects(service.refresh('bad', 'bad', { clientSubscriptionId: 'subscription:residency-test' }));
    assert.equal(fetches, 1); assert.equal(writes, 1); cases += 1;
    identity.authorizeResidencyRefresh = async () => actor;
    viva.readResidencySubscriptionEvidence = async () => { throw new Error('provider unavailable'); };
    await assert.rejects(service.refresh('Bearer test', 'test', { clientSubscriptionId: 'subscription:residency-test' })); assert.equal(writes, 1); cases += 1;
    viva.readResidencySubscriptionEvidence = async () => ({ ...providerFixture(), instanceObservedAt: '2026-11-10T12:00:00Z' });
    await assert.rejects(service.refresh('Bearer test', 'test', { clientSubscriptionId: 'subscription:residency-test' })); assert.equal(writes, 1); cases += 1;
    viva.readResidencySubscriptionEvidence = async () => providerFixture();
    repository.persist = async (_: any, o: any) => { if (writes++ === 1) throw new ServiceUnavailableException({ code: 'RESIDENCY_SYNC_BINDING_CHANGED' }); return o; };
    await service.refresh('Bearer test', 'test', { clientSubscriptionId: 'subscription:residency-test' });
    assert.equal(writes, 3); cases += 1;
    repository.persist = async (_: any, o: any) => ({ ...o, facts: { ...o.facts, eligible: false } });
    await assert.rejects(service.refresh('Bearer test', 'test', { clientSubscriptionId: 'subscription:residency-test' })); cases += 1;
  } finally { env.forEach((k, i) => saved[i] === undefined ? delete process.env[k] : process.env[k] = saved[i]); }
  checkMigration();
  await checkPriorityScan();
  await checkScanRecovery();
  console.log('residency scan recovery PASS');
  console.log(`residency provider normalization + JIT service: ${cases} cases and priority scan PASS`);
}
if (require.main === module) main().catch(e => { console.error(e); process.exitCode = 1; });
