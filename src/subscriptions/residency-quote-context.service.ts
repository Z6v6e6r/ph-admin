import { ForbiddenException, Injectable, ServiceUnavailableException } from '@nestjs/common';
import { isDeepStrictEqual } from 'node:util';
import { VivaAdminService } from '../integrations/viva/viva-admin.service';
import { SubscriptionRuntimeContextDto } from './dto/subscription-runtime-context.dto';
import { RESIDENCY_PRODUCT_ID, residencyBookingCompatibilityMatches } from './residency-booking-policy';
import { ResidencyBindingSnapshot, ResidencyObservationRepository } from './residency-observation.repository';
import {
  normalizeResidencyProviderFacts,
  residencyInstanceId,
  StoredResidencyObservation,
  withinResidencyDeadline
} from './residency-provider-observation';
import { SubscriptionRuntimeContextResult, SubscriptionRuntimeContextService } from './subscription-runtime-context.service';
import { resolveSubscriptionSalePeriod } from './subscription-sale-period-resolver';

const ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{2,199}$/;
const MAX_EVIDENCE_AGE_MS = 30_000;
const DEADLINE_MS = 8_000;
const ACQUISITION_FIELDS = ['transactionId', 'purchaseAmountMinor', 'purchasedAt', 'windowOrigin', 'paymentDateRaw', 'acquisitionInstantNs'] as const;

function unavailable(reason: string): never {
  throw new ServiceUnavailableException({ code: `RESIDENCY_QUOTE_CONTEXT_${reason}` });
}

@Injectable()
export class ResidencyQuoteContextService {
  constructor(
    private readonly identity: SubscriptionRuntimeContextService,
    private readonly repository: ResidencyObservationRepository,
    private readonly viva: VivaAdminService
  ) {}

  async read(authorization: string | undefined, quoteToken: string | undefined, dto: SubscriptionRuntimeContextDto) {
    const deadline = Date.now() + DEADLINE_MS;
    const actor = await withinResidencyDeadline(() => this.identity.authorizeResidencyQuote(authorization, quoteToken), deadline);
    const clientSubscriptionId = dto.clientSubscriptionId;
    const studioId = String(process.env.SUBSCRIPTIONS_RESIDENCY_QUOTE_CONTEXT_STUDIO_ID ?? '').trim();
    if (!ID_PATTERN.test(studioId)) unavailable('CONFIG_INVALID');
    if (!ID_PATTERN.test(clientSubscriptionId)) unavailable('INSTANCE_ID_INVALID');

    const owner = { tenantId: actor.tenantId, providerClientId: actor.providerClientId, clientSubscriptionId };
    const readSnapshot = () => withinResidencyDeadline(() => Promise.all([
      this.repository.quoteBinding(actor.tenantId, deadline),
      this.repository.quoteObservation(owner, deadline)
    ]), deadline);
    const [before, saved] = await readSnapshot();
    if (!this.validObservation(saved, actor.clientRefHash, owner, before.mapping.revision)) {
      throw new ForbiddenException({ code: 'RESIDENCY_QUOTE_CONTEXT_OBSERVATION_UNAVAILABLE' });
    }

    const source = await withinResidencyDeadline(() => this.viva.readResidencyQuoteEvidence({
      clientId: owner.providerClientId, clientSubscriptionId, studioId, deadline
    }), deadline);
    const facts = normalizeResidencyProviderFacts({
      providerClientId: owner.providerClientId,
      clientSubscriptionId,
      subscription: source.subscription,
      transaction: source.transaction,
      observedAt: this.now().toISOString()
    });
    const resolved = resolveSubscriptionSalePeriod({ purchasedAt: facts.purchasedAt, publications: before.publications });
    if (resolved.kind !== 'MATCH') unavailable('SALE_PERIOD_INVALID');
    const { publication } = resolved;
    const runtimeCompatibility = publication.runtimeCompatibility;
    const binding = {
      subscriptionTypeId: publication.subscriptionTypeId,
      policyVersion: publication.policyVersion,
      policyDigest: publication.policyDigest,
      publicationId: publication.publicationId,
      mappingId: publication.mappingId
    };
    if (!runtimeCompatibility || publication.mappingId !== before.mapping.mappingId
      || !residencyBookingCompatibilityMatches(publication.runtimeProjection, runtimeCompatibility)
      || Date.parse(publication.publishedAt) > this.now().getTime()) unavailable('POLICY_UNSUPPORTED');
    if (!isDeepStrictEqual(saved.binding, binding) || ACQUISITION_FIELDS.some(field => saved.facts[field] !== facts[field])) {
      unavailable('PURCHASE_BINDING_CHANGED');
    }
    if (!facts.eligible || !facts.activeFrom || !facts.activeTo) {
      throw new ForbiddenException({ code: 'RESIDENCY_QUOTE_CONTEXT_NOT_ACTIVE' });
    }

    // Refuse a concurrent publication, fence, mapping or purchase change without retrying Viva.
    const [after, confirmed] = await readSnapshot();
    if (!this.sameBinding(before, after) || !isDeepStrictEqual(saved, confirmed)) unavailable('BINDING_CHANGED');

    const now = this.now().getTime();
    const productAt = Date.parse(source.productObservedAt);
    const instanceAt = Date.parse(source.instanceObservedAt);
    const mappingVerifiedAt = after.mapping.verifiedAt;
    if (!mappingVerifiedAt) unavailable('OBSERVATION_EXPIRED');
    const mappingAt = Date.parse(mappingVerifiedAt);
    const observedAt = Math.min(productAt, instanceAt);
    const validUntil = Math.min(observedAt + MAX_EVIDENCE_AGE_MS, Date.parse(facts.activeTo));
    if (![productAt, instanceAt, mappingAt].every(time => Number.isFinite(time) && time <= now)
      || productAt < Date.parse(after.mapping.updatedAt) || productAt < mappingAt
      || instanceAt < Date.parse(saved.evidence.instanceObservedAt) || validUntil <= now) unavailable('OBSERVATION_EXPIRED');

    const subscriptionInstanceId = saved.subscriptionInstanceId;
    const context: Omit<SubscriptionRuntimeContextResult, 'instance'> & {
      instance: Omit<SubscriptionRuntimeContextResult['instance'], 'homeStationId'> & { homeStationId: null }
    } = {
      schemaVersion: 1, subscriptionInstanceId, clientSubscriptionId, policyDigest: publication.policyDigest,
      policy: publication.runtimeProjection,
      instance: {
        subscriptionInstanceId, subscriptionTypeId: publication.subscriptionTypeId, policyVersion: publication.policyVersion,
        state: 'ACTIVE', activeFrom: facts.activeFrom, activeTo: facts.activeTo,
        frozenUntil: null, homeStationId: null, noShowBlockedUntil: null
      },
      evidence: {
        mappingId: after.mapping.mappingId, mappingRevision: after.mapping.revision, mappingVerifiedAt,
        publicationId: publication.publicationId, publishedAt: publication.publishedAt,
        instanceRevision: saved.revision, instanceAsOf: saved.evidence.instanceObservedAt
      }
    };
    return {
      schemaVersion: 1 as const, contextKind: 'RESIDENCY_BOOKING_CONTEXT' as const, providerProductId: RESIDENCY_PRODUCT_ID,
      purchasedAt: facts.purchasedAt, runtimeCompatibility, observedAt: new Date(observedAt).toISOString(),
      validUntil: new Date(validUntil).toISOString(), context
    };
  }

  protected now(): Date { return new Date(); }

  private validObservation(
    saved: StoredResidencyObservation | null,
    clientRefHash: string,
    owner: Pick<StoredResidencyObservation, 'tenantId' | 'providerClientId' | 'clientSubscriptionId'>,
    mappingRevision: number
  ): saved is StoredResidencyObservation {
    return !!saved && saved.schemaVersion === 1 && saved.sourceKind === 'VIVA_OWNED_SUBSCRIPTION_READ'
      && saved.tenantId === owner.tenantId && saved.providerClientId === owner.providerClientId
      && saved.clientSubscriptionId === owner.clientSubscriptionId && saved.clientRefHash === clientRefHash
      && saved.subscriptionInstanceId === residencyInstanceId(owner.tenantId, owner.clientSubscriptionId)
      && Number.isSafeInteger(saved.revision) && saved.revision > 0
      && Number.isSafeInteger(saved.evidence?.mappingRevision) && saved.evidence.mappingRevision > 0
      && saved.evidence.mappingRevision <= mappingRevision && Number.isFinite(Date.parse(saved.evidence.instanceObservedAt))
      && saved.facts?.providerProductId === RESIDENCY_PRODUCT_ID
      && saved.facts.providerClientId === owner.providerClientId && saved.facts.clientSubscriptionId === owner.clientSubscriptionId;
  }

  private sameBinding(before: ResidencyBindingSnapshot, after: ResidencyBindingSnapshot): boolean {
    const byVersion = (a: { policyVersion: number }, b: { policyVersion: number }) => a.policyVersion - b.policyVersion;
    return isDeepStrictEqual(before.mapping, after.mapping) && isDeepStrictEqual(before.fence, after.fence)
      && isDeepStrictEqual([...before.publications].sort(byVersion), [...after.publications].sort(byVersion));
  }
}
