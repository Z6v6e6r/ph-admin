import { createHash, randomUUID } from 'node:crypto';
import { Collection, MongoServerError } from 'mongodb';
import { VivaAdminService } from '../integrations/viva/viva-admin.service';
import { ResidencyEntryCommand, ResidencyIncludedEntry } from './residency-included-entry';
import { readResidency7291ZeroEvidence, VIVA_RESIDENT_DAY_SERVICE } from './residency-7291-viva-evidence';
import { BOOKING_REVIEW_BACKOFF_MS, bookingDispatchReviewSlot, captureBookingDispatchSnapshot, reviewBookingDispatch,
  type BookingDispatchSnapshot } from './residency-7291-booking-review';
import { assertResidency7291BookingIndex, bookingCustodyConflicts, expireResidency7291BookingDispatch, retainResidency7291BookingAck,
  settleResidency7291BookingAck } from './residency-7291-booking-custody';

type Stage = 'UNPRICED' | 'ADMISSION_PREPARED' | 'ADMISSION_DISPATCHED' | 'REFUSED' | 'PREPARED' | 'BOOKING_DISPATCHED' | 'BOOKING_EXPIRED_UNVERIFIED' | 'BOOKING_LINKED' | 'PAYMENT_DISPATCHED' | 'PAYMENT_LINKED' | 'ZERO_CONFIRM_DISPATCHED';
type ZeroClaimStage = 'PAYMENT_DISPATCHED' | 'ZERO_CONFIRM_DISPATCHED';
type ZeroClaim = { id: string; stage: ZeroClaimStage; outcome: 'CLAIMED' | 'NOT_STARTED' };
export type Residency7291Attempt = { _id: string; command: ResidencyEntryCommand; amountMinor?: number; visitsBefore: number;
  stage: Stage; organizationId: string; bookingId?: string; transactionId?: string; bookingDispatch?: BookingDispatchSnapshot;
  zeroClaim?: ZeroClaim };
type Result = { state: 'PENDING_CONFIRMATION' } | { state: 'QUOTE_CHANGED' } | { state: 'ADMISSION_REFUSED' }
  | { state: 'PAYMENT_REQUIRED' | 'CONFIRMED'; bookingId: string; transactionId: string; amountMinor: number; paymentUrl?: string };
type Row = Record<string, any>;
const pending: Result = { state: 'PENDING_CONFIRMATION' };
const writeConcern = { w: 'majority' as const, j: true, wtimeoutMS: 5000 };
const readOptions = { readPreference: 'primary' as const, readConcern: { level: 'majority' as const }, maxTimeMS: 5000 };
const record = (x: unknown): x is Row => !!x && typeof x === 'object' && !Array.isArray(x);
const attemptId = (tenantId: string, clientId: string, requestOperationId: string) =>
  createHash('sha256').update(JSON.stringify([tenantId, clientId, requestOperationId])).digest('hex');

export function readResidency7291Attempt(attempts: Collection<Residency7291Attempt>, tenantId: string,
  clientId: string, requestOperationId: string) {
  return attempts.findOne({ _id: attemptId(tenantId, clientId, requestOperationId) }, readOptions);
}

/** Scoped to the tournament owner and one authenticated actor; financial claims survive process loss. */
export async function settleResidency7291(input: {
  command: ResidencyEntryCommand;
  phone: string;
  visitsNow: number | undefined;
  provider: VivaAdminService;
  quota: ResidencyIncludedEntry;
  attempts: Collection<Residency7291Attempt>;
  formAdmission: () => Promise<void>;
  readAdmission?: () => Promise<boolean>;
  claimAdmissionDispatch: () => Promise<boolean>;
  canContinueDispatch: () => Promise<boolean>;
  releaseAdmissionBeforeDispatch?: () => Promise<boolean>;
  newDispatchEnabled: boolean;
  dispatchDeadlineMs?: number;
  beforeProviderDispatch?: () => Promise<boolean>;
  bookingDispatchReviewEnabled?: boolean;
  bookingDispatchReviewOnly?: boolean;
  expectedAmountMinor?: number;
  confirmCopay?: (amountMinor: number) => Promise<boolean>;
}): Promise<Result> {
  const { command, provider, attempts, quota, visitsNow, expectedAmountMinor } = input;
  const _id = attemptId(command.tenantId, command.clientId, command.requestOperationId);
  let attempt = await attempts.findOne({ _id }, readOptions);
  if (attempt?.stage === 'BOOKING_EXPIRED_UNVERIFIED' || (attempt && bookingCustodyConflicts(attempt))) return pending;
  const studio = input.newDispatchEnabled && !input.bookingDispatchReviewOnly
    ? await provider.readResidency7291Studio(command.target.studioId).catch(() => undefined) : undefined;
  if (!attempt) {
    if (!studio || visitsNow === undefined || (expectedAmountMinor && !studio.onlinePaymentEnabled)) return pending;
    const candidate: Residency7291Attempt = { _id, command, organizationId: studio.organizationId,
      visitsBefore: visitsNow, stage: 'UNPRICED' };
    try {
      await attempts.insertOne(candidate, { writeConcern });
      attempt = candidate;
    } catch (error) {
      if (!(error instanceof MongoServerError) || error.code !== 11000) throw error;
      attempt = await attempts.findOne({ _id }, readOptions);
    }
  }
  if (!attempt || typeof attempt.organizationId !== 'string' || JSON.stringify(attempt.command) !== JSON.stringify(command)) return pending;
  const { visitsBefore, organizationId } = attempt;
  let { amountMinor, stage, bookingId, transactionId } = attempt;
  if (stage === 'BOOKING_EXPIRED_UNVERIFIED') return pending;
  if (input.bookingDispatchReviewOnly
    || (stage === 'BOOKING_DISPATCHED' && attempt.bookingDispatch
      && (input.bookingDispatchReviewEnabled || attempt.bookingDispatch.custodyVersion === 2))) {
    if (!input.bookingDispatchReviewEnabled || stage !== 'BOOKING_DISPATCHED' || bookingId
      || amountMinor === undefined || !attempt.bookingDispatch) return pending;
    if (expectedAmountMinor !== undefined && expectedAmountMinor !== amountMinor) return { state: 'QUOTE_CHANGED' };
    const recordedBookingId = amountMinor === 0 && await quota.readRecordedBookingAck(command);
    if (recordedBookingId) {
      await settleResidency7291BookingAck(attempts, attempt, recordedBookingId, 'QUOTA_ACK');
    } else if (Date.now() >= command.target.startsAt) {
      await expireResidency7291BookingDispatch(attempts, attempt);
    } else {
      await observeBookingDispatch(command, attempt.bookingDispatch, _id, provider, attempts);
    }
    return pending;
  }
  const dispatchDeadlineOpen = () => input.dispatchDeadlineMs === undefined || Date.now() < input.dispatchDeadlineMs;
  const canDispatch = studio?.organizationId === organizationId && visitsBefore === visitsNow;
  const advance = async (stage: Stage, next: Stage, fields: Partial<Residency7291Attempt> = {}) => {
    const result = await attempts.updateOne({ _id, stage }, { $set: { stage: next, ...fields } }, { writeConcern });
    return result.modifiedCount === 1;
  };
  const zeroDispatch = (dispatched: ZeroClaimStage, bookingId: string, transactionId?: string) => {
    const binding = { _id, bookingId, ...(transactionId !== undefined ? { transactionId } : {}) };
    const from = dispatched === 'PAYMENT_DISPATCHED' ? 'BOOKING_LINKED' : 'PAYMENT_LINKED';
    const zeroClaim: ZeroClaim = { id: randomUUID(), stage: dispatched, outcome: 'CLAIMED' };
    return {
      attemptId: _id,
      claim: async () => {
        if (!await input.canContinueDispatch() || !dispatchDeadlineOpen()) return false;
        if (from === 'BOOKING_LINKED' && !await quota.ensurePaymentDispatchClaim(command, bookingId)) return false;
        if (!dispatchDeadlineOpen()) return false;
        const result = await attempts.updateOne({ ...binding, stage: from },
          { $set: { stage: dispatched, zeroClaim } }, { writeConcern });
        return result.modifiedCount === 1;
      },
      recordNotStarted: async () => {
        await attempts.updateOne({ ...binding, stage: dispatched, 'zeroClaim.id': zeroClaim.id,
          'zeroClaim.stage': dispatched, 'zeroClaim.outcome': 'CLAIMED' },
        { $set: { 'zeroClaim.outcome': 'NOT_STARTED' } }, { writeConcern });
      }
    };
  };
  const readBookingSnapshot = async () => {
    const history = await provider.readResidency7291BookingHistory(command.clientId).catch(() => undefined);
    const snapshot = history && captureBookingDispatchSnapshot(command, [...history.values()], Date.now());
    if (!snapshot || (input.dispatchDeadlineMs !== undefined && snapshot.preBookingIds.length)) return undefined;
    return { ...snapshot, custodyVersion: 2 as const };
  };
  let bookingDispatch: BookingDispatchSnapshot | undefined;
  if (stage === 'UNPRICED') {
    if (!canDispatch || !dispatchDeadlineOpen() || !await quota.mayStart(command)) return pending;
    if (input.bookingDispatchReviewEnabled) await assertResidency7291BookingIndex(attempts);
    if (input.bookingDispatchReviewEnabled && !(bookingDispatch = await readBookingSnapshot())) return pending;
    if (!dispatchDeadlineOpen()) return pending;
    const decision = await quota.reserve(command, Date.now(), expectedAmountMinor);
    if (decision.kind === 'QUOTE_CHANGED') return { state: 'QUOTE_CHANGED' };
    if (decision.kind !== 'INCLUDED' && decision.kind !== 'HALF_PRICE') return pending;
    if (!await advance(stage, 'ADMISSION_PREPARED', { amountMinor: decision.amountMinor })) return pending;
    amountMinor = decision.amountMinor;
    stage = 'ADMISSION_PREPARED';
  }
  if (amountMinor === undefined) return pending;
  const included = amountMinor === 0;
  // Old attempts can outlive the paid quote. Do not start a new effect or
  // reveal a payable link once the original free visit has been returned.
  const quotedAmount = amountMinor;
  const priceStillValid = async () => included || await input.confirmCopay?.(quotedAmount) === true;
  const releaseRefused = async () => {
    if (!await input.releaseAdmissionBeforeDispatch?.() || !included) return;
    const evidenceRef = '7291-authoritative-admission-refusal';
    if (!await quota.refuseBeforeDispatch(command, evidenceRef)) {
      await quota.refuseRejectedBooking(command, {
        evidenceRef, status: 'REJECTED_NO_EFFECT', clientId: command.clientId,
        exerciseId: command.target.exerciseId, studioId: command.target.studioId,
        requestOperationId: command.requestOperationId, ownerOperationId: command.ownerOperationId,
        bookingsCreated: 0, transactionsCreated: 0, subscriptionVisitCount: 0
      });
    }
  };
  if (stage === 'REFUSED') {
    await releaseRefused();
    return { state: 'ADMISSION_REFUSED' };
  }
  if (expectedAmountMinor !== undefined && amountMinor !== expectedAmountMinor) return { state: 'QUOTE_CHANGED' };
  const noSend = attempt.zeroClaim;
  if (included && bookingId && noSend?.outcome === 'NOT_STARTED' && noSend.stage === stage
    && (stage === 'PAYMENT_DISPATCHED' || (stage === 'ZERO_CONFIRM_DISPATCHED' && transactionId))
    && canDispatch && dispatchDeadlineOpen() && await input.canContinueDispatch()
    && (!input.beforeProviderDispatch || await input.beforeProviderDispatch().catch(() => false)) && dispatchDeadlineOpen()) {
    // Consume this proof as the phase changes. An older runtime can claim the next send without a marker.
    const previous = stage === 'PAYMENT_DISPATCHED' ? 'BOOKING_LINKED' : 'PAYMENT_LINKED';
    const reopened = await attempts.updateOne({ _id, stage, bookingId, ...(transactionId ? { transactionId } : {}),
      'zeroClaim.id': noSend.id, 'zeroClaim.stage': stage, 'zeroClaim.outcome': 'NOT_STARTED' },
    { $set: { stage: previous }, $unset: { zeroClaim: '' } }, { writeConcern });
    if (reopened.modifiedCount !== 1) return pending;
    stage = previous;
  }
  const refuseWithoutDispatch = async (stage: Stage) => {
    if (!input.releaseAdmissionBeforeDispatch || !await advance(stage, 'REFUSED')) return false;
    await releaseRefused();
    return true;
  };
  const rejectAdmission = async (stage: Stage, failure: unknown) => {
    if (isAuthoritativeAdmissionRefusal(failure)) await refuseWithoutDispatch(stage);
  };
  if (stage === 'ADMISSION_PREPARED') {
    if (!canDispatch || !dispatchDeadlineOpen() || !await priceStillValid()
      || !dispatchDeadlineOpen() || !await advance(stage, 'ADMISSION_DISPATCHED')) return pending;
    try {
      await input.formAdmission();
    } catch (failure) {
      await rejectAdmission('ADMISSION_DISPATCHED', failure);
      throw failure;
    }
    if (!await advance('ADMISSION_DISPATCHED', 'PREPARED')) return pending;
    stage = 'PREPARED';
  } else if (stage === 'ADMISSION_DISPATCHED') {
    if (!canDispatch || !await input.readAdmission?.() || !await advance(stage, 'PREPARED')) return pending;
    stage = 'PREPARED';
  }
  const discountReason = `Residency 7291 ${_id}`;
  if (included && (stage === 'BOOKING_DISPATCHED' || stage === 'PAYMENT_DISPATCHED')) {
    const original = await quota.reserve(command);
    if (original.kind !== 'INCLUDED') return pending;
    if (stage === 'BOOKING_DISPATCHED' && original.attempt.phase === 'BOOKING_LINKED' && original.attempt.bookingId) {
      if (attempt.bookingDispatch) {
        await settleResidency7291BookingAck(attempts, attempt, original.attempt.bookingId, 'QUOTA_ACK');
        return pending;
      }
      if (await advance(stage, 'BOOKING_LINKED', { bookingId: original.attempt.bookingId })) {
        bookingId = original.attempt.bookingId;
        stage = 'BOOKING_LINKED';
      }
    }
    if (stage === 'PAYMENT_DISPATCHED' && original.attempt.phase === 'PAYMENT_LINKED' && original.attempt.transactionId
      && await advance(stage, 'PAYMENT_LINKED', { transactionId: original.attempt.transactionId })) {
      transactionId = original.attempt.transactionId;
      stage = 'PAYMENT_LINKED';
    }
  }
  if (stage === 'PREPARED') {
    if (!canDispatch || (!included && !studio?.onlinePaymentEnabled) || !await quota.mayStart(command)) return pending;
    if (input.bookingDispatchReviewEnabled) {
      await assertResidency7291BookingIndex(attempts);
      if (!bookingDispatch || Date.now() >= bookingDispatch.startedAt + 8_000) {
        bookingDispatch = await readBookingSnapshot();
      }
      if (!bookingDispatch) {
        return await refuseWithoutDispatch(stage) ? { state: 'ADMISSION_REFUSED' } : pending;
      }
    }
    if (!await priceStillValid() || !dispatchDeadlineOpen()) return pending;
    try {
      if (!await input.claimAdmissionDispatch()) return pending;
    } catch (failure) {
      await rejectAdmission(stage, failure);
      throw failure;
    }
    if (included && !await quota.ensureBookingDispatchClaim(command)) return pending;
    const dispatchBeforeMs = bookingDispatch && Math.min(
      bookingDispatch.leaseUntil, command.target.startsAt, input.dispatchDeadlineMs ?? Infinity);
    const dispatchWindowOpen = () => dispatchBeforeMs === undefined || Date.now() < dispatchBeforeMs;
    if (!dispatchWindowOpen() || !await advance(stage, 'BOOKING_DISPATCHED', bookingDispatch && { bookingDispatch })) return pending;
    if (!dispatchWindowOpen()) return pending;
    const booking = await provider.createExerciseBooking({ exerciseId: command.target.exerciseId,
      clientId: command.clientId, phone: input.phone, forbidRedirect: true,
      ...(dispatchBeforeMs !== undefined ? { dispatchBeforeMs } : {}),
      beforeResidencyDispatch: input.beforeProviderDispatch });
    if (booking.outcome === 'REJECTED' && booking.reasonCode === 'RESIDENCY_7291_STOP_BEFORE_BOOKING_POST') {
      return await refuseWithoutDispatch('BOOKING_DISPATCHED') ? { state: 'ADMISSION_REFUSED' } : pending;
    }
    if (booking.outcome !== 'CREATED') return pending;
    bookingId = booking.bookingId;
    if (bookingDispatch && !dispatchWindowOpen()) {
      await retainResidency7291BookingAck(attempts, { ...attempt, stage: 'BOOKING_DISPATCHED', bookingDispatch },
        bookingId, 'VIVA_ACK');
      return pending;
    }
    const linked = bookingDispatch
      ? await settleResidency7291BookingAck(attempts, { ...attempt, stage: 'BOOKING_DISPATCHED', bookingDispatch },
        bookingId, 'VIVA_ACK', dispatchBeforeMs)
      : (!included || await quota.recordBooking(command, bookingId))
        && await advance('BOOKING_DISPATCHED', 'BOOKING_LINKED', { bookingId });
    if (!linked) return pending;
    stage = 'BOOKING_LINKED';
  }
  if (stage === 'BOOKING_LINKED' && bookingId) {
    if (!canDispatch || !dispatchDeadlineOpen() || (!included && !studio?.onlinePaymentEnabled)) return pending;
    const originalBookingId = bookingId;
    if (included && (bookingDispatch ?? attempt.bookingDispatch)?.custodyVersion === 2
      && !await quota.ensureAcknowledgedBookingBeforeStart(command, originalBookingId)) return pending;
    const booking = await provider.readResidency7291Booking({ clientId: command.clientId,
      exerciseId: command.target.exerciseId, bookingId: originalBookingId }).catch(() => undefined);
    if (!booking || !matchesActiveBooking(command, originalBookingId, booking)
      || booking.settled !== false || booking.transactionId != null
      || !await priceStillValid() || !await input.canContinueDispatch() || !dispatchDeadlineOpen()) return pending;
    // The zero path claims its original booking only after the Viva preflight.
    // Once the checkout CAS wins, even a lost HTTP response is reconciliation only.
    const residencyZeroDispatch = included ? zeroDispatch('PAYMENT_DISPATCHED', originalBookingId) : undefined;
    if (!included && (!await advance(stage, 'PAYMENT_DISPATCHED') || !dispatchDeadlineOpen())) return pending;
    const checkout = await provider.createBookingPaymentCheckout({ clientId: command.clientId, clientPhone: input.phone,
      studioId: command.target.studioId, bookingIds: [originalBookingId], paymentMethod: included ? 'NO_PAYMENT' : 'SMS',
      amountMinor, baseAmountMinor: command.target.basePriceMinor, discountAmountMinor: command.target.basePriceMinor - amountMinor,
      discountReason, productId: VIVA_RESIDENT_DAY_SERVICE, exactResidencyService: true,
      ...(included && { verifiedResidencyBooking: booking }),
      residencyZeroDispatch, dispatchBeforeMs: input.dispatchDeadlineMs,
      beforeResidencyDispatch: input.beforeProviderDispatch }).catch(() => undefined);
    if (!checkout?.transactionId) return pending;
    if (included && !await quota.recordPayment(command, originalBookingId, checkout.transactionId)) return pending;
    if (!await advance('PAYMENT_DISPATCHED', 'PAYMENT_LINKED', { transactionId: checkout.transactionId })) return pending;
    transactionId = checkout.transactionId;
    stage = 'PAYMENT_LINKED';
  }
  if (stage === 'PAYMENT_DISPATCHED' && bookingId) {
    const candidate = await provider.findResidency7291Transaction({ clientId: command.clientId,
      studioId: command.target.studioId, bookingId, discountReason, zero: included }).catch(() => undefined);
    if (!candidate) return pending;
    const observed = await provider.readTournamentCopayTransaction(candidate).catch(() => undefined);
    const booking = await provider.readResidency7291Booking({ clientId: command.clientId, exerciseId: command.target.exerciseId, bookingId })
      .catch(() => undefined);
    if (!booking || !record(observed)
      || !matchesWire(command, { bookingId, transactionId: candidate, amountMinor, organizationId }, observed, booking, included)
      || !['WAITING', 'UNPAID', 'PAID'].includes(observed.status)) return pending;
    if (included && !await quota.recordPayment(command, bookingId, candidate)) return pending;
    if (!await advance(stage, 'PAYMENT_LINKED', { transactionId: candidate })) return pending;
    transactionId = candidate;
    stage = 'PAYMENT_LINKED';
  }
  if (!bookingId || !transactionId || (stage !== 'PAYMENT_LINKED' && stage !== 'ZERO_CONFIRM_DISPATCHED')) return pending;
  const receipt = { bookingId, transactionId, amountMinor };
  const linked = { ...receipt, organizationId };
  const read = async () => {
    const [transaction, booking] = await Promise.all([
      provider.readTournamentCopayTransaction(linked.transactionId),
      provider.readResidency7291Booking({ clientId: command.clientId, exerciseId: command.target.exerciseId, bookingId: linked.bookingId })
    ]);
    return { transaction, booking };
  };
  let observed = await read().catch(() => undefined);
  if (!observed || !record(observed.transaction) || !record(observed.booking)) return pending;
  if (!included) {
    const { transaction, booking } = observed;
    if (isResidency7291Paid(command, linked, transaction, booking)) return { state: 'CONFIRMED', ...receipt };
    if (!matchesWire(command, linked, transaction, booking, false)) return pending;
    const paymentUrl = safePaymentUrl(transaction.cardPaymentInfo?.paymentUrl);
    const cardStatus = transaction.cardPaymentInfo?.status;
    const activeCard = ['WAITING', 'UNPAID'].includes(transaction.status)
      && (cardStatus === 'PENDING' || (transaction.status === 'WAITING' && cardStatus === 'NEW'));
    const alreadySettled = booking.settled === true
      || (record(booking.bookingSettlement) && booking.bookingSettlement.status === 'PAID');
    return paymentUrl && activeCard && !alreadySettled && await priceStillValid()
      && Date.parse(transaction.paymentDueDate) > Date.now()
      ? { state: 'PAYMENT_REQUIRED', ...receipt, paymentUrl } : pending;
  }
  if (observed.transaction.status === 'WAITING' && stage === 'PAYMENT_LINKED' && canDispatch
    && matchesWire(command, linked, observed.transaction, observed.booking, true)
    && await input.canContinueDispatch()
    && dispatchDeadlineOpen()) {
    try {
      await provider.confirmResidencyZeroTransaction(transactionId, input.dispatchDeadlineMs, input.beforeProviderDispatch,
        zeroDispatch('ZERO_CONFIRM_DISPATCHED', bookingId, transactionId));
    } catch { return pending; }
    observed = await read().catch(() => undefined);
  }
  if (!observed || !record(observed.transaction) || !record(observed.booking)
    || !matchesWire(command, linked, observed.transaction, observed.booking, true)) return pending;
  // Read the exact visit count again after the provider mutation, never substitute the earlier count.
  const fresh = await provider.readResidencySubscriptionEvidence({ clientId: command.clientId,
    clientSubscriptionId: command.clientSubscriptionId, studioId: command.target.studioId }).catch(() => undefined);
  const after = fresh?.subscription.visitsLeft;
  if (typeof after !== 'number') return pending;
  const proof = readResidency7291ZeroEvidence({ command, bookingId, transactionId, evidenceRef: '7291-runtime:' + _id,
    currency: 'RUB', ...observed, visitsBefore: { subscriptionId: command.clientSubscriptionId, visitsLeft: visitsBefore },
    visitsAfter: { subscriptionId: command.clientSubscriptionId, visitsLeft: after } });
  if (!proof) return pending;
  if (await quota.consume(command, bookingId, transactionId, proof)) return { state: 'CONFIRMED', ...receipt };
  const decision = await quota.reserve(command);
  return decision.kind === 'INCLUDED' && decision.attempt.phase === 'CONSUMED'
    && decision.attempt.bookingId === bookingId && decision.attempt.transactionId === transactionId
    ? { state: 'CONFIRMED', ...receipt } : pending;
}

async function observeBookingDispatch(command: ResidencyEntryCommand, snapshot: BookingDispatchSnapshot,
  _id: string, provider: VivaAdminService, attempts: Collection<Residency7291Attempt>) {
  const now = Date.now();
  const slot = bookingDispatchReviewSlot(command, snapshot, now);
  if (!slot) return;
  const field = `bookingDispatch.${slot}`;
  const guard = { _id, stage: 'BOOKING_DISPATCHED' as const, bookingId: { $exists: false },
    'bookingDispatch.preDigest': snapshot.preDigest, [field]: { $exists: false },
    ...(slot === 'followupReview' ? { 'bookingDispatch.review.checkedAt': snapshot.review?.checkedAt,
      'bookingDispatch.review.state': 'ABSENT_SUSPECTED' } : {})
  };
  const lease = now + BOOKING_REVIEW_BACKOFF_MS;
  const claimed = await attempts.updateOne({ ...guard, $or: [
    { 'bookingDispatch.reviewLeaseUntil': { $exists: false } },
    { 'bookingDispatch.reviewLeaseUntil': { $lte: now } }
  ] }, { $set: { 'bookingDispatch.reviewLeaseUntil': lease } }, { writeConcern });
  if (claimed.modifiedCount !== 1) return;
  const history = await provider.readResidency7291BookingHistory(command.clientId).catch(() => undefined);
  const checkedAt = Date.now();
  const review = history && checkedAt < lease
    && reviewBookingDispatch(command, snapshot, [...history.values()], checkedAt);
  if (review) await attempts.updateOne({ ...guard, 'bookingDispatch.reviewLeaseUntil': lease },
    { $set: { [field]: review } }, { writeConcern });
}

function isAuthoritativeAdmissionRefusal(failure: unknown): boolean {
  if (!(failure instanceof Error) || !('getResponse' in failure) || typeof failure.getResponse !== 'function') return false;
  const response: unknown = failure.getResponse();
  return record(response) && [
    'RESIDENCY_7291_ADMISSION_REFUSED',
    'TOURNAMENT_RULE_OR_CAPACITY_CHANGED', 'TOURNAMENT_OPERATION_ALREADY_STARTED', 'TOURNAMENT_RULE_CHANGED',
    'LEVEL_NOT_ALLOWED', 'PLAYER_LEVEL_REQUIRED', 'PLAYER_LEVEL_UNKNOWN', 'ACTIVITY_LEVEL_INVALID',
    'PLAYER_GENDER_REQUIRED', 'GENDER_NOT_ALLOWED'
  ].includes(response.code);
}

type LinkedPayment = { bookingId: string; transactionId: string; amountMinor: number; organizationId: string };
type WireTarget = Pick<ResidencyEntryCommand, 'tenantId' | 'clientId' | 'requestOperationId'>
  & { target: Pick<ResidencyEntryCommand['target'], 'studioId' | 'exerciseId' | 'basePriceMinor'> };

export function isResidency7291Paid(command: WireTarget, linked: LinkedPayment, transaction: unknown, booking: unknown): boolean {
  if (!record(transaction) || !record(booking) || !matchesWire(command, linked, transaction, booking, false)) return false;
  return transaction.status === 'PAID' && booking.transactionId === linked.transactionId && booking.settled === true
    && booking.paymentType === 'ONE_TIME' && booking.cost === linked.amountMinor
    && Array.isArray(transaction.paymentLegs) && transaction.paymentLegs.length === 1
    && exactCardLeg(transaction.paymentLegs[0], linked.amountMinor, transaction.cardPaymentInfo?.status)
    && record(booking.bookingSettlement) && booking.bookingSettlement.status === 'PAID' && booking.bookingSettlement.outstanding === 0;
}

function exactCardLeg(leg: unknown, amount: number, cardStatus: unknown): boolean {
  if (!record(leg) || (leg.type !== undefined && leg.type !== 'CARD')
    || (leg.status !== undefined && leg.status !== 'PAID')
    || (leg.amount !== undefined && leg.amount !== amount)
    || (leg.amountKopecks !== undefined && leg.amountKopecks !== amount)
    || (cardStatus !== undefined && cardStatus !== 'CONFIRMED')) return false;
  return leg.source === undefined ? leg.type === 'CARD' && leg.status === 'PAID' && leg.amount === amount
    : leg.source === 'CARD_ONLINE' && leg.amountKopecks === amount && cardStatus === 'CONFIRMED';
}

function matchesWire(command: WireTarget, linked: LinkedPayment,
  tx: Row, booking: Row, zero: boolean): boolean {
  const { target, tenantId, clientId, requestOperationId } = command;
  const { bookingId, transactionId, amountMinor, organizationId } = linked;
  const line = tx.products?.[0];
  const discount = target.basePriceMinor - amountMinor;
  const discountParts = line?.discountParts;
  const unsettledCard = !zero && ['WAITING', 'UNPAID'].includes(tx.status);
  return tx.id === transactionId && tx.client?.id === clientId && tx.paymentStudio?.id === target.studioId
    && tx.organization?.id === organizationId && (tx.currency === undefined || tx.currency === 'RUB')
    && (tx.organization?.currency === undefined || tx.organization.currency === 'RUB')
    && tx.paymentMethod === (zero ? 'NO_PAYMENT' : 'SMS')
    && tx.discountReason === `Residency 7291 ${attemptId(tenantId, clientId, requestOperationId)}`
    && tx.sum === target.basePriceMinor && tx.discount === discount && tx.toPay === amountMinor && tx.deposit === 0
    && (!zero || tx.status === 'PAID' || booking.settled === false)
    && (tx.appliedSubscriptionIds === undefined || (Array.isArray(tx.appliedSubscriptionIds) && tx.appliedSubscriptionIds.length === 0))
    && tx.refunded !== true && tx.refundSum === null && tx.refundedAt === null
    && Array.isArray(tx.transactionRefunds) && tx.transactionRefunds.length === 0
    && Array.isArray(tx.products) && tx.products.length === 1 && line?.id === VIVA_RESIDENT_DAY_SERVICE
    && line.type === 'SERVICE' && line.count === 1 && line.cost === target.basePriceMinor && line.discount === discount
    && Array.isArray(discountParts) && discountParts.length === 1
    && discountParts[0]?.source === 'MANUAL' && discountParts[0]?.amount === discount
    && (line.refunded === false || (unsettledCard && line.refunded === null))
    && (line.refundStatus === 'NONE' || (unsettledCard && line.refundStatus === null))
    && Array.isArray(line.paymentBookingIds) && line.paymentBookingIds.length === 1 && line.paymentBookingIds[0] === bookingId
    && (line.clientBookingId === undefined || line.clientBookingId === bookingId)
    && (line.linkedExerciseId == null || line.linkedExerciseId === target.exerciseId)
    && (booking.transactionId == null || booking.transactionId === transactionId)
    && (!zero || tx.status === 'PAID' || booking.paymentType === 'ON_PLACE')
    && (!zero || (Array.isArray(tx.paymentLegs) && tx.paymentLegs.length === 0
      && tx.acquiringRrnCode == null && tx.acquiringAuthCode == null))
    && matchesPurchasedService(tx, booking, linked)
    && matchesActiveBooking(command, bookingId, booking);
}

function matchesActiveBooking(command: WireTarget, bookingId: string, booking: Row): boolean {
  const { target, clientId } = command;
  return booking.id === bookingId && booking.exerciseId === target.exerciseId && booking.studio?.id === target.studioId
    && booking.client?.id === clientId && booking.exerciseDirection?.id === 7291 && booking.exerciseType?.id === 839
    && booking.isCancelled === false && booking.cancelled !== true && booking.canceled !== true
    && !['CANCELED', 'CANCELLED'].includes(String(booking.status ?? '').toUpperCase())
    && booking.clientSubscriptionId === null && booking.freeVisitId === null;
}

function matchesPurchasedService(tx: Row, booking: Row, linked: LinkedPayment): boolean {
  const services = tx.purchasedServices;
  if (tx.status !== 'PAID' && (services == null || (Array.isArray(services) && services.length === 0))) return true;
  if (!Array.isArray(services) || services.length !== 1) return false;
  const [service] = services;
  return record(service) && service.product?.id === VIVA_RESIDENT_DAY_SERVICE
    && service.bookingId === linked.bookingId
    && (service.transactionFormat === undefined || service.transactionFormat === 'BOOKING_PAYMENT_SERVICE')
    && service.cost === linked.amountMinor && typeof service.oneTimeId === 'string' && service.oneTimeId.length > 0
    && (booking.clientOneTimeId === service.oneTimeId || (tx.status !== 'PAID' && booking.clientOneTimeId == null));
}

function safePaymentUrl(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  try {
    const url = new URL(value);
    return url.origin === 'https://pay.vivacrm.ru' && !url.username && !url.password ? url.toString() : undefined;
  } catch { return undefined; }
}
