import { Injectable, NotFoundException, ServiceUnavailableException } from '@nestjs/common';
import { isDeepStrictEqual } from 'node:util';
import { VivaAdminService } from '../integrations/viva/viva-admin.service';
import {
  RA_BOOST_AMOUNT_MINOR, RA_BOOST_DIRECTION_IDS, RA_BOOST_PRODUCT_ID, RA_BOOST_TYPE_IDS,
  resolveRaBoostLifecycle, type RaBoostBookingKind
} from './ra-boost';
import { raBoostBindingKey, raBoostClaimTargetKey, raBoostOperationId, type RaBoostRuntimeBinding } from './ra-boost-runtime.service';
import { normalizeRaBoostEvidence, raBoostEvidenceConflict, raBoostTargetBooking, validateRaBoostBookingScope, verifyRaBoostBooking } from './ra-boost-writer-evidence';
import { exactProviderId, providerInstant } from './residency-provider-observation';
import { SubscriptionCanonicalTargetResolverService } from './subscription-canonical-target-resolver.service';
import { SubscriptionRuntimeContextService } from './subscription-runtime-context.service';
import { SubscriptionsRepository } from './subscriptions.repository';

export const raBoostActions = ['JOIN_GAME', 'BOOK_GROUP_TRAINING', 'BOOK_TOURNAMENT'] as const;
export type RaBoostAction = (typeof raBoostActions)[number];
const bookingKinds: Record<RaBoostAction, RaBoostBookingKind> = {
  JOIN_GAME: 'GAME', BOOK_GROUP_TRAINING: 'GROUP_TRAINING', BOOK_TOURNAMENT: 'TOURNAMENT'
};

type Credentials = [authorization: string | undefined, integrationToken: string | undefined, writerToken: string | undefined];
type Actor = Awaited<ReturnType<SubscriptionRuntimeContextService['authorizeRaBoostWriter']>>;
export type RaBoostWriterBinding = RaBoostRuntimeBinding & { writer: NonNullable<RaBoostRuntimeBinding['writer']> };

@Injectable()
export class RaBoostWriterService {
  constructor(private readonly runtime: SubscriptionRuntimeContextService,
    private readonly targets: SubscriptionCanonicalTargetResolverService,
    private readonly repository: SubscriptionsRepository, private readonly viva: VivaAdminService) {}

  async intent(credentials: Credentials, purchaseKey: string, exerciseId: string, action: RaBoostAction) {
    const actor = await this.runtime.authorizeRaBoostWriter(...credentials);
    await this.repository.verifyRaBoostWriterIndexes();
    const id = raBoostBindingKey(actor.tenantId, actor.clientRefHash, purchaseKey);
    const existing = await this.repository.readRaBoostRuntimeBinding(id, actor.tenantId, actor.clientRefHash);
    if (existing) return this.intentReplay(existing, actor, exerciseId, action);
    const target = await this.readTarget(actor, exerciseId, action);
    const now = this.now().toISOString();
    const row: RaBoostWriterBinding = {
      _id: id, tenantId: actor.tenantId, clientRefHash: actor.clientRefHash, purchaseKey,
      intent: { intentId: id, purchaseKey, providerProductId: RA_BOOST_PRODUCT_ID,
        productAmountMinor: RA_BOOST_AMOUNT_MINOR, purchasedAt: now,
        activity: { tenantId: actor.tenantId, providerClientId: actor.providerClientId,
          exerciseId, startsAt: target.startsAt, bookingKind: bookingKinds[action] } },
      writer: { revision: 1, createdAt: now, action, stationId: target.stationId,
        directionId: target.directionId, typeId: target.typeId, sourceTransactionId: null, paymentDispatchStartedAt: null, claim: null },
      payment: null, instance: null, receipt: null
    };
    if (await this.repository.insertRaBoostIntent(row)) return this.intentResult(row);
    return this.intentReplay(await this.load(actor, purchaseKey), actor, exerciseId, action);
  }

  async beginDispatch(credentials: Credentials, purchaseKey: string) {
    const { row } = await this.authorizedRow(credentials, purchaseKey);
    if (row.writer.paymentDispatchStartedAt) return { state: 'RECONCILE' } as const;
    await this.advance(row, { 'writer.paymentDispatchStartedAt': this.now().toISOString() });
    // This is a journal transition, not commercial permission to submit a checkout.
    return { state: 'DISPATCH_SLOT_RECORDED', intentId: row.intent.intentId, checkoutAdmission: 'STOP' } as const;
  }

  async dispatch(credentials: Credentials, purchaseKey: string, intentId: string, transactionId: string) {
    const { row } = await this.authorizedRow(credentials, purchaseKey);
    // Only the trusted checkout producer may forward the original dispatch ACK.
    // In particular, a browser return, a discovered transaction or a retry is not that ACK.
    if (row.intent.intentId !== intentId || !row.writer.paymentDispatchStartedAt) throw raBoostEvidenceConflict();
    if (row.writer.sourceTransactionId) {
      if (row.writer.sourceTransactionId !== transactionId) throw raBoostEvidenceConflict();
      return { state: 'DISPATCH_RECORDED' } as const;
    }
    await this.advance(row, { 'writer.sourceTransactionId': transactionId });
    return { state: 'DISPATCH_RECORDED' } as const;
  }

  async observe(credentials: Credentials, purchaseKey: string) {
    const { row } = await this.authorizedRow(credentials, purchaseKey);
    if (row.receipt) return { state: 'REPLAY_AVAILABLE' } as const;
    const { payment, instance } = await this.readPaymentInstance(row);
    await this.advance(row, { payment, instance, 'intent.purchasedAt': payment.paidAt });
    return { state: 'OBSERVED' } as const;
  }

  async claim(credentials: Credentials, purchaseKey: string, expectedPriceMinor: number, priceEvidenceRef: string) {
    if (process.env.SUBSCRIPTIONS_RA_BOOST_USAGE_ENABLED !== 'true') {
      throw new ServiceUnavailableException({ code: 'RA_BOOST_USAGE_DISABLED' });
    }
    const { actor, row } = await this.authorizedRow(credentials, purchaseKey);
    const operationId = raBoostOperationId(row._id, row.intent.activity);
    if (row.receipt) return { state: 'REPLAY_AVAILABLE', operationId } as const;
    if (row.writer.claim) return { state: 'RECONCILE', operationId } as const;
    const target = await this.readTarget(actor, row.intent.activity.exerciseId, row.writer.action);
    if (target.startsAt !== row.intent.activity.startsAt || target.stationId !== row.writer.stationId
      || target.directionId !== row.writer.directionId || target.typeId !== row.writer.typeId
      || target.basePriceMinor !== expectedPriceMinor || target.priceEvidenceRef !== priceEvidenceRef) throw raBoostEvidenceConflict();
    const bookings = await this.readTargetBookings(actor, row);
    if (bookings.some(({ booking }) => booking.isCancelled !== true)) throw raBoostEvidenceConflict();
    const priorBookingIds = bookings.map(({ id }) => id);
    const { payment, instance } = await this.readPaymentInstance(row);
    const now = this.now();
    const lifecycle = resolveRaBoostLifecycle({ ...instance, instanceState: instance.state, paymentConfirmed: true, now: now.toISOString() });
    const starts = Date.parse(target.startsAt);
    if (lifecycle.state !== 'ACTIVE' || lifecycle.visitsRemaining < 1
      || !(now.getTime() < starts && starts < Date.parse(lifecycle.expiresAt!))) throw raBoostEvidenceConflict();
    await this.advance(row, { payment, instance, 'intent.purchasedAt': payment.paidAt,
      'writer.claim': { operationId, targetKey: raBoostClaimTargetKey(row), claimedAt: now.toISOString(),
        visitsConsumed: instance.visitsConsumed, priorBookingIds, priceEvidenceRef } });
    return { state: 'CLAIMED', operationId, target: { exerciseId: row.intent.activity.exerciseId,
      startsAt: target.startsAt, bookingKind: row.intent.activity.bookingKind }, clientSubscriptionId: instance.instanceId } as const;
  }

  async settle(credentials: Credentials, purchaseKey: string, bookingId?: string) {
    const { actor, row } = await this.authorizedRow(credentials, purchaseKey);
    if (row.receipt) {
      if (bookingId && row.receipt.bookingId !== bookingId) throw raBoostEvidenceConflict();
      return { state: 'REPLAY_AVAILABLE' } as const;
    }
    const claim = row.writer.claim;
    if (!claim || !row.instance || claim.operationId !== raBoostOperationId(row._id, row.intent.activity)) throw raBoostEvidenceConflict();
    const bookings = await this.readTargetBookings(actor, row);
    const { payment, instance } = await this.readPaymentInstance(row);
    const now = this.now().toISOString();
    const previous = new Set(claim.priorBookingIds);
    const candidates = bookings.filter(({ id }) => !previous.has(id));
    if (candidates.length !== 1 || (bookingId && candidates[0].id !== bookingId)
      || bookings.some(({ id, booking }) => previous.has(id) && booking.isCancelled !== true)
      || instance.visitsConsumed !== claim.visitsConsumed + 1) throw raBoostEvidenceConflict();
    const [candidate] = candidates;
    const references = { bookingId: candidate.id, ...verifyRaBoostBooking(candidate.booking, {
      instanceId: instance.instanceId, startsAt: row.intent.activity.startsAt, claimedAt: claim.claimedAt, observedAt: now }) };
    if (references.transactionId === payment.transactionId) throw raBoostEvidenceConflict();
    const receipt = { ...row.intent.activity, purchaseKey, operationId: claim.operationId,
      returnKey: claim.operationId, recordedAt: now, ...references };
    await this.advance(row, { payment, instance, receipt });
    return { state: 'OBSERVED_ONE_VISIT' } as const;
  }

  private async authorizedRow(credentials: Credentials, purchaseKey: string) {
    const actor = await this.runtime.authorizeRaBoostWriter(...credentials);
    await this.repository.verifyRaBoostWriterIndexes();
    return { actor, row: await this.load(actor, purchaseKey) };
  }

  private async load(actor: Actor, purchaseKey: string): Promise<RaBoostWriterBinding> {
    const row = await this.repository.readRaBoostRuntimeBinding(
      raBoostBindingKey(actor.tenantId, actor.clientRefHash, purchaseKey), actor.tenantId, actor.clientRefHash);
    if (!row?.writer || row.purchaseKey !== purchaseKey || row.intent?.activity?.tenantId !== actor.tenantId
      || row.intent.activity.providerClientId !== actor.providerClientId) {
      throw new NotFoundException({ code: 'RA_BOOST_WRITER_INTENT_NOT_FOUND' });
    }
    return { ...row, writer: row.writer };
  }

  private intentReplay(row: RaBoostRuntimeBinding, actor: Actor, exerciseId: string, action: RaBoostAction) {
    if (row.writer?.action !== action || row.intent.activity.exerciseId !== exerciseId
      || row.intent.activity.providerClientId !== actor.providerClientId) throw raBoostEvidenceConflict();
    return this.intentResult(row);
  }

  private intentResult(row: RaBoostRuntimeBinding) {
    const { exerciseId, startsAt, bookingKind } = row.intent.activity;
    return { state: 'INTENT_RECORDED', purchaseKey: row.purchaseKey, target: { exerciseId, startsAt, bookingKind },
      checkoutAdmission: 'STOP' } as const;
  }

  private async readTarget(actor: Actor, exerciseId: string, action: RaBoostAction) {
    const target = await this.targets.resolveLatest({ tenantId: actor.tenantId, targetId: exerciseId, action });
    const source = await this.viva.readRaBoostExercise(exerciseId);
    exactProviderId([source.id, source.exerciseId], exerciseId);
    const studio = source.studio as Record<string, unknown> | undefined;
    exactProviderId([source.studioId, studio?.id], target.stationId);
    const directionId = (source.exerciseDirection as Record<string, unknown> | undefined)?.id;
    const typeId = (source.exerciseType as Record<string, unknown> | undefined)?.id;
    const startsAt = providerInstant(source.timeFrom ?? source.startsAt);
    const status = exactProviderId([source.status, source.state]);
    if (target.targetId !== exerciseId || target.category !== bookingKinds[action] || target.currency !== 'RUB'
      || providerInstant(target.startsAt) !== startsAt || Date.parse(startsAt) <= this.now().getTime()
      || source.cancelled || source.canceled || !['NEW', 'ACTIVE', 'PLANNED', 'SCHEDULED'].includes(status)
      || typeof directionId !== 'number' || !RA_BOOST_DIRECTION_IDS.includes(directionId)
      || typeof typeId !== 'number' || !RA_BOOST_TYPE_IDS.includes(typeId)) throw raBoostEvidenceConflict();
    return { ...target, startsAt, directionId, typeId };
  }

  private async readTargetBookings(actor: Actor, row: RaBoostWriterBinding) {
    const exerciseId = row.intent.activity.exerciseId;
    const { stationId, directionId, typeId } = row.writer;
    const history = await this.viva.readRaBoostOwnedBookings(actor.providerClientId);
    const related = [...history].filter(([, booking]) => raBoostTargetBooking(booking, exerciseId));
    if (related.length > 10) throw raBoostEvidenceConflict();
    return related.map(([id, booking]) => ({ id, booking: validateRaBoostBookingScope(booking, {
      bookingId: id, providerClientId: actor.providerClientId, exerciseId, stationId, directionId, typeId
    }) }));
  }

  private async readPaymentInstance(row: RaBoostWriterBinding) {
    const transactionId = row.writer.sourceTransactionId;
    if (!transactionId || !row.writer.paymentDispatchStartedAt) throw raBoostEvidenceConflict();
    const providerClientId = row.intent.activity.providerClientId;
    const raw = await this.viva.readRaBoostPaymentInstance(providerClientId, transactionId);
    const result = normalizeRaBoostEvidence(raw, { providerClientId, transactionId, intentCreatedAt: row.writer.paymentDispatchStartedAt });
    const age = this.now().getTime() - Date.parse(result.instance.observedAt);
    if (age < 0 || age > 30_000 || (row.payment && !isDeepStrictEqual(row.payment, result.payment))
      || (row.instance && (row.instance.instanceId !== result.instance.instanceId
        || Date.parse(row.instance.observedAt) > Date.parse(result.instance.observedAt)))) throw raBoostEvidenceConflict();
    return result;
  }

  private async advance(row: RaBoostWriterBinding, fields: Parameters<SubscriptionsRepository['advanceRaBoostIntent']>[1]) {
    if (!await this.repository.advanceRaBoostIntent(row, fields)) throw raBoostEvidenceConflict();
  }

  protected now(): Date { return new Date(); }
}
