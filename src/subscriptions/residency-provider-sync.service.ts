import { ConflictException, ForbiddenException, Injectable, ServiceUnavailableException } from '@nestjs/common';
import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { isAbsolute } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { VivaAdminService } from '../integrations/viva/viva-admin.service';
import { RESIDENCY_FPR_EVENT_TYPES, RESIDENCY_PRODUCT_ID, residencyBookingCompatibilityMatches } from './residency-booking-policy';
import { ResidencyBookingContextResult, SubscriptionRuntimeContextService, SubscriptionRuntimeIdentity } from './subscription-runtime-context.service';
import { ResidencyActivationReadbackDto, ResidencyWorkerActivationDto, SubscriptionRuntimeContextDto } from './dto/subscription-runtime-context.dto';
import { ResidencyBindingSnapshot, ResidencyObservationRepository } from './residency-observation.repository';
import { normalizeResidencyProviderFacts, residencyDigest, residencyFailure, residencyInstanceId, withinResidencyDeadline,
  PAID_RESIDENCY_ORDER_AMOUNT_MINOR, ResidencyProviderFacts, StoredResidencyObservation, validateResidencyPublicPayment } from './residency-provider-observation';
import { resolveSubscriptionSalePeriod } from './subscription-sale-period-resolver';
import { subscriptionProjectionFenceBinding, subscriptionProjectionFenceBindingDigest,
  subscriptionProjectionFenceId } from './subscription-projection-fence';
import { StoredSubscriptionPolicyPublication } from './subscriptions.types';

export function existingFprBenefit(snapshot: ResidencyBindingSnapshot, source: StoredSubscriptionPolicyPublication,
  observation: StoredResidencyObservation, now: number) {
  if (process.env.SUBSCRIPTIONS_RESIDENCY_EXISTING_FPR_ENABLED !== 'true'
    || (source.policyVersion !== 1 && source.policyVersion !== 2)
    || source.runtimeProjection.benefitRules.some(rule => rule.enabled && rule.category === 'TOURNAMENT')) return;

  const { mapping, fence, publications } = snapshot;
  const current = publications.find(publication => publication.publicationId === fence.binding.publicationId);
  if (!current || current.state !== 'PUBLISHED' || current.policyVersion !== 3
    || current.mappingId !== source.mappingId || current.mappingId !== mapping.mappingId
    || current.subscriptionTypeId !== source.subscriptionTypeId || current.subscriptionTypeId !== mapping.subscriptionTypeId
    || fence.subscriptionTypeId !== current.subscriptionTypeId
    || fence.fenceId !== subscriptionProjectionFenceId(current.subscriptionTypeId)
    || !residencyBookingCompatibilityMatches(current.runtimeProjection, current.runtimeCompatibility)
    || !isDeepStrictEqual(fence.binding, subscriptionProjectionFenceBinding(mapping, current))
    || fence.bindingDigest !== subscriptionProjectionFenceBindingDigest(fence.binding)) return;

  const effectiveAt = Date.parse(current.effectiveAt);
  if (!(Date.parse(observation.facts.purchasedAt) < effectiveAt && effectiveAt <= now
    && Date.parse(current.publishedAt) <= now)) return;
  const rule = current.runtimeProjection.benefitRules.find(candidate => candidate.enabled && candidate.category === 'TOURNAMENT');
  if (!rule || rule.externalEventTypeIds.length !== RESIDENCY_FPR_EVENT_TYPES.length
    || !RESIDENCY_FPR_EVENT_TYPES.every(eventType => rule.externalEventTypeIds.includes(eventType))) return;

  return {
    schemaVersion: 1 as const,
    subscriptionInstanceId: observation.subscriptionInstanceId,
    sourcePublicationId: source.publicationId,
    sourcePolicyDigest: source.policyDigest,
    publicationId: current.publicationId,
    policyVersion: 3 as const,
    policyDigest: current.policyDigest,
    mappingId: current.mappingId,
    dictionaryRevision: current.dictionaryRevision,
    effectiveAt: current.effectiveAt,
    ruleId: rule.ruleId,
    externalEventTypeIds: [...RESIDENCY_FPR_EVENT_TYPES],
    durationMinutes: [60, 90, 120] as const,
    percentage: 50 as const
  };
}

@Injectable()
export class ResidencyProviderSyncService {
  constructor(private readonly identity: SubscriptionRuntimeContextService,
    private readonly repository: ResidencyObservationRepository, private readonly viva: VivaAdminService) {}

  async refresh(authorization: string | undefined, integrationToken: string | undefined, dto: SubscriptionRuntimeContextDto) {
    const actor = await this.identity.authorizeResidencyRefresh(authorization, integrationToken);
    if (!/^[A-Za-z0-9][A-Za-z0-9._:-]{2,199}$/.test(dto.clientSubscriptionId)) residencyFailure('INSTANCE_ID_INVALID');
    return this.refreshOwned(actor, dto.clientSubscriptionId);
  }

  async activatePaidOrder(
    authorization: string | undefined, integrationToken: string | undefined, dto: ResidencyActivationReadbackDto
  ) {
    const { clientSubscriptionId, providerTransactionId } = dto;
    const id = /^[A-Za-z0-9][A-Za-z0-9._:-]{2,199}$/;
    if (typeof clientSubscriptionId !== 'string' || !id.test(clientSubscriptionId)
      || typeof providerTransactionId !== 'string' || !id.test(providerTransactionId)) residencyFailure('ACTIVATION_ID_INVALID');
    const actor = await this.identity.authorizeResidencyRefresh(authorization, integrationToken);
    return this.activateExact(actor, dto);
  }

  async settleBackground(workerToken: string | undefined, dto: ResidencyWorkerActivationDto, readback: boolean) {
    const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
    if (![dto.clientSubscriptionId, dto.providerTransactionId, dto.providerClientId].every(value => uuid.test(value))) {
      residencyFailure('ACTIVATION_ID_INVALID');
    }
    const actor = this.identity.authorizeResidencyWorker(workerToken, dto.providerClientId, readback);
    if (!readback) return this.activateExact(actor, dto);
    const exists = () => this.identity.residencyWorkerProjectionExists(actor.tenantId, dto.clientSubscriptionId);
    return this.activationProof(actor, dto, exists);
  }

  async reconcilePublicPayment(dto: ResidencyWorkerActivationDto, activate: boolean) {
    const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
    if (![dto.clientSubscriptionId, dto.providerTransactionId, dto.providerClientId].every(value => uuid.test(value))) {
      residencyFailure('ACTIVATION_ID_INVALID');
    }
    const actor = this.identity.residencyBackgroundIdentity(dto.providerClientId);
    const projected = () => this.identity.residencyWorkerProjectionExists(actor.tenantId, dto.clientSubscriptionId);
    if (await withinResidencyDeadline(projected, Date.now() + 3000)) residencyFailure('PUBLIC_PROJECTED_INSTANCE');
    const readback = () => this.readBoundObservation(actor, dto.clientSubscriptionId, projected,
      { providerTransactionId: dto.providerTransactionId, publicPayment: true });
    const existing = await readback();
    if (existing) return { active: true, activated: false };
    if (!activate) return { active: false, activated: false };
    if (process.env.SUBSCRIPTIONS_RESIDENCY_PUBLIC_SCAN_MODE !== 'activate') residencyFailure('PUBLIC_ACTIVATION_DISABLED');
    let acknowledged = false;
    try {
      await this.refreshOwned(actor, dto.clientSubscriptionId, dto.providerTransactionId, true);
      acknowledged = true;
    } catch {
      // An ambiguous write response is reconciled by exact persisted evidence.
    }
    const confirmed = await readback();
    if (!confirmed && !acknowledged) residencyFailure('PUBLIC_ACTIVATION_UNVERIFIED');
    return { active: Boolean(confirmed), activated: acknowledged };
  }

  private async activateExact(actor: SubscriptionRuntimeIdentity, { clientSubscriptionId, providerTransactionId }: ResidencyActivationReadbackDto) {
    const result = await this.refreshOwned(actor, clientSubscriptionId, providerTransactionId);
    return this.toActivationProof(result, clientSubscriptionId, providerTransactionId);
  }

  private toActivationProof(result: ResidencyBookingContextResult, clientSubscriptionId: string, providerTransactionId: string) {
    return {
      state: 'ACTIVE' as const, clientSubscriptionId, providerTransactionId,
      activeFrom: result.context.instance.activeFrom, activeTo: result.context.instance.activeTo,
      observedAt: result.observedAt, validUntil: result.validUntil
    };
  }

  async readStatus(authorization: string | undefined, integrationToken: string | undefined, dto: SubscriptionRuntimeContextDto) {
    const actor = await this.identity.authorizeResidencyRefresh(authorization, integrationToken);
    const { clientSubscriptionId } = dto;
    if (!/^[A-Za-z0-9][A-Za-z0-9._:-]{2,199}$/.test(clientSubscriptionId)) residencyFailure('INSTANCE_ID_INVALID');
    const { studioId, ttl } = this.readConfig();
    const deadline = Date.now() + 8000;
    const { facts, earliest } = await this.readEvidence(actor, clientSubscriptionId, studioId, deadline);
    const checkedAt = this.now();
    const evidenceUntil = Math.min(earliest + 30000, earliest + ttl * 1000);
    if (Date.now() >= deadline || evidenceUntil <= checkedAt.getTime()) residencyFailure('OBSERVATION_EXPIRED');
    if (!facts.eligible) {
      return { state: 'INACTIVE' as const, clientSubscriptionId, reason: facts.denialReason,
        checkedAt: checkedAt.toISOString(), validUntil: new Date(evidenceUntil).toISOString() };
    }
    const validUntil = Math.min(evidenceUntil, Date.parse(facts.activeTo || ''));
    if (!facts.activeFrom || !facts.activeTo || !(validUntil > checkedAt.getTime())) residencyFailure('OBSERVATION_EXPIRED');
    return { state: 'ACTIVE' as const, clientSubscriptionId, activeFrom: facts.activeFrom, activeTo: facts.activeTo,
      checkedAt: checkedAt.toISOString(), validUntil: new Date(validUntil).toISOString() };
  }

  async readPilotObservation(
    actor: SubscriptionRuntimeIdentity, clientSubscriptionId: string, projectionExists: () => Promise<boolean>
  ): Promise<ResidencyBookingContextResult | null> {
    const observationId = residencyInstanceId(actor.tenantId, clientSubscriptionId);
    const pilotAllowed = () => this.previewAllows(observationId);
    if (!await pilotAllowed()) return null;
    return this.readBoundObservation(actor, clientSubscriptionId, projectionExists, { pilotAllowed });
  }

  async readActivationProof(
    authorization: string | undefined, integrationToken: string | undefined, dto: ResidencyActivationReadbackDto
  ) {
    const { clientSubscriptionId, providerTransactionId } = dto;
    const id = /^[A-Za-z0-9][A-Za-z0-9._:-]{2,199}$/;
    if (typeof clientSubscriptionId !== 'string' || !id.test(clientSubscriptionId)
      || typeof providerTransactionId !== 'string' || !id.test(providerTransactionId)) {
      residencyFailure('ACTIVATION_ID_INVALID');
    }
    const { actor, projectionExists } = await this.identity.authorizeResidencyActivationReadback(
      authorization, integrationToken, clientSubscriptionId
    );
    return this.activationProof(actor, dto, projectionExists);
  }

  private async activationProof(
    actor: SubscriptionRuntimeIdentity, { clientSubscriptionId, providerTransactionId }: ResidencyActivationReadbackDto,
    projectionExists: () => Promise<boolean>
  ) {
    const result = await this.readBoundObservation(actor, clientSubscriptionId, projectionExists, { providerTransactionId });
    if (!result) residencyFailure('ACTIVATION_NOT_VERIFIED');
    return this.toActivationProof(result, clientSubscriptionId, providerTransactionId);
  }

  private async readBoundObservation(
    actor: SubscriptionRuntimeIdentity, clientSubscriptionId: string, projectionExists: () => Promise<boolean>,
    proof: { pilotAllowed: () => Promise<boolean>; providerTransactionId?: never }
      | { providerTransactionId: string; pilotAllowed?: never; publicPayment?: boolean }
  ): Promise<ResidencyBookingContextResult | null> {
    const observationId = residencyInstanceId(actor.tenantId, clientSubscriptionId);
    const { studioId, ttl } = this.readConfig();
    const deadline = Date.now() + 6000;
    const readStored = () => this.repository.read(actor.tenantId, clientSubscriptionId, deadline);
    const saved = await withinResidencyDeadline(readStored, deadline);
    if (!saved || saved.schemaVersion !== 1 || saved.sourceKind !== 'VIVA_OWNED_SUBSCRIPTION_READ'
      || saved.tenantId !== actor.tenantId || saved.providerClientId !== actor.providerClientId
      || saved.clientSubscriptionId !== clientSubscriptionId || saved.clientRefHash !== actor.clientRefHash
      || saved.subscriptionInstanceId !== observationId
      || !saved.facts || saved.facts.providerClientId !== actor.providerClientId
      || saved.facts.clientSubscriptionId !== clientSubscriptionId || saved.facts.providerProductId !== RESIDENCY_PRODUCT_ID
      || saved.facts.eligible !== true || saved.facts.denialReason !== null
      || (proof.providerTransactionId !== undefined && (saved.facts.transactionId !== proof.providerTransactionId
        || saved.facts.purchaseAmountMinor !== PAID_RESIDENCY_ORDER_AMOUNT_MINOR))) return null;

    if (!saved.binding || !saved.evidence || !Number.isSafeInteger(saved.revision) || saved.revision < 1
      || !Number.isSafeInteger(saved.evidence.mappingRevision) || saved.evidence.mappingRevision < 2
      || saved.evidence.sourceDigest !== saved.facts.sourceDigest
      || ![saved.evidence.instanceObservedAt, saved.evidence.productObservedAt].every(value =>
        Number.isFinite(Date.parse(value)) && Date.parse(value) <= this.now().getTime())
      || saved.refreshId !== residencyDigest({
        actor, clientSubscriptionId, binding: saved.binding, sourceDigest: saved.facts.sourceDigest,
        instanceObservedAt: saved.evidence.instanceObservedAt, productObservedAt: saved.evidence.productObservedAt,
        mappingRevision: saved.evidence.mappingRevision - 1
      })) residencyFailure('STORED_OBSERVATION_INVALID');

    const { source, facts, earliest } = await this.readEvidence(actor, clientSubscriptionId, studioId, deadline,
      'publicPayment' in proof && proof.publicPayment === true);
    const snapshot = await withinResidencyDeadline(() => this.repository.binding(actor.tenantId, deadline), deadline);
    const { publication, binding } = this.bindPurchase(snapshot, facts);
    if (!isDeepStrictEqual(saved.binding, binding) || saved.evidence.mappingRevision > snapshot.mapping.revision
      || !isDeepStrictEqual(this.purchaseIdentity(saved.facts), this.purchaseIdentity(facts))
      || !isDeepStrictEqual(saved, await withinResidencyDeadline(readStored, deadline))) {
      residencyFailure('STORED_OBSERVATION_MISMATCH');
    }

    // The ordinary projection stays authoritative if there is one for this instance, even for another holder.
    if (await withinResidencyDeadline(projectionExists, deadline) || (proof.pilotAllowed && !await proof.pilotAllowed())) return null;
    if (Date.now() >= deadline) residencyFailure('DEADLINE');
    return this.contextFor(facts, publication, {
      subscriptionInstanceId: observationId,
      revision: saved.revision,
      evidence: {
        mappingRevision: snapshot.mapping.revision,
        productObservedAt: source.productObservedAt,
        instanceObservedAt: source.instanceObservedAt
      }
    }, earliest, ttl);
  }

  private async previewAllows(observationId: string): Promise<boolean> {
    if (process.env.SUBSCRIPTIONS_RESIDENCY_PILOT_OBSERVATION_ID !== observationId) return false;
    const filename = process.env.SUBSCRIPTIONS_RESIDENCY_PILOT_CONTROL_FILE;
    if (!filename || !isAbsolute(filename)) return false;
    const file = await open(filename, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch(() => null);
    if (!file) return false;
    try {
      const stat = await file.stat();
      if (!stat.isFile() || stat.uid !== process.geteuid?.() || stat.size > 8 || (stat.mode & 0o022) !== 0) return false;
      const bytes = Buffer.alloc(9);
      const { bytesRead } = await file.read(bytes, 0, bytes.length, 0);
      const mode = bytes.toString('utf8', 0, bytesRead);
      return mode === 'preview' || mode === 'preview\n';
    } catch {
      return false;
    } finally {
      await file.close().catch(() => undefined);
    }
  }

  private purchaseIdentity(facts: ResidencyProviderFacts) {
    return {
      transactionId: facts.transactionId,
      purchasedAt: facts.purchasedAt,
      windowOrigin: facts.windowOrigin,
      paymentDateRaw: facts.paymentDateRaw,
      acquisitionInstantNs: facts.acquisitionInstantNs,
      purchaseAmountMinor: facts.purchaseAmountMinor,
      activeFrom: facts.activeFrom,
      activeTo: facts.activeTo
    };
  }

  private readConfig() {
    const studioId = String(process.env.SUBSCRIPTIONS_RESIDENCY_SYNC_STUDIO_ID || '');
    const ttl = Number(process.env.SUBSCRIPTIONS_RUNTIME_CONTEXT_MAX_STALENESS_SECONDS);
    if (!/^[A-Za-z0-9][A-Za-z0-9._:-]{2,199}$/.test(studioId) || !Number.isSafeInteger(ttl) || ttl < 30 || ttl > 300) {
      residencyFailure('CONFIG_INVALID');
    }
    return { studioId, ttl };
  }

  private async readEvidence(actor: SubscriptionRuntimeIdentity, clientSubscriptionId: string, studioId: string, deadline: number, publicPayment = false) {
    const source = await withinResidencyDeadline(() => this.viva.readResidencySubscriptionEvidence({
      clientId: actor.providerClientId, clientSubscriptionId, studioId, deadline,
      ...(publicPayment ? { requireUniqueTransaction: true } : {})
    }), deadline);
    const now = this.now();
    if (publicPayment && !validateResidencyPublicPayment(source.transaction, now.getTime())) {
      residencyFailure('PUBLIC_PAYMENT_INELIGIBLE');
    }
    const facts = normalizeResidencyProviderFacts({
      providerClientId: actor.providerClientId, clientSubscriptionId,
      subscription: source.subscription, transaction: source.transaction, observedAt: now.toISOString()
    });
    const observationTimes = [source.instanceObservedAt, source.productObservedAt].map(Date.parse);
    const earliest = Math.min(...observationTimes);
    if (!Number.isFinite(earliest) || Math.max(...observationTimes) > now.getTime()
      || now.getTime() - earliest >= 30000) residencyFailure('OBSERVATION_EXPIRED');
    return { source, facts, earliest };
  }

  private bindPurchase(snapshot: ResidencyBindingSnapshot, facts: ResidencyProviderFacts) {
    const resolution = resolveSubscriptionSalePeriod({ purchasedAt: facts.purchasedAt, publications: snapshot.publications });
    if (resolution.kind !== 'MATCH') residencyFailure('SALE_PERIOD');
    const publication = resolution.publication;
    if (publication.mappingId !== snapshot.mapping.mappingId || publication.state === 'DISABLED_FOR_NEW_OPERATIONS'
      || !residencyBookingCompatibilityMatches(publication.runtimeProjection, publication.runtimeCompatibility)) {
      residencyFailure('POLICY_UNSUPPORTED');
    }
    const binding = { subscriptionTypeId: publication.subscriptionTypeId, policyVersion: publication.policyVersion,
      policyDigest: publication.policyDigest, publicationId: publication.publicationId, mappingId: publication.mappingId };
    return { publication, binding };
  }

  private async refreshOwned(
    actor: SubscriptionRuntimeIdentity,
    clientSubscriptionId: string,
    providerTransactionId?: string,
    publicPayment = false
  ): Promise<ResidencyBookingContextResult & { existingFprBenefit?: ReturnType<typeof existingFprBenefit> }> {
    const { studioId, ttl } = this.readConfig();
    const deadline = Date.now() + 8000;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      if (Date.now() >= deadline) residencyFailure('DEADLINE');
      const snapshot = await withinResidencyDeadline(() => this.repository.binding(actor.tenantId, deadline), deadline);
      const { source, facts, earliest } = await this.readEvidence(actor, clientSubscriptionId, studioId, deadline, publicPayment);
      if (providerTransactionId !== undefined) {
        if (facts.transactionId !== providerTransactionId) {
          throw new ConflictException({ code: 'RESIDENCY_ACTIVATION_TRANSACTION_MISMATCH' });
        }
        if (!facts.eligible) throw new ForbiddenException({ code: 'RESIDENCY_SYNC_' + facts.denialReason });
        if (facts.purchaseAmountMinor !== PAID_RESIDENCY_ORDER_AMOUNT_MINOR) {
          throw new ConflictException({ code: 'RESIDENCY_ACTIVATION_AMOUNT_MISMATCH' });
        }
      }
      const { publication, binding } = this.bindPurchase(snapshot, facts);
      const now = this.now().toISOString();
      const observation: StoredResidencyObservation = { schemaVersion: 1, sourceKind: 'VIVA_OWNED_SUBSCRIPTION_READ',
        subscriptionInstanceId: residencyInstanceId(actor.tenantId, clientSubscriptionId), ...actor, clientSubscriptionId,
        facts, binding, evidence: { instanceObservedAt: source.instanceObservedAt, productObservedAt: source.productObservedAt,
          productEvidenceRef: source.productEvidenceRef, sourceDigest: facts.sourceDigest, mappingRevision: snapshot.mapping.revision + 1 },
        revision: 1, createdAt: now, updatedAt: now,
        refreshId: residencyDigest({ actor, clientSubscriptionId, binding, sourceDigest: facts.sourceDigest,
          instanceObservedAt: source.instanceObservedAt, productObservedAt: source.productObservedAt,
          mappingRevision: snapshot.mapping.revision }) };
      let stored: StoredResidencyObservation;
      try { stored = await this.repository.persist(snapshot, observation, deadline, providerTransactionId !== undefined, publicPayment); }
      catch (error) {
        const code = error instanceof ServiceUnavailableException ? (error.getResponse() as { code?: string }).code : null;
        if (code === 'RESIDENCY_SYNC_BINDING_CHANGED' && attempt === 0) continue;
        throw error;
      }
      if (Date.now() >= deadline) residencyFailure('DEADLINE');
      const sameRefresh = stored.refreshId === observation.refreshId
        && residencyDigest(stored.facts) === residencyDigest(facts);
      const paidOrderReplay = providerTransactionId !== undefined && stored.facts.eligible
        && isDeepStrictEqual(this.purchaseIdentity(stored.facts), this.purchaseIdentity(facts));
      if ((!sameRefresh && !paidOrderReplay) || !isDeepStrictEqual(stored.binding, binding)
        || stored.clientRefHash !== actor.clientRefHash) residencyFailure('STORED_OBSERVATION_MISMATCH');
      const context = this.contextFor(facts, publication, stored, earliest, ttl);
      const fprBenefit = existingFprBenefit(snapshot, publication, stored, this.now().getTime());
      return fprBenefit ? { ...context, existingFprBenefit: fprBenefit } : context;
    }
    return residencyFailure('REFRESH_CONFLICT');
  }
  private contextFor(
    facts: ResidencyProviderFacts,
    publication: ResidencyBindingSnapshot['publications'][number],
    stored: Pick<StoredResidencyObservation, 'subscriptionInstanceId' | 'revision'> & {
      evidence: Pick<StoredResidencyObservation['evidence'], 'mappingRevision' | 'productObservedAt' | 'instanceObservedAt'>
    },
    earliest: number,
    ttl: number
  ): ResidencyBookingContextResult {
    if (!facts.eligible) throw new ForbiddenException({ code: 'RESIDENCY_SYNC_' + facts.denialReason });
    if (!publication.runtimeCompatibility || !facts.activeFrom || !facts.activeTo) residencyFailure('POLICY_UNSUPPORTED');
    const validUntil = Math.min(earliest + 30000, earliest + ttl * 1000, Date.parse(facts.activeTo));
    if (!Number.isFinite(validUntil) || validUntil <= this.now().getTime()) residencyFailure('OBSERVATION_EXPIRED');
    return {
      schemaVersion: 1,
      contextKind: 'RESIDENCY_BOOKING_CONTEXT',
      providerProductId: RESIDENCY_PRODUCT_ID,
      purchasedAt: facts.purchasedAt,
      runtimeCompatibility: publication.runtimeCompatibility,
      observedAt: new Date(earliest).toISOString(),
      validUntil: new Date(validUntil).toISOString(),
      context: {
        schemaVersion: 1,
        subscriptionInstanceId: stored.subscriptionInstanceId,
        clientSubscriptionId: facts.clientSubscriptionId,
        policyDigest: publication.policyDigest,
        policy: publication.runtimeProjection,
        instance: {
          subscriptionInstanceId: stored.subscriptionInstanceId,
          subscriptionTypeId: publication.subscriptionTypeId,
          policyVersion: publication.policyVersion,
          state: 'ACTIVE', activeFrom: facts.activeFrom, activeTo: facts.activeTo,
          frozenUntil: null, homeStationId: null, noShowBlockedUntil: null
        },
        evidence: {
          mappingId: publication.mappingId, mappingRevision: stored.evidence.mappingRevision,
          mappingVerifiedAt: stored.evidence.productObservedAt, publicationId: publication.publicationId,
          publishedAt: publication.publishedAt, instanceRevision: stored.revision,
          instanceAsOf: stored.evidence.instanceObservedAt
        }
      }
    };
  }

  protected now(): Date { return new Date(); }
}
