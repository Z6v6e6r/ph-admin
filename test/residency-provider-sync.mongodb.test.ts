import 'reflect-metadata';
import * as assert from 'node:assert/strict';
import { MongoClient } from 'mongodb';
import { ResidencyObservationRepository, ResidencyBindingSnapshot } from '../src/subscriptions/residency-observation.repository';
import { RESIDENCY_OBSERVATION_COLLECTION, RESIDENCY_OBSERVATION_INDEXES,
  normalizeResidencyProviderFacts, residencyDigest, residencyInstanceId, StoredResidencyObservation } from '../src/subscriptions/residency-provider-observation';
import { CheckoutRecovery } from '../src/subscriptions/checkout-recovery';
import { SubscriptionsRepository, SUBSCRIPTION_RUNTIME_REQUIRED_INDEXES } from '../src/subscriptions/subscriptions.repository';
import { bindingFixture, providerFixture, actor } from './residency-provider-sync.test';
import { VivaAdminService } from '../src/integrations/viva/viva-admin.service';
import { RESIDENCY_PRODUCT_ID } from '../src/subscriptions/residency-booking-policy';
import { ResidencyProviderSyncService } from '../src/subscriptions/residency-provider-sync.service';
import { ResidencyPublicPaymentWorker } from '../src/subscriptions/residency-public-payment.worker';
import { SubscriptionRuntimeContextService } from '../src/subscriptions/subscription-runtime-context.service';
import { computeSubscriptionRuntimeProjectionDigest } from '../src/subscriptions/subscription-runtime-contracts';
import { buildSubscriptionProjectionFence } from '../src/subscriptions/subscription-projection-fence';
import { ResidencyQuoteContextService } from '../src/subscriptions/residency-quote-context.service';

async function main() {
  const uri = process.env.RESIDENCY_TEST_MONGO_URI;
  if (!uri || !/^mongodb:\/\/127\.0\.0\.1:\d+\//.test(uri)) throw Error('Explicit localhost replica-set test URI required');
  const dbName = 'residency_jit_test_' + process.pid + '_' + Date.now();
  const oldUri = process.env.SUBSCRIPTIONS_MONGODB_URI, oldDb = process.env.SUBSCRIPTIONS_MONGODB_DB;
  const oldStudio = process.env.SUBSCRIPTIONS_RESIDENCY_QUOTE_CONTEXT_STUDIO_ID;
  process.env.SUBSCRIPTIONS_MONGODB_URI = uri; process.env.SUBSCRIPTIONS_MONGODB_DB = dbName;
  const client = new MongoClient(uri); await client.connect(); const db = client.db(dbName);
  let cases = 0, serial = 0;
  let purchaseTime = new Date(Date.now() - 3600000).toISOString();
  const stamp = () => new Date(Date.now() - 2000 + serial++).toISOString();
  let repo = new ResidencyObservationRepository();
  async function seed() {
    await repo.onModuleDestroy(); await db.dropDatabase(); repo = new ResidencyObservationRepository();
    for (const [name, indexes] of [
      ['subscription_provider_mappings', SUBSCRIPTION_RUNTIME_REQUIRED_INDEXES.mappings],
      ['subscription_policy_publications', SUBSCRIPTION_RUNTIME_REQUIRED_INDEXES.publications],
      ['subscription_projection_fences', SUBSCRIPTION_RUNTIME_REQUIRED_INDEXES.projectionFences],
      [RESIDENCY_OBSERVATION_COLLECTION, RESIDENCY_OBSERVATION_INDEXES]
    ] as const) for (const index of indexes) {
      const { key, ...options } = index; await db.collection(name).createIndex(key, options);
    }
    purchaseTime = new Date(Date.now() - 3600000).toISOString();
    const b = bindingFixture(), effective = new Date(Date.now() - 2 * 86400000).toISOString();
    const p = b.publications[0]; p.effectiveAt = effective; p.publishedAt = effective; p.runtimeProjection.effectiveAt = effective;
    p.policyDigest = computeSubscriptionRuntimeProjectionDigest(p.runtimeProjection);
    Object.assign(b.mapping, { verifiedAt: effective, createdAt: effective, updatedAt: effective });
    b.fence = buildSubscriptionProjectionFence({ mapping: b.mapping, publication: p, previous: null });
    await db.collection('subscription_provider_mappings').insertOne(b.mapping);
    await db.collection('subscription_policy_publications').insertMany(b.publications);
    await db.collection('subscription_projection_fences').insertOne(b.fence);
    return repo.binding(actor.tenantId);
  }
  function observation(b: ResidencyBindingSnapshot, options: { clientId?: string; subscriptionId?: string; at?: string; status?: string; paymentDate?: string } = {}): StoredResidencyObservation {
    const at = options.at || stamp(), clientId = options.clientId || actor.providerClientId;
    const subscriptionId = options.subscriptionId || 'subscription:residency-test';
    const fixture = providerFixture(); fixture.subscription.subscriptionId = subscriptionId; fixture.transaction.client.id = clientId;
    fixture.subscription.purchaseDate = purchaseTime; fixture.subscription.activationDate = purchaseTime;
    fixture.subscription.expirationDate = new Date(Date.parse(purchaseTime) + 30 * 86400000).toISOString();
    fixture.transaction.paymentDate = options.paymentDate || purchaseTime;
    if (options.status) fixture.subscription.status = options.status;
    const facts = normalizeResidencyProviderFacts({ ...fixture, providerClientId: clientId, clientSubscriptionId: subscriptionId,
      observedAt: new Date().toISOString() });
    const p = b.publications[0];
    return { schemaVersion: 1, sourceKind: 'VIVA_OWNED_SUBSCRIPTION_READ', subscriptionInstanceId: residencyInstanceId(actor.tenantId, subscriptionId),
      tenantId: actor.tenantId, providerClientId: clientId, clientSubscriptionId: subscriptionId, clientRefHash: actor.clientRefHash,
      facts, binding: { subscriptionTypeId: p.subscriptionTypeId, policyVersion: p.policyVersion, policyDigest: p.policyDigest,
        publicationId: p.publicationId, mappingId: p.mappingId }, evidence: { instanceObservedAt: at, productObservedAt: at,
        sourceDigest: facts.sourceDigest, productEvidenceRef: 'evidence:product:' + serial, mappingRevision: b.mapping.revision + 1 },
      revision: 1, createdAt: at, updatedAt: at, refreshId: residencyDigest({ at, serial, clientId, subscriptionId, revision: b.mapping.revision }) };
  }
  async function mappingRevision() { return (await db.collection('subscription_provider_mappings').findOne({}))!.revision; }
  try {
    let b = await seed(), o = observation(b);
    const first = await repo.persist(b, o);
    assert.equal(first.revision, 1); assert.equal(await mappingRevision(), 2);
    assert.deepEqual(await repo.read(actor.tenantId, o.clientSubscriptionId, Date.now() + 5000), first);
    assert.equal(await repo.read('tenant:foreign', o.clientSubscriptionId, Date.now() + 5000), null);
    assert.equal(await repo.read(actor.tenantId, 'subscription:foreign', Date.now() + 5000), null);
    assert.equal(await mappingRevision(), 2);
    const fence = await db.collection('subscription_projection_fences').findOne({});
    assert.equal(fence!.binding.mappingRevision, 2); assert.equal(fence!.bindingRevision, 2); assert.equal(fence!.lastProjectorReconciliationDigest, null); cases++;

    process.env.SUBSCRIPTIONS_RESIDENCY_QUOTE_CONTEXT_STUDIO_ID = 'studio:fixture';
    const source = providerFixture();
    source.subscription.purchaseDate = purchaseTime;
    source.subscription.activationDate = purchaseTime;
    source.subscription.expirationDate = new Date(Date.parse(purchaseTime) + 30 * 86400000).toISOString();
    source.transaction.paymentDate = purchaseTime;
    source.instanceObservedAt = source.productObservedAt = new Date().toISOString();
    const catalogCollections = ['subscription_provider_mappings', 'subscription_policy_publications',
      'subscription_projection_fences', RESIDENCY_OBSERVATION_COLLECTION];
    const snapshot = () => Promise.all(catalogCollections.map(name => db.collection(name).find().toArray()));
    const original = await snapshot();
    const identity = { authorizeResidencyQuote: async () => actor } as SubscriptionRuntimeContextService;
    const viva: Pick<VivaAdminService, 'readResidencyQuoteEvidence'> = { readResidencyQuoteEvidence: async () => source };
    const quote = await new ResidencyQuoteContextService(identity, repo, viva as VivaAdminService).read(undefined, undefined,
      { clientSubscriptionId: first.clientSubscriptionId });
    assert.equal(quote.context.subscriptionInstanceId, first.subscriptionInstanceId);
    assert.equal(quote.context.evidence.mappingRevision, 2);
    assert.equal(quote.context.evidence.instanceRevision, 1);
    assert.deepEqual(await snapshot(), original);
    assert.deepEqual(await db.listCollections({ name: 'subscription_instances' }).toArray(), []);
    assert.equal(await repo.quoteObservation({ tenantId: actor.tenantId, providerClientId: 'client:foreign',
      clientSubscriptionId: first.clientSubscriptionId }, Date.now() + 1000), null);
    cases++;

    const replay = await repo.persist(b, o); assert.deepEqual(replay, first); assert.equal(await mappingRevision(), 2); cases++;
    b = await repo.binding(actor.tenantId); const fresh = observation(b);
    const updated = await repo.persist(b, fresh); assert.equal(updated.revision, 2); assert.equal(updated.createdAt, first.createdAt); cases++;
    b = await repo.binding(actor.tenantId);
    await assert.rejects(repo.persist(b, observation(b, { at: first.evidence.instanceObservedAt }))); assert.equal(await mappingRevision(), 3); cases++;
    const foreign = observation(b, { clientId: 'client:foreign' });
    await assert.rejects(repo.persist(b, foreign)); assert.equal(await mappingRevision(), 3); cases++;

    // Sub-ms edits must not silently rebind/extend the same issuance even when the v1 ms timestamp is identical.
    b = await seed();
    const paidRaw = purchaseTime.replace('Z', '001Z');
    const originalPaid = await repo.persist(b, observation(b, { paymentDate: paidRaw }));
    b = await repo.binding(actor.tenantId);
    const originalFence = await db.collection('subscription_projection_fences').findOne({});
    const repriced = observation(b, { paymentDate: paidRaw });
    repriced.facts.purchaseAmountMinor = 71100;
    await assert.rejects(repo.persist(b, repriced, Date.now() + 5000, true, { funding: 'promo-card' }),
      (e: any) => e.getResponse?.().code === 'RESIDENCY_SYNC_IMMUTABLE_PURCHASE_CHANGED');
    assert.equal(await mappingRevision(), 2);
    assert.deepEqual(await db.collection('subscription_projection_fences').findOne({}), originalFence);
    assert.equal((await db.collection(RESIDENCY_OBSERVATION_COLLECTION).findOne({}))!.facts.purchaseAmountMinor, 79000);
    cases++;
    for (const paymentDate of [purchaseTime.replace('Z', '002Z'), paidRaw.replace('Z', '+00:00')]) {
      const edited = observation(b, { paymentDate });
      assert.equal(edited.facts.purchasedAt, originalPaid.facts.purchasedAt);
      await assert.rejects(repo.persist(b, edited), (e: any) => e.getResponse?.().code === 'RESIDENCY_SYNC_IMMUTABLE_PURCHASE_CHANGED');
      assert.equal(await mappingRevision(), 2);
      assert.deepEqual(await db.collection('subscription_projection_fences').findOne({}), originalFence);
      const saved = await db.collection(RESIDENCY_OBSERVATION_COLLECTION).findOne({});
      assert.equal(saved!.facts.paymentDateRaw, paidRaw); assert.equal(saved!.revision, 1); cases++;
    }

    b = await seed(); const a = observation(b), z = observation(b);
    const race = await Promise.allSettled([repo.persist(b, a), repo.persist(b, z)]);
    assert.equal(race.filter(x => x.status === 'fulfilled').length, 1); assert.equal(await mappingRevision(), 2);
    assert.equal(await db.collection(RESIDENCY_OBSERVATION_COLLECTION).countDocuments(), 1); cases++;
    b = await repo.binding(actor.tenantId);
    await repo.persist(b, observation(b, { clientId: 'client:second', subscriptionId: 'subscription:second' }));
    assert.equal(await db.collection(RESIDENCY_OBSERVATION_COLLECTION).countDocuments(), 2); cases++;

    b = await seed(); await repo.persist(b, observation(b));
    b = await repo.binding(actor.tenantId); const held = await repo.persist(b, observation(b, { status: 'HOLD' }));
    assert.equal(held.facts.eligible, false); assert.equal(held.facts.providerStatus, 'HOLD'); cases++;
    b = await repo.binding(actor.tenantId); const resumed = await repo.persist(b, observation(b));
    assert.equal(resumed.facts.eligible, true); assert.equal(resumed.revision, 3); cases++;

    b = await seed(); const one = observation(b), two = observation(b, { clientId: 'client:second', subscriptionId: 'subscription:second' });
    const sharedRace = await Promise.allSettled([repo.persist(b, one), repo.persist(b, two)]);
    assert.equal(sharedRace.filter(r => r.status === 'fulfilled').length, 1);
    const rejected = sharedRace[0].status === 'rejected' ? one : two;
    b = await repo.binding(actor.tenantId);
    await repo.persist(b, observation(b, { clientId: rejected.providerClientId, subscriptionId: rejected.clientSubscriptionId }));
    assert.equal(await db.collection(RESIDENCY_OBSERVATION_COLLECTION).countDocuments(), 2); cases++;

    b = await seed(); o = observation(b);
    await db.collection('subscription_policy_publications').updateOne({}, { $set: { state: 'DISABLED_FOR_NEW_OPERATIONS' } });
    await assert.rejects(repo.persist(b, o)); assert.equal(await mappingRevision(), 1);
    assert.equal(await db.collection(RESIDENCY_OBSERVATION_COLLECTION).countDocuments(), 0); cases++;

    b = await seed(); o = observation(b);
    const nativeDb = (repo as any).db, originalCollection = nativeDb.collection.bind(nativeDb);
    nativeDb.collection = (name: string) => {
      const collection = originalCollection(name);
      if (name !== RESIDENCY_OBSERVATION_COLLECTION) return collection;
      return new Proxy(collection, { get(target, key) {
        if (key === 'insertOne') return async () => { throw Error('SYNTHETIC_OBSERVATION_INSERT_FAILURE'); };
        const value = Reflect.get(target, key); return typeof value === 'function' ? value.bind(target) : value;
      } });
    };
    await assert.rejects(repo.persist(b, o)); nativeDb.collection = originalCollection;
    assert.equal(await mappingRevision(), 1); assert.equal((await db.collection('subscription_projection_fences').findOne({}))!.bindingRevision, 1);
    assert.equal(await db.collection(RESIDENCY_OBSERVATION_COLLECTION).countDocuments(), 0); cases++;

    b = await seed(); o = observation(b);
    async function commitLostResponse(afterCommit?: () => Promise<void>) {
      const nativeClient = (repo as any).client, start = nativeClient.startSession.bind(nativeClient);
      nativeClient.startSession = (...args: any[]) => {
        const session = start(...args), withTransaction = session.withTransaction.bind(session);
        session.withTransaction = async (...txArgs: any[]) => {
          await withTransaction(...txArgs); nativeClient.startSession = start;
          if (afterCommit) await afterCommit();
          throw Error('SYNTHETIC_COMMIT_REPLY_LOST');
        };
        return session;
      };
    }
    await commitLostResponse(); const recovered = await repo.persist(b, o);
    assert.equal(recovered.refreshId, o.refreshId); assert.equal(await mappingRevision(), 2); cases++;

    b = await seed(); o = observation(b);
    await commitLostResponse(async () => { const newer = await repo.binding(actor.tenantId); await repo.persist(newer, observation(newer)); });
    await assert.rejects(repo.persist(b, o)); assert.equal(await mappingRevision(), 3); cases++;

    b = await seed(); o = observation(b);
    await commitLostResponse(async () => { await db.collection(RESIDENCY_OBSERVATION_COLLECTION).updateOne({}, { $set: { 'facts.purchaseAmountMinor': 1 } }); });
    await assert.rejects(repo.persist(b, o)); cases++;

    b = await seed(); o = observation(b);
    o.evidence.instanceObservedAt = new Date(Date.now() - 31000).toISOString();
    await assert.rejects(repo.persist(b, o)); assert.equal(await mappingRevision(), 1); cases++;
    o = observation(b); o.evidence.productObservedAt = new Date(Date.now() + 10000).toISOString();
    await assert.rejects(repo.persist(b, o)); assert.equal(await mappingRevision(), 1); cases++;
    await seed();
    const keys = {
      SUBSCRIPTIONS_RUNTIME_CONTRACTS_ENABLED: 'true',
      SUBSCRIPTIONS_RESIDENCY_SYNC_ENABLED: 'true',
      SUBSCRIPTIONS_RESIDENCY_BOOKING_CONTEXT_ENABLED: 'true',
      SUBSCRIPTIONS_RUNTIME_CONTEXT_ENABLED: 'true',
      SUBSCRIPTIONS_RESIDENCY_SYNC_STUDIO_ID: 'studio:synthetic',
      SUBSCRIPTIONS_RUNTIME_TENANT_ID: actor.tenantId,
      SUBSCRIPTIONS_RUNTIME_HASH_PEPPER: 'p'.repeat(64),
      SUBSCRIPTIONS_RUNTIME_CONTEXT_MAX_STALENESS_SECONDS: '60',
      SUBSCRIPTIONS_RESIDENCY_PUBLIC_SCAN_MODE: 'activate',
      SUBSCRIPTIONS_RESIDENCY_PUBLIC_EXACT_PAYMENT: 'true'
    };
    const oldSettings = Object.fromEntries(Object.keys(keys).map(key => [key, process.env[key]]));
    Object.assign(process.env, keys);
    const previousFetch = globalThis.fetch;
    try {
      const viva = new VivaAdminService();
      Object.assign(viva, { requireAccessToken: async () => 'fixture-in-process',
        getResolvedSettings: async () => ({ config: { baseUrl: 'https://api.vivacrm.ru' } }) });
      const clientId = 'aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa';
      const transactionId = 'bbbbbbbb-1111-4111-8111-bbbbbbbbbbbb';
      const clientSubscriptionId = 'cccccccc-1111-4111-8111-cccccccccccc';
      const secondTransaction = 'dddddddd-1111-4111-8111-dddddddddddd';
      const fixture = providerFixture();
      const tx = { ...fixture.transaction, id: transactionId, client: { id: clientId }, paymentMethod: 'SMS',
        deposit: 0, possibleDoublePayment: false, transactionRefunds: [], paymentLegs: [{ source: 'CARD_ONLINE', amountKopecks: 79_000 }],
        cardPaymentInfo: { status: 'CONFIRMED' },
        products: [{ ...fixture.transaction.products[0], type: 'SUBSCRIPTION' }],
        createDate: new Date(Date.now() - 60 * 86400000).toISOString() };
      const subscriptions: Record<string, unknown>[] = [];
      const second = { ...tx, id: secondTransaction };
      let status = 'UNPAID', includeSecond = false, partial = false;
      const product = { id: RESIDENCY_PRODUCT_ID, productType: 'SUBSCRIPTION', validityDays: 30,
        hasStudioLimitation: false, availableStudios: [] };
      const page = (rows: unknown[]) => ({ content: rows, number: 0,
        numberOfElements: rows.length, totalElements: rows.length, totalPages: rows.length ? 1 : 0, last: true });
      globalThis.fetch = (async (url: string, init: RequestInit) => {
        const parsed = new URL(url);
        assert.equal(parsed.origin, 'https://api.vivacrm.ru');
        assert.equal(init.method, 'GET');
        const path = parsed.pathname;
        let body: unknown;
        if (path === '/api/v1/studios') body = page([{ id: 'studio:synthetic' }]);
        else if (path === '/api/v1/transactions') {
          assert.equal(parsed.searchParams.get('productIds'), RESIDENCY_PRODUCT_ID);
          assert.equal(parsed.searchParams.has('status'), false);
          assert.equal(parsed.searchParams.has('dateFrom'), false);
          body = page([{ ...tx, status }, ...(includeSecond ? [second] : [])]);
          if (partial) body = { ...(body as object), totalElements: 10 };
        } else if (path === '/api/v1/transactions/' + transactionId) body = { ...tx, status };
        else if (path === '/api/v1/transactions/' + secondTransaction) body = second;
        else if (path === '/api/v1/clients/' + clientId + '/subscriptions') body = page(subscriptions);
        else if (path === '/api/v1/products/subscriptions/' + RESIDENCY_PRODUCT_ID) body = product;
        else assert.fail('unexpected Viva route');
        const response = new Response(JSON.stringify(body));
        Object.defineProperty(response, 'url', { value: url });
        return response;
      }) as typeof fetch;

      const runtime = new SubscriptionsRepository();
      Object.assign(runtime, { db, connectReadOnly: async () => undefined });
      const identity = new SubscriptionRuntimeContextService({} as never, runtime);
      identity.residencyWorkerProjectionExists = async () => false;
      const newOwner = () => new ResidencyProviderSyncService(identity, repo, viva);
      const newWorker = () => new ResidencyPublicPaymentWorker(viva, newOwner());
      const scan = (worker = newWorker(), activate = true) => worker.runCycle({
        studios: 1, studioId: 'studio:synthetic', graceMinutes: 5, activate
      });
      assert.equal((await scan()).confirmedPayments, 0);
      assert.equal(await mappingRevision(), 1); cases++;

      status = 'PAID';
      tx.paymentDate = new Date(Date.now() - 15 * 60_000).toISOString();
      second.paymentDate = tx.paymentDate;
      const missing = await scan();
      assert.equal(missing.noIssuedInstance, 1);
      assert.equal(missing.paidWithoutRights, 1);
      assert.equal(missing.state, 'ALERT'); cases++;

      subscriptions.push({ ...fixture.subscription, subscriptionId: clientSubscriptionId, transactionId, clientId });
      const monitor = await scan(newWorker(), false);
      assert.equal(monitor.paidWithoutRights, 1);
      assert.equal(await mappingRevision(), 1); cases++;

      subscriptions.push({ ...subscriptions[0], subscriptionId: 'eeeeeeee-1111-4111-8111-eeeeeeeeeeee' });
      assert.equal((await scan()).unverified, 1);
      subscriptions.pop();
      tx.client.id = 'another-client';
      subscriptions[0].clientId = clientId;
      // Discovery and owned coverage still disagree about the client.
      assert.equal((await scan()).unverified, 1);
      tx.client.id = clientId;
      tx.toPay = 78000;
      assert.equal((await scan()).unverified, 1);
      tx.toPay = 79000;
      const originalCreatedAt = tx.createDate;
      tx.createDate = new Date(Date.parse(tx.paymentDate) + 1).toISOString();
      assert.equal((await scan()).unverified, 1);
      tx.createDate = originalCreatedAt;
      assert.equal(await mappingRevision(), 1); cases++;

      partial = true;
      assert.equal((await scan()).state, 'INCOMPLETE_SCAN');
      assert.equal(await mappingRevision(), 1);
      partial = false; cases++;

      await db.collection('subscription_instance_projector_checkpoints').insertOne({
        tenantId: actor.tenantId, providerProductId: RESIDENCY_PRODUCT_ID
      });
      assert.equal((await scan()).unverified, 1);
      assert.equal(await mappingRevision(), 1);
      await db.collection('subscription_instance_projector_checkpoints').deleteMany({});
      cases++;

      const persist = repo.persist.bind(repo);
      repo.persist = async (...args) => {
        await persist(...args);
        throw Error('SYNTHETIC_OWNER_RESPONSE_LOST');
      };
      const first = await scan();
      repo.persist = persist;
      assert.equal(first.activeRights, 1);
      assert.equal(first.paidWithoutRights, 0);
      assert.equal(await mappingRevision(), 2);
      const saved = await repo.read(actor.tenantId, clientSubscriptionId, Date.now() + 5000);
      assert.ok(saved);
      assert.equal(saved.providerClientId, clientId);
      assert.equal(saved.facts.transactionId, transactionId);
      assert.equal(saved.facts.activeFrom, tx.paymentDate);
      assert.equal(Date.parse(saved.facts.activeTo!), Date.parse(tx.paymentDate) + 30 * 86400000);
      assert.equal(saved.binding.policyVersion, 2); cases++;

      await repo.onModuleDestroy();
      repo = new ResidencyObservationRepository();
      // Use the isolated test DB for both the durable watch queue and the ordinary projection.
      const checkout = new CheckoutRecovery(viva, {} as never);
      Object.assign(checkout, { db: () => db });
      const resume = () => scan(new ResidencyPublicPaymentWorker(viva, newOwner(), checkout));
      const restarted = await resume();
      assert.equal(restarted.settledPayments, 1);
      const queue = db.collection<{ _id: string; offer: string; state: string; open: boolean }>('lk_checkout_review_v1');
      await queue.insertOne({ _id: transactionId, offer: 'residency', state: 'paid-review', open: true });
      assert.equal((await resume()).settledPayments, 0);
      await queue.updateOne({ _id: transactionId }, { $set: { state: 'paid', open: false } });
      assert.equal((await resume()).settledPayments, 1);
      const instance = { tenantId: actor.tenantId, clientSubscriptionId };
      await db.collection('subscription_instances').insertOne({ ...instance });
      assert.equal((await resume()).settledPayments, 0);
      await db.collection('subscription_instances').deleteOne(instance);
      assert.equal(restarted.activeRights, 1);
      assert.equal(restarted.activated, 0);
      assert.equal(await mappingRevision(), 2);
      assert.equal(await db.collection(RESIDENCY_OBSERVATION_COLLECTION).countDocuments(), 1);
      assert.equal(await db.collection('subscription_instances').countDocuments(), 0); cases++;

      includeSecond = true;
      const competing = await resume();
      assert.equal(competing.settledPayments, 1);
      assert.equal(competing.activeRights, 1);
      assert.equal(competing.paidWithoutRights, 1);
      assert.equal(competing.competingClients, 1); cases++;

      includeSecond = false;
      for (const reversal of [{ processingStatus: 'CANCELLED' }, { transactionRefunds: [{ status: 'PENDING' }] }]) {
        Object.assign(tx, reversal);
        assert.equal((await resume()).confirmedPayments, 0);
        Object.keys(reversal).forEach(key => delete tx[key]);
      }
      assert.equal(await mappingRevision(), 2); cases++;

      await seed();
      Reflect.deleteProperty(tx, 'paymentLegs');
      Reflect.deleteProperty(tx, 'cardPaymentInfo');
      identity.authorizeResidencyRefresh = async () => identity.residencyBackgroundIdentity(clientId);
      const buyerRefresh = () => newOwner().refresh('Bearer synthetic', 'synthetic', { clientSubscriptionId });
      const firstBuyerRefresh = await buyerRefresh();
      const buyerObservation = await repo.read(actor.tenantId, clientSubscriptionId, Date.now() + 5000);
      assert.ok(buyerObservation);
      assert.equal(buyerObservation.facts.purchaseAmountMinor, 79_000);
      assert.equal(firstBuyerRefresh.context.evidence.publicationId, buyerObservation.binding.publicationId);
      assert.equal(await mappingRevision(), 2);
      cases++;

      const repeatedBuyerRefresh = await buyerRefresh();
      assert.ok(Date.parse(repeatedBuyerRefresh.observedAt) > Date.parse(firstBuyerRefresh.observedAt));
      assert.equal(repeatedBuyerRefresh.context.evidence.instanceRevision, buyerObservation.revision);
      assert.equal(repeatedBuyerRefresh.context.evidence.publicationId, buyerObservation.binding.publicationId);
      assert.deepEqual(await repo.read(actor.tenantId, clientSubscriptionId, Date.now() + 5000), buyerObservation);
      assert.equal(await db.collection(RESIDENCY_OBSERVATION_COLLECTION).countDocuments(), 1);
      assert.equal(await mappingRevision(), 2);
      cases++;

      Object.assign(tx, { refundSum: 79_000 });
      await assert.rejects(buyerRefresh(),
        (error: any) => error.getResponse?.().code === 'RESIDENCY_SYNC_REFUND_OR_PENDING_REFUND');
      const reversedBuyerObservation = await repo.read(actor.tenantId, clientSubscriptionId, Date.now() + 5000);
      assert.ok(reversedBuyerObservation);
      assert.equal(reversedBuyerObservation.facts.eligible, false);
      assert.equal(reversedBuyerObservation.facts.transactionId, buyerObservation.facts.transactionId);
      assert.equal(reversedBuyerObservation.providerClientId, buyerObservation.providerClientId);
      assert.deepEqual(reversedBuyerObservation.binding, buyerObservation.binding);
      assert.equal(await mappingRevision(), 3);
      Reflect.deleteProperty(tx, 'refundSum');
      cases++;

      // A budget split resumes the confirmed cohort before starting another provider list scan.
      const resumeViva = {
        scans: 0,
        reads: [] as string[],
        async scanResidencyTransactions() {
          this.scans += 1;
          // Spend 160 s across discovery and the first GET, keeping each within its deadline.
          clock += 140_000;
          return [{ clientId, transactionId }, { clientId, transactionId: secondTransaction }];
        },
        async readResidencyPaymentCandidate(reference: { transactionId: string }) {
          this.reads.push(reference.transactionId);
          clock += 20_000;
          return { paidAt: clock - 20 * 60_000, until: clock + 86400000, clientSubscriptionId: null,
            eligible: false, reversed: false };
        }
      };
      const timerWorker = new ResidencyPublicPaymentWorker(resumeViva as unknown as VivaAdminService, newOwner());
      const now = Date.now;
      let clock = now();
      Date.now = () => clock;
      try {
        const partial = await scan(timerWorker, false);
        assert.equal(partial.state, 'IN_PROGRESS');
        assert.equal(partial.remainingPayments, 1);
        const complete = await scan(timerWorker, false);
        assert.equal(complete.state, 'ALERT');
        assert.equal(complete.paidWithoutRights, 2);
        assert.equal(complete.competingClients, 1);
        assert.equal(resumeViva.scans, 1);
        assert.deepEqual(resumeViva.reads, [transactionId, secondTransaction]); cases++;
      } finally {
        Date.now = now;
      }
    } finally {
      globalThis.fetch = previousFetch;
      for (const [key, value] of Object.entries(oldSettings)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
    console.log(`residency local MongoDB replica-set transaction/recovery: ${cases} cases PASS`);
  } finally {
    await repo.onModuleDestroy(); await db.dropDatabase(); await client.close();
    if (oldUri === undefined) delete process.env.SUBSCRIPTIONS_MONGODB_URI; else process.env.SUBSCRIPTIONS_MONGODB_URI = oldUri;
    if (oldDb === undefined) delete process.env.SUBSCRIPTIONS_MONGODB_DB; else process.env.SUBSCRIPTIONS_MONGODB_DB = oldDb;
    if (oldStudio === undefined) delete process.env.SUBSCRIPTIONS_RESIDENCY_QUOTE_CONTEXT_STUDIO_ID;
    else process.env.SUBSCRIPTIONS_RESIDENCY_QUOTE_CONTEXT_STUDIO_ID = oldStudio;
  }
}
if (require.main === module) main().catch(e => { console.error(e); process.exitCode = 1; });
