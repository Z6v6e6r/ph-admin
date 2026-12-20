import { createHash } from 'node:crypto';
import { type Collection, type Document, type Filter, MongoServerError } from 'mongodb';

export const RESIDENCY_INCLUDED_TOURNAMENT_DIRECTION = '7291';
const DAY = 86_400_000;
const ID = /^[A-Za-z0-9._:-]{1,200}$/;
const VIVA_INSTANCE_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const writeConcern = { w: 'majority' as const, j: true, wtimeoutMS: 5000 };
const readOptions = { readConcern: { level: 'majority' as const }, readPreference: 'primary' as const, maxTimeMS: 5000 };
export const RESIDENCY_ENTRY_INDEXES = [
  { field: 'operationKeys', name: 'residency_entry_request_and_owner' },
  { field: 'entry.bookingId', name: 'residency_entry_booking' },
  { field: 'entry.transactionId', name: 'residency_entry_payment' }
].map(({ field, name }) => ({
  key: { tenantId: 1 as const, [field]: 1 as const },
  name, unique: true, partialFilterExpression: { [field]: { $type: 'string' } }
}));

function duplicateKey(failure: unknown): boolean {
  return failure instanceof MongoServerError && failure.code === 11000;
}

function sameIndexFields(a: Document, b: Document): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

export interface ResidencyEntryTarget {
  exerciseId: string;
  studioId: string;
  category: string;
  directionId: string;
  startsAt: number;
  endsAt: number;
  basePriceMinor: number;
}

export interface ResidencyEntryInstance {
  tenantId: string;
  clientId: string;
  /** Exact purchased Viva instance. Never use the catalog ID or a CUP projection ID here. */
  clientSubscriptionId: string;
  activeFrom: number;
  activeTo: number;
}

export interface ResidencyEntryCommand extends ResidencyEntryInstance {
  requestOperationId: string;
  ownerOperationId: string;
  target: ResidencyEntryTarget;
}

type EntryPhase = 'RESERVED' | 'BOOKING_DISPATCHED' | 'BOOKING_LINKED' | 'PAYMENT_DISPATCHED' | 'PAYMENT_LINKED' | 'CONSUMED';
type EntryAttempt = {
  requestOperationId: string;
  ownerOperationId: string;
  target: ResidencyEntryTarget;
  phase: EntryPhase;
  bookingId?: string;
  transactionId?: string;
  zeroEvidenceRef?: string;
};

export interface ResidencyEntryDocument extends ResidencyEntryInstance {
  _id: string;
  history: { status: 'UNUSED' | 'USED'; evidenceRef: string };
  entry?: EntryAttempt;
  refusals: Array<{ requestOperationId: string; ownerOperationId: string; evidenceRef: string;
    cancellation?: ResidencyEntryCancellation & { settlementEvidenceRef: string } }>;
  operationKeys: string[];
}

export type ResidencyEntryDecision =
  | { kind: 'NOT_APPLICABLE' | 'OUTSIDE_WINDOW' | 'HISTORY_UNRESOLVED' | 'ENTRY_PENDING' | 'ALREADY_SETTLED' | 'REFUSED' | 'OPERATION_MISMATCH' | 'QUOTE_CHANGED' }
  | { kind: 'HALF_PRICE'; amountMinor: number }
  | { kind: 'INCLUDED'; amountMinor: 0; attempt: EntryAttempt };

export interface ResidencyZeroEvidence {
  /** Values read independently from the exact Viva transaction and confirmed booking. */
  evidenceRef: string;
  transaction: { id: string; clientId: string; exerciseId: string; studioId: string; bookingIds: string[];
    status: string; currency: string; basePriceMinor: number; discountMinor: number;
    totalMinor: number; toPayMinor: number; chargedMinor: number; depositMinor: number;
    appliedSubscriptionIds: string[]; refunded: boolean };
  booking: { id: string; clientId: string; exerciseId: string; studioId: string; paid: boolean;
    cancelled: boolean; subscriptionVisitCount: number };
}

export interface ResidencyHistoricalZeroEvidence extends ResidencyZeroEvidence {
  instance: ResidencyEntryInstance;
  paidAt: number;
}

export interface ResidencyBookingRefusal {
  evidenceRef: string;
  status: 'REJECTED_NO_EFFECT';
  clientId: string;
  exerciseId: string;
  studioId: string;
  requestOperationId: string;
  ownerOperationId: string;
  bookingsCreated: 0;
  transactionsCreated: 0;
  subscriptionVisitCount: 0;
}

export interface ResidencyEntryCancellation {
  bookingId: string;
  transactionId: string;
  cancelledAt: number;
  refundedAt: number;
}

export type ReadResidencyEntryCancellation = (
  original: ResidencyEntryCommand, bookingId: string, transactionId: string
) => Promise<ResidencyEntryCancellation | 'UNVERIFIED' | undefined>;

function instanceKey(instance: ResidencyEntryInstance): string {
  return createHash('sha256').update(JSON.stringify([
    RESIDENCY_INCLUDED_TOURNAMENT_DIRECTION, instance.tenantId, instance.clientSubscriptionId
  ])).digest('hex');
}

function operationKeys(command: ResidencyEntryCommand): string[] {
  return [
    JSON.stringify(['request', command.clientId, command.requestOperationId]),
    JSON.stringify(['owner', command.ownerOperationId])
  ];
}

function sameTarget(a: ResidencyEntryTarget, b: ResidencyEntryTarget): boolean {
  return a.exerciseId === b.exerciseId && a.studioId === b.studioId && a.category === b.category
    && a.directionId === b.directionId && a.startsAt === b.startsAt && a.endsAt === b.endsAt
    && a.basePriceMinor === b.basePriceMinor;
}

function validInstance(instance: ResidencyEntryInstance): boolean {
  return [instance.tenantId, instance.clientId].every(validId)
    && typeof instance.clientSubscriptionId === 'string' && VIVA_INSTANCE_ID.test(instance.clientSubscriptionId)
    && Number.isSafeInteger(instance.activeFrom) && Number.isSafeInteger(instance.activeTo)
    && [30 * DAY, 30 * DAY - 1].includes(instance.activeTo - instance.activeFrom);
}

function validId(value: unknown): value is string {
  return typeof value === 'string' && ID.test(value);
}

function validCommand(command: ResidencyEntryCommand): boolean {
  const { target } = command;
  return validInstance(command)
    && [target.exerciseId, target.studioId, command.requestOperationId, command.ownerOperationId].every(validId)
    && target.category === 'TOURNAMENT' && target.directionId === RESIDENCY_INCLUDED_TOURNAMENT_DIRECTION
    && Number.isSafeInteger(target.startsAt) && Number.isSafeInteger(target.endsAt) && target.endsAt > target.startsAt
    && Number.isSafeInteger(target.basePriceMinor)
    && target.basePriceMinor > 0 && target.basePriceMinor <= 1_000_000;
}

function withinWindow(command: ResidencyEntryCommand, now: number): boolean {
  return Number.isSafeInteger(now) && command.activeFrom <= now && now < command.target.startsAt
    && command.target.endsAt <= command.activeTo;
}

function bindsInstance(row: ResidencyEntryInstance, instance: ResidencyEntryInstance): boolean {
  return row.tenantId === instance.tenantId && row.clientId === instance.clientId
    && row.clientSubscriptionId === instance.clientSubscriptionId && row.activeFrom === instance.activeFrom
    && row.activeTo === instance.activeTo;
}

function classify(row: ResidencyEntryDocument | null, command: ResidencyEntryCommand): ResidencyEntryDecision | null {
  if (!row || !bindsInstance(row, command) || !row.history.evidenceRef) return { kind: 'HISTORY_UNRESOLVED' };
  const refusal = row.refusals.find(item => item.requestOperationId === command.requestOperationId
    || item.ownerOperationId === command.ownerOperationId);
  if (refusal) return { kind: refusal.requestOperationId === command.requestOperationId
    && refusal.ownerOperationId === command.ownerOperationId ? 'REFUSED' : 'OPERATION_MISMATCH' };
  const { entry } = row;
  if (entry && (entry.requestOperationId === command.requestOperationId || entry.ownerOperationId === command.ownerOperationId)) {
    if (entry.requestOperationId !== command.requestOperationId || entry.ownerOperationId !== command.ownerOperationId
      || !sameTarget(entry.target, command.target)) return { kind: 'OPERATION_MISMATCH' };
    return { kind: 'INCLUDED', amountMinor: 0, attempt: entry };
  }
  if (entry?.phase === 'CONSUMED' && entry.target.exerciseId === command.target.exerciseId) {
    return { kind: 'ALREADY_SETTLED' };
  }
  if (row.history.status === 'USED' || entry?.phase === 'CONSUMED') {
    return { kind: 'HALF_PRICE', amountMinor: command.target.basePriceMinor - Math.floor(command.target.basePriceMinor / 2) };
  }
  return entry ? { kind: 'ENTRY_PENDING' } : null;
}

function matchesZeroEvidence(command: ResidencyEntryCommand, bookingId: string, transactionId: string,
  evidence: ResidencyZeroEvidence): boolean {
  const { transaction, booking, evidenceRef } = evidence;
  const bound = (value: { clientId: string; exerciseId: string; studioId: string }) =>
    value.clientId === command.clientId && value.exerciseId === command.target.exerciseId && value.studioId === command.target.studioId;
  return validId(evidenceRef) && !!transaction && !!booking && transaction.id === transactionId
    && bound(transaction) && transaction.status === 'PAID'
    && transaction.currency === 'RUB' && Array.isArray(transaction.bookingIds)
    && transaction.bookingIds.length === 1 && transaction.bookingIds[0] === bookingId
    && transaction.basePriceMinor === command.target.basePriceMinor && transaction.discountMinor === transaction.basePriceMinor
    && transaction.totalMinor === 0 && transaction.toPayMinor === 0 && transaction.chargedMinor === 0
    && transaction.depositMinor === 0 && Array.isArray(transaction.appliedSubscriptionIds)
    && transaction.appliedSubscriptionIds.length === 0 && transaction.refunded === false
    && booking.id === bookingId && bound(booking) && booking.paid === true && booking.cancelled === false
    && booking.subscriptionVisitCount === 0;
}

/**
 * Owner-only persistence. The caller must resolve actor, active purchase, canonical exercise,
 * level and history from their authorities before invoking this class. It must pass only
 * independent Viva readback as payment evidence. A write that may have committed never grants
 * a second dispatch. History and states deliberately have no TTL.
 */
export class ResidencyIncludedEntry {
  private constructor(private readonly entries: Collection<ResidencyEntryDocument>) {}

  static async connect(entries: Collection<ResidencyEntryDocument>): Promise<ResidencyIncludedEntry> {
    const indexes = await entries.listIndexes({ maxTimeMS: 5000 }).toArray();
    for (const expected of RESIDENCY_ENTRY_INDEXES) {
      const present = indexes.find(index => index.name === expected.name);
      if (!present?.unique || !sameIndexFields(present.key, expected.key)
        || !sameIndexFields(present.partialFilterExpression, expected.partialFilterExpression)
        || present.sparse || present.collation) throw new Error('RESIDENCY_ENTRY_INDEXES_NOT_READY');
    }
    return new ResidencyIncludedEntry(entries);
  }

  /** Require an authoritative reconciliation or proof that the new instance has no prior usage. */
  async registerHistory(instance: ResidencyEntryInstance, history: ResidencyEntryDocument['history']): Promise<void> {
    if (!validInstance(instance) || !validId(history.evidenceRef) || !['UNUSED', 'USED'].includes(history.status)) {
      throw new Error('RESIDENCY_ENTRY_HISTORY_INVALID');
    }
    const { tenantId, clientId, clientSubscriptionId, activeFrom, activeTo } = instance;
    const _id = instanceKey(instance);
    try {
      await this.entries.insertOne({ _id, tenantId, clientId, clientSubscriptionId, activeFrom, activeTo,
        history: { status: history.status, evidenceRef: history.evidenceRef }, refusals: [], operationKeys: [] }, { writeConcern });
    } catch (failure) {
      if (!duplicateKey(failure)) throw failure;
      const existing = await this.entries.findOne({ _id }, readOptions);
      if (!existing || !bindsInstance(existing, instance) || existing.history.status !== history.status
        || existing.history.evidenceRef !== history.evidenceRef) throw new Error('RESIDENCY_ENTRY_HISTORY_CONFLICT');
    }
  }

  async quote(command: ResidencyEntryCommand, effectiveAt: number, now = Date.now(),
    readCancellation?: ReadResidencyEntryCancellation): Promise<number | null> {
    if (!validCommand(command) || !withinWindow(command, now) || !Number.isSafeInteger(effectiveAt) || now < effectiveAt) return null;
    const row = await this.entries.findOne({ _id: instanceKey(command) }, readOptions);
    if (!row) return command.activeFrom >= effectiveAt ? 0 : null;
    const decision = classify(row, command);
    if (!decision) return 0;
    if (readCancellation && (decision.kind === 'HALF_PRICE' || decision.kind === 'ALREADY_SETTLED')) {
      const cancellation = await this.readCancelledEntry(row, command, readCancellation, now);
      if (cancellation === 'UNVERIFIED') return null;
      if (cancellation) return 0;
    }
    return decision.kind === 'INCLUDED' || decision.kind === 'HALF_PRICE' ? decision.amountMinor : null;
  }

  async restoreCancelledEntry(command: ResidencyEntryCommand,
    readCancellation: ReadResidencyEntryCancellation, now = Date.now()): Promise<boolean> {
    if (!validCommand(command) || !withinWindow(command, now)) return false;
    const row = await this.entries.findOne({ _id: instanceKey(command) }, readOptions);
    const decision = classify(row, command);
    if (decision?.kind !== 'HALF_PRICE' && decision?.kind !== 'ALREADY_SETTLED') return true;
    const candidate = await this.readCancelledEntry(row, command, readCancellation, now);
    if (candidate === 'UNVERIFIED') return false;
    if (!candidate) return true;
    const { original, cancellation, settlementEvidenceRef } = candidate;
    const restored = await this.entries.updateOne({
      ...this.where(original, 'CONSUMED'), 'history.status': 'USED',
      'entry.bookingId': cancellation.bookingId, 'entry.transactionId': cancellation.transactionId,
      'entry.zeroEvidenceRef': settlementEvidenceRef
    }, {
      $set: { 'history.status': 'UNUSED' },
      $unset: { entry: '' },
      $push: { refusals: { requestOperationId: original.requestOperationId, ownerOperationId: original.ownerOperationId,
        evidenceRef: '7291-viva-cancelled-and-refunded', cancellation: { ...cancellation, settlementEvidenceRef } } }
    }, { writeConcern });
    // A competing request may have already reserved the restored visit.
    // Reconcile on a new read instead of using this stale cancellation proof.
    return restored.modifiedCount === 1;
  }

  private async readCancelledEntry(row: ResidencyEntryDocument | null, command: ResidencyEntryCommand,
    readCancellation: ReadResidencyEntryCancellation, now: number) {
    const entry = row?.entry;
    if (!row || !bindsInstance(row, command) || row.history.status !== 'USED'
      || entry?.phase !== 'CONSUMED' || !entry.bookingId || !entry.transactionId || !entry.zeroEvidenceRef) return;
    const original = { ...command, target: entry.target,
      requestOperationId: entry.requestOperationId, ownerOperationId: entry.ownerOperationId };
    if (!validCommand(original)) return;
    const cancellation = await readCancellation(original, entry.bookingId, entry.transactionId);
    if (cancellation === 'UNVERIFIED' || cancellation === undefined) return cancellation;
    if (cancellation.bookingId !== entry.bookingId || cancellation.transactionId !== entry.transactionId
      || !Number.isSafeInteger(cancellation.cancelledAt) || !Number.isSafeInteger(cancellation.refundedAt)
      || cancellation.cancelledAt < original.activeFrom
      || cancellation.refundedAt < cancellation.cancelledAt || cancellation.refundedAt > now) return 'UNVERIFIED';
    return { original, cancellation, settlementEvidenceRef: entry.zeroEvidenceRef };
  }

  /** Automatic initialization is limited to verified new terms on or after the launch boundary. */
  async initializeNewTerm(instance: ResidencyEntryInstance, effectiveAt: number, now = Date.now()): Promise<void> {
    if (!validInstance(instance) || !Number.isSafeInteger(effectiveAt)
      || instance.activeFrom < effectiveAt || instance.activeFrom > now) return;
    const _id = instanceKey(instance);
    if (await this.entries.findOne({ _id }, readOptions)) return;
    try {
      await this.registerHistory(instance, { status: 'UNUSED', evidenceRef: `7291-launch:${effectiveAt}` });
    } catch (failure) {
      const current = await this.entries.findOne({ _id }, readOptions);
      if (!current || !bindsInstance(current, instance)) throw failure;
      // Another authenticated request can initialize and consume the same term between reads.
      if (!(failure instanceof Error) || failure.message !== 'RESIDENCY_ENTRY_HISTORY_CONFLICT') throw failure;
    }
  }

  /** Records an externally confirmed included entry before enabling new claims. */
  async recordHistoricalSettlement(command: ResidencyEntryCommand, evidence: ResidencyHistoricalZeroEvidence): Promise<boolean> {
    const { tenantId, clientId, clientSubscriptionId, activeFrom, activeTo, requestOperationId, ownerOperationId } = command;
    const { target } = command;
    const bookingId = evidence.booking.id;
    const transactionId = evidence.transaction.id;
    if (!validCommand(command) || !evidence.instance || !bindsInstance(evidence.instance, command)
      || !Number.isSafeInteger(evidence.paidAt) || evidence.paidAt < activeFrom
      || evidence.paidAt >= target.startsAt
      || target.startsAt < activeFrom || target.endsAt > activeTo
      || !validId(bookingId) || !validId(transactionId) || !matchesZeroEvidence(command, bookingId, transactionId, evidence)) {
      return false;
    }

    const scope = { _id: instanceKey(command), tenantId, clientId, clientSubscriptionId, activeFrom, activeTo };
    const entry: EntryAttempt = {
      requestOperationId, ownerOperationId, target, bookingId, transactionId, phase: 'CONSUMED',
      zeroEvidenceRef: evidence.evidenceRef
    };
    try {
      const result = await this.entries.updateOne(
        { ...scope, 'history.status': 'UNUSED', entry: { $exists: false },
          'refusals.requestOperationId': { $ne: requestOperationId }, 'refusals.ownerOperationId': { $ne: ownerOperationId } },
        { $set: { history: { status: 'USED', evidenceRef: evidence.evidenceRef }, entry },
          $setOnInsert: { refusals: [] }, $addToSet: { operationKeys: { $each: operationKeys(command) } } },
        { ...writeConcern, upsert: true }
      );
      return result.modifiedCount === 1 || result.upsertedCount === 1;
    } catch (failure) {
      if (!duplicateKey(failure)) throw failure;
      const row = await this.entries.findOne(scope, readOptions);
      const previous = row?.entry;
      return previous?.phase === 'CONSUMED' && previous.bookingId === bookingId && previous.transactionId === transactionId
        && previous.requestOperationId === requestOperationId && previous.ownerOperationId === ownerOperationId
        && previous.zeroEvidenceRef === evidence.evidenceRef && sameTarget(previous.target, target);
    }
  }

  async mayStart(command: ResidencyEntryCommand, now = Date.now()): Promise<boolean> {
    if (!validCommand(command) || !withinWindow(command, now)) return false;
    const decision = classify(await this.entries.findOne({ _id: instanceKey(command) }, readOptions), command);
    return !decision || decision.kind === 'INCLUDED' || decision.kind === 'HALF_PRICE';
  }

  async reserve(command: ResidencyEntryCommand, now = Date.now(), expectedAmountMinor?: number): Promise<ResidencyEntryDecision> {
    if (command.target.category !== 'TOURNAMENT' || command.target.directionId !== RESIDENCY_INCLUDED_TOURNAMENT_DIRECTION) {
      return { kind: 'NOT_APPLICABLE' };
    }
    const { startsAt, endsAt, basePriceMinor, exerciseId, studioId } = command.target;
    if (!validCommand(command)) {
      throw new Error('RESIDENCY_ENTRY_COMMAND_INVALID');
    }
    const _id = instanceKey(command);
    const row = await this.entries.findOne({ _id }, readOptions);
    const quoteMatches = (decision: ResidencyEntryDecision | null): ResidencyEntryDecision | null => {
      if (expectedAmountMinor === undefined) return decision;
      if (!decision) return expectedAmountMinor === 0 ? null : { kind: 'QUOTE_CHANGED' };
      return (decision.kind === 'INCLUDED' || decision.kind === 'HALF_PRICE') && decision.amountMinor !== expectedAmountMinor
        ? { kind: 'QUOTE_CHANGED' } : decision;
    };
    const decision = quoteMatches(classify(row, command));
    // An existing operation can be recovered after its eligibility window closes.
    if (decision?.kind === 'INCLUDED' || decision?.kind === 'REFUSED'
      || decision?.kind === 'OPERATION_MISMATCH' || decision?.kind === 'ALREADY_SETTLED') return decision;
    if (!withinWindow(command, now)) {
      return { kind: 'OUTSIDE_WINDOW' };
    }
    if (decision) return decision;
    const { requestOperationId, ownerOperationId } = command;
    const target = { exerciseId, studioId, category: command.target.category, directionId: command.target.directionId,
      startsAt, endsAt, basePriceMinor };
    const entry: EntryAttempt = { requestOperationId, ownerOperationId, target, phase: 'RESERVED' };
    try {
      const saved = await this.entries.updateOne({ _id, clientId: command.clientId, activeFrom: command.activeFrom,
        activeTo: command.activeTo, 'history.status': 'UNUSED', entry: { $exists: false },
        'refusals.requestOperationId': { $ne: requestOperationId },
        'refusals.ownerOperationId': { $ne: ownerOperationId } },
      { $set: { entry }, $addToSet: { operationKeys: { $each: operationKeys(command) } } }, { writeConcern });
      if (saved.modifiedCount === 1) return { kind: 'INCLUDED', amountMinor: 0, attempt: entry };
    } catch (failure) {
      if (!duplicateKey(failure)) throw failure;
      return { kind: 'OPERATION_MISMATCH' };
    }
    return quoteMatches(classify(await this.entries.findOne({ _id }, readOptions), command)) ?? { kind: 'ENTRY_PENDING' };
  }

  async readRecordedBookingAck(command: ResidencyEntryCommand): Promise<string | undefined> {
    if (!validCommand(command)) return;
    const decision = classify(await this.entries.findOne({ _id: instanceKey(command) }, readOptions), command);
    if (decision?.kind === 'INCLUDED' && decision.attempt.phase === 'BOOKING_LINKED'
      && validId(decision.attempt.bookingId)) return decision.attempt.bookingId;
  }

  async claimBookingDispatch(command: ResidencyEntryCommand, now = Date.now()): Promise<boolean> {
    return withinWindow(command, now) && this.transition(command, 'RESERVED', 'BOOKING_DISPATCHED');
  }

  async ensureBookingDispatchClaim(command: ResidencyEntryCommand, now = Date.now()): Promise<boolean> {
    if (!withinWindow(command, now)) return false;
    if (await this.claimBookingDispatch(command, now)) return true;
    const existing = classify(await this.entries.findOne({ _id: instanceKey(command) }, readOptions), command);
    return existing?.kind === 'INCLUDED' && existing.attempt.phase === 'BOOKING_DISPATCHED';
  }

  async recordBooking(command: ResidencyEntryCommand, bookingId: string): Promise<boolean> {
    return validId(bookingId) && this.transition(command, 'BOOKING_DISPATCHED', 'BOOKING_LINKED', { 'entry.bookingId': bookingId });
  }

  /** Called after the original attempt has durably accepted this exact booking ACK. */
  async ensureAcknowledgedBookingBeforeStart(command: ResidencyEntryCommand, bookingId: string): Promise<boolean> {
    if (!validCommand(command) || !validId(bookingId)) return false;
    const original = { tenantId: command.tenantId, clientSubscriptionId: command.clientSubscriptionId,
      'history.status': 'UNUSED', $expr: { $lt: [{ $toLong: '$$NOW' }, '$entry.target.startsAt'] } };
    let writeError: unknown;
    try {
      if (await this.transition(command, 'BOOKING_DISPATCHED', 'BOOKING_LINKED',
        { 'entry.bookingId': bookingId }, { ...original, 'entry.bookingId': { $exists: false } })) return true;
    } catch (error) {
      writeError = error;
    }
    // A prior invocation can lose the write acknowledgment or stop just after claiming payment.
    const current = await this.entries.findOne({
      ...this.where(command, 'BOOKING_LINKED'), ...original, 'entry.bookingId': bookingId,
      'entry.phase': { $in: ['BOOKING_LINKED', 'PAYMENT_DISPATCHED'] }
    }, readOptions);
    if (current) return true;
    if (writeError !== undefined) throw writeError;
    return false;
  }

  async claimPaymentDispatch(command: ResidencyEntryCommand, bookingId: string): Promise<boolean> {
    return validId(bookingId) && this.transition(command, 'BOOKING_LINKED', 'PAYMENT_DISPATCHED', {}, { 'entry.bookingId': bookingId });
  }

  async ensurePaymentDispatchClaim(command: ResidencyEntryCommand, bookingId: string): Promise<boolean> {
    if (await this.claimPaymentDispatch(command, bookingId)) return true;
    const existing = classify(await this.entries.findOne({ _id: instanceKey(command) }, readOptions), command);
    return existing?.kind === 'INCLUDED' && existing.attempt.phase === 'PAYMENT_DISPATCHED'
      && existing.attempt.bookingId === bookingId;
  }

  async recordPayment(command: ResidencyEntryCommand, bookingId: string, transactionId: string): Promise<boolean> {
    return validId(bookingId) && validId(transactionId) && this.transition(command, 'PAYMENT_DISPATCHED', 'PAYMENT_LINKED',
      { 'entry.transactionId': transactionId }, { 'entry.bookingId': bookingId });
  }

  async consume(command: ResidencyEntryCommand, bookingId: string, transactionId: string, evidence: ResidencyZeroEvidence): Promise<boolean> {
    if (!validId(bookingId) || !validId(transactionId) || !matchesZeroEvidence(command, bookingId, transactionId, evidence)) return false;
    return this.transition(command, 'PAYMENT_LINKED', 'CONSUMED', { 'entry.zeroEvidenceRef': evidence.evidenceRef, 'history.status': 'USED' },
      { 'entry.bookingId': bookingId, 'entry.transactionId': transactionId });
  }

  async refuseBeforeDispatch(command: ResidencyEntryCommand, evidenceRef: string): Promise<boolean> {
    return this.release(command, 'RESERVED', evidenceRef);
  }

  /** A timeout, ambiguous HTTP failure, or empty booking list is never this evidence. */
  async refuseRejectedBooking(command: ResidencyEntryCommand, proof: ResidencyBookingRefusal): Promise<boolean> {
    if (proof.status !== 'REJECTED_NO_EFFECT' || proof.clientId !== command.clientId
      || proof.exerciseId !== command.target.exerciseId || proof.studioId !== command.target.studioId
      || proof.requestOperationId !== command.requestOperationId || proof.ownerOperationId !== command.ownerOperationId
      || proof.bookingsCreated !== 0 || proof.transactionsCreated !== 0 || proof.subscriptionVisitCount !== 0) return false;
    return this.release(command, 'BOOKING_DISPATCHED', proof.evidenceRef);
  }

  private async release(command: ResidencyEntryCommand, phase: 'RESERVED' | 'BOOKING_DISPATCHED', evidenceRef: string): Promise<boolean> {
    if (!validId(evidenceRef) || !validCommand(command)) return false;
    const { requestOperationId, ownerOperationId } = command;
    const result = await this.entries.updateOne(this.where(command, phase),
      { $unset: { entry: '' }, $push: { refusals: { requestOperationId, ownerOperationId, evidenceRef } } }, { writeConcern });
    return result.modifiedCount === 1;
  }

  private where(command: ResidencyEntryCommand, phase: EntryPhase) {
    return { _id: instanceKey(command), clientId: command.clientId, activeFrom: command.activeFrom,
      activeTo: command.activeTo, 'entry.requestOperationId': command.requestOperationId,
      'entry.ownerOperationId': command.ownerOperationId, 'entry.phase': phase,
      'entry.target.exerciseId': command.target.exerciseId, 'entry.target.studioId': command.target.studioId,
      'entry.target.category': command.target.category, 'entry.target.directionId': command.target.directionId,
      'entry.target.startsAt': command.target.startsAt, 'entry.target.endsAt': command.target.endsAt,
      'entry.target.basePriceMinor': command.target.basePriceMinor };
  }

  private async transition(command: ResidencyEntryCommand, before: EntryPhase, after: EntryPhase,
    fields: Record<string, string> = {}, bound: Filter<ResidencyEntryDocument> = {}): Promise<boolean> {
    if (!validCommand(command)) return false;
    try {
      const result = await this.entries.updateOne({ ...this.where(command, before), ...bound },
        { $set: { 'entry.phase': after, ...fields } }, { writeConcern });
      return result.modifiedCount === 1;
    } catch (failure) {
      if (!duplicateKey(failure)) throw failure;
      return false;
    }
  }
}
