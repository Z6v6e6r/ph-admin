import 'reflect-metadata';
import * as assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { chmod, chown, mkdtemp, readFile, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { compileFunction } from 'node:vm';
import { Db, MongoClient, MongoServerError } from 'mongodb';
import { VivaAdminService } from '../src/integrations/viva/viva-admin.service';
import { continuousResidencyScanKey, legacyZeroBindingDigest, residencyAdmissionOpen, residencyAutoactivationOrderFingerprint, residencyPaidRecoveryFingerprint,
  residencyPublicPaymentAdmitted, residencyPaymentRechecks, residentDayEventAdmissionOpen } from '../src/subscriptions/residency-admission-control';
import { RESIDENCY_PRODUCT_ID } from '../src/subscriptions/residency-booking-policy';
import { ResidencyObservationRepository } from '../src/subscriptions/residency-observation.repository';
import { normalizeResidencyProviderFacts, RESIDENCY_OBSERVATION_COLLECTION,
  RESIDENCY_OBSERVATION_INDEXES } from '../src/subscriptions/residency-provider-observation';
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

const confirmedCardEvidence = () => ({ deposit: 0,
  paymentLegs: [{ source: 'CARD_ONLINE', amountKopecks: 79000 }],
  cardPaymentInfo: { status: 'CONFIRMED' }
});

const depositEvidence = () => ({
  paymentMethod: 'NO_PAYMENT', toPay: 0, deposit: 79000,
  paymentLegs: [{ source: 'DEPOSIT', amountKopecks: 79000 }], cardPaymentInfo: undefined
});

function fixturePayment(paidAt = Date.now() - 12 * 60_000, providerClientId = randomUUID()) {
  const { subscription, transaction } = providerFixture();
  const providerTransactionId = randomUUID();
  const clientSubscriptionId = randomUUID();
  const paymentDate = new Date(paidAt).toISOString();
  Object.assign(transaction, { id: providerTransactionId, client: { id: providerClientId }, paymentDate,
    createDate: paymentDate, paymentMethod: 'SMS', currency: 'RUB', ...confirmedCardEvidence() });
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
      group: boolean, authorization = buyerBearer, basePriceMinor = 123_457) {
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
        basePriceMinor, priceProductId: 'tariff:synthetic',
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
  const notYetIssued = new Set<string>();
  let transactionDetail: ((transaction: typeof paid.transaction) => unknown) | undefined;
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
    // A private recheck document can only force detail reads. It cannot grant an admission.
    const rechecks = control + '.payment-rechecks';
    const list = [fingerprint(paid), fingerprint(pending)].sort();
    const document = (purchases: string[]) => JSON.stringify({ version: 1, tenantId: actor.tenantId, purchases }) + '\n';
    const readList = () => residencyPaymentRechecks(actor.tenantId);
    assert.equal(await readList(), null);
    await writeFile(rechecks, document(list), { mode: 0o600 });
    assert.deepEqual(await readList(), list);
    assert.equal(await residencyPaymentRechecks('other'), null);
    assert.equal(await residencyAdmissionOpen(fingerprint(paid)), false);
    for (const bad of [document([...list].reverse()), document([list[0], list[0]]), document(['invalid']),
      document(list).replace('{', '{"purchases":[],'), recoveryManifest(list), ' '.repeat(65537)]) {
      await writeFile(rechecks, bad);
      assert.equal(await readList(), null);
    }
    await writeFile(rechecks, document([]));
    assert.deepEqual(await readList(), []);
    await chmod(rechecks, 0o644);
    assert.equal(await readList(), null);
    await chmod(rechecks, 0o600);
    await chown(rechecks, 65534, 65534);
    assert.equal(await readList(), null);
    await rm(rechecks);
    await symlink('/dev/null', rechecks);
    assert.equal(await readList(), null);
    await rm(rechecks);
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
      else if (path.startsWith('/api/v1/transactions/')) {
        const transaction = fixtures.find(item => path.endsWith(item.ids.providerTransactionId))?.transaction;
        body = transaction && transactionDetail ? transactionDetail(transaction) : transaction;
      }
      else if (path.endsWith('/subscriptions') && path.startsWith('/api/v1/clients/')) {
        body = page(fixtures.filter(item => path.includes(item.ids.providerClientId)
          && !notYetIssued.has(item.ids.clientSubscriptionId)).map(item => item.subscription));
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
    const refundedObservation = await read(paid);
    const withoutCard = { paymentLegs: undefined, cardPaymentInfo: undefined };
    transactionDetail = transaction => transaction === pending.transaction
      ? { ...transaction, ...withoutCard } : transaction;
    for (const [label, mode] of [
      ['unset', undefined], ['open', 'open\n'], ['reconcile-paid', recoveryManifest([permitted])]
    ] as const) {
      if (mode === undefined) delete process.env.SUBSCRIPTIONS_RESIDENCY_ADMISSION_CONTROL_FILE;
      else {
        process.env.SUBSCRIPTIONS_RESIDENCY_ADMISSION_CONTROL_FILE = control;
        await publishControl(mode);
      }
      assert.equal((await scan()).activated, 0, label);
      assert.equal(await read(pending), null, label);
      assert.deepEqual(await revisions(), { mapping: 3, count: 1 }, label);
    }
    await publishControl('open\n');
    transactionDetail = transaction => transaction === paid.transaction
      ? { ...transaction, ...withoutCard, refundSum: 0 } : { ...transaction, ...withoutCard };
    assert.equal((await scan()).activated, 0, 'open cannot reactivate an ineligible observation without card proof');
    assert.deepEqual(await read(paid), refundedObservation);
    assert.equal(await read(pending), null);
    assert.deepEqual(await revisions(), { mapping: 3, count: 1 });
    transactionDetail = undefined;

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

    const remaining = Array.from({ length: 6 }, () => fixturePayment());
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

    // Authorize an exact transaction before its issued instance is known.
    const now = Date.now();
    const canary = fixturePayment(now - 1000);
    const otherOrder = fixturePayment(now - 1000, canary.ids.providerClientId);
    Object.assign(otherOrder.transaction, { paymentMethod: 'WIDGET' });
    const refunded = fixturePayment(now - 1000);
    const unpaid = fixturePayment(now - 1000);
    refunded.transaction.refundSum = 79_000;
    unpaid.transaction.status = 'UNPAID';
    const buyer = 'Bearer synthetic-autoactivation';
    buyerByBearer.set(buyer, canary.ids.providerClientId);
    const exactPurchase = { ...canary.ids, tenantId: actor.tenantId };
    const timestamp = (offset: number) => new Date(now + offset).toISOString();
    const manifest = {
      version: 1, mode: 'autoactivate-paid', tenantId: actor.tenantId,
      scope: residencyAutoactivationOrderFingerprint(exactPurchase), policyDigest: publication.policyDigest,
      issuedAt: timestamp(-2000), expiresAt: timestamp(120_000), paidFrom: timestamp(-2000)
    };
    const setAuto = (overrides = {}) => publishControl(JSON.stringify({ ...manifest, ...overrides }));
    const preflight = () => residencyPublicPaymentAdmitted(exactPurchase, { phase: 'preflight' });
    const continuous = { version: 2, scope: 'tenant', expiresAt: null,
      issuedAt: timestamp(-172_800_000), paidFrom: timestamp(-172_801_000) };
    await setAuto(continuous);
    assert.match((await continuousResidencyScanKey(actor.tenantId))!, /^sha256:[a-f0-9]{64}$/);
    assert.equal(await continuousResidencyScanKey(randomUUID()), null);
    assert.equal(await residencyPublicPaymentAdmitted(exactPurchase, { phase: 'preflight' }, true), true);
    assert.equal(await preflight(), true, 'explicit tenant authorization survives the old 24h maximum');
    assert.equal(await residencyAdmissionOpen(), false, 'ordinary callers still have no grant');
    const proof = { phase: 'persist' as const, activeFrom: timestamp(-1000), policyDigest: manifest.policyDigest };
    assert.equal(await residencyPublicPaymentAdmitted(exactPurchase, proof), true);
    assert.equal(await residencyPublicPaymentAdmitted(exactPurchase, { ...proof, depositFunded: true }), true);
    assert.equal(await residencyPublicPaymentAdmitted(exactPurchase, { ...proof, activeFrom: timestamp(-172_802_000) }), false);
    assert.equal(await residencyPublicPaymentAdmitted(exactPurchase, { ...proof, policyDigest: 'sha256:' + '0'.repeat(64) }), false);
    await publishControl('stop\n');
    assert.equal(await residencyPublicPaymentAdmitted(exactPurchase, proof), false);
    for (const invalid of [
      { ...continuous, scope: manifest.scope }, { ...continuous, expiresAt: undefined },
      { ...continuous, expiresAt: timestamp(1000) }, { ...continuous, version: 1 }, { ...continuous, version: 3 },
      { ...continuous, tenantId: randomUUID() }, { ...continuous, issuedAt: timestamp(30000) },
      { ...continuous, paidFrom: timestamp(-10) }, { ...continuous, extra: true },
      { expiresAt: timestamp(-1500) }, { expiresAt: timestamp(900_000) },
      { tenantId: randomUUID() }, { paidFrom: timestamp(-2001) }, { extra: 'unexpected' }
    ]) {
      await setAuto(invalid);
      assert.equal(await continuousResidencyScanKey(actor.tenantId), null);
      assert.equal(await preflight(), false);
    }
    await setAuto();
    assert.equal(await continuousResidencyScanKey(actor.tenantId), null);
    await chmod(control, 0o644);
    assert.equal(await preflight(), false);
    await setAuto();
    await chown(control, 65534, 65534);
    assert.equal(await preflight(), false);
    await setAuto();
    assert.equal(await preflight(), true);
    assert.equal(await residencyAdmissionOpen(), false);
    assert.equal(await residencyAdmissionOpen(fingerprint(canary)), false);
    canary.transaction.status = 'UNPAID';
    notYetIssued.add(canary.ids.clientSubscriptionId);
    fixtures.push(canary, otherOrder, refunded, unpaid);
    assert.equal((await scan()).activated, 0, 'arming an unpaid order grants nothing');
    const paidAt = new Date();
    Object.assign(canary.transaction, { status: 'PAID', paymentDate: paidAt.toISOString() });
    Object.assign(canary.subscription, { purchaseDate: paidAt.toISOString(), activationDate: paidAt.toISOString(),
      expirationDate: new Date(paidAt.getTime() + 30 * 86400000).toISOString() });
    const waitingForViva = await scan();
    assert.equal(waitingForViva.activated, 0);
    assert.equal(waitingForViva.noIssuedInstance, 1);
    notYetIssued.delete(canary.ids.clientSubscriptionId);
    assert.equal(await residencyPublicPaymentAdmitted(exactPurchase, { phase: 'preflight' }, true), false);
    assert.deepEqual(await service.reconcilePublicPayment(canary.ids, true, true), { active: false, activated: false });
    await assert.rejects(buyerRefresh(buyer, canary), stoppedError);
    await assert.rejects(controller.activateResidencyBackground(syntheticKey, canary.ids), stoppedError);
    await assert.rejects(controller.activatePaidResidencyOrder(buyer, syntheticKey, canary.ids), stoppedError);
    await setAuto({ policyDigest: 'sha256:' + '0'.repeat(64) });
    assert.equal((await scan()).activated, 0, 'the transaction rereads the bound policy digest');
    await setAuto();
    process.env.SUBSCRIPTIONS_RESIDENCY_PUBLIC_SCAN_MODE = 'monitor';
    assert.equal((await scan()).activated, 0);
    process.env.SUBSCRIPTIONS_RESIDENCY_PUBLIC_SCAN_MODE = 'activate';
    repo.persist = async (...args) => {
      if (args[1].clientSubscriptionId === canary.ids.clientSubscriptionId) await publishControl('stop\n');
      return persist(...args);
    };
    assert.equal((await scan()).activated, 0, 'the transaction rechecks STOP after preflight');
    repo.persist = persist;
    assert.equal(await read(canary), null);
    await setAuto();
    const dayControl = join(temp, 'resident-day');
    const dayScope = { tenantKey: actor.tenantId, tournamentId: 'tournament', exerciseId: 'exercise', studioId: 'studio' };
    await writeFile(dayControl, JSON.stringify({ version: 1, mode: 'open-all-resident-day', tenantKey: dayScope.tenantKey }), { mode: 0o600 });
    assert.equal(await residentDayEventAdmissionOpen(dayControl, dayScope), true);
    assert.equal(await residentDayEventAdmissionOpen(dayControl, { ...dayScope, exerciseId: 'another-exercise' }), true);
    assert.equal(await residentDayEventAdmissionOpen(dayControl, { ...dayScope, tenantKey: 'foreign-tenant' }), false);
    assert.equal(await residentDayEventAdmissionOpen(control, dayScope), false);
    assert.equal(await residencyAdmissionOpen(), false);
    const cardCases: [string, Record<string, unknown>][] = [
      ['SMS channel alone', { paymentLegs: undefined, cardPaymentInfo: undefined }],
      ['WIDGET channel alone', { paymentMethod: 'WIDGET', paymentLegs: [], cardPaymentInfo: undefined }],
      ['unknown method despite confirmed acquiring', { paymentMethod: 'UNKNOWN' }],
      ['cash method contradicts card evidence', { paymentMethod: 'CASH' }],
      ['deposit method contradicts card evidence', { paymentMethod: 'DEPOSIT' }],
      ['unconfirmed', { cardPaymentInfo: { status: 'PENDING' } }],
      ['rejected', { cardPaymentInfo: { status: 'REJECTED' } }],
      ['unknown card status', { cardPaymentInfo: { status: 'UNKNOWN' } }],
      ['missing acquiring', { cardPaymentInfo: undefined }],
      ['unsupported source', { paymentLegs: [{ source: 'UNKNOWN', amountKopecks: 79000 }] }],
      ['OTHER despite confirmed acquiring', { paymentLegs: [{ source: 'OTHER', amountKopecks: 79000 }] }],
      ['cash', { paymentLegs: [{ source: 'CASH', amountKopecks: 79000 }] }],
      ['deposit leg', { paymentLegs: [{ source: 'DEPOSIT', amountKopecks: 79000 }] }],
      ['zero paid amount', { toPay: 0, paymentMethod: 'NO_PAYMENT', paymentLegs: [], cardPaymentInfo: undefined }],
      ['mixed funding', { paymentLegs: [{ source: 'CARD_ONLINE', amountKopecks: 39000 }, { source: 'DEPOSIT', amountKopecks: 40000 }] }],
      ['positive deposit contradicts card leg', { deposit: 1 }],
      ['wrong card amount', { paymentLegs: [{ source: 'CARD_ONLINE', amountKopecks: 78999 }] }],
      ['conflicting card leg type', { paymentLegs: [{ source: 'CARD_ONLINE', type: 'CASH', amountKopecks: 79000 }] }],
      ['conflicting leg currency', { paymentLegs: [{ source: 'CARD_ONLINE', amountKopecks: 79000, currency: 'USD' }] }],
      ['conflicting card currency', { cardPaymentInfo: { status: 'CONFIRMED', currency: 'USD' } }],
      ['conflicting organization currency', { organization: { currency: 'USD' } }],
      ['conflicting acquiring evidence', { cardPaymentInfo: { status: 'CONFIRMED', declineReason: 'DECLINED' } }],
    ];
    const beforeCardCases = await revisions();
    for (const [label, patch] of cardCases) {
      transactionDetail = transaction => transaction === canary.transaction ? { ...transaction, ...patch } : transaction;
      assert.equal((await scan()).activated, 0, label);
      assert.equal(await read(canary), null, label);
      assert.deepEqual(await revisions(), beforeCardCases, label);
    }
    let candidateReads = 0;
    transactionDetail = transaction => {
      if (transaction !== canary.transaction || ++candidateReads === 1) return transaction;
      return { ...transaction, cardPaymentInfo: { status: 'PENDING' } };
    };
    assert.equal((await scan()).activated, 0, 'fresh write-time evidence prevails over a confirmed scanner read');
    assert.ok(candidateReads >= 2);
    assert.equal(await read(canary), null);
    assert.deepEqual(await revisions(), beforeCardCases);
    transactionDetail = undefined;
    assert.equal((await scan()).activated, 1);
    const autoIssued = await read(canary);
    assert.ok(autoIssued);
    assert.equal(autoIssued.facts.activeFrom, canary.transaction.paymentDate);
    assert.equal(autoIssued.facts.activeTo, canary.subscription.expirationDate);
    transactionDetail = transaction => transaction === canary.transaction
      ? { ...transaction, paymentLegs: undefined, cardPaymentInfo: undefined } : transaction;
    assert.deepEqual(await service.reconcilePublicPayment(canary.ids, true), { active: true, activated: false });
    assert.deepEqual(await read(canary), autoIssued);
    transactionDetail = undefined;
    for (const item of [otherOrder, refunded, unpaid, unlisted]) assert.equal(await read(item), null);

    // Re-open both service and repository against committed state, with no pending scan in memory.
    const restartedRepo = new ResidencyObservationRepository();
    try {
      const restartedService = new ResidencyProviderSyncService(identity, restartedRepo, viva);
      const restarted = new ResidencyPublicPaymentWorker(viva, restartedService);
      const rescan = () => restarted.runCycle({ studios: 1, studioId: fixtureStudio, graceMinutes: 5, activate: true });
      assert.equal((await rescan()).activated, 0);
      assert.deepEqual(await read(canary), autoIssued);
      await setAuto({ scope: 'tenant', paidFrom: timestamp(-3000) });
      assert.equal((await rescan()).activated, 1);
      assert.ok(await read(otherOrder));
      for (const item of [refunded, unpaid, unlisted]) assert.equal(await read(item), null);
      await publishControl('stop\n');
      assert.equal((await rescan()).activated, 0);
      assert.equal(await residentDayEventAdmissionOpen(dayControl, dayScope), true);
      assert.deepEqual(await read(canary), autoIssued);
    } finally { await restartedRepo.onModuleDestroy(); }
    assert.deepEqual(await revisions(), { mapping: 12, count: 10 });

    const depositNow = Date.now();
    const deposited = fixturePayment(depositNow - 1000);
    const olderDeposit = fixturePayment(depositNow - 60_000);
    const refundedDeposit = fixturePayment(depositNow - 1000);
    const unpaidDeposit = fixturePayment(depositNow - 1000);
    for (const item of [deposited, olderDeposit, refundedDeposit, unpaidDeposit]) {
      Object.assign(item.transaction, depositEvidence());
      fixtures.push(item);
    }
    refundedDeposit.transaction.refundSum = 79000;
    unpaidDeposit.transaction.status = 'UNPAID';
    Object.assign(deposited.subscription, { status: 'ACTIVE', visitsLeft: 30 });
    const depositBuyer = 'Bearer synthetic-deposit';
    buyerByBearer.set(depositBuyer, deposited.ids.providerClientId);
    identity.authorizeResidencyTournamentRead = async () => identity.residencyBackgroundIdentity(deposited.ids.providerClientId);
    const readDayRight = () => service.readTournamentRight(depositBuyer, {
      tenantId: actor.tenantId, clientId: deposited.ids.providerClientId, clientSubscriptionId: deposited.ids.clientSubscriptionId
    });
    const untouched = await revisions();
    assert.equal((await scan()).activated, 0, 'STOP leaves deposit rights unissued');
    await assert.rejects(readDayRight(), httpError('RESIDENCY_7291_INSTANCE_UNVERIFIED'));
    await publishControl('open\n');
    await assert.rejects(buyerRefresh(depositBuyer, deposited), stoppedError);
    await assert.rejects(controller.activatePaidResidencyOrder(depositBuyer, syntheticKey, deposited.ids), stoppedError);
    await assert.rejects(controller.activateResidencyBackground(syntheticKey, deposited.ids), stoppedError);
    assert.deepEqual(await revisions(), untouched);
    for (const [label, mode] of [
      ['unset', undefined], ['open', 'open\n'], ['reconcile-paid', recoveryManifest([fingerprint(olderDeposit)])]
    ] as const) {
      if (mode === undefined) delete process.env.SUBSCRIPTIONS_RESIDENCY_ADMISSION_CONTROL_FILE;
      else {
        process.env.SUBSCRIPTIONS_RESIDENCY_ADMISSION_CONTROL_FILE = control;
        await publishControl(mode);
      }
      for (const item of [olderDeposit, deposited]) {
        assert.deepEqual(await service.reconcilePublicPayment(item.ids, true), { active: false, activated: false }, label);
      }
      assert.equal(await read(olderDeposit), null, label);
      assert.equal(await read(deposited), null, label);
      assert.deepEqual(await revisions(), untouched, label);
    }
    await setAuto({
      scope: 'tenant', issuedAt: new Date(depositNow - 2000).toISOString(),
      paidFrom: new Date(depositNow - 2000).toISOString(), expiresAt: new Date(depositNow + 120000).toISOString()
    });
    const depositCases: [string, Record<string, unknown>][] = [
      ['deposit marker absent', { deposit: undefined }],
      ['deposit without funding line', { paymentLegs: [] }],
      ['partial deposit', { deposit: 40000, paymentLegs: [{ source: 'DEPOSIT', amountKopecks: 40000 }] }],
      ['wrong deposit leg amount', { paymentLegs: [{ source: 'DEPOSIT', amountKopecks: 78999 }] }],
      ['unknown funding', { paymentLegs: [{ source: 'UNKNOWN', amountKopecks: 79000 }] }],
      ['pending leg', { paymentLegs: [{ source: 'DEPOSIT', amountKopecks: 79000, status: 'PENDING' }] }],
      ['mixed funding', { paymentLegs: [{ source: 'DEPOSIT', amountKopecks: 40000 }, { source: 'CARD_ONLINE', amountKopecks: 39000 }] }],
      ['card confirmation conflicts with deposit', { cardPaymentInfo: { status: 'CONFIRMED' } }],
      ['card acquiring reference conflicts with deposit', { acquiringRrnCode: 'synthetic-rrn' }],
      ['other currency', { organization: { currency: 'USD' } }],
      ['free promotion', { deposit: 0, discount: 79000, paymentLegs: [],
        products: [{ ...deposited.transaction.products[0], discount: 79000 }] }],
    ];
    for (const [label, patch] of depositCases) {
      transactionDetail = transaction => transaction === deposited.transaction ? { ...transaction, ...patch } : transaction;
      assert.equal((await scan()).activated, 0, label);
      assert.equal(await read(deposited), null, label);
      assert.deepEqual(await revisions(), untouched, label);
    }
    let depositReads = 0;
    transactionDetail = transaction => {
      if (transaction !== deposited.transaction || ++depositReads === 1) return transaction;
      return { ...transaction, paymentLegs: [] };
    };
    assert.equal((await scan()).activated, 0, 'the worker rechecks deposit funding before writing');
    assert.ok(depositReads >= 2);
    assert.deepEqual(await revisions(), untouched);
    transactionDetail = undefined;

    assert.equal((await scan()).activated, 1);
    for (const item of [olderDeposit, refundedDeposit, unpaidDeposit]) assert.equal(await read(item), null);
    const depositRight = await read(deposited);
    assert.ok(depositRight);
    assert.equal(depositRight.facts.purchaseAmountMinor, 79000);
    assert.equal(depositRight.facts.activeFrom, deposited.transaction.paymentDate);
    assert.equal(depositRight.facts.activeTo, deposited.subscription.expirationDate);
    assert.equal((await scan()).activated, 0);
    await publishControl('stop\n');
    assert.equal(await residencyAdmissionOpen(), false);
    assert.equal(await residentDayEventAdmissionOpen(dayControl, dayScope), true);
    assert.equal((await controller.residencyActivationReadback(depositBuyer, syntheticKey, deposited.ids)).state, 'ACTIVE');
    assert.equal((await buyerRefresh(depositBuyer, deposited)).context.instance.subscriptionInstanceId, depositRight.subscriptionInstanceId);
    process.env.SUBSCRIPTIONS_RESIDENCY_PUBLIC_EXACT_PAYMENT = 'false';
    assert.equal((await buyerRefresh(depositBuyer, deposited)).context.instance.subscriptionInstanceId, depositRight.subscriptionInstanceId);
    process.env.SUBSCRIPTIONS_RESIDENCY_PUBLIC_EXACT_PAYMENT = 'true';
    assert.deepEqual(await readDayRight(), {
      activeFrom: Date.parse(depositRight.facts.activeFrom!), activeTo: Date.parse(depositRight.facts.activeTo!), visits: 30
    });
    deposited.subscription.status = 'NEW';
    const depositSelector = { tenantId: actor.tenantId, clientId: deposited.ids.providerClientId,
      clientSubscriptionId: deposited.ids.clientSubscriptionId };
    assert.equal((await service.readFprV5TournamentRight(depositBuyer, depositSelector)).purchasedAt,
      Date.parse(deposited.transaction.paymentDate));
    await assert.rejects(readDayRight(), httpError('RESIDENCY_7291_INSTANCE_UNVERIFIED'));
    deposited.subscription.status = 'ACTIVE';
    if (consumer) assert.equal((await consumer.quote(controller, deposited, false, depositBuyer)).amount, 86_420);
    assert.deepEqual(await read(deposited), depositRight);
    assert.deepEqual(await revisions(), { mapping: 13, count: 11 });
    deposited.transaction.refundSum = 79000;
    await assert.rejects(buyerRefresh(depositBuyer, deposited), httpError('RESIDENCY_SYNC_REFUND_OR_PENDING_REFUND'));
    assert.equal((await read(deposited))?.facts.eligible, false);
    assert.deepEqual(await read(canary), autoIssued);
    assert.deepEqual(await revisions(), { mapping: 14, count: 11 });
    assert.equal(await db.collection('subscription_instances').countDocuments(), 0);

    const historicalCard = fixturePayment(depositNow - 30_000);
    const unlistedHistoricalCard = fixturePayment(depositNow - 30_000);
    const newCard = fixturePayment(depositNow - 1000);
    fixtures.push(historicalCard, unlistedHistoricalCard, newCard);
    const commercial = {
      scope: 'tenant', issuedAt: new Date(depositNow - 2000).toISOString(),
      paidFrom: new Date(depositNow - 2000).toISOString(),
      expiresAt: new Date(Date.now() + 120_000).toISOString()
    };
    const historicalFile = control + '.historical-paid';
    const grant = {
      version: 1, mode: 'historical-paid', tenantId: actor.tenantId, policyDigest: publication.policyDigest,
      paidFrom: commercial.paidFrom, issuedAt: new Date(Date.now() - 1000).toISOString(),
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
      purchases: [fingerprint(olderDeposit), fingerprint(historicalCard)]
    };
    const writeHistorical = (overrides = {}) =>
      writeFile(historicalFile, JSON.stringify({ ...grant, ...overrides }), { mode: 0o600 });
    const historicalCandidate = { ...olderDeposit.ids, tenantId: actor.tenantId };
    const historicalProof = { phase: 'persist' as const, activeFrom: olderDeposit.transaction.paymentDate,
      policyDigest: publication.policyDigest, depositFunded: true };
    await writeHistorical();
    assert.equal(await residencyPublicPaymentAdmitted(historicalCandidate, historicalProof), false, 'primary STOP revokes recovery');
    await setAuto(commercial);
    for (const invalid of [
      { tenantId: randomUUID() }, { policyDigest: 'sha256:' + '0'.repeat(64) },
      { paidFrom: grant.issuedAt }, { expiresAt: grant.issuedAt },
      { expiresAt: new Date(Date.now() + 900_000).toISOString() },
      { purchases: [fingerprint(olderDeposit), fingerprint(olderDeposit)] }, { extra: 'unexpected' }
    ]) {
      await writeHistorical(invalid);
      assert.equal(await residencyPublicPaymentAdmitted(historicalCandidate, historicalProof), false);
    }
    await writeFile(historicalFile, '{broken JSON');
    assert.deepEqual(await service.reconcilePublicPayment(newCard.ids, true), { active: true, activated: true },
      'malformed recovery never prevents the ordinary post-cutoff worker');
    await writeHistorical();
    await chmod(historicalFile, 0o644);
    assert.equal(await residencyPublicPaymentAdmitted(historicalCandidate, historicalProof), false);
    await chmod(historicalFile, 0o600);
    assert.equal(await residencyAdmissionOpen(), false, 'owner and legacy entry points remain closed');
    const historicalState = await revisions();
    transactionDetail = transaction => transaction === olderDeposit.transaction
      ? { ...transaction, refundSum: 79_000 } : transaction;
    await assert.rejects(service.reconcilePublicPayment(olderDeposit.ids, true));
    assert.deepEqual(await revisions(), historicalState, 'exact grant does not authorize a refunded payment');
    transactionDetail = undefined;
    assert.equal((await scan()).activated, 2, 'one historical card and one deposit from the exact list');
    for (const item of [historicalCard, olderDeposit]) {
      const restored = await read(item);
      assert.ok(restored);
      assert.equal(restored.revision, 1);
      assert.equal(restored.facts.activeFrom, item.transaction.paymentDate);
      assert.equal(restored.facts.activeTo, item.subscription.expirationDate);
      assert.equal(restored.binding.policyDigest, publication.policyDigest);
    }
    assert.equal(await read(unlistedHistoricalCard), null);
    assert.deepEqual(await revisions(), { mapping: historicalState.mapping + 2, count: historicalState.count + 2 });
    assert.equal((await scan()).activated, 0, 'exact recovery replay is idempotent');
    assert.equal(await db.collection('subscription_instances').countDocuments(), 0);

    const zero = fixturePayment(Date.now() - 15_000);
    Object.assign(zero.transaction, { paymentMethod: 'NO_PAYMENT', toPay: 0, discount: 79000,
      paymentLegs: [], cardPaymentInfo: null });
    zero.transaction.products[0].discount = 79000;
    fixtures.push(zero);
    const zeroBearer = 'Bearer synthetic-replacement';
    buyerByBearer.set(zeroBearer, zero.ids.providerClientId);
    const zeroFacts = normalizeResidencyProviderFacts({ ...zero, ...zero.ids, observedAt: new Date().toISOString() });
    const zeroDigest = legacyZeroBindingDigest({ ...zero.ids, tenantId: actor.tenantId }, zeroFacts, {
      subscriptionTypeId: publication.subscriptionTypeId, policyDigest: publication.policyDigest,
      policyVersion: publication.policyVersion, publicationId: publication.publicationId, mappingId: mapping.mappingId
    });
    const zeroGrant = { version: 1, mode: 'legacy-zero-replacement', tenantId: actor.tenantId,
      policyDigest: publication.policyDigest, issuedAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
      purchases: [zeroDigest] };
    const zeroFile = control + '.legacy-zero-replacement';
    const writeZero = (overrides = {}) =>
      writeFile(zeroFile, JSON.stringify({ ...zeroGrant, ...overrides }), { mode: 0o600 });
    const zeroBefore = await revisions();
    const refreshZero = () => buyerRefresh(zeroBearer, zero);
    const exactAmountError = httpError('RESIDENCY_EXACT_PAYMENT_AMOUNT_MISMATCH');
    await writeZero();
    await assert.rejects(refreshZero(), exactAmountError, 'grant without booking allowlist is insufficient');
    process.env.SUBSCRIPTIONS_RESIDENCY_LEGACY_ZERO_BINDINGS = zeroDigest;
    await publishControl('stop\n');
    await assert.rejects(refreshZero(), exactAmountError);
    await setAuto(commercial);
    for (const invalid of [{ purchases: [fingerprint(zero)] }, { expiresAt: zeroGrant.issuedAt },
      { tenantId: randomUUID() }, { policyDigest: 'sha256:' + '0'.repeat(64) }, { purchases: [zeroDigest, zeroDigest] }]) {
      await writeZero(invalid);
      await assert.rejects(refreshZero(), exactAmountError);
    }
    await writeZero();
    await chmod(zeroFile, 0o644);
    await assert.rejects(refreshZero(), exactAmountError);
    await chmod(zeroFile, 0o600);
    await assert.rejects(buyerRefresh(buyerBearer, zero), httpError('RESIDENCY_SYNC_PROVIDER_UNAVAILABLE'));
    transactionDetail = transaction => transaction === zero.transaction
      ? { ...transaction, refundedAt: new Date().toISOString() } : transaction;
    await assert.rejects(refreshZero(), stoppedError);
    for (const contradiction of [{ paymentLegs: [{ source: 'UNKNOWN', amountKopecks: 1 }] },
      { currency: 'USD' }, { organization: { currency: 'USD' } }, { acquiringRrnCode: 'test-rrn' },
      { products: [{ ...zero.transaction.products[0], type: 'OTHER' }] },
      { products: [{ ...zero.transaction.products[0], currency: 'USD' }] },
      { sum: 0, discount: 0, products: [{ ...zero.transaction.products[0], cost: 0, discount: 0 }] }]) {
      transactionDetail = transaction => transaction === zero.transaction ? { ...transaction, ...contradiction } : transaction;
      await assert.rejects(refreshZero(), exactAmountError);
    }
    transactionDetail = undefined;
    assert.deepEqual(await revisions(), zeroBefore);

    await db.collection('subscription_instances').insertOne({
      tenantId: actor.tenantId, clientSubscriptionId: zero.ids.clientSubscriptionId
    });
    await assert.rejects(refreshZero(), httpError('RESIDENCY_SYNC_OBSERVATION_CHANGED'));
    await db.collection('subscription_instances').deleteOne({ clientSubscriptionId: zero.ids.clientSubscriptionId });
    const conflictingId = randomUUID();
    const observations = db.collection(RESIDENCY_OBSERVATION_COLLECTION);
    await observations.insertOne({ tenantId: actor.tenantId, clientSubscriptionId: conflictingId,
      subscriptionInstanceId: conflictingId, facts: { transactionId: zero.ids.providerTransactionId } });
    await assert.rejects(refreshZero(), httpError('RESIDENCY_SYNC_ACTIVATION_TRANSACTION_ALREADY_BOUND'));
    await observations.deleteOne({ clientSubscriptionId: conflictingId });
    assert.deepEqual(await revisions(), zeroBefore);
    await setAuto({ ...commercial, expiresAt: 'invalid' });
    await assert.rejects(refreshZero(), exactAmountError, 'malformed primary control denies replacement');
    await setAuto({ ...commercial, issuedAt: new Date(Date.now() + 30_000).toISOString() });
    await assert.rejects(refreshZero(), exactAmountError, 'future primary control denies replacement');
    await setAuto({ ...commercial, expiresAt: new Date(Date.now() - 1).toISOString() });
    assert.equal(await residencyPublicPaymentAdmitted({ ...newCard.ids, tenantId: actor.tenantId },
      { phase: 'preflight' }), false, 'the private replacement grant cannot renew tenant-wide activation');
    const [first, retry] = await Promise.all([refreshZero(), refreshZero()]);
    assert.equal(first.context.subscriptionInstanceId, retry.context.subscriptionInstanceId);
    const zeroSaved = await read(zero);
    assert.ok(zeroSaved);
    assert.equal(zeroSaved.facts.activeFrom, zero.transaction.paymentDate);
    assert.equal(zeroSaved.facts.activeTo, zero.subscription.expirationDate);
    assert.equal(zeroSaved.revision, 1);
    assert.equal(zeroSaved.facts.purchaseAmountMinor, 0);
    const groupBenefit = first.context.policy.benefitRules.find(rule => rule.category === 'GROUP_TRAINING');
    assert.equal(groupBenefit?.percentage, 50);
    assert.ok(groupBenefit?.externalEventTypeIds.includes('viva:direction:3685:type:605'));
    await rm(zeroFile);
    assert.equal((await refreshZero()).context.subscriptionInstanceId, zeroSaved.subscriptionInstanceId);
    const replacementQuote = consumer
      ? (await consumer.quote(controller, zero, true, zeroBearer, 550_000)).amount : null;
    if (consumer) assert.equal(replacementQuote, 275_000);
    assert.deepEqual(await revisions(), { mapping: zeroBefore.mapping + 1, count: zeroBefore.count + 1 });
    zero.transaction.refundedAt = new Date().toISOString();
    await assert.rejects(refreshZero(), httpError('RESIDENCY_SYNC_REFUND_OR_PENDING_REFUND'));
    assert.equal((await read(zero))?.facts.eligible, false);

    // Isolate the worker's complimentary cohort from the preceding paid recovery cases.
    const issue = (at: number) => {
      const item = fixturePayment(at);
      Object.assign(item.transaction, { paymentMethod: 'NO_PAYMENT', toPay: 0, discount: 79000,
        paymentLegs: [], cardPaymentInfo: null });
      item.transaction.products[0].discount = 79000;
      return item;
    };
    const gifts = Array.from({ length: 7 }, () => issue(Date.now() - 90_000));
    const excluded = issue(Date.now() - 90_000);
    const fresh = issue(Date.now() - 1000);
    Object.assign(fresh.subscription, { status: 'NEW', activationDate: null, expirationDate: null });
    const purchases = gifts.map(item => legacyZeroBindingDigest({ ...item.ids, tenantId: actor.tenantId },
      normalizeResidencyProviderFacts({ ...item, ...item.ids, observedAt: new Date().toISOString() }), zeroSaved.binding));
    const freeFile = control + '.issued-free';
    const enable = (overrides = {}) => writeFile(freeFile, JSON.stringify({ version: 1, mode: 'bind-issued-free',
      tenantId: actor.tenantId, from: new Date(Date.now() - 45_000).toISOString(), purchases, ...overrides }), { mode: 0o600 });
    fixtures.splice(0, fixtures.length, ...gifts, fresh, excluded);
    const beforeFree = await revisions();
    await setAuto(continuous);
    const runFree = () => new ResidencyPublicPaymentWorker(viva, service)
      .runCycle({ studios: 1, studioId: fixtureStudio, graceMinutes: 5, activate: true });
    await runFree();
    await enable({ tenantId: randomUUID() });
    await runFree();
    await enable({ purchases: purchases.slice(1) });
    await runFree();
    await enable({ from: new Date(Date.now() + 60_000).toISOString() });
    await runFree();
    await enable({ purchases: [...purchases, purchases[0]] });
    await runFree();
    await enable();
    await chmod(freeFile, 0o644);
    await runFree();
    await chmod(freeFile, 0o600);
    await publishControl('stop\n');
    const stoppedFree = await runFree();
    assert.equal(stoppedFree.state, 'INCOMPLETE');
    assert.equal(stoppedFree.freeUnverified, 8);
    await setAuto({ ...continuous, policyDigest: 'sha256:' + '0'.repeat(64) });
    await runFree();
    assert.deepEqual(await revisions(), beforeFree);
    await setAuto(continuous);
    const giftBuyer = 'Bearer synthetic-gift';
    buyerByBearer.set(giftBuyer, fresh.ids.providerClientId);
    await assert.rejects(buyerRefresh(giftBuyer, fresh), exactAmountError);
    notYetIssued.add(fresh.ids.clientSubscriptionId);
    const delayed = await runFree();
    assert.equal(delayed.freeUnverified, 1);
    assert.equal(delayed.freeBound, 7);
    assert.equal(delayed.state, 'INCOMPLETE');
    notYetIssued.delete(fresh.ids.clientSubscriptionId);
    const originalPersist = repo.persist.bind(repo);
    let lostAck = false;
    repo.persist = async (...args) => {
      const result = await originalPersist(...args);
      lostAck = true;
      throw Error('simulated lost response after commit ' + result.revision);
    };
    const observed = await runFree();
    repo.persist = originalPersist;
    assert.equal(lostAck, true);
    assert.equal(observed.freeVerified, 8);
    assert.equal(observed.freeBound, 1);
    assert.equal(observed.freeExcluded, 1);
    assert.equal(observed.confirmedPayments, 0);
    assert.equal(observed.activated, 0);
    for (const item of [...gifts, fresh]) {
      const saved = await read(item);
      assert.equal(saved?.revision, 1);
      assert.equal(saved?.facts.activeFrom, item.transaction.paymentDate);
      assert.deepEqual(saved?.binding, zeroSaved.binding);
    }
    assert.equal(await read(excluded), null);
    assert.equal((await runFree()).freeBound, 0);
    assert.deepEqual(await revisions(), { mapping: beforeFree.mapping + 8, count: beforeFree.count + 8 });
    await publishControl('stop\n');
    await rm(freeFile);
    await assert.rejects(buyerRefresh(giftBuyer, fresh), exactAmountError);
    await enable({ mode: 'read-issued-free' });
    const giftRules = (await buyerRefresh(giftBuyer, fresh)).context.policy.benefitRules;
    assert.equal(giftRules.find(rule => rule.category === 'GAME')?.percentage, 30);
    assert.equal(giftRules.find(rule => rule.category === 'GROUP_TRAINING')?.percentage, 50);
    identity.authorizeResidencyTournamentRead = async () => identity.residencyBackgroundIdentity(fresh.ids.providerClientId);
    fresh.subscription.visitsLeft = 30;
    const giftSelector = { tenantId: actor.tenantId, clientId: fresh.ids.providerClientId,
      clientSubscriptionId: fresh.ids.clientSubscriptionId };
    assert.equal((await service.readFprV5TournamentRight(giftBuyer, giftSelector)).purchasedAt,
      Date.parse(fresh.transaction.paymentDate));
    fresh.transaction.refundSum = 1;
    await assert.rejects(service.readFprV5TournamentRight(giftBuyer, giftSelector),
      httpError('RESIDENCY_7291_INSTANCE_UNVERIFIED'));
    await assert.rejects(buyerRefresh(giftBuyer, fresh), httpError('RESIDENCY_SYNC_REFUND_OR_PENDING_REFUND'));
    await rm(freeFile);

    const newPayment = fixturePayment(Date.now() - 1000);
    fixtures.push(newPayment);
    const newOrder = () => service.reconcilePublicPayment(newPayment.ids, true);
    await setAuto(continuous);
    assert.deepEqual(await newOrder(), { active: true, activated: true });
    assert.deepEqual(await newOrder(), { active: true, activated: false });
    await publishControl('stop\n');
    assert.deepEqual(await newOrder(), { active: true, activated: false });

    // The customer's first quote and checkout return race on the same renewal.
    const renewal = fixturePayment(Date.now() - 500, newPayment.ids.providerClientId);
    Object.assign(renewal.subscription, { status: 'NEW', activationDate: null, expirationDate: null });
    fixtures.push(renewal);
    buyerByBearer.set(buyer, renewal.ids.providerClientId);
    await assert.rejects(buyerRefresh(buyer, renewal), stoppedError);
    const beforeRenewal = await revisions();
    await setAuto(continuous);
    const [context, receipt] = await Promise.all([
      buyerRefresh(buyer, renewal), service.reconcilePublicPayment(renewal.ids, true, true)
    ]);
    assert.equal(receipt.active, true);
    assert.equal(context.context.instance.state, 'ACTIVE');
    assert.equal(context.context.clientSubscriptionId, renewal.ids.clientSubscriptionId);
    assert.equal((await read(renewal))?.revision, 1);
    assert.equal((await read(newPayment))?.revision, 1);
    assert.deepEqual(await revisions(), { mapping: beforeRenewal.mapping + 1, count: beforeRenewal.count + 1 });
    await publishControl('stop\n');
    assert.equal((await buyerRefresh(buyer, renewal)).context.instance.state, 'ACTIVE');

    const split = fixturePayment(Date.now() - 500);
    Object.assign(split.transaction, { transactionFormat: 'SUBSCRIPTION', deposit: 50000, toPay: 29000,
      possibleDoublePayment: false, promoUsageOverLimit: false, transactionRefunds: [],
      cardPaymentInfo: { status: 'CONFIRMED' },
      paymentLegs: [{ source: 'DEPOSIT', amountKopecks: 50000 }, { source: 'CARD_ONLINE', amountKopecks: 29000 }] });
    fixtures.push(split);
    buyerByBearer.set(depositBuyer, split.ids.providerClientId);
    await assert.rejects(buyerRefresh(depositBuyer, split), stoppedError);
    assert.equal(await read(split), null);
    await setAuto(continuous);
    assert.equal((await buyerRefresh(depositBuyer, split)).context.instance.state, 'ACTIVE');
    assert.equal((await read(split))?.facts.purchaseAmountMinor, 79000);
    assert.deepEqual(await service.reconcilePublicPayment(split.ids, true), { active: true, activated: false });
    assert.equal((await read(split))?.revision, 1);
    await publishControl('stop\n');
    assert.equal((await buyerRefresh(depositBuyer, split)).context.instance.state, 'ACTIVE');
    split.transaction.refundSum = 1;
    await assert.rejects(buyerRefresh(depositBuyer, split), httpError('RESIDENCY_SYNC_REFUND_OR_PENDING_REFUND'));
    assert.equal((await read(split))?.facts.eligible, false);

    console.log(JSON.stringify({ result: 'PASS', amountMinor: 79000, currency: 'RUB',
      source: 'synthetic Viva DTO via real VivaAdminService GET reader', buyerBeforeQuotes: 'worker observation',
      stop: { pendingPreserved: true, noNewAdmissionWrites: true, existingQuoteAndReadback: true, durableRefund: true,
        scopedRecoveryIssuedSevenExactlyOnce: true, eighthBlocked: true, ordinaryWriterBlocked: true,
        preCutoffCommitWithLostAckRecovered: true, retryAfterCutoffBlocked: true },
      autoactivation: { exactCanary: true, tenantCutoff: true, policyPinned: true, onlyWorker: true,
        noUnpaidOrRefunded: true, confirmedCard: true, deniedCardCases: cardCases.length, freshCardEvidence: true,
        alternateAdmissionModesFailClosed: true, ineligibleObservationPreserved: true,
        originalTerm: true, restartReplay: true, restoredStop: true },
      deposit: { originalTerm: true, deniedCases: depositCases.length, freshEvidence: true, historicalDefaultsToDenied: true,
        workerOnly: true, scopedAutoactivationOnly: true, buyerAndResidentDayReadbackInStop: true,
        buyerReadbackWithLegacyFlag: true, durableRefund: true },
      historical: { exactCardAndDeposit: true, originalTerm: true, ordinaryAutoactivationPreserved: true,
        stopRevokes: true, refundExcluded: true, replayIdempotent: true },
      zeroReplacement: { exactOwnerAndGrant: true, originalTerm: true, singleObservation: true,
        refundExcluded: true, groupDiscountPercent: 50, groupQuoteMinor: replacementQuote },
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
