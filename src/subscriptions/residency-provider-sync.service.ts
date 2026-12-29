import { ConflictException, ForbiddenException, Injectable, ServiceUnavailableException } from '@nestjs/common';
import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { isAbsolute } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { VivaAdminService } from '../integrations/viva/viva-admin.service';
import { migratedFreeRead, freeResidencyAdmitted, approvedLegacyZeroBindings, legacyZeroBindingDigest, residencyLegacyZeroReplacementAdmitted,
  residencyPaidRecoveryFingerprint, residencyPublicPaymentAdmitted } from './residency-admission-control';
import { RESIDENCY_FPR_EVENT_TYPES, RESIDENCY_PRODUCT_ID, residencyBookingCompatibilityMatches } from './residency-booking-policy';
import { ResidencyBookingContextResult, SubscriptionRuntimeContextService, SubscriptionRuntimeIdentity } from './subscription-runtime-context.service';
import { ResidencyActivationReadbackDto, ResidencyWorkerActivationDto, SubscriptionRuntimeContextDto } from './dto/subscription-runtime-context.dto';
import { ResidencyBindingSnapshot, ResidencyObservationRepository } from './residency-observation.repository';
import { hasConfirmedResidencyCard, confirmedFreeResidency, hasResidencyDepositFunding, normalizeResidencyProviderFacts, residencyDigest, residencyFailure, residencyInstanceId, withinResidencyDeadline,
  PAID_RESIDENCY_ORDER_AMOUNT_MINOR, ResidencyPaymentReference, ResidencyProviderFacts, StoredResidencyObservation, validateResidencyPublicPayment } from './residency-provider-observation';
import { resolveSubscriptionSalePeriod } from './subscription-sale-period-resolver';
import { subscriptionProjectionFenceBinding, subscriptionProjectionFenceBindingDigest,
  subscriptionProjectionFenceId } from './subscription-projection-fence';
import { StoredSubscriptionPolicyPublication } from './subscriptions.types';


/**
 * Default-off admission for the ordinary buyer refresh. The installed public offer is a
 * single 790 RUB residency subscription; until this flag is enabled the buyer path keeps
 * accepting any internally consistent PAID amount for the same product.
 */
const RESIDENCY_PUBLIC_EXACT_PAYMENT_FLAG = 'SUBSCRIPTIONS_RESIDENCY_PUBLIC_EXACT_PAYMENT';

function residencyPublicExactPaymentEnabled() {
  return process.env[RESIDENCY_PUBLIC_EXACT_PAYMENT_FLAG] === 'true';
}


function hasConfirmedZeroReplacementEvidence(transaction: Record<string, unknown>): boolean {
  const { products, paymentLegs, deposit, cardPaymentInfo, acquiringRrnCode, acquiringAuthCode, organization } = transaction;
  if (!Array.isArray(products) || products.length !== 1 || products[0]?.type !== 'SUBSCRIPTION'
    || !Number.isSafeInteger(products[0].cost) || products[0].cost <= 0
    || !Array.isArray(paymentLegs) || paymentLegs.length !== 0 || (deposit != null && deposit !== 0)
    || cardPaymentInfo != null || acquiringRrnCode != null || acquiringAuthCode != null
    || (organization != null && (typeof organization !== 'object' || Array.isArray(organization)))) return false;
  const organizationCurrency = (organization as Record<string, unknown> | null | undefined)?.currency;
  return [transaction.currency, products[0].currency, organizationCurrency].every(value => value == null || value === 'RUB');
}


/**
 * Historical FPR benefit for a purchase made under v1/v2, when v3 is already PUBLISHED but its
 * effectiveAt is still in the future. The right belongs to the earlier purchase and is bound to
 * the current publication, fence, mapping and the exact approved selector set; it never re-opens
 * a v3 purchase and never mixes Variant A and Variant B.
 */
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
  const purchasedAt = Date.parse(observation.facts.purchasedAt);
  if (!Number.isFinite(effectiveAt) || !Number.isFinite(purchasedAt)
    || !(purchasedAt < effectiveAt && effectiveAt <= now && Date.parse(current.publishedAt) <= now)) return;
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

  private displayReads = 0;

  /** Presentation only. Never return an authority usable for checkout. */
  async readPaidDisplay(authorization: string | undefined, clientSubscriptionId: string) {
    return this.paidDisplay(authorization, clientSubscriptionId);
  }

  async recheckPaidDisplay(authorization: string | undefined, clientSubscriptionId: string,
    schedule: (clientId: string, transactionId: string) => Promise<void>) {
    return this.paidDisplay(authorization, clientSubscriptionId, schedule);
  }

  private async paidDisplay(authorization: string | undefined, clientSubscriptionId: string,
    schedule?: (clientId: string, transactionId: string) => Promise<void>) {
    if (this.displayReads >= 8) throw new ServiceUnavailableException();
    this.displayReads++;
    let authorized = false;
    try {
      const actor = await this.identity.authorizeResidencyDisplay(authorization);
      authorized = true;
      const { studioId } = this.readConfig();
      const deadline = Date.now() + 8000;
      const evidence = await this.readEvidence(actor, clientSubscriptionId, studioId, deadline, false, true);
      const { facts, source } = evidence;
      if (!facts.eligible || !facts.activeFrom || !facts.activeTo || source.subscription.isFrozen === true
        || source.subscription.frozen === true) return { state: 'UNCONFIRMED' as const };

      // The display route stays read-only. Recovery can only reconcile a verified paid purchase.
      if (facts.purchaseAmountMinor === 0) {
        await this.readLegacyZeroProof(actor, evidence, deadline);
        if (await withinResidencyDeadline(() => this.identity.residencyWorkerProjectionExists(
          actor.tenantId, clientSubscriptionId), deadline)) return { state: 'UNCONFIRMED' as const };
      } else {
        if (!hasConfirmedResidencyCard(source.transaction, source.promoAmount)
          && !hasResidencyDepositFunding(source.transaction)) return { state: 'UNCONFIRMED' as const };
        const projected = () => this.identity.residencyWorkerProjectionExists(actor.tenantId, clientSubscriptionId);
        if (!await this.readBoundObservation(actor, clientSubscriptionId, projected,
          { providerTransactionId: facts.transactionId }, { evidence, deadline })) {
          if (schedule && process.env.SUBSCRIPTION_CHECKOUT_RECOVERY === 'true'
            && process.env.SUBSCRIPTIONS_RESIDENCY_PUBLIC_SCAN_MODE === 'activate' && Date.now() < deadline
            && !await withinResidencyDeadline(() => this.repository.read(actor.tenantId, clientSubscriptionId, deadline), deadline)) {
            // Queue acknowledgement is never a right. Only the next verified display read may show ACTIVE.
            await withinResidencyDeadline(() => schedule(actor.providerClientId, facts.transactionId), deadline)
              .catch(() => undefined);
          }
          return { state: 'UNCONFIRMED' as const };
        }
      }
      const checkedAt = this.now();
      if (Date.now() >= deadline || checkedAt.getTime() >= Date.parse(facts.activeTo)) residencyFailure('DEADLINE');
      return { state: 'ACTIVE' as const, productId: RESIDENCY_PRODUCT_ID, clientSubscriptionId,
        activeFrom: facts.activeFrom, activeTo: facts.activeTo, checkedAt: checkedAt.toISOString() };
    } catch (error) {
      if (!authorized) throw error;
      // Neither a missing instance nor a provider error discloses another client's information.
      throw new ServiceUnavailableException();
    } finally {
      this.displayReads--;
    }
  }

  /** Read an owned public residency term without activating or rewriting it. */
  async readTournamentRight(authorization: string | undefined, expected: {
    tenantId: string; clientId: string; clientSubscriptionId: string;
  }) {
    const { purchasedAt, ...right } = await this.readOwnedTournamentTerm(authorization, expected, 'RESIDENT_DAY');
    return right;
  }

  async readFprV5TournamentRight(authorization: string | undefined, expected: {
    tenantId: string; clientId: string; clientSubscriptionId: string;
  }) {
    return this.readOwnedTournamentTerm(authorization, expected, 'FPR_DISCOUNT');
  }

  /** Reuse the Viva authorization established by the buyer's residency read. */
  async readFprV5TournamentCatalog(studioScope: { studioId: string; organizationId: string }) {
    return this.viva.listExerciseTypes({ studioScope });
  }

  private async readOwnedTournamentTerm(authorization: string | undefined, expected: {
    tenantId: string; clientId: string; clientSubscriptionId: string;
  }, purpose: 'RESIDENT_DAY' | 'FPR_DISCOUNT') {
    const actor = await this.identity.authorizeResidencyTournamentRead(authorization);
    if (actor.tenantId !== expected.tenantId || actor.providerClientId !== expected.clientId) {
      throw new ForbiddenException({ code: 'RESIDENCY_7291_IDENTITY_MISMATCH' });
    }
    const { studioId } = this.readConfig();
    const deadline = Date.now() + 8000;
    const evidence = await this.readEvidence(actor, expected.clientSubscriptionId, studioId, deadline, false, true);
    const { facts, source } = evidence;
    const visits = source.subscription.visitsLeft;
    // FPR prices use the paid period even before Viva activates the visit counter.
    // Resident Day also grants an included visit and still requires an active counter.
    const pendingFpr = purpose === 'FPR_DISCOUNT' && facts.providerStatus === 'NEW';
    if (!facts.eligible || (facts.providerStatus !== 'ACTIVE' && !pendingFpr) || !facts.activeFrom || !facts.activeTo
      || (!(pendingFpr && visits == null)
        && (typeof visits !== 'number' || !Number.isSafeInteger(visits) || visits < 0 || visits > 30))) {
      throw new ConflictException({ code: 'RESIDENCY_7291_INSTANCE_UNVERIFIED' });
    }
    if (facts.purchaseAmountMinor === 0) {
      await this.readLegacyZeroProof(actor, evidence, deadline);
    } else if (hasResidencyDepositFunding(source.transaction)) {
      const projected = () => this.identity.residencyWorkerProjectionExists(actor.tenantId, expected.clientSubscriptionId);
      if (!await this.readBoundObservation(actor, expected.clientSubscriptionId, projected,
        { providerTransactionId: facts.transactionId }, { evidence, deadline })) {
        throw new ConflictException({ code: 'RESIDENCY_7291_INSTANCE_UNVERIFIED' });
      }
    } else {
      if (facts.purchaseAmountMinor !== (source.promoAmount ?? PAID_RESIDENCY_ORDER_AMOUNT_MINOR)
        || (pendingFpr && !hasConfirmedResidencyCard(source.transaction, source.promoAmount))
        || !validateResidencyPublicPayment(source.transaction, this.now().getTime(), source.promoAmount)) {
        throw new ConflictException({ code: 'RESIDENCY_7291_INSTANCE_UNVERIFIED' });
      }
      const snapshot = await withinResidencyDeadline(() => this.repository.binding(actor.tenantId, deadline), deadline);
      this.bindPurchase(snapshot, facts);
    }
    if (Date.now() >= deadline) residencyFailure('DEADLINE');
    return { activeFrom: Date.parse(facts.activeFrom), activeTo: Date.parse(facts.activeTo),
      visits: visits ?? undefined, purchasedAt: Date.parse(facts.purchasedAt) };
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

  /** Worker only. A buyer cannot cause a new complimentary issue to be imported. */
  async reconcileFreeIssue(dto: ResidencyWorkerActivationDto) {
    const actor = this.identity.residencyBackgroundIdentity(dto.providerClientId);
    const { clientSubscriptionId, providerTransactionId } = dto;
    const deadline = Date.now() + 8000;
    const evidence = await this.readEvidence(actor, clientSubscriptionId, this.readConfig().studioId, deadline, false, true);
    const { facts, source } = evidence;
    if (facts.transactionId !== providerTransactionId) residencyFailure('FREE_ISSUE_UNVERIFIED');
    if (!facts.eligible) return 'INELIGIBLE';
    if (facts.purchaseAmountMinor !== 0
      || !confirmedFreeResidency(source.transaction, Date.now())) residencyFailure('FREE_ISSUE_UNVERIFIED');
    const snapshot = await this.repository.binding(actor.tenantId, deadline);
    const { binding } = this.bindPurchase(snapshot, facts);
    const ordinary = await freeResidencyAdmitted({ ...actor, facts, binding }, false);
    if (!ordinary && !await withinResidencyDeadline(() => migratedFreeRead({ ...actor, facts, binding }), deadline)) return 'OUT_OF_SCOPE';
    const projected = () => this.identity.residencyWorkerProjectionExists(actor.tenantId, clientSubscriptionId);
    if (await withinResidencyDeadline(projected, deadline)) residencyFailure('PUBLIC_PROJECTED_INSTANCE');
    const existing = await this.repository.read(actor.tenantId, clientSubscriptionId, deadline);
    if (!existing && !ordinary) residencyFailure('FREE_ISSUE_UNVERIFIED');
    if (!existing) {
      const observation = this.buildObservation(actor, evidence, snapshot, binding);
      try { await this.repository.persist(snapshot, observation, deadline, false, 'issued-free'); }
      catch (error) {
        // A lost commit response is not permission to insert twice.
        if (!await this.repository.read(actor.tenantId, clientSubscriptionId, deadline)) throw error;
      }
    }
    await this.readLegacyZeroProof(actor, evidence, deadline);
    return existing ? 'VERIFIED' : 'BOUND';
  }

  /** Read-only evidence for commercial reconciliation. Never a grant or activation. */
  async expiredPaymentEvidence(dto: ResidencyWorkerActivationDto, candidate: {
    paidAt: number; until: number; expiredDigest?: string;
  }, deadline: number, policyDigest?: string) {
    const { providerClientId, clientSubscriptionId: id, providerTransactionId } = dto;
    const actor = this.identity.residencyBackgroundIdentity(providerClientId);
    const { tenantId } = actor;
    deadline = Math.min(deadline, Date.now() + 8000);
    const read = () => this.repository.read(tenantId, id, deadline);
    const saved = await read();
    if (!saved || saved.schemaVersion !== 1 || saved.sourceKind !== 'VIVA_OWNED_SUBSCRIPTION_READ'
      || saved.subscriptionInstanceId !== residencyInstanceId(tenantId, id) || saved.tenantId !== tenantId
      || saved.providerClientId !== providerClientId || saved.clientSubscriptionId !== id
      || saved.clientRefHash !== actor.clientRefHash || !this.hasValidStoredEvidence(saved, actor)
      || saved.facts.providerClientId !== providerClientId || saved.facts.clientSubscriptionId !== id
      || saved.facts.providerProductId !== RESIDENCY_PRODUCT_ID || saved.facts.transactionId !== providerTransactionId
      || saved.facts.paymentStatus !== 'PAID' || saved.facts.eligible !== true || saved.facts.denialReason !== null
      || !['NEW', 'ACTIVE'].includes(saved.facts.providerStatus)) residencyFailure('EXCEPTION_BINDING');

    const { source, facts } = await this.readEvidence(actor, id, this.readConfig().studioId, deadline, true, true);
    const { visitsLeft, visitsTotal } = source.subscription;
    const end = facts.providerExpirationDateRaw;
    const activation = facts.providerActivationDateRaw?.slice(0, 10);
    const now = this.now().getTime();
    if (!candidate.expiredDigest || facts.sourceDigest !== candidate.expiredDigest
      || facts.eligible !== false || facts.providerStatus !== 'EXPIRED' || facts.denialReason !== 'NOT_ACTIVE'
      || facts.paymentStatus !== 'PAID' || facts.purchaseAmountMinor !== PAID_RESIDENCY_ORDER_AMOUNT_MINOR
      || !hasConfirmedResidencyCard(source.transaction) || hasResidencyDepositFunding(source.transaction)
      || typeof visitsLeft !== 'number' || !Number.isSafeInteger(visitsLeft) || visitsLeft <= 0 || visitsLeft !== visitsTotal
      || source.subscription.isFrozen === true || source.subscription.frozen === true
      || !facts.providerPurchaseDateRaw || !activation || activation < facts.providerPurchaseDateRaw.slice(0, 10)
      || !end || !/^\d{4}-\d{2}-\d{2}$/.test(end) || end < activation
      // The provider gives only a calendar day. Wait until it has elapsed even at UTC-12.
      || !(Date.parse(end) + 36 * 3600000 <= now && now < candidate.until)
      || !facts.activeFrom || !facts.activeTo || end < facts.activeFrom.slice(0, 10)
      || Date.parse(facts.activeFrom) !== candidate.paidAt
      || Date.parse(facts.activeTo) !== candidate.until
      || !isDeepStrictEqual(this.purchaseIdentity(saved.facts), this.purchaseIdentity(facts))) {
      residencyFailure('EXCEPTION_EVIDENCE');
    }
    const snapshot = await this.repository.binding(tenantId, deadline);
    const { binding } = this.bindPurchase(snapshot, facts);
    if ((policyDigest !== undefined && binding.policyDigest !== policyDigest)
      || !isDeepStrictEqual(saved.binding, binding) || saved.evidence.mappingRevision > snapshot.mapping.revision
      || await withinResidencyDeadline(() => this.identity.residencyWorkerProjectionExists(tenantId, id), deadline)
      || !await this.repository.uniquePayment(tenantId, id, providerTransactionId, deadline)
      || !isDeepStrictEqual(saved, await read()) || Date.now() >= deadline) residencyFailure('EXCEPTION_CHANGED');
    return { purchase: residencyPaidRecoveryFingerprint({ tenantId, providerClientId, providerTransactionId, clientSubscriptionId: id }),
      proof: residencyDigest(['expired-v1', tenantId, binding, saved, facts]), until: facts.activeTo };
  }


  private validPaymentIds(dto: ResidencyWorkerActivationDto) {
    const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
    return [dto.clientSubscriptionId, dto.providerTransactionId, dto.providerClientId].every(value => uuid.test(value));
  }

  // This is coverage for the activation sweep only, never booking, admission or issuance authority.
  async settledPublicPayments(references: ResidencyPaymentReference[], deadline: number,
    rechecks: ReadonlySet<string>) {
    const settled = new Map<string, string>();
    if (!references.length) return settled;
    this.readConfig();
    const { tenantId } = this.identity.residencyBackgroundIdentity(references[0].clientId);
    const byId = new Map(references.map(r => [r.transactionId, r]));
    const rows = await this.repository.publicPaymentObservations(tenantId, [...byId.keys()], deadline);
    if (!rows.length) return settled;
    const snapshot = await this.repository.binding(tenantId, deadline);
    const seen = new Set<string>();
    const promos: { clientId: string; transactionId: string; amount: number }[] = [];
    for (const saved of rows) {
      const { facts, clientSubscriptionId } = saved;
      const id = facts?.transactionId;
      if (seen.has(id)) residencyFailure('OBSERVATION_NOT_UNIQUE');
      seen.add(id);
      const ref = byId.get(id);
      if (!ref?.listed || !this.validPaymentIds({ providerTransactionId: id, providerClientId: ref.clientId,
        clientSubscriptionId })) continue;
      const actor = this.identity.residencyBackgroundIdentity(ref.clientId);
      // Even a valid saved ACTIVE receipt can predate an early closure in Viva.
      if (rechecks.has(residencyPaidRecoveryFingerprint({ tenantId, providerClientId: ref.clientId,
        providerTransactionId: id, clientSubscriptionId }))) continue;
      const { listed } = ref;
      if (actor.tenantId !== tenantId || !this.matchesStoredRight(saved, actor, clientSubscriptionId, id)
        || facts.paymentStatus !== 'PAID' || !['NEW', 'ACTIVE'].includes(facts.providerStatus)
        || facts.windowOrigin !== 'VIVA_PAID_TRANSACTION_PAYMENT_DATE'
        || facts.purchaseAmountMinor !== listed.amountMinor || facts.acquisitionInstantNs !== listed.exactNs
        || facts.purchasedAt !== new Date(listed.paidAt).toISOString() || facts.paymentDate !== facts.purchasedAt
        || facts.activeFrom !== facts.purchasedAt || facts.activeTo !== new Date(listed.until).toISOString()
        || listed.until <= Date.now() || !this.hasValidStoredEvidence(saved, actor)) continue;
      const { binding } = this.bindPurchase(snapshot, facts);
      if (!isDeepStrictEqual(saved.binding, binding) || saved.evidence.mappingRevision > snapshot.mapping.revision) continue;
      if (listed.amountMinor < PAID_RESIDENCY_ORDER_AMOUNT_MINOR) {
        promos.push({ clientId: ref.clientId, transactionId: id, amount: listed.amountMinor });
      }
      settled.set(id, residencyDigest(saved));
    }
    if (promos.length) {
      const confirmed = await this.viva.verifiedResidencyPromos(promos, deadline);
      for (const promo of promos) if (!confirmed.has(promo.transactionId)) settled.delete(promo.transactionId);
    }
    const projected = await this.identity.residencyWorkerProjections(tenantId, rows.map(r => r.clientSubscriptionId), deadline);
    for (const row of rows) if (projected.has(row.clientSubscriptionId)) settled.delete(row.facts.transactionId);
    return settled;
  }

  private async publicPaymentScope(dto: ResidencyWorkerActivationDto) {
    if (!this.validPaymentIds(dto)) {
      residencyFailure('ACTIVATION_ID_INVALID');
    }
    const actor = this.identity.residencyBackgroundIdentity(dto.providerClientId);
    const projected = () => this.identity.residencyWorkerProjectionExists(actor.tenantId, dto.clientSubscriptionId);
    if (await withinResidencyDeadline(projected, Date.now() + 3000)) residencyFailure('PUBLIC_PROJECTED_INSTANCE');
    return { actor, projected };
  }

  // A prior binding only locates the instance. Never authorize a write from a scan hint.
  async recheckPublicPayment(dto: ResidencyWorkerActivationDto) {
    const { actor, projected } = await this.publicPaymentScope(dto);
    const deadline = Date.now() + 6000;
    const evidence = await this.readEvidence(actor, dto.clientSubscriptionId, this.readConfig().studioId,
      deadline, false, true);
    const { facts, source } = evidence;
    if (!facts.eligible || facts.transactionId !== dto.providerTransactionId
      || facts.purchaseAmountMinor !== PAID_RESIDENCY_ORDER_AMOUNT_MINOR
      || !hasConfirmedResidencyCard(source.transaction) || hasResidencyDepositFunding(source.transaction)) return null;
    const payment = validateResidencyPublicPayment(source.transaction, this.now().getTime());
    if (!payment) return null;
    // The same fresh, uniquely linked Viva evidence must also pass the full stored-right check.
    const existing = await this.readBoundObservation(actor, dto.clientSubscriptionId, projected,
      { providerTransactionId: dto.providerTransactionId, publicPayment: true }, { evidence, deadline });
    return existing ? payment : null;
  }

  async reconcilePublicPayment(dto: ResidencyWorkerActivationDto, activate: boolean, immediate = false) {
    const { actor, projected } = await this.publicPaymentScope(dto);
    const readback = () => this.readBoundObservation(actor, dto.clientSubscriptionId, projected,
      { providerTransactionId: dto.providerTransactionId, publicPayment: true });
    const existing = await readback();
    if (existing) return { active: true, activated: false };
    if (!activate || !await withinResidencyDeadline(() =>
      residencyPublicPaymentAdmitted({ ...dto, tenantId: actor.tenantId }, { phase: 'preflight' }, immediate), Date.now() + 3000)) {
      return { active: false, activated: false };
    }
    let acknowledged = false;
    try {
      await this.refreshOwned(actor, dto.clientSubscriptionId, dto.providerTransactionId, true, immediate);
      acknowledged = true;
    } catch (error) {
      if (error instanceof ServiceUnavailableException
        && (error.getResponse() as { code?: string }).code === 'RESIDENCY_SYNC_ADMISSION_STOPPED') {
        return { active: Boolean(await readback()), activated: false };
      }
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

  private matchesStoredRight(saved: StoredResidencyObservation, actor: SubscriptionRuntimeIdentity,
    clientSubscriptionId: string, transactionId?: string) {
    if (saved.schemaVersion !== 1 || saved.sourceKind !== 'VIVA_OWNED_SUBSCRIPTION_READ'
      || saved.tenantId !== actor.tenantId || saved.providerClientId !== actor.providerClientId
      || saved.clientSubscriptionId !== clientSubscriptionId || saved.clientRefHash !== actor.clientRefHash
      || saved.subscriptionInstanceId !== residencyInstanceId(actor.tenantId, clientSubscriptionId)
      || !saved.facts || saved.facts.providerClientId !== actor.providerClientId
      || saved.facts.clientSubscriptionId !== clientSubscriptionId || saved.facts.providerProductId !== RESIDENCY_PRODUCT_ID
      || saved.facts.eligible !== true || saved.facts.denialReason !== null
      || (transactionId !== undefined && saved.facts.transactionId !== transactionId)) return false;
    return true;
  }

  private async readBoundObservation(
    actor: SubscriptionRuntimeIdentity, clientSubscriptionId: string, projectionExists: () => Promise<boolean>,
    proof: { pilotAllowed: () => Promise<boolean>; providerTransactionId?: never }
      | { providerTransactionId: string; pilotAllowed?: never; publicPayment?: boolean },
    verified?: { evidence: Awaited<ReturnType<ResidencyProviderSyncService['readEvidence']>>; deadline: number }
  ): Promise<ResidencyBookingContextResult | null> {
    const observationId = residencyInstanceId(actor.tenantId, clientSubscriptionId);
    const { studioId, ttl } = this.readConfig();
    const deadline = verified?.deadline ?? Date.now() + 6000;
    const readStored = () => this.repository.read(actor.tenantId, clientSubscriptionId, deadline);
    const saved = await withinResidencyDeadline(readStored, deadline);
    if (!saved || !this.matchesStoredRight(saved, actor, clientSubscriptionId, proof.providerTransactionId)) return null;

    const partial = saved.facts.purchaseAmountMinor > 0 && saved.facts.purchaseAmountMinor < PAID_RESIDENCY_ORDER_AMOUNT_MINOR;
    if (proof.providerTransactionId !== undefined && !partial
      && saved.facts.purchaseAmountMinor !== PAID_RESIDENCY_ORDER_AMOUNT_MINOR) return null;

    if (!this.hasValidStoredEvidence(saved, actor)) residencyFailure('STORED_OBSERVATION_INVALID');

    const { source, facts, earliest } = verified?.evidence ?? await this.readEvidence(actor, clientSubscriptionId, studioId, deadline,
      partial || ('publicPayment' in proof && proof.publicPayment === true));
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

  private hasValidStoredEvidence(saved: StoredResidencyObservation, actor: SubscriptionRuntimeIdentity): boolean {
    const { clientSubscriptionId, binding, evidence, facts, refreshId, revision } = saved;
    return Boolean(binding && evidence && Number.isSafeInteger(revision) && revision >= 1
      && Number.isSafeInteger(evidence.mappingRevision) && evidence.mappingRevision >= 2
      && evidence.sourceDigest === facts.sourceDigest
      && [evidence.instanceObservedAt, evidence.productObservedAt].every(value =>
        Number.isFinite(Date.parse(value)) && Date.parse(value) <= this.now().getTime())
      && refreshId === residencyDigest({
        actor, clientSubscriptionId, binding, sourceDigest: facts.sourceDigest,
        instanceObservedAt: evidence.instanceObservedAt, productObservedAt: evidence.productObservedAt,
        mappingRevision: evidence.mappingRevision - 1
      }));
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

  private async readEvidence(actor: SubscriptionRuntimeIdentity, clientSubscriptionId: string, studioId: string,
    deadline: number, publicPayment = false, exactPublicPayment = false) {
    const exact = publicPayment || exactPublicPayment;
    const source = await withinResidencyDeadline(() => this.viva.readResidencySubscriptionEvidence({
      clientId: actor.providerClientId, clientSubscriptionId, studioId, deadline,
      ...(exact ? { requireUniqueTransaction: true } : {})
    }), deadline);
    const now = this.now();
    if (publicPayment && !validateResidencyPublicPayment(source.transaction, now.getTime(), source.promoAmount)) {
      residencyFailure('PUBLIC_PAYMENT_INELIGIBLE');
    }
    const facts = normalizeResidencyProviderFacts({
      providerClientId: actor.providerClientId, clientSubscriptionId,
      subscription: source.subscription, transaction: source.transaction, observedAt: now.toISOString()
    });
    // Unpaid, refunded or foreign evidence keeps its existing denial code on the buyer path.
    // Eligible zero-price evidence is checked separately against the existing right.
    // The full price is mandatory unless the exact paid invoice has a server-verified promo quote.
    if (exact && facts.eligible && facts.purchaseAmountMinor > 0
      && (source.subscription.isFrozen === true || source.subscription.frozen === true
        || source.transaction.possibleDoublePayment === true || source.transaction.processingStatus != null)) {
      residencyFailure('PUBLIC_PAYMENT_INELIGIBLE');
    }
    if (exactPublicPayment && facts.eligible && facts.purchaseAmountMinor !== 0) {
      if (facts.purchaseAmountMinor !== (source.promoAmount ?? PAID_RESIDENCY_ORDER_AMOUNT_MINOR)) {
        throw new ConflictException({ code: 'RESIDENCY_EXACT_PAYMENT_AMOUNT_MISMATCH' });
      }
      if (!validateResidencyPublicPayment(source.transaction, now.getTime(), source.promoAmount)) {
        residencyFailure('PUBLIC_PAYMENT_INELIGIBLE');
      }
    }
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

  private async readLegacyZeroRight(
    actor: SubscriptionRuntimeIdentity, evidence: Awaited<ReturnType<ResidencyProviderSyncService['readEvidence']>>,
    ttl: number, deadline: number
  ): Promise<ResidencyBookingContextResult> {
    const { source, facts, earliest } = evidence;
    const { publication, stored, mappingRevision } = await this.readLegacyZeroProof(actor, evidence, deadline, true);
    return this.contextFor(facts, publication, {
      subscriptionInstanceId: stored.subscriptionInstanceId,
      revision: stored.revision,
      evidence: { mappingRevision, productObservedAt: source.productObservedAt, instanceObservedAt: source.instanceObservedAt }
    }, earliest, ttl);
  }

  private async readLegacyZeroProof(
    actor: SubscriptionRuntimeIdentity, evidence: Awaited<ReturnType<ResidencyProviderSyncService['readEvidence']>>,
    deadline: number, allowReplacement = false
  ) {
    const { source, facts } = evidence;
    const reject = () => new ConflictException({ code: 'RESIDENCY_EXACT_PAYMENT_AMOUNT_MISMATCH' });
    const allowed = approvedLegacyZeroBindings();
    if (source.transaction.paymentMethod !== 'NO_PAYMENT') throw reject();
    let snapshot = await withinResidencyDeadline(() => this.repository.binding(actor.tenantId, deadline), deadline);
    const { publication, binding } = this.bindPurchase(snapshot, facts);
    const { tenantId, providerClientId, clientRefHash } = actor;
    const { clientSubscriptionId } = facts;
    const legacy = allowed.includes(legacyZeroBindingDigest(actor, facts, binding));
    if (!legacy) {
      const issue = { ...actor, facts, binding };
      if (!confirmedFreeResidency(source.transaction, Date.now())) throw reject();
      if (!await freeResidencyAdmitted(issue, false)) {
        if (source.subscription.isFrozen === true || source.subscription.frozen === true
          || !await withinResidencyDeadline(() => migratedFreeRead(issue), deadline)
          || await withinResidencyDeadline(() => this.identity.residencyWorkerProjectionExists(tenantId, clientSubscriptionId), deadline)
          || !await this.repository.uniquePayment(tenantId, clientSubscriptionId, facts.transactionId, deadline)) throw reject();
      }
    }

    const readStored = () => this.repository.read(tenantId, clientSubscriptionId, deadline);
    let stored = await withinResidencyDeadline(readStored, deadline);
    if (!stored && legacy && allowReplacement && hasConfirmedZeroReplacementEvidence(source.transaction)) {
      const observation = this.buildObservation(actor, evidence, snapshot, binding);
      if (await withinResidencyDeadline(() => residencyLegacyZeroReplacementAdmitted(observation), deadline)) {
        await this.repository.persist(snapshot, observation, deadline, false, 'legacy-zero-replacement');
        snapshot = await withinResidencyDeadline(() => this.repository.binding(tenantId, deadline), deadline);
        if (!isDeepStrictEqual(binding, this.bindPurchase(snapshot, facts).binding)) residencyFailure('BINDING_CHANGED');
        stored = await withinResidencyDeadline(readStored, deadline);
      }
    }
    if (!stored || stored.schemaVersion !== 1 || stored.sourceKind !== 'VIVA_OWNED_SUBSCRIPTION_READ'
      || stored.tenantId !== tenantId || stored.providerClientId !== providerClientId || stored.clientRefHash !== clientRefHash
      || stored.clientSubscriptionId !== clientSubscriptionId || stored.subscriptionInstanceId !== residencyInstanceId(tenantId, clientSubscriptionId)
      || stored.facts?.providerProductId !== RESIDENCY_PRODUCT_ID || stored.facts.providerClientId !== providerClientId
      || stored.facts.clientSubscriptionId !== clientSubscriptionId || stored.facts.eligible !== true || stored.facts.denialReason !== null
      || !isDeepStrictEqual(this.purchaseIdentity(stored.facts), this.purchaseIdentity(facts))
      || !isDeepStrictEqual(stored.binding, binding)
      || !this.hasValidStoredEvidence(stored, actor)
      || stored.evidence.mappingRevision > snapshot.mapping.revision
      || !isDeepStrictEqual(stored, await withinResidencyDeadline(readStored, deadline))) throw reject();
    if (Date.now() >= deadline) residencyFailure('DEADLINE');
    return { publication, stored, mappingRevision: snapshot.mapping.revision };
  }

  private async refreshOwned(
    actor: SubscriptionRuntimeIdentity,
    clientSubscriptionId: string,
    providerTransactionId?: string,
    publicPayment = false, immediate = false
  ): Promise<ResidencyBookingContextResult & { existingFprBenefit?: NonNullable<ReturnType<typeof existingFprBenefit>> }> {
    const exactPublicPayment = providerTransactionId === undefined && residencyPublicExactPaymentEnabled();
    const { studioId, ttl } = this.readConfig();
    const deadline = Date.now() + 8000;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      if (Date.now() >= deadline) residencyFailure('DEADLINE');
      const snapshot = await withinResidencyDeadline(() => this.repository.binding(actor.tenantId, deadline), deadline);
      const evidence = await this.readEvidence(actor, clientSubscriptionId, studioId, deadline, publicPayment, exactPublicPayment);
      const { source, facts, earliest } = evidence;
      const depositFunded = hasResidencyDepositFunding(source.transaction);
      const usePaidPublicReplay = exactPublicPayment || depositFunded;
      if (exactPublicPayment && facts.eligible && facts.purchaseAmountMinor === 0) {
        try { return await this.readLegacyZeroRight(actor, evidence, ttl, deadline); }
        catch (error) {
          const code = error instanceof ServiceUnavailableException ? (error.getResponse() as { code?: string }).code : null;
          if (code === 'RESIDENCY_SYNC_BINDING_CHANGED' && attempt === 0) continue;
          throw error;
        }
      }
      if (providerTransactionId !== undefined) {
        if (facts.transactionId !== providerTransactionId) {
          throw new ConflictException({ code: 'RESIDENCY_ACTIVATION_TRANSACTION_MISMATCH' });
        }
        if (!facts.eligible) throw new ForbiddenException({ code: 'RESIDENCY_SYNC_' + facts.denialReason });
        if (facts.purchaseAmountMinor !== PAID_RESIDENCY_ORDER_AMOUNT_MINOR
          && !(publicPayment && facts.purchaseAmountMinor === source.promoAmount)) {
          throw new ConflictException({ code: 'RESIDENCY_ACTIVATION_AMOUNT_MISMATCH' });
        }
      }
      // Reuse the paid-order replay rules only for eligible purchases. Refunds must persist denial.
      const paidOrder = providerTransactionId !== undefined || (usePaidPublicReplay && facts.eligible);
      const { publication, binding } = this.bindPurchase(snapshot, facts);
      const observation = this.buildObservation(actor, evidence, snapshot, binding);
      let stored: StoredResidencyObservation;
      // A paid buyer may arrive before checkout recovery or the network-wide scan.
      // Only a missing binding can use this path. All identifiers come from owned Viva evidence.
      let firstBooking = false;
      if (exactPublicPayment && facts.eligible && process.env.SUBSCRIPTIONS_RESIDENCY_PUBLIC_SCAN_MODE === 'activate'
        && !await withinResidencyDeadline(() => this.repository.read(actor.tenantId, clientSubscriptionId, deadline), deadline)) {
        const purchase = { tenantId: actor.tenantId, providerClientId: actor.providerClientId,
          providerTransactionId: facts.transactionId, clientSubscriptionId };
        firstBooking = await withinResidencyDeadline(() =>
          residencyPublicPaymentAdmitted(purchase, { phase: 'preflight' }, true), deadline);
      }
      const paymentAdmission = publicPayment || firstBooking ? {
        ...(immediate || firstBooking ? { immediate: true as const } : {}),
        funding: depositFunded ? 'deposit' as const : source.promoAmount ? 'promo-card' as const
          : hasConfirmedResidencyCard(source.transaction) ? 'card' as const : null
      } : depositFunded ? 'deposit-readback' : false;
      try { stored = await this.repository.persist(snapshot, observation, deadline, paidOrder, paymentAdmission); }
      catch (error) {
        const code = error instanceof ServiceUnavailableException ? (error.getResponse() as { code?: string }).code : null;
        if (code === 'RESIDENCY_SYNC_BINDING_CHANGED' && attempt === 0) continue;
        throw error;
      }
      if (Date.now() >= deadline) residencyFailure('DEADLINE');
      const sameRefresh = stored.refreshId === observation.refreshId
        && residencyDigest(stored.facts) === residencyDigest(facts);
      const paidOrderReplay = paidOrder && stored.facts.eligible
        && isDeepStrictEqual(this.purchaseIdentity(stored.facts), this.purchaseIdentity(facts));
      if ((!sameRefresh && !paidOrderReplay) || !isDeepStrictEqual(stored.binding, binding)
        || stored.clientRefHash !== actor.clientRefHash) residencyFailure('STORED_OBSERVATION_MISMATCH');
      const context = this.contextFor(facts, publication, usePaidPublicReplay && paidOrderReplay && !sameRefresh ? {
        subscriptionInstanceId: stored.subscriptionInstanceId, revision: stored.revision,
        evidence: { ...observation.evidence, mappingRevision: snapshot.mapping.revision }
      } : stored, earliest, ttl);
      const fprBenefit = existingFprBenefit(snapshot, publication, stored, this.now().getTime());
      return fprBenefit ? { ...context, existingFprBenefit: fprBenefit } : context;
    }
    return residencyFailure('REFRESH_CONFLICT');
  }

  private buildObservation(
    actor: SubscriptionRuntimeIdentity, { source, facts }: Awaited<ReturnType<ResidencyProviderSyncService['readEvidence']>>,
    snapshot: ResidencyBindingSnapshot, binding: StoredResidencyObservation['binding']
  ): StoredResidencyObservation {
    const { clientSubscriptionId } = facts;
    const { instanceObservedAt, productObservedAt, productEvidenceRef } = source;
    const now = this.now().toISOString();
    return { schemaVersion: 1, sourceKind: 'VIVA_OWNED_SUBSCRIPTION_READ',
      subscriptionInstanceId: residencyInstanceId(actor.tenantId, clientSubscriptionId), ...actor, clientSubscriptionId,
      facts, binding, evidence: { instanceObservedAt, productObservedAt, productEvidenceRef,
        sourceDigest: facts.sourceDigest, mappingRevision: snapshot.mapping.revision + 1 },
      revision: 1, createdAt: now, updatedAt: now,
      refreshId: residencyDigest({ actor, clientSubscriptionId, binding, sourceDigest: facts.sourceDigest,
        instanceObservedAt, productObservedAt, mappingRevision: snapshot.mapping.revision }) };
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
