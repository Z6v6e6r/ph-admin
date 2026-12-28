import { Injectable, OnModuleDestroy } from '@nestjs/common';
import { MongoClient, Db } from 'mongodb';
import { isDeepStrictEqual } from 'node:util';
import { freeResidencyAdmitted, residencyAdmissionOpen, residencyLegacyZeroReplacementAdmitted, residencyPublicPaymentAdmitted } from './residency-admission-control';
import { RESIDENCY_PRODUCT_ID, residencyBookingPolicyBlockers } from './residency-booking-policy';
import { validateStoredSubscriptionPolicyPublication, validateStoredSubscriptionProviderMapping,
  validateStoredSubscriptionProjectionFence } from './subscription-runtime-contracts';
import { subscriptionProjectionFenceBinding, subscriptionProjectionFenceBindingDigest,
  subscriptionProjectionFenceId } from './subscription-projection-fence';
import { resolveSubscriptionSalePeriod } from './subscription-sale-period-resolver';
import { SUBSCRIPTION_RUNTIME_REQUIRED_INDEXES, subscriptionIndexMatches } from './subscriptions.repository';
import { StoredSubscriptionPolicyPublication, StoredSubscriptionProjectionFence,
  StoredSubscriptionProviderMapping } from './subscriptions.types';
import { PAID_RESIDENCY_ORDER_AMOUNT_MINOR, residencyDigest, residencyFailure, RESIDENCY_OBSERVATION_COLLECTION,
  RESIDENCY_OBSERVATION_INDEXES, residencyRemainingMS, withinResidencyDeadline, StoredResidencyObservation } from './residency-provider-observation';

export interface ResidencyBindingSnapshot {
  mapping: StoredSubscriptionProviderMapping;
  publications: StoredSubscriptionPolicyPublication[];
  fence: StoredSubscriptionProjectionFence;
}

@Injectable()
export class ResidencyObservationRepository implements OnModuleDestroy {
  private client?: MongoClient;
  private db?: Db;
  private connecting?: Promise<void>;

  async connect(requireObservationIndexes = true, deadline = Date.now() + 8000): Promise<void> {
    if (this.connecting) await withinResidencyDeadline(() => this.connecting!, deadline);
    if (!this.db) {
      this.connecting = (async () => {
        const uri = process.env.SUBSCRIPTIONS_MONGODB_URI || process.env.MONGODB_URI;
        const dbName = process.env.SUBSCRIPTIONS_MONGODB_DB;
        if (!uri || !dbName) residencyFailure('DATABASE_CONFIG');
        const remaining = residencyRemainingMS(deadline);
        const client = new MongoClient(uri, { serverSelectionTimeoutMS: Math.min(5000, remaining),
          connectTimeoutMS: Math.min(5000, remaining), timeoutMS: remaining, maxPoolSize: 5 });
        try { await withinResidencyDeadline(() => client.connect(), deadline); }
        catch (error) { await client.close(); throw error; }
        this.client = client; this.db = client.db(dbName);
      })();
      try { await this.connecting; } finally { this.connecting = undefined; }
    }
    // No startup migration or automatic index creation. Explicit deployment maintenance owns DDL.
    if (requireObservationIndexes) {
      let indexes;
      try { indexes = await withinResidencyDeadline(() => this.database().collection(RESIDENCY_OBSERVATION_COLLECTION)
        .listIndexes({ timeoutMS: residencyRemainingMS(deadline) }).toArray(), deadline); }
      catch { return residencyFailure('INDEXES_NOT_READY'); }
      for (const required of RESIDENCY_OBSERVATION_INDEXES) {
        if (!indexes.some(index => index.name === required.name && index.unique === true
          && isDeepStrictEqual(index.key, required.key)
          && !index.hidden && !index.sparse && !index.partialFilterExpression && index.expireAfterSeconds === undefined
          && (!index.collation || index.collation.locale === 'simple'))) {
          residencyFailure('INDEXES_NOT_READY');
        }
      }
    }
  }

  async onModuleDestroy(): Promise<void> { await this.client?.close(); this.db = undefined; this.client = undefined; }
  protected database(): Db { if (!this.db) residencyFailure('DATABASE_NOT_CONNECTED'); return this.db; }

  async read(tenantId: string, clientSubscriptionId: string, deadline: number): Promise<StoredResidencyObservation | null> {
    await this.connect(true, deadline);
    const timeoutMS = residencyRemainingMS(deadline);
    return withinResidencyDeadline(() => this.database().collection<StoredResidencyObservation>(
      RESIDENCY_OBSERVATION_COLLECTION
    ).findOne({ tenantId, clientSubscriptionId }, {
      projection: { _id: 0 },
      timeoutMS,
      readConcern: { level: 'majority' },
      readPreference: 'primary'
    }), deadline);
  }

  // One bounded, tenant-scoped batch. Keep duplicates visible to the caller.
  async publicPaymentObservations(tenantId: string, transactionIds: string[], deadline: number) {
    await this.connect(true, deadline);
    const rows = await this.database().collection<StoredResidencyObservation>(RESIDENCY_OBSERVATION_COLLECTION)
      .find({ tenantId, 'facts.transactionId': { $in: transactionIds } },
        { readConcern: { level: 'majority' }, readPreference: 'primary', timeoutMS: residencyRemainingMS(deadline),
          projection: { _id: 0 } }).limit(transactionIds.length + 1).toArray();
    if (rows.length > transactionIds.length) residencyFailure('OBSERVATION_NOT_UNIQUE');
    return rows;
  }

  async uniquePayment(tenantId: string, id: string, transactionId: string, deadline: number) {
    await this.connect(true, deadline);
    const rows = await withinResidencyDeadline(() => this.database().collection<StoredResidencyObservation>(
      RESIDENCY_OBSERVATION_COLLECTION
    ).find({ tenantId, 'facts.transactionId': transactionId }, {
      projection: { _id: 0, clientSubscriptionId: 1 }, timeoutMS: residencyRemainingMS(deadline),
      readConcern: { level: 'majority' }, readPreference: 'primary'
    }).limit(2).toArray(), deadline);
    return rows.length === 1 && rows[0].clientSubscriptionId === id;
  }

  async binding(tenantId: string, deadline = Date.now() + 8000): Promise<ResidencyBindingSnapshot> {
    await this.connect(false, deadline);
    for (const [collection, required] of [
      ['subscription_provider_mappings', SUBSCRIPTION_RUNTIME_REQUIRED_INDEXES.mappings],
      ['subscription_policy_publications', SUBSCRIPTION_RUNTIME_REQUIRED_INDEXES.publications],
      ['subscription_projection_fences', SUBSCRIPTION_RUNTIME_REQUIRED_INDEXES.projectionFences]
    ] as const) {
      const indexes = await withinResidencyDeadline(() => this.database().collection(collection)
        .listIndexes({ timeoutMS: residencyRemainingMS(deadline) }).toArray(), deadline);
      if (required.some(index => !indexes.some(actual => subscriptionIndexMatches(actual, index)))) residencyFailure('CATALOG_INDEXES_NOT_READY');
    }
    return this.readBinding(tenantId, deadline);
  }

  async quoteBinding(tenantId: string, deadline: number): Promise<ResidencyBindingSnapshot> {
    await this.connect(false, deadline);
    return this.readBinding(tenantId, deadline);
  }

  async quoteObservation(identity: Pick<StoredResidencyObservation, 'tenantId' | 'providerClientId' | 'clientSubscriptionId'>,
    deadline: number): Promise<StoredResidencyObservation | null> {
    await this.connect(false, deadline);
    const rows = await this.database().collection<StoredResidencyObservation>(RESIDENCY_OBSERVATION_COLLECTION)
      .find(identity, { projection: { _id: 0 }, timeoutMS: residencyRemainingMS(deadline),
        readPreference: 'primary', readConcern: { level: 'majority' } }).limit(2).toArray();
    if (rows.length > 1) residencyFailure('OBSERVATION_NOT_UNIQUE');
    return rows[0] ?? null;
  }

  private async readBinding(tenantId: string, deadline: number): Promise<ResidencyBindingSnapshot> {
    const mappings = await this.database().collection<StoredSubscriptionProviderMapping>('subscription_provider_mappings')
      .find({ tenantId, provider: 'VIVA', providerProductId: RESIDENCY_PRODUCT_ID, state: 'VERIFIED' },
        { projection: { _id: 0 }, timeoutMS: residencyRemainingMS(deadline), readPreference: 'primary', readConcern: { level: 'majority' } }).limit(2).maxTimeMS(5000).toArray();
    if (mappings.length !== 1) residencyFailure('MAPPING_NOT_UNIQUE');
    const mapping = mappings[0]; validateStoredSubscriptionProviderMapping(mapping);
    if (mapping.providerScope.kind !== 'TENANT' || mapping.providerScope.scopeId !== tenantId) residencyFailure('MAPPING_SCOPE');
    const publications = await this.database().collection<StoredSubscriptionPolicyPublication>('subscription_policy_publications')
      .find({ subscriptionTypeId: mapping.subscriptionTypeId },
        { projection: { _id: 0 }, timeoutMS: residencyRemainingMS(deadline), readPreference: 'primary', readConcern: { level: 'majority' } }).maxTimeMS(5000).toArray();
    publications.forEach(validateStoredSubscriptionPolicyPublication);
    const fences = await this.database().collection<StoredSubscriptionProjectionFence>('subscription_projection_fences')
      .find({ subscriptionTypeId: mapping.subscriptionTypeId },
        { projection: { _id: 0 }, timeoutMS: residencyRemainingMS(deadline), readPreference: 'primary', readConcern: { level: 'majority' } }).limit(2).maxTimeMS(5000).toArray();
    if (fences.length !== 1) residencyFailure(fences.length ? 'FENCE_NOT_UNIQUE' : 'FENCE_MISSING');
    const fence = fences[0];
    validateStoredSubscriptionProjectionFence(fence);
    const current = publications.find(p => p.publicationId === fence.binding.publicationId);
    if (!current || current.state !== 'PUBLISHED' || current.mappingId !== mapping.mappingId
      || residencyBookingPolicyBlockers(current.runtimeProjection).length
      || fence.fenceId !== subscriptionProjectionFenceId(mapping.subscriptionTypeId)
      || !isDeepStrictEqual(fence.binding, subscriptionProjectionFenceBinding(mapping, current))
      || fence.bindingDigest !== subscriptionProjectionFenceBindingDigest(fence.binding)) residencyFailure('BINDING_INVALID');
    return { mapping, publications, fence };
  }

  async persist(
    snapshot: ResidencyBindingSnapshot, observation: StoredResidencyObservation,
    deadline = Date.now() + 5000, paidOrder = false,
    paymentAdmission: false | { funding: 'card' | 'promo-card' | 'deposit' | null; immediate?: true } | 'deposit-readback' | 'legacy-zero-replacement' | 'issued-free' = false
  ): Promise<StoredResidencyObservation> {
    const publicPayment = typeof paymentAdmission === 'object' ? paymentAdmission : false;
    const issuedFree = paymentAdmission === 'issued-free';
    const zeroReplacement = issuedFree || paymentAdmission === 'legacy-zero-replacement';
    const times = [observation.evidence.productObservedAt, observation.evidence.instanceObservedAt, observation.updatedAt].map(Date.parse);
    if (observation.schemaVersion !== 1 || observation.sourceKind !== 'VIVA_OWNED_SUBSCRIPTION_READ'
      || times.some(t => !Number.isFinite(t) || t > Date.now()) || Date.now() - Math.min(...times) >= 30000
      || observation.tenantId !== snapshot.mapping.tenantId || observation.binding.mappingId !== snapshot.mapping.mappingId
      || observation.binding.subscriptionTypeId !== snapshot.mapping.subscriptionTypeId
      || observation.facts.providerProductId !== RESIDENCY_PRODUCT_ID
      || observation.providerClientId !== observation.facts.providerClientId
      || observation.clientSubscriptionId !== observation.facts.clientSubscriptionId
      || !/^sha256:[a-f0-9]{64}$/.test(observation.refreshId)
      || !/^[a-f0-9]{64}$/.test(observation.clientRefHash)) residencyFailure('OBSERVATION_INVALID');
    await this.connect(true, deadline);
    if (Date.now() >= deadline) residencyFailure('DEADLINE');
    const db = this.database(), client = this.client!;
    const session = client.startSession();
    const observations = db.collection<StoredResidencyObservation>(RESIDENCY_OBSERVATION_COLLECTION);
    const identity = { tenantId: observation.tenantId, clientSubscriptionId: observation.clientSubscriptionId };
    const sameObservation = (saved: StoredResidencyObservation): boolean => {
      const semantic = (value: StoredResidencyObservation) => {
        const { revision, createdAt, updatedAt, ...facts } = value; return facts;
      };
      return isDeepStrictEqual(semantic(saved), semantic(observation));
    };
    const samePaidPurchase = (saved: StoredResidencyObservation): boolean => {
      const before = saved.facts;
      const after = observation.facts;
      return (paidOrder || zeroReplacement) && before.eligible && after.eligible
        && saved.providerClientId === observation.providerClientId && saved.clientRefHash === observation.clientRefHash
        && before.transactionId === after.transactionId && before.purchaseAmountMinor === after.purchaseAmountMinor
        && before.paymentDateRaw === after.paymentDateRaw && before.acquisitionInstantNs === after.acquisitionInstantNs
        && isDeepStrictEqual(saved.binding, observation.binding);
    };
    let committed: StoredResidencyObservation | undefined;
    try {
      await session.withTransaction(async () => {
        if (Date.now() - Math.min(Date.parse(observation.evidence.productObservedAt),
          Date.parse(observation.evidence.instanceObservedAt)) >= 30000) residencyFailure('OBSERVATION_EXPIRED');
        const mapping = await db.collection('subscription_provider_mappings').findOne(
          { mappingId: snapshot.mapping.mappingId }, { session, projection: { _id: 0 } });
        const fence = await db.collection('subscription_projection_fences').findOne(
          { fenceId: snapshot.fence.fenceId }, { session, projection: { _id: 0 } });
        const publications = await db.collection('subscription_policy_publications').find(
          { subscriptionTypeId: snapshot.mapping.subscriptionTypeId }, { session, projection: { _id: 0 } }).toArray();
        const existing = await observations.findOne(identity, { session, projection: { _id: 0 } });
        // Exact replay after commit/lost response never re-applies increments.
        if (existing?.refreshId === observation.refreshId) {
          if (!sameObservation(existing)) residencyFailure('REPLAY_MISMATCH');
          committed = existing; return;
        }
        if (!isDeepStrictEqual(mapping, snapshot.mapping) || !isDeepStrictEqual(fence, snapshot.fence)
          || residencyDigest([...publications].sort((a, b) => a.policyVersion - b.policyVersion))
          !== residencyDigest([...snapshot.publications].sort((a, b) => a.policyVersion - b.policyVersion))) {
          residencyFailure('BINDING_CHANGED');
        }
        if (publicPayment || zeroReplacement) {
          const projectorEnabled = ['SUBSCRIPTIONS_INSTANCE_PROJECTOR_CONTRACTS_ENABLED',
            'SUBSCRIPTIONS_INSTANCE_PROJECTOR_READINESS_ENABLED'].some(name =>
            /^(true|1|yes)$/i.test((process.env[name] ?? '').trim()));
          const checkpoint = await db.collection('subscription_instance_projector_checkpoints').findOne({
            tenantId: observation.tenantId, providerProductId: RESIDENCY_PRODUCT_ID
          }, { session, projection: { _id: 1 } });
          if (projectorEnabled || snapshot.fence.lastProjectorReconciliationDigest !== null || checkpoint) {
            residencyFailure('PUBLIC_PROJECTOR_STATE');
          }
        }
        if (paidOrder || zeroReplacement) {
          const anotherInstance = await observations.findOne({
            tenantId: identity.tenantId, clientSubscriptionId: { $ne: identity.clientSubscriptionId },
            'facts.transactionId': observation.facts.transactionId
          }, { session, projection: { _id: 1 } });
          if (anotherInstance) residencyFailure('ACTIVATION_TRANSACTION_ALREADY_BOUND');
          if (existing && samePaidPurchase(existing)) {
            committed = existing;
            return;
          }
        }
        if (zeroReplacement || publicPayment) {
          const projected = await db.collection('subscription_instances').findOne({
            tenantId: identity.tenantId, clientSubscriptionId: identity.clientSubscriptionId
          }, { session, projection: { _id: 1 } });
          if (projected || (existing && (zeroReplacement || (publicPayment && publicPayment.immediate)))) residencyFailure('OBSERVATION_CHANGED');
        }
        const resolution = resolveSubscriptionSalePeriod({ purchasedAt: observation.facts.purchasedAt,
          publications: snapshot.publications });
        if (resolution.kind !== 'MATCH' || resolution.publication.publicationId !== observation.binding.publicationId
          || resolution.publication.policyDigest !== observation.binding.policyDigest
          || resolution.publication.state === 'DISABLED_FOR_NEW_OPERATIONS') residencyFailure('SALE_PERIOD');
        if (Date.parse(observation.evidence.productObservedAt) <= Date.parse(snapshot.mapping.verifiedAt || '')
          || Date.parse(observation.evidence.productObservedAt) < Date.parse(snapshot.mapping.updatedAt)
          || (existing && Date.parse(observation.evidence.instanceObservedAt) <= Date.parse(existing.evidence.instanceObservedAt))) {
          residencyFailure('OUT_OF_ORDER_OBSERVATION');
        }
        if (existing && (existing.providerClientId !== observation.providerClientId
          || existing.clientRefHash !== observation.clientRefHash
          || (observation.facts.eligible && existing.facts.purchaseAmountMinor !== observation.facts.purchaseAmountMinor)
          || existing.facts.purchasedAt !== observation.facts.purchasedAt
          || existing.facts.transactionId !== observation.facts.transactionId
          || existing.facts.windowOrigin !== observation.facts.windowOrigin
          || existing.facts.paymentDateRaw !== observation.facts.paymentDateRaw
          || existing.facts.acquisitionInstantNs !== observation.facts.acquisitionInstantNs
          || !isDeepStrictEqual(existing.binding, observation.binding))) residencyFailure('IMMUTABLE_PURCHASE_CHANGED');
        const nextMapping: StoredSubscriptionProviderMapping = { ...snapshot.mapping,
          revision: snapshot.mapping.revision + 1, verifiedAt: observation.evidence.productObservedAt,
          evidenceRef: observation.evidence.productEvidenceRef, verifiedBy: 'service:residency-sync',
          updatedAt: observation.evidence.productObservedAt, updatedBy: 'service:residency-sync' };
        const current = snapshot.publications.find(p => p.publicationId === snapshot.fence.binding.publicationId)!;
        const nextBinding = subscriptionProjectionFenceBinding(nextMapping, current);
        const nextFence: StoredSubscriptionProjectionFence = { ...snapshot.fence,
          binding: nextBinding, bindingDigest: subscriptionProjectionFenceBindingDigest(nextBinding),
          bindingRevision: snapshot.fence.bindingRevision + 1, coordinationRevision: snapshot.fence.coordinationRevision + 1,
          updatedAt: observation.updatedAt, lastProjectorReconciliationDigest: null };
        validateStoredSubscriptionProviderMapping(nextMapping); validateStoredSubscriptionProjectionFence(nextFence);
        const next = { ...observation, revision: (existing?.revision ?? 0) + 1,
          createdAt: existing?.createdAt ?? observation.createdAt };
        // Keep exact replays and existing denials/refunds usable. Check again on
        // each MongoDB transaction attempt, immediately before its first write.
        if (observation.facts.eligible && (publicPayment && !publicPayment.funding
          || paymentAdmission === 'deposit-readback' && existing?.facts.eligible !== true)) {
          residencyFailure('ADMISSION_STOPPED');
        }
        const depositFunded = publicPayment && publicPayment.funding === 'deposit';
        const promoCard = publicPayment && publicPayment.funding === 'promo-card';
        const amount = observation.facts.purchaseAmountMinor;
        if (promoCard && (!paidOrder || !observation.facts.eligible || observation.facts.paymentStatus !== 'PAID'
          || !Number.isSafeInteger(amount) || amount <= 0 || amount >= PAID_RESIDENCY_ORDER_AMOUNT_MINOR)) {
          residencyFailure('ADMISSION_STOPPED');
        }
        const newPublicPayment = (!existing || depositFunded) && publicPayment && paidOrder && observation.facts.eligible
          && observation.facts.paymentStatus === 'PAID'
          && (promoCard || amount === PAID_RESIDENCY_ORDER_AMOUNT_MINOR);
        if ((zeroReplacement || !existing || observation.facts.eligible)
          && !await withinResidencyDeadline(() => issuedFree
            ? freeResidencyAdmitted(observation, true) : zeroReplacement
            ? residencyLegacyZeroReplacementAdmitted(observation) : newPublicPayment
            ? residencyPublicPaymentAdmitted({
              tenantId: observation.tenantId, providerClientId: observation.providerClientId,
              providerTransactionId: observation.facts.transactionId, clientSubscriptionId: observation.clientSubscriptionId
            }, { phase: 'persist', activeFrom: observation.facts.activeFrom,
              policyDigest: observation.binding.policyDigest, depositFunded }, publicPayment.immediate)
            : residencyAdmissionOpen(), deadline)) {
          residencyFailure('ADMISSION_STOPPED');
        }
        const m = await db.collection('subscription_provider_mappings').replaceOne(
          { mappingId: snapshot.mapping.mappingId, revision: snapshot.mapping.revision }, nextMapping, { session });
        const f = await db.collection('subscription_projection_fences').replaceOne(
          { fenceId: snapshot.fence.fenceId, bindingRevision: snapshot.fence.bindingRevision,
            coordinationRevision: snapshot.fence.coordinationRevision }, nextFence, { session });
        if (m.modifiedCount !== 1 || f.modifiedCount !== 1) residencyFailure('BINDING_CHANGED');
        if (existing) {
          const result = await observations.replaceOne({ ...identity, revision: existing.revision }, next, { session });
          if (result.modifiedCount !== 1) residencyFailure('OBSERVATION_CHANGED');
        } else await observations.insertOne({ ...next }, { session });
        committed = next;
      }, { readConcern: { level: 'snapshot' }, writeConcern: { w: 'majority', j: true }, readPreference: 'primary',
        maxCommitTimeMS: 1500, timeoutMS: Math.max(1, Math.min(3000, deadline - Date.now())) });
    } catch (error) {
      // An uncertain commit can be acknowledged only by its exact immutable observation ID.
      residencyRemainingMS(deadline);
      const saved = await observations.findOne(identity, { projection: { _id: 0 }, maxTimeMS: 1000,
        timeoutMS: Math.max(1, Math.min(1000, deadline - Date.now())), readPreference: 'primary', readConcern: { level: 'majority' } });
      if (saved?.refreshId === observation.refreshId && sameObservation(saved)) return saved;
      throw error;
    } finally { await session.endSession(); }
    if (!committed) residencyFailure('COMMIT_NOT_CONFIRMED');
    return committed;
  }
}
