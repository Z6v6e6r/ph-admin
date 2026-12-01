import 'reflect-metadata';
import * as assert from 'node:assert/strict';
import { mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { normalizeResidencyProviderFacts, providerInstant, residencyInstanceId, StoredResidencyObservation, withinResidencyDeadline } from '../src/subscriptions/residency-provider-observation';
import { RESIDENCY_PRODUCT_ID, buildResidencyPolicyCandidate, RESIDENCY_BOOKING_COMPATIBILITY, RESIDENCY_TOURNAMENT_COMPATIBILITY } from '../src/subscriptions/residency-booking-policy';
import { compileSubscriptionRuntimeProjection } from '../src/subscriptions/subscription-runtime-projection';
import { SubscriptionsService } from '../src/subscriptions/subscriptions.service';
import { computeSubscriptionRuntimeProjectionDigest } from '../src/subscriptions/subscription-runtime-contracts';
import { buildSubscriptionProjectionFence } from '../src/subscriptions/subscription-projection-fence';
import { ResidencyProviderSyncService } from '../src/subscriptions/residency-provider-sync.service';
import { ResidencyObservationRepository } from '../src/subscriptions/residency-observation.repository';
import { HttpException, ServiceUnavailableException } from '@nestjs/common';
import { SubscriptionRuntimeContextService } from '../src/subscriptions/subscription-runtime-context.service';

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
export function bindingFixture(tournaments=false) {
  const dto = buildResidencyPolicyCandidate({ effectiveAt: '2026-11-09T00:00:00.000Z',
    gameEventTypeIds: ['viva:direction:4588:type:1613'], groupTrainingEventTypeIds: ['viva:direction:2468:type:605'],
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

async function testPublicBuyerExactPayment() {
  const flag = 'SUBSCRIPTIONS_RESIDENCY_PUBLIC_EXACT_PAYMENT';
  const previous = process.env[flag];
  const clientSubscriptionId = 'subscription:residency-test';
  const exactEvidence = () => {
    const evidence = providerFixture();
    evidence.transaction.createDate = '2026-11-10T11:59:00.000Z';
    evidence.transaction.paymentMethod = 'CARD';
    evidence.transaction.products[0].type = 'SUBSCRIPTION';
    return evidence;
  };
  let evidence = exactEvidence();
  let stored: StoredResidencyObservation | undefined;
  let writes = 0;
  const identity = { authorizeResidencyRefresh: async () => actor };
  const repository = {
    binding: async () => bindingFixture(),
    persist: async (_: unknown, observation: StoredResidencyObservation) => {
      if (stored?.refreshId === observation.refreshId) return stored;
      writes++;
      stored = observation;
      return stored;
    }
  };
  const viva = { readResidencySubscriptionEvidence: async () => structuredClone(evidence) };
  class Service extends ResidencyProviderSyncService { protected now() { return new Date(NOW); } }
  const service = new Service(identity as any, repository as any, viva as any);
  const refresh = () => service.refresh('Bearer synthetic', 'synthetic', { clientSubscriptionId });
  const code = (expected: string) => (error: unknown) =>
    error instanceof HttpException && (error.getResponse() as { code?: string }).code === 'RESIDENCY_SYNC_' + expected;
  const wrongAmount = () => {
    evidence.transaction.toPay = 78_999;
    evidence.transaction.discount = evidence.transaction.products[0].discount = 1;
  };
  try {
    process.env[flag] = 'true';
    wrongAmount();
    await assert.rejects(refresh, code('PAYMENT_AMOUNTS'));
    assert.equal(writes, 0);

    evidence = exactEvidence();
    const first = await refresh();
    assert.equal(first.context.instance.state, 'ACTIVE');
    assert.equal(stored!.facts.purchaseAmountMinor, 79_000);
    const paid = structuredClone(stored);
    assert.deepEqual(await refresh(), first);
    assert.deepEqual(stored, paid);
    assert.equal(writes, 1);

    evidence = exactEvidence();
    evidence.transaction.status = 'UNPAID';
    evidence.transaction.paymentDate = null;
    await assert.rejects(refresh, code('PROVIDER_TIMESTAMP'));
    evidence = exactEvidence();
    evidence.transaction.client.id = 'client:foreign';
    await assert.rejects(refresh, code('PROVIDER_IDENTITY'));
    evidence = exactEvidence();
    evidence.transaction.refundSum = 79_000;
    await assert.rejects(refresh, code('REFUND_OR_PENDING_REFUND'));
    evidence = exactEvidence();
    evidence.subscription.product.id = 'product:other';
    await assert.rejects(refresh, code('PROVIDER_IDENTITY'));
    evidence = exactEvidence();
    evidence.transaction.currency = 'USD';
    await assert.rejects(refresh, code('PAYMENT_AMOUNTS'));
    assert.equal(writes, 1);
    assert.deepEqual(stored, paid);

    delete process.env[flag];
    evidence = exactEvidence();
    wrongAmount();
    assert.equal((await refresh()).context.instance.state, 'ACTIVE');
    assert.equal(writes, 2);
  } finally {
    if (previous === undefined) delete process.env[flag];
    else process.env[flag] = previous;
  }
  console.log('Public buyer exact payment: amount, binding replay, unpaid, ownership, refund, product, currency and default-off PASS');
}

async function main() {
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
    await testFirstPaidActivation();
    await testObservationPreview();
    await testPublicBuyerExactPayment();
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
  console.log(`residency provider normalization + JIT service: ${cases} cases PASS`);
}
if (require.main === module) main().catch(e => { console.error(e); process.exitCode = 1; });
