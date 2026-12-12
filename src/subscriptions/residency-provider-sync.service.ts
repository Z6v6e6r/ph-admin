import { ForbiddenException, Injectable, ServiceUnavailableException } from '@nestjs/common';
import { isDeepStrictEqual } from 'node:util';
import { VivaAdminService } from '../integrations/viva/viva-admin.service';
import { RESIDENCY_PRODUCT_ID, residencyBookingCompatibilityMatches } from './residency-booking-policy';
import { SubscriptionRuntimeContextService, SubscriptionRuntimeIdentity } from './subscription-runtime-context.service';
import { SubscriptionRuntimeContextDto } from './dto/subscription-runtime-context.dto';
import { ResidencyBindingSnapshot, ResidencyObservationRepository } from './residency-observation.repository';
import { normalizeResidencyProviderFacts, residencyDigest, residencyFailure, residencyInstanceId, withinResidencyDeadline,
  StoredResidencyObservation } from './residency-provider-observation';
import { subscriptionProjectionFenceBinding, subscriptionProjectionFenceBindingDigest,
  subscriptionProjectionFenceId } from './subscription-projection-fence';
import { resolveSubscriptionSalePeriod } from './subscription-sale-period-resolver';
import { StoredSubscriptionPolicyPublication } from './subscriptions.types';

const existingFprEventTypes = ['viva:direction:5278:type:839', 'viva:direction:5280:type:1013'] as const;

function existingFprBenefit(snapshot: ResidencyBindingSnapshot, source: StoredSubscriptionPolicyPublication,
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
  if (!rule || rule.externalEventTypeIds.length !== existingFprEventTypes.length
    || !existingFprEventTypes.every(eventType => rule.externalEventTypeIds.includes(eventType))) return;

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
    externalEventTypeIds: [...existingFprEventTypes],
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

  private async refreshOwned(actor: SubscriptionRuntimeIdentity, clientSubscriptionId: string) {
    const studioId = String(process.env.SUBSCRIPTIONS_RESIDENCY_SYNC_STUDIO_ID || '');
    const ttl = Number(process.env.SUBSCRIPTIONS_RUNTIME_CONTEXT_MAX_STALENESS_SECONDS);
    const deadline = Date.now() + 8000;
    if (!/^[A-Za-z0-9][A-Za-z0-9._:-]{2,199}$/.test(studioId) || !Number.isSafeInteger(ttl) || ttl < 30 || ttl > 300) {
      residencyFailure('CONFIG_INVALID');
    }
    for (let attempt = 0; attempt < 2; attempt += 1) {
      if (Date.now() >= deadline) residencyFailure('DEADLINE');
      const snapshot = await withinResidencyDeadline(() => this.repository.binding(actor.tenantId, deadline), deadline);
      const source = await withinResidencyDeadline(() => this.viva.readResidencySubscriptionEvidence({ clientId: actor.providerClientId, clientSubscriptionId, studioId, deadline }), deadline);
      const facts = normalizeResidencyProviderFacts({ providerClientId: actor.providerClientId, clientSubscriptionId,
        subscription: source.subscription, transaction: source.transaction, observedAt: this.now().toISOString() });
      const resolution = resolveSubscriptionSalePeriod({ purchasedAt: facts.purchasedAt, publications: snapshot.publications });
      if (resolution.kind !== 'MATCH') residencyFailure('SALE_PERIOD');
      const publication = resolution.publication;
      if (publication.mappingId !== snapshot.mapping.mappingId || publication.state === 'DISABLED_FOR_NEW_OPERATIONS'
        || !residencyBookingCompatibilityMatches(publication.runtimeProjection, publication.runtimeCompatibility)) residencyFailure('POLICY_UNSUPPORTED');
      const earliest = Math.min(Date.parse(source.instanceObservedAt), Date.parse(source.productObservedAt));
      if (!Number.isFinite(earliest) || earliest > this.now().getTime() || this.now().getTime() - earliest >= 30000) residencyFailure('OBSERVATION_EXPIRED');
      const binding = { subscriptionTypeId: publication.subscriptionTypeId, policyVersion: publication.policyVersion,
        policyDigest: publication.policyDigest, publicationId: publication.publicationId, mappingId: publication.mappingId };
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
      try { stored = await this.repository.persist(snapshot, observation, deadline); }
      catch (error) {
        const code = error instanceof ServiceUnavailableException ? (error.getResponse() as { code?: string }).code : null;
        if (code === 'RESIDENCY_SYNC_BINDING_CHANGED' && attempt === 0) continue;
        throw error;
      }
      if (Date.now() >= deadline) residencyFailure('DEADLINE');
      if (residencyDigest(stored.facts) !== residencyDigest(facts) || residencyDigest(stored.binding) !== residencyDigest(binding)
        || stored.clientRefHash !== actor.clientRefHash || stored.refreshId !== observation.refreshId) residencyFailure('STORED_OBSERVATION_MISMATCH');
      const validUntil = Math.min(earliest + 30000, earliest + ttl * 1000, Date.parse(facts.activeTo || ''));
      if (!facts.eligible) throw new ForbiddenException({ code: 'RESIDENCY_SYNC_' + facts.denialReason });
      const resolvedAt = this.now().getTime();
      if (!Number.isFinite(validUntil) || validUntil <= resolvedAt) residencyFailure('OBSERVATION_EXPIRED');
      const fprBenefit = existingFprBenefit(snapshot, publication, stored, resolvedAt);
      return { schemaVersion: 1 as const, contextKind: 'RESIDENCY_BOOKING_CONTEXT' as const,
        providerProductId: RESIDENCY_PRODUCT_ID, purchasedAt: facts.purchasedAt,
        ...(fprBenefit ? { existingFprBenefit: fprBenefit } : {}),
        runtimeCompatibility: publication.runtimeCompatibility, observedAt: new Date(earliest).toISOString(),
        validUntil: new Date(validUntil).toISOString(), context: { schemaVersion: 1 as const,
          subscriptionInstanceId: stored.subscriptionInstanceId, clientSubscriptionId, policyDigest: publication.policyDigest,
          policy: publication.runtimeProjection, instance: { subscriptionInstanceId: stored.subscriptionInstanceId,
            subscriptionTypeId: publication.subscriptionTypeId, policyVersion: publication.policyVersion,
            state: 'ACTIVE' as const, activeFrom: facts.activeFrom!, activeTo: facts.activeTo!,
            frozenUntil: null, homeStationId: null, noShowBlockedUntil: null },
          evidence: { mappingId: publication.mappingId, mappingRevision: stored.evidence.mappingRevision,
            mappingVerifiedAt: stored.evidence.productObservedAt, publicationId: publication.publicationId,
            publishedAt: publication.publishedAt, instanceRevision: stored.revision,
            instanceAsOf: stored.evidence.instanceObservedAt } } };
    }
    return residencyFailure('REFRESH_CONFLICT');
  }
  protected now(): Date { return new Date(); }
}
