import 'reflect-metadata';
import * as assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { chmod, chown, mkdtemp, readFile, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { compileFunction } from 'node:vm';
import { Db, MongoClient, MongoServerError } from 'mongodb';
import { VivaAdminService } from '../src/integrations/viva/viva-admin.service';
import { residencyAdmissionOpen, residencyGroupFirstFingerprint, residencyPaidRecoveryFingerprint } from '../src/subscriptions/residency-admission-control';
import { RESIDENCY_PRODUCT_ID } from '../src/subscriptions/residency-booking-policy';
import { ResidencyObservationRepository } from '../src/subscriptions/residency-observation.repository';
import { RESIDENCY_OBSERVATION_COLLECTION, RESIDENCY_OBSERVATION_INDEXES } from '../src/subscriptions/residency-provider-observation';
import { ResidencyProviderSyncService } from '../src/subscriptions/residency-provider-sync.service';
import { ResidencyPublicPaymentWorker } from '../src/subscriptions/residency-public-payment.worker';
import { SubscriptionRuntimeContextService } from '../src/subscriptions/subscription-runtime-context.service';
import { computeSubscriptionRuntimeProjectionDigest } from '../src/subscriptions/subscription-runtime-contracts';
import { buildSubscriptionProjectionFence } from '../src/subscriptions/subscription-projection-fence';
import { SubscriptionTrustedShadowController } from '../src/subscriptions/subscriptions.controller';
import { SUBSCRIPTION_RUNTIME_REQUIRED_INDEXES } from '../src/subscriptions/subscriptions.repository';
import { actor, bindingFixture, providerFixture } from './residency-provider-sync.test';

const syntheticKey = 'synthetic-only-'.repeat(4);
const buyerBearer = 'Bearer synthetic-buyer';
const fixtureStudio = 'studio:synthetic';
const groupDirection = 3685;
const hash = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
const httpError = (code: string) => (error: unknown) =>
  (error as { getResponse?: () => { code?: string } }).getResponse?.().code === code;

class FixtureRepository extends ResidencyObservationRepository {
  beforeMappingWrite?: () => Promise<void>;

  protected database(): Db {
    const database = super.database();
    const beforeWrite = this.beforeMappingWrite;
    if (!beforeWrite) return database;
    return new Proxy(database, { get(target, key) {
      if (key !== 'collection') return Reflect.get(target, key);
      return (name: string) => {
        const collection = database.collection(name);
        if (name !== 'subscription_provider_mappings') return collection;
        const replaceOne = collection.replaceOne.bind(collection);
        collection.replaceOne = async (...args) => { await beforeWrite(); return replaceOne(...args); };
        return collection;
      };
    } });
  }
}

function fixturePayment() {
  const { subscription, transaction } = providerFixture();
  const providerClientId = randomUUID();
  const providerTransactionId = randomUUID();
  const clientSubscriptionId = randomUUID();
  const paymentDate = new Date(Date.now() - 12 * 60_000).toISOString();
  Object.assign(transaction, { id: providerTransactionId, client: { id: providerClientId }, paymentDate,
    createDate: paymentDate, paymentMethod: 'SMS', currency: 'RUB' });
  Object.assign(transaction.products[0], { type: 'SUBSCRIPTION', currency: 'RUB' });
  Object.assign(subscription, { subscriptionId: clientSubscriptionId, transactionId: providerTransactionId,
    clientId: providerClientId, purchaseDate: paymentDate, activationDate: paymentDate,
    expirationDate: new Date(Date.parse(paymentDate) + 30 * 86400000).toISOString() });
  return { ids: { providerClientId, providerTransactionId, clientSubscriptionId }, subscription, transaction };
}

// Only the two retained function bodies execute. Their priced target and provider transport
// are synthetic, and the admitted identity enters through the normal CUP controller.
async function loadLkPriceConsumer() {
  const filename = process.env.RESIDENCY_TEST_LK_GRAPH;
  if (!filename) return null;
  const bytes = await readFile(filename);
  const graphSha256 = hash(bytes);
  assert.match(process.env.RESIDENCY_TEST_LK_GRAPH_SHA256 || '', /^[a-f0-9]{64}$/);
  assert.equal(graphSha256, process.env.RESIDENCY_TEST_LK_GRAPH_SHA256);
  const graph = JSON.parse(bytes.toString('utf8'));
  const nodes = Array.isArray(graph) ? graph : graph.flows;
  const name = 'lk_subscription_price_preview_20260908';
  const route = nodes.find((node: { type: string; url: string; method: string }) =>
    node.type === 'http in' && node.url === '/lk/subscriptions/game-price-preview' && node.method === 'post');
  assert.deepEqual(route?.wires, [[name + '_entry']]);
  const router = nodes.find((node: { id: string }) => node.id === name + '_router');
  const final = nodes.find((node: { id: string }) => node.id === name + '_final');
  assert.deepEqual(router?.wires[4], [final.id]);
  const runRouter = compileFunction(router.func, ['msg', 'global', 'env']);
  const runFinal = compileFunction(final.func, ['msg']);
  const settings: Record<string, unknown> = {
    subscriptions_residency_preview_enabled: true,
    subscriptions_runtime_environment: 'PROD',
    subscriptions_runtime_api_base_url: 'https://padlhub.su/api',
    subscriptions_runtime_context_integration_token: syntheticKey
  };
  const run = (message: unknown) => runRouter(message, { get: (key: string) => settings[key] }, { get: () => undefined });
  return {
    graphSha256, routerSha256: hash(Buffer.from(router.func)), finalSha256: hash(Buffer.from(final.func)),
    async quote(controller: SubscriptionTrustedShadowController, fixture: ReturnType<typeof fixturePayment>,
      group: boolean, authorization = buyerBearer) {
      const { providerClientId, clientSubscriptionId } = fixture.ids;
      const startsAt = new Date(Date.now() + 60 * 60_000).toISOString();
      const roomId = 'room:synthetic';
      const target = { stationId: fixtureStudio, roomId, startsAt, durationMinutes: 60 };
      const message = { _subscriptionPricePreview: {
        step: 'next', startedAt: Date.now(), auth: authorization, tenantKey: actor.tenantId, actorClientId: providerClientId, target,
        exerciseId: group ? randomUUID() : null, eventCategory: group ? 'GROUP_TRAINING' : null,
        exercise: group ? { id: 'group:synthetic', studioId: fixtureStudio, roomId, timeFrom: startsAt,
          timeTo: new Date(Date.parse(startsAt) + 60 * 60_000).toISOString(), directionId: groupDirection, typeId: 605 } : null,
        requestedIds: [clientSubscriptionId], pending: [clientSubscriptionId], quotes: [],
        basePriceMinor: 123_457, priceProductId: 'tariff:synthetic',
        subscriptions: { [clientSubscriptionId]: fixture.subscription },
        metadata: { [clientSubscriptionId]: { productId: RESIDENCY_PRODUCT_ID } },
        catalog: { [RESIDENCY_PRODUCT_ID]: 'Synthetic Residency' }
      } };
      const [request] = run(message);
      assert.equal(request.method, 'POST');
      assert.equal(new URL(request.url).pathname, '/api/internal/subscriptions/residency-booking-refresh');
      assert.deepEqual(request.payload, { clientSubscriptionId });
      const context = await controller.residencyBookingRefresh(request.headers.Authorization,
        request.headers['X-Subscriptions-Integration-Token'], request.payload);
      const outputs = run(Object.assign(request, { statusCode: 200, responseUrl: request.url, payload: context }));
      assert.ok(outputs[4], 'ordinary quote router completed');
      const response = runFinal(outputs[4]);
      assert.equal(response.statusCode, 200, response.payload.error?.code);
      assert.equal(response.payload.quotes.length, 1);
      const [quote] = response.payload.quotes;
      assert.equal(quote.status, 'AVAILABLE', quote.reasonCode);
      assert.equal(quote.subscriptionId, clientSubscriptionId);
      assert.equal(quote.freeMinutes, 0);
      if (group) assert.equal(quote.discountPercent, 50);
      else assert.equal(quote.appliedSubscriptionProductId, RESIDENCY_PRODUCT_ID);
      return { context, amount: quote.amountMinor };
    }
  };
}

async function main() {
  const uri = process.env.RESIDENCY_TEST_MONGO_URI || '';
  assert.match(uri, /^mongodb:\/\/127\.0\.0\.1:\d+\/\?replicaSet=[\w-]+(?:&directConnection=true)?$/);
  const consumer = await loadLkPriceConsumer();
  const temp = await mkdtemp(join(tmpdir(), 'cup-residency-stop-'));
  const control = join(temp, 'admission');
  const dbName = 'residency_stop_' + randomUUID().replace(/-/g, '');
  const client = new MongoClient(uri, { serverSelectionTimeoutMS: 5000 });
  const db = client.db(dbName);
  const repo = new FixtureRepository();
  const savedFetch = globalThis.fetch;
  const paid = fixturePayment(), pending = fixturePayment();
  const fixtures = [paid];
  const buyerByBearer = new Map([
    [buyerBearer, paid.ids.providerClientId], ['Bearer synthetic-pending', pending.ids.providerClientId]
  ]);
  const fingerprint = (fixture: typeof paid) => residencyPaidRecoveryFingerprint({ ...fixture.ids, tenantId: actor.tenantId });
  const recoveryManifest = (purchases: string[], issueOffset = -1000, expiryOffset = 60_000) => {
    const now = Date.now();
    return JSON.stringify({ version: 1, mode: 'reconcile-paid', purchases,
      issuedAt: new Date(now + issueOffset).toISOString(), expiresAt: new Date(now + expiryOffset).toISOString() });
  };
  const publishControl = async (value: string) => {
    const staged = join(temp, 'staged');
    await writeFile(staged, value, { mode: 0o600, flag: 'wx' });
    await rename(staged, control);
  };
  try {
    delete process.env.SUBSCRIPTIONS_RESIDENCY_ADMISSION_CONTROL_FILE;
    assert.equal(await residencyAdmissionOpen(), true);
    Object.assign(process.env, {
      SUBSCRIPTIONS_MONGODB_URI: uri, SUBSCRIPTIONS_MONGODB_DB: dbName,
      SUBSCRIPTIONS_RESIDENCY_SYNC_ENABLED: 'true', SUBSCRIPTIONS_RESIDENCY_BOOKING_CONTEXT_ENABLED: 'true',
      SUBSCRIPTIONS_RESIDENCY_WORKER_ENABLED: 'true', SUBSCRIPTIONS_RESIDENCY_ACTIVATION_READBACK_ENABLED: 'true',
      SUBSCRIPTIONS_RESIDENCY_WORKER_TOKEN: syntheticKey, SUBSCRIPTIONS_RUNTIME_CONTEXT_INTEGRATION_TOKEN: syntheticKey,
      SUBSCRIPTIONS_RUNTIME_CONTEXT_ENABLED: 'true', SUBSCRIPTIONS_RESIDENCY_SYNC_STUDIO_ID: fixtureStudio,
      SUBSCRIPTIONS_RUNTIME_TENANT_ID: actor.tenantId, SUBSCRIPTIONS_RUNTIME_HASH_PEPPER: syntheticKey,
      SUBSCRIPTIONS_RUNTIME_CONTEXT_MAX_STALENESS_SECONDS: '60', SUBSCRIPTIONS_RESIDENCY_PUBLIC_SCAN_MODE: 'activate',
      SUBSCRIPTIONS_RESIDENCY_PUBLIC_EXACT_PAYMENT: 'true', SUBSCRIPTIONS_RESIDENCY_ADMISSION_CONTROL_FILE: control,
      SUBSCRIPTIONS_INSTANCE_PROJECTOR_CONTRACTS_ENABLED: 'false',
      SUBSCRIPTIONS_INSTANCE_PROJECTOR_READINESS_ENABLED: 'false'
    });
    assert.equal(await residencyAdmissionOpen(), false, 'missing file closes admission');
    await symlink('/dev/null', control);
    assert.equal(await residencyAdmissionOpen(), false, 'symlink closes admission');
    await publishControl('OPEN');
    assert.equal(await residencyAdmissionOpen(), false, 'invalid contents close admission');
    await publishControl('open\n');
    assert.equal(await residencyAdmissionOpen(), true);

    await client.connect();
    for (const [collection, indexes] of [
      ['subscription_provider_mappings', SUBSCRIPTION_RUNTIME_REQUIRED_INDEXES.mappings],
      ['subscription_policy_publications', SUBSCRIPTION_RUNTIME_REQUIRED_INDEXES.publications],
      ['subscription_projection_fences', SUBSCRIPTION_RUNTIME_REQUIRED_INDEXES.projectionFences],
      [RESIDENCY_OBSERVATION_COLLECTION, RESIDENCY_OBSERVATION_INDEXES]
    ] as const) for (const { key, ...options } of indexes) await db.collection(collection).createIndex(key, options);
    const { mapping, publications } = bindingFixture();
    const publication = publications[0];
    const effectiveAt = new Date(Date.now() - 2 * 86400000).toISOString();
    Object.assign(publication, { effectiveAt, publishedAt: effectiveAt });
    publication.runtimeProjection.effectiveAt = effectiveAt;
    publication.runtimeProjection.benefitRules.find((rule: { category: string }) =>
      rule.category === 'GROUP_TRAINING').externalEventTypeIds = ['viva:direction:' + groupDirection + ':type:605'];
    publication.policyDigest = computeSubscriptionRuntimeProjectionDigest(publication.runtimeProjection);
    Object.assign(mapping, { verifiedAt: effectiveAt, createdAt: effectiveAt, updatedAt: effectiveAt });
    await db.collection('subscription_provider_mappings').insertOne(mapping);
    await db.collection('subscription_policy_publications').insertOne(publication);
    await db.collection('subscription_projection_fences').insertOne(
      buildSubscriptionProjectionFence({ mapping, publication, previous: null }));

    const viva = new VivaAdminService();
    Object.assign(viva, { requireAccessToken: async () => syntheticKey,
      getResolvedSettings: async () => ({ config: { baseUrl: 'https://api.vivacrm.ru' } }) });
    const page = (rows: unknown[]) => ({ content: rows, number: 0, numberOfElements: rows.length,
      totalElements: rows.length, totalPages: rows.length ? 1 : 0, last: true });
    globalThis.fetch = (async (url: string, init: RequestInit) => {
      const request = new URL(url);
      assert.equal(request.origin, 'https://api.vivacrm.ru');
      assert.equal(init.method, 'GET', 'provider writes are forbidden in this fixture');
      const path = request.pathname;
      let body: unknown;
      if (path === '/api/v1/studios') body = page([{ id: fixtureStudio }]);
      else if (path === '/api/v1/transactions') body = page(fixtures.map(item => item.transaction));
      else if (path.startsWith('/api/v1/transactions/')) body = fixtures.find(item => path.endsWith(item.ids.providerTransactionId))?.transaction;
      else if (path.endsWith('/subscriptions') && path.startsWith('/api/v1/clients/')) {
        body = page(fixtures.filter(item => path.includes(item.ids.providerClientId)).map(item => item.subscription));
      } else if (path === '/api/v1/products/subscriptions/' + RESIDENCY_PRODUCT_ID) {
        body = { id: RESIDENCY_PRODUCT_ID, productType: 'SUBSCRIPTION', validityDays: 30,
          hasStudioLimitation: false, availableStudios: [] };
      }
      assert.ok(body, 'only synthetic provider routes are allowed');
      const response = new Response(JSON.stringify(body));
      Object.defineProperty(response, 'url', { value: url });
      return response;
    }) as typeof fetch;
    const identity = new SubscriptionRuntimeContextService({
      verifyTrustedBearer: async (authorization: string) => {
        const clientId = buyerByBearer.get(authorization);
        assert.ok(clientId);
        return { actor: { tenantKey: actor.tenantId, clientId } };
      }
    } as never, {
      connectReadOnly: async () => undefined,
      runtimeInstanceExistsForSubscription: async () => false
    } as never);
    const service = new ResidencyProviderSyncService(identity, repo, viva);
    const controller = new SubscriptionTrustedShadowController(
      null as never, null as never, identity, null as never, null as never, null as never, null as never, null as never, service
    );
    const worker = new ResidencyPublicPaymentWorker(viva, service);
    const scan = () => worker.runCycle({ studios: 1, studioId: fixtureStudio, graceMinutes: 5, activate: true });
    const read = (item: typeof paid) => repo.read(actor.tenantId, item.ids.clientSubscriptionId, Date.now() + 5000);
    const revisions = async () => ({ mapping: (await repo.binding(actor.tenantId)).mapping.revision,
      count: await db.collection(RESIDENCY_OBSERVATION_COLLECTION).countDocuments() });
    const buyerRefresh = (authorization: string, item: typeof paid) =>
      controller.residencyBookingRefresh(authorization, syntheticKey, { clientSubscriptionId: item.ids.clientSubscriptionId });
    const readback = () => controller.readbackResidencyBackground(syntheticKey, paid.ids);
    const checkExisting = async () => {
      const [game, group] = consumer ? await Promise.all([consumer.quote(controller, paid, false), consumer.quote(controller, paid, true)]) : [];
      if (game && group) {
        assert.equal(game.amount, 86_420);
        assert.equal(group.amount, 61_729);
      }
      const contexts = game && group ? [game.context, group.context] : [await buyerRefresh(buyerBearer, paid)];
      const saved = await read(paid);
      assert.ok(saved);
      for (const { context } of contexts) {
        assert.equal(context.subscriptionInstanceId, saved.subscriptionInstanceId);
        assert.equal(context.evidence.instanceRevision, saved.revision);
        assert.equal(context.evidence.publicationId, saved.binding.publicationId);
        assert.equal(context.policyDigest, saved.binding.policyDigest);
      }
      const status = await readback();
      assert.equal(status.state, 'ACTIVE');
      assert.equal(status.providerTransactionId, paid.ids.providerTransactionId);
      assert.equal(status.clientSubscriptionId, paid.ids.clientSubscriptionId);
      const buyerStatus = await controller.residencyActivationReadback(buyerBearer, syntheticKey, paid.ids);
      assert.equal(buyerStatus.state, status.state);
      assert.equal(buyerStatus.providerTransactionId, status.providerTransactionId);
      assert.equal(buyerStatus.clientSubscriptionId, status.clientSubscriptionId);
      assert.equal(buyerStatus.activeFrom, status.activeFrom);
      assert.equal(buyerStatus.activeTo, status.activeTo);
      return saved;
    };

    assert.equal(await read(paid), null);
    const issued = await scan();
    assert.equal(issued.confirmedPayments, 1);
    assert.equal(issued.activated, 1);
    assert.equal(issued.activeRights, 1);
    const saved = await checkExisting();
    assert.equal(saved.facts.purchaseAmountMinor, 79_000);
    assert.equal(saved.providerClientId, paid.ids.providerClientId);
    assert.equal(saved.facts.transactionId, paid.ids.providerTransactionId);
    assert.equal(Date.parse(saved.facts.activeTo!) - Date.parse(saved.facts.activeFrom!), 30 * 86400000);
    assert.deepEqual(await revisions(), { mapping: 2, count: 1 });

    fixtures.push(pending);
    const persist = repo.persist.bind(repo);
    repo.persist = async (...args) => {
      if (args[1].clientSubscriptionId === pending.ids.clientSubscriptionId) {
        // The worker has passed its early check. Cross STOP before the actual transaction guard.
        await publishControl('stop\n');
      }
      return persist(...args);
    };
    const stopped = await scan();
    repo.persist = persist;
    assert.equal(await residencyAdmissionOpen(), false);
    assert.equal(stopped.activeRights, 1);
    assert.equal(stopped.activated, 0);
    assert.equal(stopped.paidWithoutRights, 1);
    assert.equal(stopped.unverified, 0);
    assert.equal(await read(pending), null);
    const stoppedError = httpError('RESIDENCY_SYNC_ADMISSION_STOPPED');
    await assert.rejects(buyerRefresh('Bearer synthetic-pending', pending), stoppedError);
    await assert.rejects(controller.activateResidencyBackground(syntheticKey, pending.ids), stoppedError);
    await assert.rejects(controller.activatePaidResidencyOrder('Bearer synthetic-pending', syntheticKey, pending.ids), stoppedError);
    assert.deepEqual(await checkExisting(), saved);
    assert.deepEqual(await revisions(), { mapping: 2, count: 1 });
    assert.equal(pending.transaction.status, 'PAID');

    paid.transaction.refundSum = 79_000;
    await assert.rejects(buyerRefresh(buyerBearer, paid), httpError('RESIDENCY_SYNC_REFUND_OR_PENDING_REFUND'));
    assert.equal((await read(paid))?.facts.eligible, false);
    await assert.rejects(readback(), httpError('RESIDENCY_SYNC_ACTIVATION_NOT_VERIFIED'));
    assert.deepEqual(await revisions(), { mapping: 3, count: 1 });

    const permitted = fingerprint(pending);
    for (const invalid of [recoveryManifest([permitted], -3000, -1000),
      recoveryManifest([permitted], 30_000, 60_000), recoveryManifest([permitted], -1000, 900_000),
      recoveryManifest([permitted, permitted]), recoveryManifest([permitted, 'invalid']),
      recoveryManifest([permitted, ...Array.from({ length: 7 }, () => fingerprint(fixturePayment()))])]) {
      await publishControl(invalid);
      assert.equal(await residencyAdmissionOpen(permitted), false);
    }

    await publishControl(recoveryManifest([permitted]));
    await chmod(control, 0o644);
    assert.equal(await residencyAdmissionOpen(permitted), false, 'a recovery file must have mode 0600');
    await chmod(control, 0o600);
    await chown(control, 65534, 65534);
    assert.equal(await residencyAdmissionOpen(permitted), false, 'only a root-owned recovery file is accepted');
    await publishControl(recoveryManifest([permitted]));
    assert.equal(await residencyAdmissionOpen(permitted), true);
    assert.equal(await residencyAdmissionOpen(), false, 'the scoped file does not open ordinary admission');
    for (const key of ['providerClientId', 'providerTransactionId', 'clientSubscriptionId', 'tenantId'] as const) {
      const changed = residencyPaidRecoveryFingerprint({ ...pending.ids, tenantId: actor.tenantId, [key]: randomUUID() });
      assert.equal(await residencyAdmissionOpen(changed), false);
    }
    await assert.rejects(buyerRefresh('Bearer synthetic-pending', pending), stoppedError);
    await assert.rejects(controller.activateResidencyBackground(syntheticKey, pending.ids), stoppedError);
    await assert.rejects(controller.activatePaidResidencyOrder('Bearer synthetic-pending', syntheticKey, pending.ids), stoppedError);
    let writeAttempts = 0;
    repo.beforeMappingWrite = async () => {
      writeAttempts++;
      await publishControl('stop\n');
      const error = new MongoServerError({ message: 'Synthetic transient write conflict', code: 112 });
      error.addErrorLabel('TransientTransactionError');
      throw error;
    };
    const recoveryStopped = await scan();
    repo.beforeMappingWrite = undefined;
    assert.equal(writeAttempts, 1, 'retried transaction rechecks STOP before reaching the write');
    assert.equal(recoveryStopped.activated, 0);
    assert.equal(recoveryStopped.paidWithoutRights, 1);
    assert.equal(recoveryStopped.unverified, 0);
    assert.equal(await read(pending), null);
    assert.deepEqual(await revisions(), { mapping: 3, count: 1 });

    await publishControl(recoveryManifest([permitted]));
    repo.beforeMappingWrite = async () => {
      repo.beforeMappingWrite = undefined;
      await publishControl('stop\n');
    };
    repo.persist = async (...args) => {
      await persist(...args);
      throw new Error('Synthetic loss of the owner ACK after a committed transaction');
    };
    const resumed = await scan();
    repo.persist = persist;
    assert.equal(resumed.activeRights, 1);
    assert.equal(resumed.paidWithoutRights, 0);
    assert.equal(resumed.unverified, 0);
    assert.equal(await residencyAdmissionOpen(), false);
    assert.equal((await read(pending))?.facts.transactionId, pending.ids.providerTransactionId);
    assert.deepEqual(await revisions(), { mapping: 4, count: 2 });
    assert.equal((await scan()).activated, 0);

    const remaining = Array.from({ length: 6 }, fixturePayment);
    const unlisted = fixturePayment();
    fixtures.push(...remaining, unlisted);
    const allowed = [pending, ...remaining];
    await publishControl(recoveryManifest(allowed.map(fingerprint)));
    const recovered = await scan();
    assert.equal(recovered.activeRights, 7);
    assert.equal(recovered.activated, 6);
    assert.equal(recovered.paidWithoutRights, 1);
    assert.equal(recovered.unverified, 0);
    assert.equal(await read(unlisted), null, 'the eighth paid purchase remains outside the recovery scope');

    await publishControl('stop\n');
    for (const [index, item] of allowed.entries()) {
      const persisted = await read(item);
      assert.equal(persisted?.facts.transactionId, item.ids.providerTransactionId);
      const authorization = 'Bearer synthetic-recovered-' + index;
      buyerByBearer.set(authorization, item.ids.providerClientId);
      const status = await controller.residencyActivationReadback(authorization, syntheticKey, item.ids);
      assert.equal(status.state, 'ACTIVE');
      if (consumer) assert.equal((await consumer.quote(controller, item, true, authorization)).amount, 61_729);
    }
    assert.deepEqual(await revisions(), { mapping: 10, count: 8 });
    assert.equal((await scan()).activated, 0);
    assert.equal(await db.collection('subscription_instances').countDocuments(), 0);

    const group = fixturePayment();
    fixtures.push(group);
    const groupBearer = 'Bearer synthetic-group-first';
    buyerByBearer.set(groupBearer, group.ids.providerClientId);
    const { clientSubscriptionId, providerTransactionId } = group.ids;
    const groupCommand = { clientSubscriptionId, providerTransactionId, orderId: randomUUID(), exerciseId: 'group-first-fixture' };
    const activateGroup = () => controller.activateGroupFirst(groupBearer, syntheticKey, groupCommand);
    const readGroup = () => controller.readGroupFirstContext(groupBearer, syntheticKey, groupCommand);
    await assert.rejects(activateGroup(), httpError('RESIDENCY_SYNC_GROUP_FIRST_DISABLED'));
    const groupControl = join(temp, 'group-first');
    Object.assign(process.env, {
      SUBSCRIPTIONS_RESIDENCY_GROUP_FIRST_ENABLED: 'true',
      SUBSCRIPTIONS_RESIDENCY_GROUP_FIRST_CONTROL_FILE: groupControl,
      SUBSCRIPTIONS_RESIDENCY_PUBLIC_SCAN_MODE: 'observe',
    });
    const deny = httpError('RESIDENCY_GROUP_FIRST_NOT_ADMITTED');
    const notVerified = httpError('RESIDENCY_SYNC_GROUP_FIRST_CONTEXT_NOT_VERIFIED');
    await assert.rejects(activateGroup(), deny);
    await assert.rejects(readGroup(), notVerified);
    const groupFingerprint = residencyGroupFirstFingerprint({ ...group.ids, tenantId: actor.tenantId }, groupCommand);
    const groupManifest = (expiresOffset: number) => JSON.stringify({
      version: 1, mode: 'group-first', purchaseFingerprint: groupFingerprint,
      issuedAt: new Date(Date.now() - 3000).toISOString(), expiresAt: new Date(Date.now() + expiresOffset).toISOString(),
    });
    await writeFile(groupControl, groupManifest(-1000), { mode: 0o600 });
    await assert.rejects(activateGroup(), deny);
    await writeFile(groupControl, groupManifest(60000));
    await chmod(groupControl, 0o644);
    await assert.rejects(activateGroup(), deny);
    await chmod(groupControl, 0o600);

    await assert.rejects(controller.activateGroupFirst(groupBearer, 'bad-credential', groupCommand));
    await assert.rejects(controller.activateGroupFirst(buyerBearer, syntheticKey, groupCommand), deny);
    for (const [key, other] of Object.entries({
      orderId: randomUUID(), exerciseId: 'different-training', providerTransactionId: randomUUID(), clientSubscriptionId: randomUUID(),
    })) {
      await assert.rejects(controller.activateGroupFirst(groupBearer, syntheticKey, { ...groupCommand, [key]: other }), deny);
    }
    await assert.rejects(controller.activatePaidResidencyOrder(groupBearer, syntheticKey, groupCommand), stoppedError);
    const beforeGroup = await revisions();
    let groupWriteAttempts = 0;
    repo.beforeMappingWrite = async () => {
      groupWriteAttempts++;
      await writeFile(groupControl, groupManifest(-1000));
      const error = new MongoServerError({ message: 'Synthetic retry after GROUP permit expires', code: 112 });
      error.addErrorLabel('TransientTransactionError');
      throw error;
    };
    await assert.rejects(activateGroup(), deny);
    repo.beforeMappingWrite = undefined;
    assert.equal(groupWriteAttempts, 1, 'a retried Mongo transaction rechecks the GROUP permit');
    assert.deepEqual(await revisions(), beforeGroup);
    await writeFile(groupControl, groupManifest(60000));
    group.transaction.refundSum = 79000;
    await assert.rejects(activateGroup(), httpError('RESIDENCY_SYNC_PUBLIC_PAYMENT_INELIGIBLE'));
    delete group.transaction.refundSum;
    assert.deepEqual(await revisions(), beforeGroup);

    await db.collection('subscription_instances').insertOne({ tenantId: actor.tenantId, clientSubscriptionId });
    await assert.rejects(activateGroup(), httpError('RESIDENCY_SYNC_PUBLIC_PROJECTOR_STATE'));
    await db.collection('subscription_instances').deleteOne({ tenantId: actor.tenantId, clientSubscriptionId });
    assert.deepEqual(await revisions(), beforeGroup);

    const injectedAckLoss = 'Synthetic loss of GROUP response after Mongo commit';
    repo.persist = async (...args) => {
      await persist(...args);
      throw new Error(injectedAckLoss);
    };
    const lkProvider = process.env.RESIDENCY_TEST_LK_GROUP_PROVIDER;
    let lkRoutes: string[] | undefined;
    if (lkProvider) {
      // The exact LK adapter runs here against the real CUP handler and Mongo.
      const { createVivaCupResidencyPorts } = require(lkProvider);
      lkRoutes = [];
      const ports = createVivaCupResidencyPorts({
        fetch: async (url: string, options: RequestInit) => {
          assert.equal(new URL(url).origin, 'https://cup.fixture.invalid');
          const route = new URL(url).pathname;
          lkRoutes!.push(route);
          assert.equal(options.method, 'POST');
          const input = JSON.parse(String(options.body));
          assert.deepEqual(input, groupCommand);
          try {
            const result = route.endsWith('/residency-group-first-activate')
              ? await controller.activateGroupFirst(groupBearer, syntheticKey, input)
              : await controller.readGroupFirstContext(groupBearer, syntheticKey, input);
            return new Response(JSON.stringify(result), { headers: { 'Content-Type': 'application/json' } });
          } catch (error) {
            assert.equal((error as Error).message, injectedAckLoss);
            throw error;
          }
        },
        config: { vivaBaseUrl: 'https://viva.fixture.invalid', cupBaseUrl: 'https://cup.fixture.invalid/api',
          tenantKey: actor.tenantId, cupIntegrationToken: syntheticKey, successUrl: 'https://lk.fixture.invalid/ok',
          failUrl: 'https://lk.fixture.invalid/fail', groupFirstCup: true },
        actorToken: groupBearer.slice(7), getAdminToken: () => { throw new Error('LK must not call Viva to read this CUP context'); },
      });
      const lkInput = { clientSubscriptionId, providerTransactionId, groupFirst: {
        orderId: groupCommand.orderId, exerciseId: groupCommand.exerciseId, paidAt: group.transaction.paymentDate,
      } };
      await assert.rejects(ports.activation.activate(lkInput), { code: 'RESIDENCY_UPSTREAM_UNAVAILABLE' });
      await writeFile(groupControl, 'stop\n');
      const lk = await ports.activation.readForGroupQuote(lkInput);
      assert.equal(lk.state, 'ACTIVE');
      assert.deepEqual(lk.quoteEvidence.groupFirst, groupCommand);
      assert.equal(lk.quoteEvidence.context.clientSubscriptionId, clientSubscriptionId);
      assert.equal(lk.quoteEvidence.context.evidence.publicationId, publication.publicationId);
      assert.deepEqual(lkRoutes, [
        '/api/internal/subscriptions/residency-group-first-activate', '/api/internal/subscriptions/residency-group-first-context',
      ]);
    } else {
      await assert.rejects(activateGroup(), new RegExp(injectedAckLoss));
      await writeFile(groupControl, 'stop\n');
    }
    repo.persist = persist;
    const groupReadback = await readGroup();
    assert.deepEqual(groupReadback.groupFirst, groupCommand);
    assert.equal(groupReadback.context.clientSubscriptionId, clientSubscriptionId);
    assert.equal(groupReadback.context.instance.state, 'ACTIVE');
    assert.equal(groupReadback.context.evidence.publicationId, publication.publicationId);
    assert.equal((await read(group))?.groupPurchaseFingerprint, groupFingerprint);
    assert.equal(await residencyAdmissionOpen(), false);
    assert.equal((await activateGroup()).context.subscriptionInstanceId, groupReadback.context.subscriptionInstanceId);
    await assert.rejects(controller.readGroupFirstContext(groupBearer, syntheticKey,
      { ...groupCommand, exerciseId: 'different-training' }), notVerified);
    await assert.rejects(controller.readGroupFirstContext(buyerBearer, syntheticKey, groupCommand), notVerified);
    group.transaction.refundSum = 79000;
    await assert.rejects(readGroup(), httpError('RESIDENCY_SYNC_PUBLIC_PAYMENT_INELIGIBLE'));
    assert.deepEqual(await revisions(), { mapping: beforeGroup.mapping + 1, count: beforeGroup.count + 1 });

    const concurrentPurchase = fixturePayment();
    fixtures.push(concurrentPurchase);
    const concurrentBearer = 'Bearer synthetic-concurrent-group';
    buyerByBearer.set(concurrentBearer, concurrentPurchase.ids.providerClientId);
    const concurrentCommand = { clientSubscriptionId: concurrentPurchase.ids.clientSubscriptionId,
      providerTransactionId: concurrentPurchase.ids.providerTransactionId, orderId: randomUUID(), exerciseId: 'concurrent-fixture' };
    const concurrentFingerprint = residencyGroupFirstFingerprint({
      ...concurrentPurchase.ids, tenantId: actor.tenantId,
    }, concurrentCommand);
    await writeFile(groupControl, groupManifest(60000).replace(groupFingerprint, concurrentFingerprint));
    const beforeConcurrent = await revisions();
    const [left, right] = await Promise.all([
      controller.activateGroupFirst(concurrentBearer, syntheticKey, concurrentCommand),
      controller.activateGroupFirst(concurrentBearer, syntheticKey, concurrentCommand),
    ]);
    assert.deepEqual(left.groupFirst, concurrentCommand);
    assert.deepEqual(right.groupFirst, concurrentCommand);
    assert.equal(left.context.subscriptionInstanceId, right.context.subscriptionInstanceId);
    assert.deepEqual(await revisions(), { mapping: beforeConcurrent.mapping + 1, count: beforeConcurrent.count + 1 });
    assert.equal(await residencyAdmissionOpen(), false);

    console.log(JSON.stringify({ result: 'PASS', amountMinor: 79000, currency: 'RUB',
      source: 'synthetic Viva DTO via real VivaAdminService GET reader', buyerBeforeQuotes: 'worker observation',
      stop: { pendingPreserved: true, noNewAdmissionWrites: true, existingQuoteAndReadback: true, durableRefund: true,
        scopedRecoveryIssuedSevenExactlyOnce: true, eighthBlocked: true, ordinaryWriterBlocked: true,
        preCutoffCommitWithLostAckRecovered: true, retryAfterCutoffBlocked: true },
      groupFirst: { exactReceipt: true, stopped: true, commitRetryRecheckedPermit: true, persistedExactlyOnce: true,
        recoveredLostResponse: true, deniedRefund: true, deniedForeignTarget: true, concurrentExactReplay: true, lkRoutes: lkRoutes ?? null },
      quote: consumer ? { graphSha256: consumer.graphSha256, routerSha256: consumer.routerSha256,
        finalSha256: consumer.finalSha256, game: 86420, group: 61729, base: 123457 } : 'GRAPH_NOT_SUPPLIED' }));
  } finally {
    globalThis.fetch = savedFetch;
    await repo.onModuleDestroy();
    await client.close();
    await rm(temp, { recursive: true, force: true });
  }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
