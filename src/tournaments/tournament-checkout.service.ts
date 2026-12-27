import { classifyFprTournament, FprAdmission, FprEvent, FprRebookProof, FprRebookSource, FprSeatOperation, FPR_WITHDRAWN_BEFORE_DISPATCH, fprDigest, fprEventDigest, fprRequestDigest, fprV5Dictionary, fprV5Price, fprV5Publication, fprVivaEventKey } from './residency-fpr-v5';
import { FPR_REGISTRATION_DEADLINE_FIELDS, fprRegistrationCutoff, type FprClassification } from './residency-fpr-v5';
import { BadRequestException, ConflictException, ForbiddenException, Injectable, Logger, NotFoundException, Optional, ServiceUnavailableException } from '@nestjs/common';
import { createHash, randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { ResidencyIncludedEntry, type ReadResidencyEntryCancellation, type ResidencyEntryCommand } from './residency-included-entry';
import { readResidency7291Cancellation, verifiedResidency7291ZeroPaidAt, VIVA_RESIDENT_DAY_SERVICE } from './residency-7291-viva-evidence';
import { readResidency7291Attempt, settleResidency7291 } from './residency-7291-checkout';
import { providerPaymentInstant } from '../subscriptions/residency-provider-observation';
import { ResidencyProviderSyncService } from '../subscriptions/residency-provider-sync.service';
import { VivaAdminService } from '../integrations/viva/viva-admin.service';
import { RESIDENCY_PRODUCT_ID } from '../subscriptions/residency-booking-policy';
import { residentDayEventAdmissionOpen } from '../subscriptions/residency-admission-control';
import { TournamentsService } from './tournaments.service';
import { TournamentsPersistenceService, type VivaTennisCheckoutAttempt } from './tournaments-persistence.service';

type Row = Record<string, any>;
type CheckoutContext = Awaited<ReturnType<TournamentsService['resolveCheckoutIdentity']>>;
const fprUnverified = { state: 'PENDING_CONFIRMATION', code: 'FPR_ORIGINAL_STATE_UNVERIFIED' } as const;
const FPR_SPECIAL_TOURNAMENT_SERVICE = 'd087196f-3de6-4098-bd64-2a8748192c95';
const FPR_VERIFIED_SPECIAL_BASES = new Map([['5280', 400_000], ['3284', 300_000]]);
const FPR_PITER_SPECIAL = {
  tenantKey: 'iSkq6G', studioId: '1ea77cbf-bc36-49a1-96d6-f35c216a409b', directionId: '5550',
  tariffId: '774eecdc-fc2c-4a89-b147-821f0931c724', baseMinor: 200_000, trialMinor: 50_000
} as const;
const record = (x: unknown): x is Row => !!x && typeof x === 'object' && !Array.isArray(x);
const str = (x: Row, keys: string[]) => keys.map(k => x?.[k]).find(v => typeof v === 'string' && v.trim())?.trim();
const id = (x: unknown): x is string => typeof x === 'string' && /^[A-Za-z0-9._:-]{1,200}$/.test(x);
const safelyRefused = (operation: Row) => operation.state === 'FAILED' && operation.ownerNoDispatch === true
  && !operation.providerCreateAttemptedAt && !operation.providerTransactionId && !operation.providerBookingId && !operation.ownerReceipt;
const permitsFreshAttempt = (operation: Row) => safelyRefused(operation) || operation.state === 'OWNER_CANCELLED';
const pending = (operation: Row) => ({ operationId: operation.transactionId, state: 'PENDING_CONFIRMATION',
  code: 'TOURNAMENT_CHECKOUT_OUTCOME_UNRESOLVED', message: 'Результат записи уточняется. Повторная оплата заблокирована.' });

async function residency7291AdmissionDeadline(
  context: CheckoutContext, clientSubscriptionId: string, basePriceMinor?: number
): Promise<number | undefined> {
  if (process.env.SUBSCRIPTIONS_RESIDENCY_7291_CHECKOUT_ENABLED !== 'true'
    || process.env.SUBSCRIPTIONS_RESIDENCY_7291_ZERO_CONFIRM_ENABLED !== 'true'
    || process.env.SUBSCRIPTIONS_RESIDENCY_7291_BOOKING_REVIEW_ENABLED !== 'true'
    || process.env.TOURNAMENT_OWNER_RECOVERY_ONLY === 'true') return;
  const control = process.env.SUBSCRIPTIONS_RESIDENCY_7291_PUBLIC_CONTROL_FILE;
  if (control !== undefined) {
    // In public mode the event start supplies the write cutoff.
    return await residentDayEventAdmissionOpen(control, {
      tenantKey: context.tenantKey, tournamentId: context.tournament.id,
      exerciseId: context.exerciseId, studioId: context.studioId
    }) ? Number.MAX_SAFE_INTEGER : undefined;
  }
  return residency7291PilotDeadline(context, clientSubscriptionId, basePriceMinor);
}

function residency7291PilotDeadline(
  context: CheckoutContext, clientSubscriptionId: string, basePriceMinor?: number
): number | undefined {
  const configured = process.env.SUBSCRIPTIONS_RESIDENCY_7291_PILOT;
  if (!configured) return;
  const target = {
    tenantKey: context.tenantKey,
    clientId: context.actor.clientId,
    clientSubscriptionId,
    tournamentId: context.tournament.id,
    exerciseId: context.exerciseId,
    studioId: context.studioId
  };
  try {
    const approved: unknown = JSON.parse(configured);
    if (!record(approved) || Object.keys(approved).length !== Object.keys(target).length + 3
      || !Object.entries(target).every(([key, value]) => id(value) && approved[key] === value)
      || typeof approved.opensAt !== 'string' || typeof approved.expiresAt !== 'string'
      || !Number.isSafeInteger(approved.basePriceMinor) || approved.basePriceMinor < 2 || approved.basePriceMinor > 1_000_000
      || (basePriceMinor !== undefined && approved.basePriceMinor !== basePriceMinor)) return;
    const opens = Date.parse(approved.opensAt);
    const expires = Date.parse(approved.expiresAt);
    const now = Date.now();
    const maxPilotWindowMs = 30 * 60 * 1000;
    if (Number.isFinite(opens) && Number.isFinite(expires) && opens <= now && now < expires
      && expires - opens <= maxPilotWindowMs
      && new Date(opens).toISOString() === approved.opensAt && new Date(expires).toISOString() === approved.expiresAt) {
      return expires;
    }
  } catch {
    return;
  }
}

function unmapped(error: unknown): boolean {
  return error instanceof NotFoundException && (error.getResponse() as Row)?.code === 'TOURNAMENT_TARGET_UNMAPPED';
}

function checkoutJournalKey(widgetId: string, clientId: string, exerciseId: string): string {
  return JSON.stringify([widgetId, clientId, exerciseId]);
}

function providerTransactionId(result: Row) {
  const value = str(result, ['transactionId', 'transaction_id', 'id', 'uuid'])
    ?? str(result.transaction, ['transactionId', 'id']) ?? str(result.data, ['transactionId', 'id']);
  return id(value) ? value : undefined;
}

function agree(values: unknown[], expected: unknown, required = false): boolean {
  const present = values.filter(value => value !== undefined && value !== null);
  return (!required || present.length > 0) && present.every(value => value === expected);
}

function hasCancellationOrRefund(row: Row): boolean {
  return [row, row.cardPaymentInfo, row.cardPaymentStatus].filter(record).some(value =>
    value.cancelled || value.canceled || value.isCancelled || value.refunded || value.isRefunded
    || [value.refundedAt, value.refundDate, value.refund].some(marker =>
      marker !== undefined && marker !== null && marker !== '')
    || (value.refundedAmountMinor != null && value.refundedAmountMinor !== 0)
    || /CANCEL|REFUND|FAIL|EXPIRE|DELETE|REJECT/.test(String(value.status ?? '').toUpperCase()));
}

function fprTransactionStates(raw: Row, transaction: Row): unknown[] {
  return (raw === transaction ? [transaction] : [raw, transaction]).flatMap(row => {
    const nested = row.transactionStatus;
    const status = row === raw && raw !== transaction && Number.isInteger(row.status) ? undefined : row.status;
    return [status, row.state, row.paymentStatus,
      ...(record(nested) ? [nested.transactionStatus, nested.status] : [nested])];
  }).filter(state => state != null);
}

function consistentPaidEvidence(row: Row): boolean {
  return !hasCancellationOrRefund(row) && row.isCanceled !== true && row.possibleDoublePayment !== true
    && agree([row.currency, row.organization?.currency, row.studio?.organization?.currency,
      row.paymentStudio?.organization?.currency], 'RUB')
    && agree([row.refundSum, row.refundedAmountMinor], 0) && agree([row.refundStatus], 'NONE')
    && (row.transactionRefunds == null || (Array.isArray(row.transactionRefunds) && !row.transactionRefunds.length))
    && agree([row.settled, row.paid, row.isPaid], true)
    && agree([row.paymentStatus, row.paymentState, row.bookingSettlement?.status, row.transaction?.status,
      ...(record(row.transactionStatus) ? [row.transactionStatus.transactionStatus, row.transactionStatus.status]
        : [row.transactionStatus])], 'PAID');
}

function uncollectedFprBill(bill: Row): boolean {
  return bill.status === 'UNPAID' && agree(fprTransactionStates(bill, bill), 'UNPAID', true)
    && agree([bill.paid, bill.isPaid, bill.settled, bill.possibleDoublePayment], false)
    && agree([bill.paymentState, bill.bookingSettlement?.status, bill.transaction?.status], 'UNPAID')
    && ['EXPIRED', 'CANCELLED', 'CANCELED', 'FAILED', 'REJECTED', 'DEADLINE_EXPIRED'].includes(bill.cardPaymentInfo?.status)
    && agree([bill.cardPaymentStatus?.status], bill.cardPaymentInfo.status)
    && bill.paymentDate == null && bill.paidAt == null && !bill.refundSum
    && agree([bill.refunded, bill.isRefunded], false) && agree([bill.refundStatus], 'NONE')
    && (bill.transactionRefunds == null || (Array.isArray(bill.transactionRefunds) && !bill.transactionRefunds.length));
}

function isResidencyCheckout(operation: Row): boolean {
  const products = operation.ownerCommand?.payload?.products;
  return operation.ownerCommand?.kind === 'CHECKOUT' && Array.isArray(products)
    && products.length === 1 && products[0]?.id === RESIDENCY_PRODUCT_ID && products[0]?.type === 'SUBSCRIPTION';
}

function residencyPaymentEvidence(value: unknown, transactionId: string, operation: Row, admin = false): Row | null {
  if (!record(value)) return null;
  const rows = [value, value.data, value.transaction, value.data?.transaction].filter(record);
  if (!agree(rows.flatMap(row => [row.id, row.transactionId, row.transaction_id, row.uuid]), transactionId, true)
    || !agree(rows.flatMap(row => [row.clientId, row.client?.id, row.client?.uuid]), operation.clientId, admin)
    || !agree(rows.flatMap(row => [row.exerciseId, row.exercise?.id]), operation.exerciseId)
    || !agree(rows.map(row => row.currency), 'RUB')
    || rows.some(hasCancellationOrRefund)) return null;

  const productLists = rows.filter(row => row.products !== undefined).map(row => row.products);
  if ((admin && productLists.length === 0) || productLists.some(products =>
    !Array.isArray(products) || products.length !== 1 || !record(products[0])
    || !agree([products[0].id, products[0].productId, products[0].product?.id], RESIDENCY_PRODUCT_ID, true)
    || !agree([products[0].type, products[0].productType], 'SUBSCRIPTION')
    || !agree([products[0].exerciseId, products[0].exercise?.id], operation.exerciseId))) return null;

  const amounts = rows.flatMap(row => [row.toPayMinor, row.toPayKopecks, row.toPay]).filter(amount => amount != null);
  const toPayMinor = amounts[0];
  const bookingIds = [...rows, ...productLists.flat()].flatMap(row =>
    [row.bookingId, row.clientBookingId, row.bookingIds, row.paymentBookingIds].flat()).filter(value => value != null);
  const bookingId = bookingIds[0];
  const deadlines = rows.flatMap(row => [row.paymentDueDate, row.paymentExpiresAt, row.paymentDeadline]).filter(value => value != null)
    .map(value => typeof value === 'string' ? Date.parse(value) : NaN);
  if ((amounts.length > 0 && (!Number.isSafeInteger(toPayMinor) || toPayMinor < 0 || !agree(amounts, toPayMinor)))
    || (bookingIds.length > 0 && (!id(bookingId) || bookingId === transactionId || !agree(bookingIds, bookingId)))
    || deadlines.some(value => !Number.isFinite(value))) return null;
  return { ...(amounts.length > 0 ? { toPayMinor } : {}), ...(bookingId ? { bookingId } : {}),
    ...(deadlines.length > 0 ? { paymentExpiresAt: new Date(Math.min(...deadlines)).toISOString() } : {}) };
}

function matchesCopayTransaction(transaction: Row, operation: Row, refunded = false): boolean {
  const receipt = operation.ownerReceipt;
  const products = transaction.products;
  if (products !== undefined && (!Array.isArray(products) || products.length !== 1 || !record(products[0]))) return false;
  const product = products?.[0];
  const bookings = [
    transaction.bookingId, transaction.bookingIds, transaction.paymentBookingIds,
    product?.bookingId, product?.clientBookingId, product?.bookingIds, product?.paymentBookingIds,
    ...(Array.isArray(product?.pricingDetails) ? product.pricingDetails.flatMap((detail: Row) =>
      [detail?.bookingId, detail?.clientBookingId]) : [])
  ].flat(Infinity).flatMap(value => record(value)
    ? [value.id, value.uuid, value.bookingId, value.clientBookingId]
    : [value]);
  return agree([transaction.id, transaction.transactionId], receipt.transactionId, true)
    && agree([transaction.toPay, transaction.toPayMinor], receipt.amountMinor, true)
    && agree([transaction.status, transaction.state, transaction.paymentStatus, transaction.transactionStatus],
      refunded ? 'REFUND' : 'PAID', true)
    && agree([transaction.currency, transaction.organization?.currency], 'RUB')
    && agree([transaction.clientId, transaction.client?.id, transaction.client?.uuid,
      transaction.client?.clientId], operation.clientId)
    && agree([transaction.exerciseId, transaction.exercise?.id], operation.exerciseId)
    && agree([transaction.studioId, transaction.studio?.id], operation.studioId)
    && agree(bookings, receipt.bookingId, true)
    && (refunded ? transaction.refundSum === receipt.amountMinor
      : !hasCancellationOrRefund(transaction) && !hasCancellationOrRefund(product ?? {})
        && !/^(?:PARTIAL_)?REFUND(?:ED)?$/i.test(String(product?.refundStatus ?? ''))
        && (transaction.transactionRefunds == null
          || (Array.isArray(transaction.transactionRefunds) && transaction.transactionRefunds.length === 0))
        && (transaction.refundSum == null || transaction.refundSum === 0));
}

function matchesCopayBooking(booking: Row, operation: Row, required: { client?: boolean; exercise?: boolean } = {}): boolean {
  return !hasCancellationOrRefund(booking)
    && booking.waitlist !== true && booking.isWaitlist !== true
    && ![booking.status, booking.state, booking.bookingStatus].some(status =>
      /CANCEL|REFUND|FAIL|EXPIRE|DELETE|REJECT|WAIT(?:ING)?[_ -]?LIST/i.test(String(status ?? '')))
    && agree([booking.id, booking.bookingId], operation.ownerReceipt.bookingId, true)
    && agree([booking.clientId, booking.client?.id, booking.client?.clientId], operation.clientId, required.client)
    && agree([booking.exerciseId, booking.exercise?.id], operation.exerciseId, required.exercise)
    && agree([booking.studioId, booking.studio?.id], operation.studioId);
}

/** Same Viva v2 cart as LK1; only authenticated catalog data can supply product fields. */
export function tournamentCheckoutProduct(row: Row, source: string, exerciseId: string): Row {
  const productId = str(row, ['id', 'productId', 'subscriptionId', 'clientSubscriptionId', 'oneTimeId', 'clientOneTimeId', 'uuid']);
  if (!id(productId)) throw new ConflictException({ code: 'TOURNAMENT_CHECKOUT_PRODUCT_UNAVAILABLE' });
  const rawType = String(str(row, ['productType', 'type']) ?? '').toUpperCase();
  const type = ['SERVICE', 'GOODS', 'INSTANT_SUB_SERVICE', 'ADVANCE_SUB_SERVICE', 'COMMISSION',
    'FULL_PAYMENT_SERVICE', 'SUBSCRIPTION', 'DEPOSIT'].includes(rawType) ? rawType
    : source === 'subscription' ? 'SUBSCRIPTION' : 'SERVICE';
  const product: Row = { id: productId, name: str(row, ['name', 'title', 'displayName']) ?? 'Продукт Viva', type, count: 1,
    bookingRequests: [{ exerciseId, client: null, comment: null, marketingAttribution: {} }] };
  if (type === 'SUBSCRIPTION') {
    const clientSubscriptionId = str(row, ['clientSubscriptionId', 'subscriptionId']);
    const subscriptionId = str(row, ['subscriptionId']);
    if (clientSubscriptionId) product.clientSubscriptionId = clientSubscriptionId;
    if (subscriptionId) product.subscriptionId = subscriptionId;
  }
  return product;
}

export function tournamentCheckoutReturnUrl(value: unknown): string | undefined {
  if (value === undefined || value === null || value === '') return undefined;
  if (typeof value !== 'string' || value.length > 2000) throw new BadRequestException('Invalid return URL');
  let url: URL;
  try { url = new URL(value); } catch { throw new BadRequestException('Invalid return URL'); }
  if (!['https://padlhub.ru', 'https://www.padlhub.ru', 'https://padlhub.su', 'https://www.padlhub.su'].includes(url.origin)
    || url.username || url.password) throw new BadRequestException('Invalid return URL');
  return url.toString();
}

@Injectable()
export class TournamentCheckoutService {
  private readonly logger = new Logger(TournamentCheckoutService.name);
  private copayReconciliationOffset = 0;
  private fprReconciliationOffset = 0;

  constructor(
    private readonly tournaments: TournamentsService,
    private readonly persistence: TournamentsPersistenceService,
    @Optional() private readonly vivaAdmin?: VivaAdminService,
    @Optional() private readonly residencySync?: ResidencyProviderSyncService
  ) {}

  private subscriptionPaymentView(operation: Row): Row {
    return { state: operation.state === 'OWNER_COMPLETED' ? 'COMPLETED' : 'PAYMENT_PENDING',
      bookingId: operation.ownerReceipt.bookingId, transactionId: operation.ownerReceipt.transactionId,
      requestOperationId: operation.ownerCommand.requestOperationId };
  }

  private async readCopayOutcome(operation: Row): Promise<'PAID' | 'REFUNDED' | undefined> {
    const raw = await this.vivaAdmin?.readTournamentCopayTransaction(operation.ownerReceipt.transactionId)
      .catch(() => undefined);
    const transaction = record(raw) && record(raw.data) ? raw.data : raw;
    if (!record(transaction)) return undefined;
    if (matchesCopayTransaction(transaction, operation, true)) return 'REFUNDED';
    if (matchesCopayTransaction(transaction, operation)
      && !(raw !== transaction && record(raw) && hasCancellationOrRefund(raw))) return 'PAID';
    return undefined;
  }

  /** Reconcile only an existing, exactly bound Viva payment. No provider writes. */
  async reconcilePendingSubscriptionCopays(now = new Date()) {
    if (!this.vivaAdmin || !this.persistence.isEnabled()) return { checked: 0, completed: 0, cancelled: 0 };

    const day = 24 * 60 * 60 * 1000;
    const from = new Date(now.getTime() - 7 * day).toISOString();
    const to = new Date(now.getTime() + 14 * day).toISOString();
    const limit = 20;
    const rows = await this.persistence.listPendingSubscriptionCopays(from, to, this.copayReconciliationOffset, limit);
    this.copayReconciliationOffset = rows.length === limit ? this.copayReconciliationOffset + rows.length : 0;

    let completed = 0;
    let cancelled = 0;
    for (const { tournamentId, operation } of rows) {
      try {
        const outcome = await this.reconcileBoundSubscriptionCopay(tournamentId, operation);
        if (outcome === 'COMPLETED') completed += 1;
        if (outcome === 'CANCELLED') cancelled += 1;
      } catch {
        this.logger.warn('Tournament copay reconciliation could not verify or store a candidate');
      }
    }
    return { checked: rows.length, completed, cancelled };
  }

  private async reconcileBoundSubscriptionCopay(tournamentId: string, operation: Row) {
    const receipt = operation.ownerReceipt;
    if (!this.vivaAdmin || operation.state !== 'PROVIDER_CREATE_PENDING' || operation.ownerCommand?.kind !== 'SUBSCRIPTION'
      || operation.ownerCommand.version !== 1 || receipt?.kind !== 'COPAY' || receipt.residency7291BaseMinor !== undefined
      || !id(operation.transactionId) || !id(operation.clientId) || !id(operation.exerciseId) || !id(operation.widgetId)
      || !id(receipt.bookingId) || !id(receipt.transactionId) || operation.providerTransactionId !== receipt.transactionId
      || operation.providerBookingId !== undefined || !Number.isSafeInteger(receipt.amountMinor) || receipt.amountMinor <= 0) {
      return undefined;
    }

    const target = await this.tournaments.readCheckoutTarget(operation.exerciseId, operation.widgetId);
    if (target.tournament.id !== tournamentId || target.studioId !== operation.studioId
      || ['CANCELLED', 'CANCELED'].includes(target.tournament.status)) return undefined;

    const outcome = await this.readCopayOutcome(operation);
    if (!outcome) return undefined;
    const active = await this.vivaAdmin.readActiveExerciseBookings(operation.exerciseId);
    const matches = active.filter(booking => booking.id === receipt.bookingId || booking.bookingId === receipt.bookingId);
    if (outcome === 'REFUNDED') {
      if (matches.length) return undefined;
      const history = await this.vivaAdmin.readClientBookingHistory(operation.clientId);
      const old = history.get(receipt.bookingId);
      if (!old || old.id !== receipt.bookingId || !this.bookingCancelled(old)
        || !agree([old.clientId, this.rowId(old.client)], operation.clientId, true)
        || !agree([old.exerciseId, this.rowId(old.exercise)], operation.exerciseId, true)
        || !agree([old.transactionId, (record(old.transactionStatus) ? old.transactionStatus.transactionId : undefined)],
          receipt.transactionId, true)) return undefined;
      return await this.persistence.cancelTournamentCheckout(tournamentId, operation, receipt.bookingId, target.mappingChecks)
        ? 'CANCELLED' : undefined;
    }

    if (matches.length !== 1 || matches[0].isCancelled !== false
      || !matchesCopayBooking(matches[0], operation, { client: true })
      || !agree([matches[0].transactionId, record(matches[0].transactionStatus)
        ? matches[0].transactionStatus.transactionId : undefined], receipt.transactionId)) return undefined;

    return await this.persistence.completeTournamentCheckout(tournamentId, operation, receipt.bookingId, true,
      undefined, target.mappingChecks) ? 'COMPLETED' : undefined;
  }

  private async reconcileSubscriptionPayment(context: CheckoutContext, operation: Row, auth?: string): Promise<Row> {
    const receipt = operation.ownerReceipt;
    if (operation.state === 'OWNER_COMPLETED') return this.subscriptionPaymentView(operation);
    if (operation.providerBookingId && operation.providerBookingId !== receipt.bookingId) {
      return this.subscriptionPaymentView(operation);
    }
    if (receipt.residency7291BaseMinor !== undefined) {
      const readback = await this.reconcileResidency7291(context.exerciseId, auth, receipt.bookingId);
      return this.subscriptionPaymentView(readback.state === 'COMPLETED' ? { ...operation, state: 'OWNER_COMPLETED' } : operation);
    }
    if (await this.readCopayOutcome(operation) !== 'PAID') {
      return this.subscriptionPaymentView(operation);
    }
    const bookings = await this.readProviderBookings(operation, auth, false, 'exact-copay-booking').catch(() => []);
    const booking = bookings[0];
    if (bookings.length !== 1 || !matchesCopayBooking(booking, operation)) {
      return this.subscriptionPaymentView(operation);
    }
    if (!matchesCopayBooking(booking, operation, { client: true, exercise: true })) {
      // The end-user list may omit the client ID. Read the exact exercise's active roster for that evidence.
      const active = await this.vivaAdmin?.readActiveExerciseBookings(operation.exerciseId).catch(() => []);
      const matches = (active ?? []).filter(row => row.id === receipt.bookingId);
      if (matches.length !== 1 || matches[0].isCancelled !== false
        || !matchesCopayBooking(matches[0], operation, { client: true })) {
        return this.subscriptionPaymentView(operation);
      }
    }
    if (await this.persistence.completeTournamentCheckout(context.tournament.id, operation, receipt.bookingId, true)) {
      return this.subscriptionPaymentView({ ...operation, state: 'OWNER_COMPLETED' });
    }
    return this.subscriptionPaymentView(operation);
  }

  private async http(url: string, auth: string | undefined, body?: Row, allowMissing = false): Promise<unknown> {
    const response = await fetch(url, { method: body ? 'POST' : 'GET', redirect: 'error',
      headers: { Authorization: auth ?? '', Accept: 'application/json', ...(body
        ? { 'Content-Type': 'application/json' }
        : { 'User-Agent': process.env.VIVA_END_USER_USER_AGENT?.trim() || 'PadlHub-LK-Tournament-Refresh/1.0' }) },
      ...(body ? { body: JSON.stringify(body) } : {}), signal: AbortSignal.timeout(10000) });
    if (allowMissing && response.status === 404) return null;
    if (!response.ok) throw new ServiceUnavailableException({ code: 'TOURNAMENT_PROVIDER_UNAVAILABLE' });
    return response.json();
  }

  private rows(value: unknown): Row[] {
    if (Array.isArray(value)) return value.filter(record);
    if (record(value) && value.last !== false) {
      const rows = ['items', 'content', 'data', 'results'].map(k => value[k]).find(Array.isArray);
      if (rows && (!Number.isFinite(value.totalElements) || value.totalElements === rows.length)) return rows.filter(record);
    }
    throw new ServiceUnavailableException({ code: 'TOURNAMENT_CATALOG_INCOMPLETE' });
  }

  private view(operation: Row): Row {
    if (operation.state === 'OWNER_CANCELLED') return {
      operationId: operation.transactionId, state: 'CANCELLED', code: 'TOURNAMENT_BOOKING_CANCELLED',
      actorClientId: operation.clientId, requestKey: operation.ownerCommand?.requestKey
    };
    if (operation.state === 'FAILED') return { operationId: operation.transactionId, state: 'REJECTED', code: operation.ownerRefusal };

    if (operation.ownerCommand?.kind === 'SUBSCRIPTION') return {
      operationId: operation.transactionId, requestOperationId: operation.ownerCommand.requestOperationId,
      actorClientId: operation.clientId, exerciseId: operation.exerciseId,
      clientSubscriptionId: operation.ownerCommand.clientSubscriptionId,
      state: 'ADMITTED', schemaVersion: 1,
    };
    return operation.ownerReceipt ? { ...operation.ownerReceipt, operationId: operation.transactionId } : pending(operation);
  }

  private async checkoutReceiptView(operation: Row, auth?: string): Promise<Row> {
    const result = this.view(operation);
    if (!isResidencyCheckout(operation) || !id(result.transactionId)) return result;
    // A replay retains the original checkout window even when Viva omits the deadline.
    const fallbackDeadline = Date.parse(operation.createdAt) + 20 * 60_000;
    if (!Number.isFinite(fallbackDeadline)) return pending(operation);
    const deadline = (provider?: string) => new Date(provider ? Math.min(Date.parse(provider), fallbackDeadline) : fallbackDeadline).toISOString();
    if (result.bookingId && result.toPayMinor != null) return { ...result, paymentExpiresAt: deadline(result.paymentExpiresAt) };
    const raw = await this.vivaAdmin?.readTournamentCopayTransaction(result.transactionId).catch(() => undefined);
    const evidence = residencyPaymentEvidence(raw, result.transactionId, operation, true);
    if ((result.toPayMinor != null && evidence?.toPayMinor != null && result.toPayMinor !== evidence.toPayMinor)
      || (result.bookingId && evidence?.bookingId && result.bookingId !== evidence.bookingId)) {
      return pending(operation);
    }
    const bookingId = result.bookingId ?? await this.readResidencyCheckoutBooking(operation, result.transactionId, evidence?.bookingId, auth);
    return { ...result, ...(evidence?.toPayMinor != null ? { toPayMinor: evidence.toPayMinor } : {}), ...(bookingId ? { bookingId } : {}),
      paymentExpiresAt: [deadline(result.paymentExpiresAt), deadline(evidence?.paymentExpiresAt)].sort()[0] };
  }

  private async readResidencyCheckoutBooking(operation: Row, transactionId: string, expectedBooking?: string, auth?: string) {
    const matches = (row: Row, requireTransaction: boolean) => id(row.id) && row.id !== transactionId
      && (!expectedBooking || row.id === expectedBooking) && !hasCancellationOrRefund(row)
      && !row.waitlist && !row.isWaitlist && !/WAIT(?:ING)?[_ -]?LIST/i.test(String(row.status ?? ''))
      && agree([row.clientId, row.client?.id, row.client?.uuid], operation.clientId, true)
      && agree([row.exerciseId, row.exercise?.id], operation.exerciseId, requireTransaction)
      && agree([row.transactionId, row.transactionStatus?.transactionId], transactionId, requireTransaction);
    if (expectedBooking && this.vivaAdmin) {
      // The exact transaction already attested the booking ID. The active exercise roster
      // proves the corresponding player and exercise when the transaction omits the latter.
      const roster = await this.vivaAdmin.readActiveExerciseBookings(operation.exerciseId).catch(() => []);
      const evidence = roster.filter(row => row.id === expectedBooking);
      if (evidence.length === 1 && evidence[0].isCancelled === false && matches(evidence[0], false)) return evidence[0].id;
    }
    const bookings = await this.readProviderBookings(operation, auth).catch(() => []);
    return bookings.length === 1 && matches(bookings[0], true) ? bookings[0].id : undefined;
  }

  async checkout(ref: string, auth: string | undefined, body: unknown, requestKey: unknown): Promise<Row> {
    if (!id(requestKey)) throw new BadRequestException({ code: 'IDEMPOTENCY_KEY_REQUIRED' });
    if (!record(body)) throw new BadRequestException('Invalid checkout');
    // Identity and operation lookup precede every fresh rule/catalog read, including alternate keys.
    let context: CheckoutContext;
    try {
      context = await this.tournaments.resolveCheckoutIdentity(ref, auth);
    } catch (error) {
      if (!unmapped(error) || body.source !== 'one-time') throw error;
      return this.checkoutVivaTennis(ref, auth, body, requestKey);
    }
    const detached = await this.readVivaTennisAttempt(context);
    if (detached) return this.vivaTennisAttemptView(detached, auth);
    const replay = await this.persistence.readTournamentCheckoutOperation(context.tournament.id, context.actor.phoneNorm, { requestKey });
    if (replay) return this.resume(context, auth, replay);
    const reconciled = await this.reconcilePreviousCancellation(context, auth);
    const previous = reconciled.operation;
    context = reconciled.context;
    if (previous && !permitsFreshAttempt(previous)) return this.resume(context, auth, previous);
    this.tournaments.assertTournamentOwnerNewOperationsOpen();
    if (!id(body.productId) || !['one-time', 'client-one-time', 'subscription'].includes(body.source)
      || (body.promoCode != null && (typeof body.promoCode !== 'string' || body.promoCode.length > 100))) {
      throw new BadRequestException({ code: 'TOURNAMENT_CHECKOUT_INVALID' });
    }
    const { exerciseId, studioId, tenantKey } = context;
    const v1 = `https://api.vivacrm.ru/end-user/api/v1/${encodeURIComponent(tenantKey)}`;
    const v2 = `https://api.vivacrm.ru/end-user/api/v2/${encodeURIComponent(tenantKey)}`;
    const exercise = await this.http(`${v1}/exercises/${encodeURIComponent(exerciseId)}`, auth);
    const start = record(exercise) ? Date.parse(String(exercise.timeFrom ?? exercise.startsAt ?? '')) : NaN;
    if (!Number.isFinite(start) || start <= Date.now() || !record(exercise) || exercise.id !== exerciseId || exercise.inBooking === true
      || (exercise.studio?.id ?? exercise.studioId) !== studioId
      || exercise.cancelled === true || exercise.canceled === true || exercise.archived === true
      || /CANCEL|DELETE|ARCHIVE/.test(String(exercise.status ?? '').toUpperCase())) {
      throw new ConflictException({ code: 'TOURNAMENT_CHECKOUT_TARGET_UNVERIFIED' });
    }
    const raw = body.source === 'client-one-time' ? exercise.availableClientOneTimes
      : await this.http(`${v2}/products/${body.source === 'subscription' ? 'subscriptions' : 'one-times'}?exerciseId=${encodeURIComponent(exerciseId)}`, auth);
    const matches = this.rows(raw).filter(row => str(row, ['id', 'productId', 'subscriptionId', 'clientSubscriptionId', 'oneTimeId', 'clientOneTimeId', 'uuid']) === body.productId);
    if (matches.length !== 1) throw new ConflictException({ code: 'TOURNAMENT_CHECKOUT_PRODUCT_UNAVAILABLE' });
    const product = tournamentCheckoutProduct(matches[0], body.source, exerciseId);
    const successUrl = tournamentCheckoutReturnUrl(body.successUrl), failUrl = tournamentCheckoutReturnUrl(body.failUrl);
    const payload = { products: [product], clientPhone: context.actor.phoneNorm, paymentMethod: 'WIDGET', exerciseId, studioId,
      promoCode: body.promoCode ?? null,
      ...(successUrl ? { successUrl, baseRedirectUrl: successUrl, redirectUrl: successUrl, returnUrl: successUrl, successRedirectUrl: successUrl } : {}),
      ...(failUrl ? { failUrl, failRedirectUrl: failUrl, failureRedirectUrl: failUrl } : {}) };
    let rule;
    try {
      rule = await this.tournaments.checkCheckoutAdmission(context, auth, 'LK1');
    } catch (error) {
      if (!(error instanceof ForbiddenException) || (error.getResponse() as Row)?.code !== 'TOURNAMENT_RULE_CHANGED') throw error;
      // The first writer can advance updatedAt by reserving the same actor's
      // seat. Resolve that original operation before surfacing a rule conflict.
      const winner = await this.persistence.readTournamentCheckoutOperation(context.tournament.id, context.actor.phoneNorm, { requestKey })
        ?? await this.persistence.readTournamentCheckoutOperation(context.tournament.id, context.actor.phoneNorm);
      if (!winner || permitsFreshAttempt(winner)) throw error;
      return this.resume(context, auth, winner);
    }
    const operation = this.operation(context, requestKey, { kind: 'CHECKOUT', payload });
    const reserved = await this.persistence.reservePublicJoinPayment(context.tournament.id, operation, rule);
    if (!reserved) {
      const winner = await this.persistence.readTournamentCheckoutOperation(context.tournament.id, context.actor.phoneNorm, { requestKey })
        ?? await this.persistence.readTournamentCheckoutOperation(context.tournament.id, context.actor.phoneNorm);
      if (winner && !permitsFreshAttempt(winner)) return this.resume(context, auth, winner);
      throw new ConflictException({ code: 'TOURNAMENT_RULE_OR_CAPACITY_CHANGED' });
    }
    return this.resume(context, auth, operation);
  }

  private readVivaTennisAttempt(context: CheckoutContext) {
    return this.persistence.readVivaTennisCheckout(
      checkoutJournalKey(context.tenantKey, context.actor.clientId, context.exerciseId)
    );
  }

  private async checkoutVivaTennis(ref: string, auth: string | undefined, body: Row, requestKey: string): Promise<Row> {
    if (!id(ref) || !id(body.productId) || body.promoCode != null) {
      throw new BadRequestException({ code: 'TOURNAMENT_CHECKOUT_INVALID' });
    }
    const actor = await this.tournaments.resolveVivaTennisCheckoutActor(auth);
    const key = checkoutJournalKey(actor.tenantKey, actor.clientId, ref);
    const previous = await this.persistence.readVivaTennisCheckout(key);
    if (previous) {
      const status = await this.vivaTennisAttemptView(previous, auth);
      if (status.state !== 'CANCELLED' || requestKey !== `tournament-retry:${previous.operationId}`) return status;
    }
    this.tournaments.assertTournamentOwnerNewOperationsOpen();

    const base = 'https://api.vivacrm.ru/end-user/api';
    const tenant = encodeURIComponent(actor.tenantKey), exerciseId = encodeURIComponent(ref);
    const exercise = await this.http(`${base}/v1/${tenant}/exercises/${exerciseId}`, auth, undefined, true);
    // The Viva direction identifies this tennis tournament series. Type 839 also covers padel,
    // so it cannot authorize an unmapped checkout on its own.
    if (!record(exercise) || exercise.id !== ref || String(exercise.direction?.id) !== '4120'
      || String(exercise.type?.id) !== '839' || exercise.type?.format !== 'GROUP'
      || await this.persistence.hasVivaTennisCheckoutMapping(ref)) {
      throw new NotFoundException({ code: 'TOURNAMENT_TARGET_UNMAPPED' });
    }
    const studioId = exercise.studio?.id;
    if (!id(studioId) || !agree([exercise.studioId], studioId)
      || !(Date.parse(String(exercise.timeFrom)) > Date.now())
      || exercise.direction.subscribersOnly !== false || exercise.direction.payOnPlace !== false
      || exercise.inBooking !== false || exercise.inWaitlist === true || exercise.inReserve === true
      || exercise.archived === true || exercise.deleted === true || hasCancellationOrRefund(exercise)) {
      throw new ConflictException({ code: 'TOURNAMENT_CHECKOUT_TARGET_UNVERIFIED' });
    }
    if (!Array.isArray(exercise.availableSpots)) {
      throw new ConflictException({ code: 'TOURNAMENT_CHECKOUT_TARGET_UNVERIFIED' });
    }
    if (exercise.availableSpots.length === 0) {
      throw new ConflictException({ code: 'TOURNAMENT_FULL', message: 'Нет свободных мест' });
    }
    const raw = await this.http(`${base}/v2/${tenant}/products/one-times?exerciseId=${exerciseId}`, auth);
    const matches = this.rows(raw).filter(row => row.id === body.productId);
    const tariff = matches.length === 1 ? matches[0] : undefined;
    if (!tariff || tariff.productType !== 'SERVICE' || !Number.isSafeInteger(tariff.cost) || tariff.cost <= 0
      || !agree([tariff.exerciseId, tariff.exercise?.id], ref)
      || !agree([tariff.studioId, tariff.studio?.id], studioId)) {
      throw new ConflictException({ code: 'TOURNAMENT_CHECKOUT_PRODUCT_UNAVAILABLE' });
    }
    const successUrl = tournamentCheckoutReturnUrl(body.successUrl), failUrl = tournamentCheckoutReturnUrl(body.failUrl);
    const payload = {
      products: [tournamentCheckoutProduct(tariff, 'one-time', ref)],
      clientPhone: actor.phoneNorm, paymentMethod: 'WIDGET', exerciseId: ref, studioId, promoCode: null,
      ...(successUrl ? { successUrl, baseRedirectUrl: successUrl, redirectUrl: successUrl, returnUrl: successUrl, successRedirectUrl: successUrl } : {}),
      ...(failUrl ? { failUrl, failRedirectUrl: failUrl, failureRedirectUrl: failUrl } : {})
    };
    const attempt: VivaTennisCheckoutAttempt = {
      _id: key, operationId: `tournament-owner:${randomUUID()}`, requestKey,
      clientId: actor.clientId, exerciseId: ref, studioId, widgetId: actor.tenantKey, createdAt: new Date()
    };
    if (!await this.persistence.claimVivaTennisCheckout(attempt, previous)) {
      const winner = await this.persistence.readVivaTennisCheckout(key);
      if (winner) return this.vivaTennisAttemptView(winner, auth);
      throw new ConflictException({ code: 'TOURNAMENT_CHECKOUT_TARGET_UNVERIFIED' });
    }
    // A newly linked CUP checkout also reads this claim before it can dispatch.
    if (await this.persistence.hasVivaTennisCheckoutMapping(ref)
      || await this.persistence.hasFprBookingAttempt(ref, actor.clientId)) {
      await this.persistence.withdrawVivaTennisCheckout(attempt, previous);
      throw new ConflictException({ code: 'TOURNAMENT_TARGET_CHANGED' });
    }
    let result: unknown;
    try {
      result = await this.http(`${base}/v2/${tenant}/transactions`, auth, payload);
    } catch {
      this.logger.warn({ event: 'viva_tennis_provider_outcome_unknown', operationId: attempt.operationId });
      return pending({ transactionId: attempt.operationId });
    }
    const transactionId = record(result) && providerTransactionId(result);
    if (!transactionId || !await this.persistence.recordVivaTennisCheckoutReceipt(attempt, transactionId).catch(() => false)) {
      this.logger.warn({ event: 'viva_tennis_receipt_unconfirmed', operationId: attempt.operationId });
      return pending({ transactionId: attempt.operationId });
    }
    // Force the current widget to recover the booking ID and link together by
    // this transaction ID. A bare URL skips that lookup and cannot be opened.
    return { transactionId, operationId: attempt.operationId };
  }

  private async vivaTennisAttemptView(attempt: VivaTennisCheckoutAttempt, auth?: string, cancelledBookingId?: string): Promise<Row> {
    const { operationId, providerTransactionId: transactionId } = attempt;
    if (!transactionId) return pending({ transactionId: operationId });
    const operation = {
      ...attempt, ownerCommand: { kind: 'CHECKOUT' }, ownerReceipt: { transactionId }
    };
    const status = await this.readVivaTennisPaymentStatus(attempt, transactionId, auth);
    if (['PAID', 'COMPLETED', 'CONFIRMED', 'SUCCESS', 'SUCCEEDED'].includes(status)) {
      if (cancelledBookingId) return pending({ transactionId: operationId });
      const active = await this.readProviderBookings(operation, auth).catch(() => []);
      const booking = active.length === 1 && !hasCancellationOrRefund(active[0]) ? active[0] : undefined;
      return booking ? { operationId, bookingId: booking.id, toPay: 0 } : pending({ transactionId: operationId });
    }
    if (['CANCELLED', 'CANCELED', 'EXPIRED', 'REFUNDED'].includes(status)) {
      const cancelled = await this.readCancelledBooking(operation, auth, cancelledBookingId).catch(() => undefined);
      if (!cancelled) return pending({ transactionId: operationId });
      return { operationId, state: 'CANCELLED', code: 'TOURNAMENT_BOOKING_CANCELLED',
        actorClientId: attempt.clientId, requestKey: attempt.requestKey };
    }
    if (cancelledBookingId || !['UNPAID', 'NOT_PAID', 'WAITING', 'PENDING', 'CREATED', 'NEW', 'RESERVED'].includes(status)
      || await this.readCancelledBooking(operation, auth).catch(() => undefined)) {
      return pending({ transactionId: operationId });
    }
    // A replay uses the widget's exact-transaction lookup instead of an old payment URL.
    return { operationId, transactionId };
  }

  private async readVivaTennisPaymentStatus(attempt: VivaTennisCheckoutAttempt, transactionId: string, auth?: string) {
    const url = `https://api.vivacrm.ru/end-user/api/v2/${encodeURIComponent(attempt.widgetId)}/transactions/${encodeURIComponent(transactionId)}/status`;
    const raw = await this.http(url, auth).catch(() => null);
    const tx = record(raw) && record(raw.data) ? raw.data : raw;
    if (!record(tx) || !agree([tx.id, tx.transactionId, tx.transaction?.id], transactionId)
      || !agree([tx.clientId, tx.client?.id], attempt.clientId)
      || !agree([tx.exerciseId, tx.exercise?.id], attempt.exerciseId)
      || !agree([tx.studioId, tx.studio?.id], attempt.studioId)) return 'UNVERIFIED';
    return String(tx.transactionStatus?.transactionStatus ?? tx.transactionStatus ?? tx.status ?? '').toUpperCase();
  }

  private residency7291EffectiveAt(): number {
    const value = process.env.SUBSCRIPTIONS_RESIDENCY_7291_EFFECTIVE_AT;
    const at = Date.parse(value ?? '');
    if (process.env.SUBSCRIPTIONS_RESIDENCY_7291_CHECKOUT_ENABLED !== 'true' || !this.residencySync
      || !Number.isSafeInteger(at) || new Date(at).toISOString() !== value) {
      throw new ServiceUnavailableException({ code: 'RESIDENCY_7291_CHECKOUT_DISABLED' });
    }
    return at;
  }

  private async readResidency7291Target(
    context: CheckoutContext, auth?: string
  ): Promise<ResidencyEntryCommand['target'] | undefined> {
    const { tenantKey, exerciseId, studioId } = context;
    const path = 'https://api.vivacrm.ru/end-user/api';
    const [exercise, catalog] = await Promise.all([
      this.http(`${path}/v1/${encodeURIComponent(tenantKey)}/exercises/${encodeURIComponent(exerciseId)}`, auth),
      this.http(`${path}/v2/${encodeURIComponent(tenantKey)}/products/one-times?exerciseId=${encodeURIComponent(exerciseId)}`, auth)
    ]);
    const offers = this.rows(catalog).filter(row => row.id === VIVA_RESIDENT_DAY_SERVICE);
    const price = offers.length === 1 && offers[0].productType === 'SERVICE' && offers[0].cost;
    const duration = record(exercise) ? Date.parse(exercise.timeTo) - Date.parse(exercise.timeFrom) : NaN;
    return record(exercise) && exercise.id === exerciseId && exercise.studio?.id === studioId
      && exercise.direction?.id === 7291 && exercise.type?.id === 839 && exercise.isCancelled !== true
      && [60, 90, 120].includes(duration / 60000) && typeof price === 'number'
      && Number.isSafeInteger(price) && price >= 2 && price <= 1000000
      ? { exerciseId, studioId, category: 'TOURNAMENT', directionId: '7291', startsAt: Date.parse(exercise.timeFrom),
        endsAt: Date.parse(exercise.timeTo), basePriceMinor: price } : undefined;
  }

  async quoteResidency7291(ref: string, clientSubscriptionId: unknown, auth?: string) {
    const effectiveAt = this.residency7291EffectiveAt();
    if (!id(ref) || !id(clientSubscriptionId)) throw new BadRequestException();
    if (Date.now() < effectiveAt || process.env.SUBSCRIPTIONS_RESIDENCY_7291_ZERO_CONFIRM_ENABLED !== 'true'
      || process.env.TOURNAMENT_OWNER_RECOVERY_ONLY === 'true') return { state: 'PENDING_CONFIRMATION' };
    const context = await this.tournaments.resolveCheckoutIdentity(ref, auth);
    const admissionDeadlineMs = await residency7291AdmissionDeadline(context, clientSubscriptionId);
    if (admissionDeadlineMs === undefined) return { state: 'PENDING_CONFIRMATION' };
    const { tenantKey, actor } = context;
    const target = await this.readResidency7291Target(context, auth);
    if (!target) throw new ConflictException({ code: 'RESIDENCY_7291_TARGET_UNVERIFIED' });
    const right = await this.residencySync!.readTournamentRight(auth, {
      tenantId: tenantKey, clientId: actor.clientId, clientSubscriptionId
    });
    const operationId = randomUUID();
    const command: ResidencyEntryCommand = { tenantId: tenantKey, clientId: actor.clientId, clientSubscriptionId,
      activeFrom: right.activeFrom, activeTo: right.activeTo, requestOperationId: operationId, ownerOperationId: operationId, target };
    const { quota } = await this.persistence.residency7291Collections();
    const ledger = await ResidencyIncludedEntry.connect(quota);
    const amountMinor = await ledger.quote(command, effectiveAt, Date.now(), this.readCancelledResidencyEntry);
    const studio = amountMinor === null ? undefined
      : await this.vivaAdmin?.readResidency7291Studio(target.studioId).catch(() => undefined);
    return await residency7291AdmissionDeadline(context, clientSubscriptionId, target.basePriceMinor) !== admissionDeadlineMs
      || Date.now() >= Math.min(admissionDeadlineMs, target.startsAt)
      || amountMinor === null || !studio || (amountMinor > 0 && !studio.onlinePaymentEnabled)
      ? { state: 'PENDING_CONFIRMATION' } : { state: 'READY', amountMinor, included: amountMinor === 0 };
  }

  private readonly readCancelledResidencyEntry: ReadResidencyEntryCancellation = async (original, bookingId, transactionId) => {
    const provider = this.vivaAdmin;
    if (!provider) return 'UNVERIFIED';
    const transaction = await provider.readTournamentCopayTransaction(transactionId).catch(() => undefined);
    if (!record(transaction) || transaction.id !== transactionId) return 'UNVERIFIED';
    if (transaction.status !== 'PAID' && transaction.status !== 'REFUND') return 'UNVERIFIED';
    const booking = await provider.readResidency7291Booking({ clientId: original.clientId,
      exerciseId: original.target.exerciseId, bookingId }).catch(() => undefined);
    if (transaction.status === 'PAID') {
      return verifiedResidency7291ZeroPaidAt({ command: original, bookingId, transactionId, booking, transaction }) === undefined
        ? 'UNVERIFIED' : undefined;
    }
    return readResidency7291Cancellation(original, bookingId, transactionId, booking, transaction) ?? 'UNVERIFIED';
  };

  async residency7291(ref: string, auth: string | undefined, token: string | undefined, body: unknown): Promise<Row> {
    const effectiveAt = this.residency7291EffectiveAt();
    const provider = this.vivaAdmin;
    if (!provider) throw new ServiceUnavailableException({ code: 'RESIDENCY_7291_CHECKOUT_DISABLED' });
    if (!id(ref) || !record(body) || !id(body.operationId) || !id(body.clientSubscriptionId)
      || !Number.isSafeInteger(body.expectedAmountMinor) || body.expectedAmountMinor < 0 || body.expectedAmountMinor > 500000) {
      throw new BadRequestException();
    }
    const actor = await this.tournaments.verifyCheckoutOwner(auth, token);
    const context = await this.tournaments.refreshCheckoutIdentity(ref, actor);
    const { tenantKey, exerciseId, studioId } = context;
    const request = { operationId: body.operationId, clientSubscriptionId: body.clientSubscriptionId };
    const { quota, attempts } = await this.persistence.residency7291Collections();
    const prior = await readResidency7291Attempt(attempts, tenantKey, actor.clientId, request.operationId);
    if (prior && (prior.command.clientSubscriptionId !== request.clientSubscriptionId
      || prior.command.target.exerciseId !== exerciseId || prior.command.target.studioId !== studioId)) {
      throw new ConflictException({ code: 'RESIDENCY_7291_OPERATION_MISMATCH' });
    }
    if (prior?.stage === 'BOOKING_EXPIRED_UNVERIFIED') return { state: 'PENDING_CONFIRMATION', ...request };
    const refused = prior?.stage === 'REFUSED';
    const bookingDispatchReviewEnabled = process.env.SUBSCRIPTIONS_RESIDENCY_7291_BOOKING_REVIEW_ENABLED === 'true';
    const bookingReadbackOnly = bookingDispatchReviewEnabled && prior?.stage === 'BOOKING_DISPATCHED'
      && !!prior.bookingDispatch;
    const mayReadBack = !!prior && (bookingReadbackOnly || refused
      || ['PAYMENT_DISPATCHED', 'PAYMENT_LINKED', 'ZERO_CONFIRM_DISPATCHED'].includes(prior.stage));
    const admissionDeadlineMs = await residency7291AdmissionDeadline(context, request.clientSubscriptionId);
    if (admissionDeadlineMs === undefined && !mayReadBack) return { state: 'PENDING_CONFIRMATION', ...request };
    const [verifiedTarget, right] = bookingReadbackOnly ? [undefined, undefined] : await Promise.all([
      this.readResidency7291Target(context, auth).catch(error => { if (!mayReadBack) throw error; return undefined; }),
      this.residencySync!.readTournamentRight(auth, { tenantId: tenantKey, clientId: actor.clientId,
        clientSubscriptionId: request.clientSubscriptionId }).catch(error => { if (!mayReadBack) throw error; return undefined; })
    ]);
    if (!verifiedTarget && !mayReadBack) throw new ConflictException({ code: 'RESIDENCY_7291_TARGET_UNVERIFIED' });
    const command: ResidencyEntryCommand = mayReadBack ? prior!.command : { tenantId: tenantKey, clientId: actor.clientId,
      clientSubscriptionId: request.clientSubscriptionId, activeFrom: right!.activeFrom, activeTo: right!.activeTo,
      requestOperationId: request.operationId,
      ownerOperationId: 'resident7291:' + createHash('sha256').update(JSON.stringify([tenantKey, actor.clientId, request.operationId])).digest('hex'),
      target: verifiedTarget! };
    if ((!refused && right && (command.activeFrom !== right.activeFrom || command.activeTo !== right.activeTo))
      || command.target.endsAt > command.activeTo || command.target.startsAt < command.activeFrom) {
      throw new ConflictException({ code: 'RESIDENCY_7291_WINDOW_MISMATCH' });
    }
    const newDispatchEnabled = admissionDeadlineMs !== undefined && !bookingReadbackOnly && !refused
      && Date.now() >= effectiveAt && !!right && command.target.startsAt > Date.now()
      && await residency7291AdmissionDeadline(context, request.clientSubscriptionId, command.target.basePriceMinor) === admissionDeadlineMs
      && JSON.stringify(verifiedTarget) === JSON.stringify(command.target);
    const formAdmission = async () => {
      const admission = await this.subscriptionAdmission(ref, auth, body, true);
      if (admission.state !== 'ADMITTED') throw new ConflictException({ code: 'RESIDENCY_7291_NOT_ADMITTED' });
    };
    const readActiveAdmission = async () => {
      if (admissionDeadlineMs === undefined || Date.now() >= command.target.startsAt) return undefined;
      const fresh = await this.tournaments.refreshCheckoutIdentity(ref, actor).catch(() => undefined);
      if (!fresh || Date.now() >= command.target.startsAt || fresh.tournament.id !== context.tournament.id || fresh.exerciseId !== exerciseId
        || fresh.studioId !== studioId || fresh.tenantKey !== tenantKey
        || await residency7291AdmissionDeadline(fresh, request.clientSubscriptionId, command.target.basePriceMinor) !== admissionDeadlineMs) return undefined;
      const operation = await this.persistence.readTournamentCheckoutOperation(fresh.tournament.id, actor.phoneNorm,
        { requestKey: request.operationId });
      if (!operation || operation.state !== 'PROVIDER_CREATE_PENDING' || !this.boundToContext(operation, fresh)
        || operation.ownerCommand?.kind !== 'SUBSCRIPTION' || operation.ownerCommand.residency7291 !== true
        || operation.ownerCommand.clientSubscriptionId !== request.clientSubscriptionId) return undefined;
      return { fresh, operation };
    };
    const claimAdmissionDispatch = async () => {
      const admission = await readActiveAdmission();
      if (!admission) return false;
      const { fresh, operation } = admission;
      const rule = await this.tournaments.checkCheckoutAdmission(fresh, auth, 'LK1');
      return this.persistence.claimResidency7291Dispatch(fresh.tournament.id, operation, rule, fresh.mappingChecks);
    };
    const canContinueDispatch = async () => {
      const admission = await readActiveAdmission();
      return !!admission && typeof admission.operation.providerCreateAttemptedAt === 'string';
    };
    const releaseAdmissionBeforeDispatch = async () => {
      const selector = { requestKey: request.operationId };
      const readOperation = () => this.persistence.readTournamentCheckoutOperation(context.tournament.id, actor.phoneNorm, selector);
      const operation = await readOperation();
      if (!operation) return true;
      if (!this.boundToContext(operation, context) || operation.ownerCommand?.residency7291 !== true
        || operation.ownerCommand.clientSubscriptionId !== request.clientSubscriptionId) return false;
      await this.persistence.abortResidency7291Preclaim(context.tournament.id, operation);
      const current = await readOperation();
      return !!current && current.transactionId === operation.transactionId && safelyRefused(current);
    };
    const readAdmission = async () => !!await readActiveAdmission();
    const ledger = await ResidencyIncludedEntry.connect(quota);
    if (newDispatchEnabled && (!prior || prior.stage === 'UNPRICED')
      && !await ledger.restoreCancelledEntry(command, this.readCancelledResidencyEntry)) {
      return { state: 'PENDING_CONFIRMATION', ...request };
    }
    if (newDispatchEnabled && !prior) {
      const currentPrice = await ledger.quote(command, effectiveAt);
      if (currentPrice === null) return { state: 'PENDING_CONFIRMATION', ...request };
      if (currentPrice !== body.expectedAmountMinor) {
        throw new ConflictException({ code: 'RESIDENCY_7291_QUOTE_CHANGED' });
      }
      await ledger.initializeNewTerm(command, effectiveAt);
    }
    const result = await settleResidency7291({ command, phone: actor.phoneNorm, visitsNow: right?.visits, provider,
      quota: ledger, attempts, formAdmission, readAdmission, claimAdmissionDispatch, canContinueDispatch,
      confirmCopay: async amount => await ledger.quote(command, effectiveAt, Date.now(), this.readCancelledResidencyEntry) === amount,
      releaseAdmissionBeforeDispatch, newDispatchEnabled,
      dispatchDeadlineMs: admissionDeadlineMs === undefined ? undefined : Math.min(admissionDeadlineMs, command.target.startsAt),
      beforeProviderDispatch: async () => admissionDeadlineMs !== undefined
        && await residency7291AdmissionDeadline(context, request.clientSubscriptionId, command.target.basePriceMinor) === admissionDeadlineMs,
      bookingDispatchReviewEnabled, bookingDispatchReviewOnly: bookingReadbackOnly,
      expectedAmountMinor: body.expectedAmountMinor });
    if (result.state === 'QUOTE_CHANGED') throw new ConflictException({ code: 'RESIDENCY_7291_QUOTE_CHANGED' });
    if (result.state === 'ADMISSION_REFUSED') throw new ConflictException({ code: 'RESIDENCY_7291_ADMISSION_REFUSED' });
    if (result.state === 'PENDING_CONFIRMATION') return { ...result, ...request };
    if (result.state === 'PAYMENT_REQUIRED' && (!newDispatchEnabled || !await canContinueDispatch())) {
      return { state: 'PENDING_CONFIRMATION', ...request };
    }
    const operation = await this.persistence.readTournamentCheckoutOperation(context.tournament.id, actor.phoneNorm,
      { requestKey: body.operationId });
    if (!operation || !this.boundToContext(operation, context) || operation.ownerCommand?.kind !== 'SUBSCRIPTION'
      || operation.ownerCommand.residency7291 !== true || operation.ownerCommand.clientSubscriptionId !== body.clientSubscriptionId || operation.state === 'OWNER_CANCELLED') {
      return { state: 'PENDING_CONFIRMATION', ...request };
    }
    if (!await this.persistResidency7291Result(context, operation, command, result)) {
      return { state: 'PENDING_CONFIRMATION', ...request };
    }
    if (result.state === 'PAYMENT_REQUIRED' && (
      await residency7291AdmissionDeadline(context, request.clientSubscriptionId, command.target.basePriceMinor) !== admissionDeadlineMs
      || Date.now() >= command.target.startsAt)) return { state: 'PENDING_CONFIRMATION', ...request };
    return { ...result, operationId: body.operationId, clientSubscriptionId: body.clientSubscriptionId, exerciseId };
  }

  private async persistResidency7291Result(context: CheckoutContext, operation: Row, command: ResidencyEntryCommand,
    result: Extract<Awaited<ReturnType<typeof settleResidency7291>>, { bookingId: string }>) {
    if (result.amountMinor > 0 && !operation.ownerReceipt) {
      const receipt = { kind: 'COPAY', bookingId: result.bookingId, transactionId: result.transactionId,
        amountMinor: result.amountMinor, residency7291BaseMinor: command.target.basePriceMinor };
      const saved = await this.persistence.bindTournamentSubscriptionCopay(context.tournament.id, operation, receipt);
      if (!saved) return false;
      operation.ownerReceipt = receipt;
    }
    if (result.amountMinor > 0 && (operation.ownerReceipt?.kind !== 'COPAY'
      || operation.ownerReceipt.bookingId !== result.bookingId || operation.ownerReceipt.transactionId !== result.transactionId
      || operation.ownerReceipt.amountMinor !== result.amountMinor
      || operation.ownerReceipt.residency7291BaseMinor !== command.target.basePriceMinor)) return false;
    return result.state !== 'CONFIRMED' || await this.persistence.completeTournamentCheckout(context.tournament.id,
      operation, result.bookingId, true);
  }

  async reconcileResidency7291(ref: string, auth: string | undefined, requestedBookingId: unknown) {
    if (!id(requestedBookingId)) throw new BadRequestException();
    const context = await this.tournaments.resolveCheckoutIdentity(ref, auth);
    const { tenantKey, actor, exerciseId, studioId } = context;
    const operation = await this.persistence.readTournamentCheckoutOperation(context.tournament.id, actor.phoneNorm);
    const owner = operation?.ownerCommand;
    if (!operation || !this.boundToContext(operation, context) || operation.state === 'OWNER_CANCELLED'
      || owner?.kind !== 'SUBSCRIPTION' || owner.residency7291 !== true || !id(owner.requestOperationId)) {
      return { state: 'NOT_TRACKED' };
    }
    const { attempts, quota } = await this.persistence.residency7291Collections();
    const prior = await readResidency7291Attempt(attempts, tenantKey, actor.clientId, owner.requestOperationId);
    if (!prior || prior.bookingId !== requestedBookingId || prior.command.clientSubscriptionId !== owner.clientSubscriptionId
      || prior.command.target.exerciseId !== exerciseId || prior.command.target.studioId !== studioId
      || (operation.providerBookingId && operation.providerBookingId !== requestedBookingId)
      || (operation.ownerReceipt?.bookingId && operation.ownerReceipt.bookingId !== requestedBookingId)) {
      return { state: 'NOT_TRACKED' };
    }
    const pending = { state: 'PAYMENT_PENDING', residency7291: true, bookingId: requestedBookingId };
    if (!this.vivaAdmin) return pending;
    const noDispatch = async () => { throw new Error('RESIDENCY_7291_READBACK_ONLY'); };
    const result = await settleResidency7291({ command: prior.command, phone: actor.phoneNorm, visitsNow: undefined,
      provider: this.vivaAdmin, quota: await ResidencyIncludedEntry.connect(quota), attempts,
      formAdmission: noDispatch, claimAdmissionDispatch: noDispatch, canContinueDispatch: noDispatch, newDispatchEnabled: false });
    if (result.state !== 'CONFIRMED' || !await this.persistResidency7291Result(context, operation, prior.command, result)) return pending;
    return { state: 'COMPLETED', residency7291: true, bookingId: result.bookingId,
      transactionId: result.transactionId, requestOperationId: owner.requestOperationId };
  }

  async residencyFprV5(ref: string, auth: string | undefined, token: string | undefined,
    consumerDigest: string | undefined, body: unknown, abort = false, preview = false, selectGeneration = true): Promise<Row> {
    if (!id(ref) || !record(body) || !id(body.operationId) || !id(body.clientSubscriptionId)) {
      throw new BadRequestException({ code: 'FPR_OPERATION_INVALID' });
    }
    const actor = await this.tournaments.verifyCheckoutOwner(auth, token);
    const identity = { tenantKey: actor.tenantKey, clientId: actor.clientId, operationId: body.operationId };
    const prior = await this.persistence.readFprOperation(identity);
    const clientSubscriptionId = body.clientSubscriptionId;
    if (prior?.originalEvent) {
      const original = prior.originalEvent;
      this.assertFprReplayBinding(ref, identity, clientSubscriptionId, original, prior);
      this.logger.log({ event: 'fpr_original_request_reused', eventKey: fprVivaEventKey(original),
        policyDigest: prior.admission.policyDigest });
      if (preview) {
        if (selectGeneration && process.env.SUBSCRIPTIONS_RESIDENCY_FPR_V5_ENABLED === 'true'
          && process.env.TOURNAMENT_OWNER_RECOVERY_ONLY !== 'true') {
          const selected = await this.selectFprQuoteGeneration(original, actor, prior, clientSubscriptionId);
          if (selected && selected !== body.operationId) {
            const quote = await this.residencyFprV5(ref, auth, token, consumerDigest,
              { operationId: selected, clientSubscriptionId }, false, true, false);
            return { ...quote, operationId: selected };
          }
        }
        const seat = await this.loadFprDispatch(ref, auth, token, body);
        const operation = seat?.operation;
        const startsAt = operation?.ownerCommand.fprStartsAt;
        const endsAt = operation?.ownerCommand.fprEndsAt;
        const now = Date.now();
        const resumableBooking = operation?.state === 'PROVIDER_RESULT_UNKNOWN' && id(operation.fprBookingId)
          && !operation.fprPaymentAttemptedAt;
        const resumableReservation = !selectGeneration && operation?.state === 'PROVIDER_CREATE_PENDING'
          && !operation.providerCreateAttemptedAt;
        if ((!resumableBooking && !resumableReservation) || operation?.fprRebooking || !Number.isSafeInteger(startsAt)
          || !Number.isSafeInteger(endsAt) || endsAt <= startsAt || startsAt <= now) return { state: 'ALREADY_STARTED' };
        const published = fprV5Publication(consumerDigest, original, now);
        this.tournaments.assertTournamentOwnerNewOperationsOpen();
        if (published.policyDigest !== prior.admission.policyDigest) return { state: 'ALREADY_STARTED' };
        const context = await this.tournaments.refreshCheckoutIdentity(ref, actor);
        if (!this.boundToContext(operation, context)) return { state: 'ALREADY_STARTED' };
        const cutoff = await this.refreshFprCutoff(original, context, operation, auth);
        if (Date.now() >= cutoff) return { state: 'ALREADY_STARTED' };
        return this.fprQuoteView(prior.admission, original.exerciseId, actor.clientId, clientSubscriptionId,
          startsAt, endsAt, now, Math.min(cutoff, now + 30_000), original);
      }
      this.assertFprQuoteDigest(body.quoteDigest, prior.admission);
      return this.readFprAdmission(original, actor, prior, body.operationId, clientSubscriptionId, abort);
    }
    if (preview && prior) return { state: 'ALREADY_STARTED' };
    if (abort && !prior) return fprUnverified;
    const context = await this.tournaments.refreshCheckoutIdentity(ref, actor).catch(async error => {
      // Historical v5 journals have only a digest. A missing live map cannot recover their seat identity.
      if (prior && (error instanceof NotFoundException || error instanceof ConflictException || error instanceof ForbiddenException)) return null;
      if (unmapped(error) && process.env.SUBSCRIPTIONS_RESIDENCY_FPR_V5_CATALOG_STUDIO_ORGANIZATIONS !== undefined) {
        await this.identifyVivaOnlyFprEvent(ref, actor.tenantKey, auth, consumerDigest);
      }
      throw error;
    });
    if (!context) return fprUnverified;
    const event: FprEvent = { tenantKey: context.tenantKey, exerciseId: context.exerciseId, studioId: context.studioId,
      tournamentId: context.tournament.id };
    const request = { ...event, ...identity, clientSubscriptionId };
    if (prior) {
      this.assertFprReplayBinding(ref, identity, clientSubscriptionId, event, prior);
      this.assertFprQuoteDigest(body.quoteDigest, prior.admission);
      return this.readFprAdmission(event, actor, prior, request.operationId, clientSubscriptionId, abort);
    }
    const now = Date.now();
    const { organizationId, categoryIds, verifiedPromotion, ...policy } = fprV5Publication(consumerDigest, event, now);
    this.tournaments.assertTournamentOwnerNewOperationsOpen();
    const started = await this.persistence.hasFprBookingAttempt(event.exerciseId, actor.clientId);
    const rebook = started ? await this.readFprRebookingProof(event, actor) : undefined;
    if (started && !rebook) {
      if (preview) return { state: 'ALREADY_STARTED' };
      throw new ConflictException({ code: 'FPR_ORIGINAL_STATE_UNVERIFIED' });
    }
    if (!this.residencySync || !this.vivaAdmin || !this.tournaments.isFprNetworkWidget(event.tenantKey) || await this.readVivaTennisAttempt(context)) {
      throw new ServiceUnavailableException({ code: 'FPR_AUTHORITY_UNAVAILABLE' });
    }
    const path = 'https://api.vivacrm.ru/end-user/api';
    const tenant = encodeURIComponent(event.tenantKey), exerciseId = encodeURIComponent(event.exerciseId);
    const exercise = await this.http(`${path}/v1/${tenant}/exercises/${exerciseId}`, auth);
    if (!record(exercise) || hasCancellationOrRefund(exercise)) {
      throw new ConflictException({ code: 'FPR_TOURNAMENT_UNVERIFIED' });
    }
    const [right, catalog] = await Promise.all([
      this.residencySync.readFprV5TournamentRight(auth, { tenantId: event.tenantKey, clientId: actor.clientId,
        clientSubscriptionId: request.clientSubscriptionId }),
      this.http(this.fprVivaOfferUrl(event), auth)
    ]);
    const typeCatalog = await this.residencySync.readFprV5TournamentCatalog({ studioId: event.studioId, organizationId })
      .catch(() => { throw new ServiceUnavailableException({ code: 'FPR_CATALOG_UNVERIFIED' }); });
    const classifiedAt = Date.now();
    const dictionary = fprV5Dictionary(event, typeCatalog, organizationId, categoryIds, classifiedAt);
    const classified = classifyFprTournament(event, exercise, dictionary.categories, classifiedAt,
      context.fprRegistration?.startsAt, context.fprRegistration?.deadlines);
    const exception = await this.persistence.readFprException(event, context.mappingChecks);
    if (exception?.excluded) throw new ConflictException({ code: 'FPR_EVENT_EXCLUDED' });
    const admissionTime = Date.now();
    if (![right.purchasedAt, right.activeFrom, right.activeTo].every(Number.isFinite)
      || right.purchasedAt > now || right.activeFrom > admissionTime
      || right.activeFrom > classified.startsAt || classified.endsAt > right.activeTo
      || classified.startsAt <= admissionTime) {
      throw new ConflictException({ code: 'FPR_RIGHT_WINDOW_MISMATCH' });
    }
    const tariff = await this.readFprPrice(catalog, event, verifiedPromotion, classified);
    const admission: FprAdmission = { policyVersion: 5, ...policy, eventDigest: fprEventDigest(event),
      mappingDigest: classified.mappingDigest, dictionaryRevision: dictionary.dictionaryRevision,
      exceptionRevision: exception?.revision ?? 0,
      tariffId: tariff.id, ...tariff.amounts };
    const rule = await this.tournaments.checkCheckoutAdmission(context, auth, 'LK1');
    const reserveAt = Date.now();
    if (reserveAt >= dictionary.validUntil) throw new ServiceUnavailableException({ code: 'FPR_CATALOG_UNVERIFIED' });
    if (reserveAt >= classified.cutoffAt) throw new ConflictException({ code: 'FPR_TOURNAMENT_UNVERIFIED' });
    if (preview) {
      return this.fprQuoteView(admission, event.exerciseId, actor.clientId, clientSubscriptionId,
        classified.startsAt, classified.endsAt, reserveAt, Math.min(dictionary.validUntil, classified.cutoffAt), event);
    }
    this.assertFprQuoteDigest(body.quoteDigest, admission);
    const pending = this.operation(context, request.operationId, { kind: 'FPR_V5',
      requestOperationId: request.operationId, clientSubscriptionId: request.clientSubscriptionId, fprV5: admission,
      fprStartsAt: classified.startsAt, fprEndsAt: classified.endsAt, fprCutoffAt: classified.cutoffAt });
    const saved = await this.persistence.reserveFprOperation(request, pending, admission, rule,
      [...context.mappingChecks, ...(context.fprRegistration?.checks ?? []),
        { $lt: ['$$NOW', new Date(classified.cutoffAt)] }], rebook);
    return this.readFprAdmission(event, actor, saved, request.operationId, request.clientSubscriptionId, false);
  }

  private async selectFprQuoteGeneration(event: FprEvent, actor: CheckoutContext['actor'], prior: FprSeatOperation,
    clientSubscriptionId: string): Promise<string | undefined> {
    const source = await this.persistence.readFprRebookSource(event.exerciseId, actor.clientId, actor.phoneNorm);
    if (!source) return;
    if (await this.readFprRebookingProof(event, actor, source)) {
      return 'fpr-rebook-' + fprDigest([event.tenantKey, actor.clientId, clientSubscriptionId, source.operation.transactionId]);
    }
    const { operation } = source;
    if (operation.transactionId !== prior.ownerOperationId && operation.widgetId === event.tenantKey
      && operation.studioId === event.studioId && operation.ownerCommand?.clientSubscriptionId === clientSubscriptionId
      && id(operation.ownerCommand?.requestOperationId)) return operation.ownerCommand.requestOperationId;
  }

  private async readFprRebookingProof(event: FprEvent, actor: CheckoutContext['actor'],
    stored?: FprRebookSource): Promise<FprRebookProof | undefined> {
    if (!this.vivaAdmin) return;
    const source = stored ?? await this.persistence.readFprRebookSource(event.exerciseId, actor.clientId, actor.phoneNorm);
    if (!source) return;
    if (source.withdrawn) {
      if (source.operation.studioId !== event.studioId) return;
      return this.persistence.readWithdrawnFprRebookingProof(source);
    }
    const { operation, tournamentId } = source;
    const { fprBookingId: bookingId, widgetId: tenantKey, exerciseId, studioId, clientId, ownerCommand } = operation;
    const operationId = ownerCommand?.requestOperationId;
    const clientSubscriptionId = ownerCommand?.clientSubscriptionId;
    if (operation.fprRebooking || ownerCommand?.kind !== 'FPR_V5' || ownerCommand.requestKey !== operationId
      || ![bookingId, tenantKey, operationId, clientSubscriptionId, operation.transactionId].every(id)
      || exerciseId !== event.exerciseId || studioId !== event.studioId
      || clientId !== actor.clientId || operation.phone !== actor.phoneNorm
      || typeof operation.providerCreateAttemptedAt !== 'string'
      || !['PROVIDER_RESULT_UNKNOWN', 'OWNER_COMPLETED', 'OWNER_CANCELLED'].includes(operation.state)
      || !agree([operation.providerBookingId], bookingId)) return;
    const originalEvent = { tenantKey, exerciseId, studioId, tournamentId };
    const original = await this.persistence.readFprOperation({ tenantKey, clientId, operationId });
    if (!original || original.ownerOperationId !== operation.transactionId || !isDeepStrictEqual(original.originalEvent, originalEvent)
      || !isDeepStrictEqual(original.admission, ownerCommand.fprV5)
      || original.requestDigest !== fprRequestDigest({ ...originalEvent, clientId, operationId, clientSubscriptionId })) return;
    const booking = (await this.vivaAdmin.readClientBookingHistory(clientId).catch(() => undefined))
      ?.get(bookingId) as Row | undefined;
    if (!booking || booking.isCancelled !== true
      || !agree([booking.cancelled, booking.canceled, booking.isCanceled], true)
      || ![booking.status, booking.state, booking.bookingStatus].every(value =>
        value == null || value === 'CANCELED' || value === 'CANCELLED')
      || !agree([booking.id, booking.bookingId], bookingId, true)
      || !agree([booking.clientId, booking.client?.id, booking.client?.clientId], clientId, true)
      || !agree([booking.exerciseId, booking.exercise?.id], exerciseId, true)
      || !agree([booking.studioId, booking.studio?.id, booking.exercise?.studio?.id], studioId, true)) return;

    const aliases = this.fprBookingTransactionIds(booking);
    if (operation.state === 'PROVIDER_RESULT_UNKNOWN' && operation.fprPaymentAttemptedAt === undefined
      && operation.providerTransactionId === undefined && operation.providerBookingId === undefined && operation.ownerReceipt === undefined
      && aliases.length === 0 && booking.settled === false
      && agree([booking.bookingSettlement?.status], 'UNPAID')) {
      return { ...source, bookingId, financialOutcome: 'NO_PAYMENT_DISPATCHED' };
    }
    const transactionId = operation.providerTransactionId ?? aliases[0];
    if (typeof operation.fprPaymentAttemptedAt !== 'string' || !id(transactionId)
      || !agree(aliases, transactionId, true)) return;
    const raw = await this.vivaAdmin.readTournamentCopayTransaction(transactionId).catch(() => undefined);
    const tx = record(raw) && record(raw.data) ? raw.data : raw;
    if (!record(raw) || !record(tx)
      || !agree([raw.id, raw.transactionId, tx.id, tx.transactionId], transactionId, true)
      || !agree(fprTransactionStates(raw, tx), 'REFUND', true)
      || tx.refundSum !== original.admission.priceMinor || (tx.refundStatus != null && tx.refundStatus !== 'FULL')
      || (tx.refunded != null && tx.refunded !== true)
      || !Array.isArray(tx.transactionRefunds) || !tx.transactionRefunds.length
      || !tx.transactionRefunds.every((refund: unknown) => record(refund) && ['COMPLETED', 'FAILED'].includes(refund.status))
      || !tx.transactionRefunds.some((refund: Row) => refund.status === 'COMPLETED')
      || !agree([tx.products?.[0]?.refundStatus], 'FULL')
      || !this.matchesFprTransaction(tx, original.admission, originalEvent, clientId, bookingId, transactionId,
        this.fprPaymentCorrelation(original.ownerOperationId), true)) return;
    return { ...source, bookingId, transactionId, financialOutcome: 'FULLY_REFUNDED' };
  }

  private async identifyVivaOnlyFprEvent(exerciseId: string, tenantKey: string, auth: string | undefined,
    consumerDigest: string | undefined) {
    if (!this.vivaAdmin || process.env.SUBSCRIPTIONS_RESIDENCY_FPR_V5_ENABLED !== 'true'
      || !this.tournaments.isFprNetworkWidget(tenantKey)) return;
    this.tournaments.assertTournamentOwnerNewOperationsOpen();
    const exercise = await this.http('https://api.vivacrm.ru/end-user/api/v1/'
      + encodeURIComponent(tenantKey) + '/exercises/' + encodeURIComponent(exerciseId), auth);
    const studioId = record(exercise) ? exercise.studio?.id : undefined;
    if (!record(exercise) || exercise.id !== exerciseId || !id(studioId) || hasCancellationOrRefund(exercise)) return;
    const native = { tenantKey, exerciseId, studioId };
    const { organizationId, categoryIds } = fprV5Publication(consumerDigest, native, Date.now());
    const catalog = await this.vivaAdmin.listExerciseTypes({ studioScope: { studioId, organizationId } });
    const eventKey = fprVivaEventKey(native);
    const event = { ...native, tournamentId: eventKey };
    const now = Date.now();
    const dictionary = fprV5Dictionary(event, catalog, organizationId, categoryIds, now);
    classifyFprTournament(event, exercise, dictionary.categories, now);
    // Provider identity is enough to locate the event. Capacity and the operator's
    // admission rules still belong to the canonical CUP tournament.
    throw new ConflictException({ code: 'FPR_VIVA_ONLY_ADMISSION_REQUIRED', eventKey });
  }

  private fprQuoteView(admission: FprAdmission, exerciseId: string, actorClientId: string, subscriptionId: string,
    startsAt: number, endsAt: number, evaluatedAt: number, expiresAt: number, event: FprEvent) {
    this.logger.log({ event: 'fpr_discount_quote', eventKey: fprVivaEventKey(event),
      policyDigest: admission.policyDigest, baseMinor: admission.baseMinor, priceMinor: admission.priceMinor });
    return { state: 'QUOTED', quoteDigest: fprDigest(admission), actorClientId, exerciseId, subscriptionId,
      tariffId: admission.tariffId, baseMinor: admission.baseMinor, priceMinor: admission.priceMinor,
      startsAt: new Date(startsAt).toISOString(), durationMinutes: (endsAt - startsAt) / 60_000, evaluatedAt, expiresAt };
  }

  private assertFprQuoteDigest(quoteDigest: unknown, admission: FprAdmission) {
    if (quoteDigest !== undefined && quoteDigest !== fprDigest(admission)) {
      throw new ConflictException({ code: 'FPR_QUOTE_CHANGED' });
    }
  }

  private async refreshFprCutoff(event: FprEvent, context: CheckoutContext, operation: Row, auth?: string) {
    const { fprStartsAt, fprCutoffAt = fprStartsAt } = operation.ownerCommand;
    const path = 'https://api.vivacrm.ru/end-user/api/v1/';
    const exercise = await this.http(path + encodeURIComponent(event.tenantKey)
      + '/exercises/' + encodeURIComponent(event.exerciseId), auth);
    if (!record(exercise) || exercise.id !== event.exerciseId || exercise.studio?.id !== event.studioId
      || (exercise.studioId !== undefined && exercise.studioId !== event.studioId) || hasCancellationOrRefund(exercise)
      || !Number.isSafeInteger(fprCutoffAt) || !Number.isSafeInteger(fprStartsAt)) {
      throw new ConflictException({ code: 'FPR_TOURNAMENT_UNVERIFIED' });
    }
    const cutoff = fprRegistrationCutoff(fprStartsAt, exercise.timeFrom,
      context.fprRegistration?.deadlines ?? [], FPR_REGISTRATION_DEADLINE_FIELDS.map(field => exercise[field]));
    return Math.min(cutoff, fprCutoffAt,
      fprRegistrationCutoff(fprStartsAt, context.fprRegistration?.startsAt, [], []));
  }

  async dispatchFprV5(ref: string, auth: string | undefined, token: string | undefined,
    consumerDigest: string | undefined, body: unknown) {
    if (!record(body) || !['BOOKING', 'PAYMENT'].includes(body.phase)) {
      throw new BadRequestException({ code: 'FPR_DISPATCH_PHASE_INVALID' });
    }
    const original = await this.loadFprDispatch(ref, auth, token, body);
    const viva = this.vivaAdmin;
    if (!original || !viva) return fprUnverified;
    const { event, actor, saved, operation } = original;
    if (body.quoteDigest !== fprDigest(saved.admission)) throw new ConflictException({ code: 'FPR_QUOTE_CHANGED' });
    if (operation.fprRebooking || operation.state === 'OWNER_COMPLETED') return this.fprDispatchView(operation);
    const bookingPhase = body.phase === 'BOOKING';
    if (bookingPhase && operation.state !== 'PROVIDER_CREATE_PENDING') return this.fprDispatchView(operation);
    if (!bookingPhase && (operation.state !== 'PROVIDER_RESULT_UNKNOWN'
      || !id(operation.fprBookingId) || operation.fprPaymentAttemptedAt)) return this.fprDispatchView(operation);

    const publication = fprV5Publication(consumerDigest, event, Date.now());
    if (publication.policyDigest !== saved.admission.policyDigest) return fprUnverified;
    this.tournaments.assertTournamentOwnerNewOperationsOpen();
    const { fprStartsAt, fprCutoffAt = fprStartsAt } = operation.ownerCommand;
    if (!Number.isSafeInteger(fprCutoffAt) || Date.now() >= fprCutoffAt) return fprUnverified;
    const ctx = await this.tournaments.refreshCheckoutIdentity(ref, actor);
    if (ctx.tournament.id !== event.tournamentId || !this.boundToContext(operation, ctx)) return fprUnverified;
    const rule = await this.tournaments.checkCheckoutAdmission(ctx, auth, 'LK1');
    let cutoffAt = fprCutoffAt;
    const guard = async () => {
      this.tournaments.assertTournamentOwnerNewOperationsOpen();
      return Date.now() < cutoffAt && fprV5Publication(consumerDigest, event, Date.now())
        .policyDigest === saved.admission.policyDigest;
    };

    // Reuse the original subscription, never a different purchase found at dispatch.
    // Only new sends reach this point. Recovery above continues on the saved operation.
    const rightStillCoversEvent = async () => {
      const { clientSubscriptionId, fprEndsAt } = operation.ownerCommand;
      if (!this.residencySync || !id(clientSubscriptionId) || !Number.isSafeInteger(fprStartsAt)
        || !Number.isSafeInteger(fprEndsAt) || fprEndsAt <= fprStartsAt) return false;
      const right = await this.residencySync.readFprV5TournamentRight(auth, {
        tenantId: event.tenantKey, clientId: actor.clientId, clientSubscriptionId
      }).catch(() => null);
      const now = Date.now();
      return !!right && [right.purchasedAt, right.activeFrom, right.activeTo].every(Number.isFinite)
        && right.purchasedAt <= now && right.activeFrom <= now && right.activeFrom <= fprStartsAt
        && fprEndsAt <= right.activeTo && now < cutoffAt;
    };

    if (bookingPhase) {
      let claimed = false;
      const claimBeforePost = async () => {
        if (claimed || !await guard()) return false;
        const path = 'https://api.vivacrm.ru/end-user/api';
        const tenant = encodeURIComponent(event.tenantKey), exerciseId = encodeURIComponent(event.exerciseId);
        const { organizationId, categoryIds } = publication;
        const [exercise, catalog, offers] = await Promise.all([
          this.http(`${path}/v1/${tenant}/exercises/${exerciseId}`, auth),
          viva.listExerciseTypes({ studioScope: { studioId: event.studioId, organizationId } }),
          this.http(this.fprVivaOfferUrl(event), auth)
        ]);
        if (!record(exercise) || hasCancellationOrRefund(exercise)) return false;
        const now = Date.now();
        const dictionary = fprV5Dictionary(event, catalog, organizationId, categoryIds, now);
        const current = classifyFprTournament(event, exercise, dictionary.categories, now,
          ctx.fprRegistration?.startsAt, ctx.fprRegistration?.deadlines);
        cutoffAt = Math.min(cutoffAt, current.cutoffAt);
        const tariff = await this.readFprPrice(offers, event, publication.verifiedPromotion, current);
        if (current.mappingDigest !== saved.admission.mappingDigest || tariff.id !== saved.admission.tariffId
          || tariff.amounts.baseMinor !== saved.admission.baseMinor || tariff.amounts.priceMinor !== saved.admission.priceMinor
          || tariff.amounts.availableMinor !== saved.admission.availableMinor
          || !await rightStillCoversEvent() || Date.now() >= dictionary.validUntil || !await guard()) return false;
        const mappingChecks = [...ctx.mappingChecks, ...(ctx.fprRegistration?.checks ?? []),
          { $lt: ['$$NOW', new Date(cutoffAt)] }, { $eq: [
          { $ifNull: ['$residencyFprV5Exception.revision', 0] }, saved.admission.exceptionRevision
        ] }];
        claimed = await this.persistence.claimFprBooking(event.tournamentId, operation, rule, mappingChecks);
        return claimed && Date.now() < dictionary.validUntil && await guard();
      };
      try {
        const response = await viva.createExerciseBooking({ exerciseId: event.exerciseId,
          clientId: actor.clientId, phone: actor.phoneNorm, forbidRedirect: true, recoverCreatedLocation: true,
          get dispatchBeforeMs() { return cutoffAt; }, beforeResidencyDispatch: claimBeforePost });
        if (claimed && response.outcome === 'CREATED' && id(response.bookingId)
          && await this.persistence.updateFprDispatch(event.tournamentId, operation,
            { phase: 'BOOKING_ACK', bookingId: response.bookingId })) {
          return this.fprDispatchView({ ...operation, state: 'PROVIDER_RESULT_UNKNOWN', fprBookingId: response.bookingId });
        }
      } catch {
        // A lost response or durable ACK cannot authorize another POST.
      }
      return fprUnverified;
    }

    cutoffAt = await this.refreshFprCutoff(event, ctx, operation, auth);
    if (!await guard()) return fprUnverified;
    const booking = await this.readFprBooking(event, actor.clientId, operation.fprBookingId);
    if (!booking || this.fprBookingTransactionIds(booking).length) return fprUnverified;
    if (publication.verifiedPromotion) {
      const tariff = await this.readFprPrice(await this.http(this.fprVivaOfferUrl(event), auth), event, publication.verifiedPromotion);
      if (tariff.id !== saved.admission.tariffId || tariff.amounts.baseMinor !== saved.admission.baseMinor
        || tariff.amounts.priceMinor !== saved.admission.priceMinor
        || tariff.amounts.availableMinor !== saved.admission.availableMinor) return fprUnverified;
    }
    // Decide eligibility before the single-use payment claim. A transient right-read
    // failure after claiming would otherwise consume the only permitted attempt.
    if (!await rightStillCoversEvent() || !await guard() || !await this.persistence.updateFprDispatch(event.tournamentId, operation, {
      phase: 'PAYMENT_CLAIM', bookingId: operation.fprBookingId, at: new Date().toISOString(),
      mappingChecks: [...ctx.mappingChecks, ...(ctx.fprRegistration?.checks ?? []),
        { $lt: ['$$NOW', new Date(cutoffAt)] },
        { $eq: [{ $ifNull: ['$residencyFprV5Exception.revision', 0] }, saved.admission.exceptionRevision] }]
    })) return fprUnverified;
    try {
      await viva.createBookingPaymentCheckout({
        clientPhone: actor.phoneNorm, clientId: actor.clientId, studioId: event.studioId,
        bookingIds: [operation.fprBookingId], paymentMethod: 'SMS', exactFprService: true,
        get dispatchBeforeMs() { return cutoffAt; }, beforeResidencyDispatch: async () => {
          if (!await guard()) return false;
          const current = await this.tournaments.refreshCheckoutIdentity(ref, actor);
          if (!this.boundToContext(operation, current)) return false;
          cutoffAt = Math.min(cutoffAt, await this.refreshFprCutoff(event, current, operation, auth));
          const exception = await this.persistence.readFprException(event, current.mappingChecks);
          return !exception?.excluded && (exception?.revision ?? 0) === saved.admission.exceptionRevision && guard();
        },
        productId: saved.admission.tariffId, baseAmountMinor: saved.admission.baseMinor,
        amountMinor: saved.admission.priceMinor, discountAmountMinor: saved.admission.baseMinor - saved.admission.priceMinor,
        discountReason: this.fprPaymentCorrelation(saved.ownerOperationId)
      });
      // A transport ACK does not bind the transaction. Only the exact GET
      // through the originally bound booking can advance that state.
    } catch {
      // Only a positively attributed GET may recover a lost payment response.
    }
    return this.reconcileFprV5(ref, auth, token, body).catch(() => fprUnverified);
  }

  async reconcileFprV5(ref: string, auth: string | undefined, token: string | undefined, body: unknown) {
    const original = await this.loadFprDispatch(ref, auth, token, body);
    if (!original) return fprUnverified;
    return this.readFprSettlement(original.event, original.actor.clientId, original.saved, original.operation);
  }

  private async readFprSettlement(event: FprEvent, clientId: string, saved: FprSeatOperation, operation: Row) {
    if (!this.vivaAdmin || operation.fprRebooking || operation.state !== 'PROVIDER_RESULT_UNKNOWN' ||
      !id(operation.fprBookingId) || typeof operation.fprPaymentAttemptedAt !== 'string') {
      return this.fprDispatchView(operation);
    }
    const booking = await this.readFprBooking(event, clientId, operation.fprBookingId);
    if (!booking) return fprUnverified;
    const aliases = this.fprBookingTransactionIds(booking);
    const transactionId = operation.providerTransactionId ?? aliases[0];
    if (!id(transactionId) || !agree(aliases, transactionId, true)) return fprUnverified;
    const raw = await this.vivaAdmin.readTournamentCopayTransaction(transactionId).catch(() => undefined);
    const transaction = record(raw) && record(raw.data) ? raw.data : raw;
    if (!record(raw) || !record(transaction)) return fprUnverified;
    if (hasCancellationOrRefund(raw)) {
      this.logger.warn({ event: 'fpr_settlement_cancelled_or_refunded', eventKey: fprVivaEventKey(event) });
      return fprUnverified;
    }
    const rows = raw === transaction ? [transaction] : [raw, transaction];
    const states = fprTransactionStates(raw, transaction);
    const state = states[0];
    if (typeof state !== 'string' || !['WAITING', 'UNPAID', 'PENDING', 'PAID'].includes(state) || !agree(states, state, true)
      || !agree(rows.flatMap(row => [row.id, row.transactionId]), transactionId, true)) return fprUnverified;
    const correlation = this.fprPaymentCorrelation(saved.ownerOperationId);
    if (!this.matchesFprTransaction(transaction, saved.admission, event, clientId, operation.fprBookingId,
      transactionId, correlation)) {
      // A paid booking is independent evidence of attendance rights, not proof that
      // our original invoice was paid. Never use this branch for a link or a refund.
      if (state === 'PAID' && raw === transaction && !operation.providerTransactionId) {
        const outcome = await this.reconcileFprPaidBooking(event, clientId, saved, operation, booking, transaction, transactionId)
          .catch(() => false);
        if (outcome === 'stored') {
          this.tournaments.invalidatePaidTournamentRoster(event.exerciseId);
          this.logger.log({ event: 'fpr_paid_booking_confirmed', eventKey: fprVivaEventKey(event) });
        }
        if (outcome) return { state: 'COMPLETED', bookingId: operation.fprBookingId, transactionId };
      }
      this.logger.warn({ event: 'fpr_settlement_unverified', eventKey: fprVivaEventKey(event),
        expectedPriceMinor: saved.admission.priceMinor });
      return fprUnverified;
    }
    if (!operation.providerTransactionId && !await this.persistence.updateFprDispatch(event.tournamentId, operation, {
      phase: 'PAYMENT_ACK', bookingId: operation.fprBookingId, transactionId
    })) return fprUnverified;
    if (state !== 'PAID') {
      const view = { state: 'PAYMENT_PENDING', bookingId: operation.fprBookingId, transactionId };
      const card = transaction.cardPaymentInfo;
      const due = Date.parse(transaction.paymentDueDate);
      if (booking.settled === true || (booking.bookingSettlement as Row | undefined)?.status === 'PAID'
        || !record(card) || !(card.status === 'PENDING' || (state === 'WAITING' && card.status === 'NEW'))
        || typeof card.paymentUrl !== 'string' || !Number.isFinite(due) || due <= Date.now()) return view;
      try {
        const url = new URL(card.paymentUrl);
        if (url.origin === 'https://pay.vivacrm.ru' && !url.username && !url.password) {
          return { ...view, paymentUrl: url.toString(), paymentExpiresAt: new Date(due).toISOString(),
            toPayMinor: saved.admission.priceMinor };
        }
      } catch {
        // An unsettled payment does not need a navigation URL to remain recoverable.
      }
      return view;
    }
    const completed = await this.persistence.completeTournamentCheckout(event.tournamentId,
      { ...operation, providerTransactionId: transactionId }, operation.fprBookingId, true);
    if (completed) this.tournaments.invalidatePaidTournamentRoster?.(event.exerciseId);
    return completed ? { state: 'COMPLETED', bookingId: operation.fprBookingId, transactionId } : fprUnverified;
  }

  private async reconcileFprPaidBooking(event: FprEvent, clientId: string, saved: FprSeatOperation,
    operation: Row, booking: Row, tx: Row, transactionId: string): Promise<false | 'stored' | 'replayed'> {
    const viva = this.vivaAdmin;
    const { fprBookingId: bookingId, ownerCommand: command } = operation;
    const { admission } = saved;
    const now = Date.now();
    const starts = command.fprStartsAt;
    const created = providerPaymentInstant(tx.createDate);
    const paid = providerPaymentInstant(tx.paymentDate);
    const reason = tx.discountReason;
    if (!viva || process.env.SUBSCRIPTIONS_RESIDENCY_FPR_V5_RECOVERY_ENABLED !== 'true'
      || !Number.isSafeInteger(starts) || now >= starts || operation.ownerReceipt || operation.providerBookingId
      || operation.transactionId !== saved.ownerOperationId || command.kind !== 'FPR_V5'
      || typeof reason !== 'string' || !reason.trim()
      || (/ph[\s_-]*fpr/i.test(reason) && reason !== this.fprPaymentCorrelation(saved.ownerOperationId))
      || tx.id !== transactionId || tx.status !== 'PAID' || tx.paymentMethod !== 'SMS'
      || tx.possibleDoublePayment !== false || tx.cardPaymentInfo?.status !== 'CONFIRMED'
      || tx.receiptPending === true || !(Date.parse(operation.fprPaymentAttemptedAt) <= created.floorMs
        && BigInt(created.exactNs) <= BigInt(paid.exactNs) && paid.ceilMs <= now)
      || !consistentPaidEvidence(booking) || !consistentPaidEvidence(tx) || booking.settled !== true || booking.bookingSettlement?.status !== 'PAID'
      || !this.matchesFprPaymentDetails(tx, admission, event, clientId, bookingId, transactionId)
      || tx.discount !== admission.baseMinor - admission.priceMinor || tx.products[0].cost !== admission.baseMinor
      || !Array.isArray(tx.products[0].paymentBookingIds) || tx.products[0].paymentBookingIds.length !== 1
      || (tx.paidByOtherSaleBookingIds != null && (!Array.isArray(tx.paidByOtherSaleBookingIds)
        || tx.paidByOtherSaleBookingIds.length !== 0))
      || !consistentPaidEvidence(tx.products[0])) return false;

    const publication = fprV5Publication(admission.compatibilityDigest, event, now);
    if (publication.policyDigest !== admission.policyDigest || tx.organization?.id !== publication.organizationId
      || !agree([tx.organizationId, tx.studio?.organization?.id, tx.paymentStudio?.organization?.id], publication.organizationId)
      || !agree([tx.client?.clientId, tx.client?.uuid], clientId)
      || !agree([tx.bookingId, tx.bookingIds, tx.clientBookingId, tx.paymentBookingIds].flat(), bookingId)) return false;
    const target = await this.tournaments.readCheckoutTarget(event.exerciseId, event.tenantKey);
    if (target.tournament.id !== event.tournamentId || target.studioId !== event.studioId
      || Date.parse(String(target.fprRegistration.startsAt)) !== starts) return false;
    // The studio reader checks the organization's currency even when the sale omits it.
    const studio = await viva.readResidency7291Studio(event.studioId);
    if (studio.organizationId !== publication.organizationId) return false;
    const bills = await viva.readFprBookingPayments(clientId, event.studioId, admission.tariffId, bookingId);
    const linked = bills.filter(bill => bill.id === transactionId);
    const sale: Row = linked[0];
    if (linked.length !== 1 || sale.status !== 'PAID' || !consistentPaidEvidence(sale)
      || !agree(fprTransactionStates(sale, sale), 'PAID', true)
      || !agree([sale.organization?.id, sale.organizationId], publication.organizationId, true)
      || !agree([sale.discountReason], reason) || !agree([sale.cardPaymentInfo?.status], 'CONFIRMED')
      || !this.matchesFprPaymentDetails(sale, admission, event, clientId, bookingId, transactionId)
      || !consistentPaidEvidence(sale.products[0])
      || bills.some(bill => !record(bill) || !agree([bill.clientId, (bill.client as Row)?.id], clientId, true)
        || (bill.id !== transactionId && !uncollectedFprBill(bill)))) return false;
    const active = await viva.readActiveExerciseBookings(event.exerciseId, Date.now() + 8000);
    const candidates = active.filter(row => [row.id, row.bookingId].includes(bookingId)
      || [row.clientId, (row.client as Row)?.id, (row.client as Row)?.clientId].includes(clientId));
    const current = candidates[0];
    if (candidates.length !== 1 || current.isCancelled !== false || !consistentPaidEvidence(current)
      || !matchesCopayBooking(current, { clientId, ...event, ownerReceipt: { bookingId } }, { client: true })
      || !agree(this.fprBookingTransactionIds(current), transactionId, true)) return false;
    if (await this.persistence.completeFprPaidBooking(event.tournamentId, operation, transactionId,
      [...target.mappingChecks, ...target.fprRegistration.checks])) return 'stored';
    const winner = await this.persistence.readTournamentCheckoutOperation(event.tournamentId, operation.phone,
      { transactionId: operation.transactionId, requestKey: command.requestKey });
    return winner?.state === 'OWNER_COMPLETED' && winner.fprSettlementSource === 'VIVA_PAID_BOOKING'
      && !winner.fprRebooking && winner.clientId === clientId && winner.widgetId === event.tenantKey
      && winner.exerciseId === event.exerciseId && winner.studioId === event.studioId
      && isDeepStrictEqual(winner.ownerCommand, command) && winner.fprBookingId === bookingId
      && winner.providerBookingId === bookingId && winner.providerTransactionId === transactionId ? 'replayed' : false;
  }

  private async loadFprDispatch(ref: string, auth: string | undefined, token: string | undefined, body: unknown) {
    if (!id(ref) || !record(body) || !id(body.operationId) || !id(body.clientSubscriptionId)) {
      throw new BadRequestException({ code: 'FPR_OPERATION_INVALID' });
    }
    const actor = await this.tournaments.verifyCheckoutOwner(auth, token);
    const identity = { tenantKey: actor.tenantKey, clientId: actor.clientId, operationId: body.operationId };
    const saved = await this.persistence.readFprOperation(identity);
    const event = saved?.originalEvent;
    if (!saved || !event) return;
    this.assertFprReplayBinding(ref, identity, body.clientSubscriptionId, event, saved);
    const operation = await this.persistence.readTournamentCheckoutOperation(event.tournamentId, actor.phoneNorm,
      { transactionId: saved.ownerOperationId, requestKey: body.operationId });
    if (!operation || !this.boundToContext(operation, { ...event, actor }) || operation.ownerCommand.kind !== 'FPR_V5'
      || operation.ownerCommand.requestOperationId !== body.operationId
      || operation.ownerCommand.clientSubscriptionId !== body.clientSubscriptionId
      || !isDeepStrictEqual(operation.ownerCommand.fprV5, saved.admission)) return;
    return { event, actor, saved, operation };
  }

  private fprDispatchView(operation: Row) {
    if (operation.state === 'OWNER_COMPLETED' && id(operation.providerBookingId) && id(operation.providerTransactionId)) {
      return { state: 'COMPLETED', bookingId: operation.providerBookingId, transactionId: operation.providerTransactionId };
    }
    if (operation.state === 'PROVIDER_RESULT_UNKNOWN' && id(operation.fprBookingId) && !operation.fprPaymentAttemptedAt) {
      return { state: 'BOOKING_ACKNOWLEDGED', bookingId: operation.fprBookingId };
    }
    return fprUnverified;
  }

  async reconcilePendingFprPayments() {
    if (process.env.SUBSCRIPTIONS_RESIDENCY_FPR_V5_RECOVERY_ENABLED !== 'true'
      || !this.vivaAdmin || !this.persistence.isEnabled()) return { checked: 0, completed: 0 };
    const limit = 20;
    const rows = await this.persistence.listPendingFprPayments(this.fprReconciliationOffset, limit);
    this.fprReconciliationOffset = rows.length === limit ? this.fprReconciliationOffset + rows.length : 0;
    let completed = 0;
    for (const { tournamentId, operation } of rows) {
      try {
        const { widgetId: tenantKey, clientId, exerciseId, studioId, ownerCommand } = operation;
        const operationId = ownerCommand?.requestOperationId;
        if (![tenantKey, clientId, exerciseId, studioId, tournamentId, operationId,
          ownerCommand?.clientSubscriptionId].every(id)) continue;
        const saved = await this.persistence.readFprOperation({ tenantKey, clientId, operationId });
        const event = { tenantKey, tournamentId, exerciseId, studioId };
        if (!saved || saved.ownerOperationId !== operation.transactionId || !isDeepStrictEqual(event, saved.originalEvent)
          || !isDeepStrictEqual(saved.admission, ownerCommand.fprV5)
          || fprRequestDigest({ ...event, clientId, operationId, clientSubscriptionId: ownerCommand.clientSubscriptionId })
            !== saved.requestDigest) continue;
        if ((await this.readFprSettlement(event, clientId, saved, operation)).state === 'COMPLETED') completed++;
      } catch {
        this.logger.warn('FPR reconciliation could not verify or store a candidate');
      }
    }
    return { checked: rows.length, completed };
  }

  private fprPaymentCorrelation(ownerOperationId: string) {
    return 'PH-FPR:' + createHash('sha256').update(ownerOperationId).digest('hex');
  }

  private fprBookingTransactionIds(booking: Row) {
    return [booking.transactionId, booking.transaction?.id, booking.transactionStatus?.transactionId]
      .filter(value => value != null);
  }

  private async readFprBooking(event: FprEvent, clientId: string, bookingId: string) {
    const booking = (await this.vivaAdmin?.readClientBookingHistory(clientId).catch(() => undefined))?.get(bookingId);
    if (!booking || booking.isCancelled !== false
      || !matchesCopayBooking(booking, { clientId, ...event, ownerReceipt: { bookingId } }, { client: true, exercise: true })
      || !agree([booking.studioId, (booking.studio as Row | undefined)?.id,
        (booking.exercise as Row | undefined)?.studio?.id], event.studioId, true)) return undefined;
    return booking;
  }

  private matchesFprTransaction(transaction: Row, admission: FprAdmission, event: FprEvent, clientId: string,
    bookingId: string, transactionId: string, correlation: string, refunded = false) {
    return transaction.discountReason === correlation && transaction.currency === 'RUB'
      && this.matchesFprPaymentDetails(transaction, admission, event, clientId, bookingId, transactionId, refunded);
  }

  private matchesFprPaymentDetails(transaction: Row, admission: FprAdmission, event: FprEvent, clientId: string,
    bookingId: string, transactionId: string, refunded = false) {
    const item = Array.isArray(transaction.products) && transaction.products.length === 1
      && record(transaction.products[0]) ? transaction.products[0] : undefined;
    return item && (refunded || (!hasCancellationOrRefund(transaction) && !hasCancellationOrRefund(item)
      && (transaction.refundSum == null || transaction.refundSum === 0)
      && (transaction.transactionRefunds == null
        || (Array.isArray(transaction.transactionRefunds) && transaction.transactionRefunds.length === 0))))
      && transaction.possibleDoublePayment !== true && transaction.paymentMethod === 'SMS'
      && agree([transaction.id, transaction.transactionId], transactionId, true)
      && agree([transaction.clientId, transaction.client?.id], clientId, true)
      && agree([transaction.studioId, transaction.studio?.id, transaction.paymentStudio?.id], event.studioId, true)
      && agree([transaction.exerciseId, transaction.exercise?.id], event.exerciseId)
      && agree([transaction.toPay, transaction.toPayMinor], admission.priceMinor, true)
      && agree([transaction.sum], admission.baseMinor, true)
      && agree([item.id, item.productId], admission.tariffId, true) && item.type === 'SERVICE'
      && item.count === 1 && item.discount === admission.baseMinor - admission.priceMinor
      && agree([item.bookingId, item.clientBookingId, item.bookingIds, item.paymentBookingIds].flat(), bookingId, true);
  }

  private readFprTariff(payload: unknown, event: FprEvent,
    promotion?: ReturnType<typeof fprV5Publication>['verifiedPromotion']) {
    const envelopes = record(payload)
      ? ['items', 'content', 'products', 'result', 'data', 'results'].map(key => payload[key]).filter(Array.isArray) : [];
    const rows = Array.isArray(payload) ? payload : envelopes.length === 1 ? envelopes[0] : undefined;
    if (!rows || !rows.every(record) || (record(payload)
      && ((payload.last !== undefined && payload.last !== true)
        || (payload.first !== undefined && payload.first !== true)
        || (payload.hasNext !== undefined && payload.hasNext !== false)
        || (payload.number !== undefined && payload.number !== 0)
        || (payload.totalPages !== undefined && payload.totalPages !== 1)
        || (payload.numberOfElements !== undefined && payload.numberOfElements !== rows.length)
        || (payload.totalElements !== undefined && payload.totalElements !== rows.length)))) {
      throw new ServiceUnavailableException({ code: 'TOURNAMENT_CATALOG_INCOMPLETE' });
    }
    const tariffs = rows.filter(row => row.productType === 'SERVICE');
    const tariff = tariffs.length === 1 ? tariffs[0] : undefined;
    // The provider scopes the offer by widget and exercise. The admin catalogue verifies the studio's RUB organization.
    // Viva's trialCost is a separate trial-visit price. The ordinary offer and promotion fields determine FPR pricing.
    if (!tariff || !id(tariff.id) || !agree([tariff.exerciseId, tariff.exercise?.id], event.exerciseId)
      || !agree([tariff.studioId, tariff.studio?.id], event.studioId) || !agree([tariff.currency], 'RUB')
      || (promotion ? tariff.id !== promotion.tariffId || tariff.cost !== promotion.availableMinor
        || (tariff.discountPrice != null && tariff.discountPrice !== promotion.availableMinor)
        : tariff.discountPrice != null)
      || (tariff.discountPercent != null && tariff.discountPercent !== 0)
      || (tariff.discount != null && tariff.discount !== 0)
      || (tariff.discountParts != null && (!Array.isArray(tariff.discountParts) || tariff.discountParts.length !== 0))) {
      throw new ConflictException({ code: 'FPR_PRICE_UNVERIFIED' });
    }
    return tariff;
  }

  private fprVivaOfferUrl({ tenantKey, exerciseId }: FprEvent) {
    return 'https://api.vivacrm.ru/end-user/api/v2/' + encodeURIComponent(tenantKey)
      + '/products/one-times?exerciseId=' + encodeURIComponent(exerciseId);
  }

  private async readFprPrice(payload: unknown, event: FprEvent,
    promotion?: ReturnType<typeof fprV5Publication>['verifiedPromotion'],
    classification?: Pick<FprClassification, 'exerciseTypeId' | 'directionId'>) {
    const tariff = this.readFprTariff(payload, event, promotion);
    const special = classification?.exerciseTypeId === '1013';
    const piter = special && classification.directionId === FPR_PITER_SPECIAL.directionId
      && event.tenantKey === FPR_PITER_SPECIAL.tenantKey && event.studioId === FPR_PITER_SPECIAL.studioId;
    // Piter's trial price is lower. Never halve it, even when Viva returns it as the actual cost.
    if (!promotion && (piter || (tariff.trialCost != null && tariff.trialCost !== tariff.cost))) {
      const verifiedBase = piter ? FPR_PITER_SPECIAL.baseMinor
        : special ? FPR_VERIFIED_SPECIAL_BASES.get(classification.directionId) : undefined;
      const serviceId = piter ? FPR_PITER_SPECIAL.tariffId : FPR_SPECIAL_TOURNAMENT_SERVICE;
      if (verifiedBase === undefined || tariff.id !== serviceId || tariff.cost !== verifiedBase
        || (piter && tariff.trialCost != null && tariff.trialCost !== FPR_PITER_SPECIAL.trialMinor)) {
        throw new ConflictException({ code: 'FPR_PRICE_UNVERIFIED' });
      }
      const ordinary = this.readFprTariff(await this.http(this.fprVivaOfferUrl(event), undefined), event);
      if (ordinary.id !== tariff.id || ordinary.cost !== tariff.cost
        || (piter && ordinary.trialCost !== FPR_PITER_SPECIAL.trialMinor)) {
        throw new ConflictException({ code: 'FPR_PRICE_UNVERIFIED' });
      }
    }
    const baseMinor = promotion?.baseMinor ?? tariff.cost;
    const availableMinor = promotion?.availableMinor;
    const priceMinor = fprV5Price(baseMinor, availableMinor);
    // LK1 uses its existing purchase route when the available offer already wins or ties.
    if (priceMinor === availableMinor) throw new ConflictException({ code: 'FPR_PROMOTION_BEST_PRICE' });
    return { id: tariff.id, amounts: { baseMinor, priceMinor, ...(promotion ? { availableMinor } : {}) } };
  }

  private assertFprReplayBinding(ref: string, identity: { tenantKey: string; clientId: string; operationId: string },
    clientSubscriptionId: string, event: FprEvent, prior: { requestDigest: string; admission: FprAdmission }) {
    if (event.exerciseId !== ref || event.tenantKey !== identity.tenantKey || fprEventDigest(event) !== prior.admission.eventDigest
      || fprRequestDigest({ ...event, ...identity, clientSubscriptionId }) !== prior.requestDigest) {
      throw new ConflictException({ code: 'FPR_OPERATION_BINDING_MISMATCH' });
    }
  }

  private async readFprAdmission(event: FprEvent, actor: CheckoutContext['actor'], prior: { ownerOperationId: string; admission: FprAdmission },
    operationId: string, clientSubscriptionId: string, abort: boolean) {
    const current = await this.persistence.readTournamentCheckoutOperation(event.tournamentId, actor.phoneNorm,
      { transactionId: prior.ownerOperationId, requestKey: operationId });
    if (!current || !this.boundToContext(current, { ...event, actor }) || current.ownerCommand?.kind !== 'FPR_V5'
      || !isDeepStrictEqual(current.ownerCommand?.fprV5, prior.admission)
      || current.ownerCommand?.requestOperationId !== operationId
      || current.ownerCommand?.clientSubscriptionId !== clientSubscriptionId) {
      return fprUnverified;
    }
    const code = FPR_WITHDRAWN_BEFORE_DISPATCH;
    if (abort && current.state === 'PROVIDER_CREATE_PENDING' && !current.providerCreateAttemptedAt) {
      await this.persistence.withdrawFprReservation(event.tournamentId, current);
      const stored = await this.persistence.readTournamentCheckoutOperation(event.tournamentId, actor.phoneNorm,
        { transactionId: prior.ownerOperationId, requestKey: operationId });
      if (stored && this.boundToContext(stored, { ...event, actor }) && isDeepStrictEqual(stored.ownerCommand, current.ownerCommand)
        && safelyRefused(stored) && stored.ownerRefusal === code) {
        return this.fprAdmissionView(prior, 'REFUSED');
      }
      return fprUnverified;
    }
    if (safelyRefused(current) && current.ownerRefusal === code) return this.fprAdmissionView(prior, 'REFUSED');
    return this.fprAdmissionView(prior,
      current.state === 'PROVIDER_CREATE_PENDING' && !current.providerCreateAttemptedAt && !current.ownerReceipt
        && !current.providerTransactionId && !current.providerBookingId ? 'RESERVED' : 'PENDING_CONFIRMATION');
  }

  private fprAdmissionView(saved: { ownerOperationId: string; admission: FprAdmission },
    state: 'RESERVED' | 'REFUSED' | 'PENDING_CONFIRMATION') {
    // The operation is shared with the CUP seat ledger. No provider dispatch is issued here.
    return { state, ownerOperationId: saved.ownerOperationId, admission: saved.admission };
  }

  async subscriptionAdmission(ref: string, auth: string | undefined, body: unknown, residency7291 = false): Promise<Row> {
    if (!record(body) || !id(body.operationId) || !id(body.clientSubscriptionId)) throw new BadRequestException('Invalid subscription admission');
    let context = await this.tournaments.resolveCheckoutIdentity(ref, auth);
    if (residency7291 && await residency7291AdmissionDeadline(context, body.clientSubscriptionId) === undefined) {
      throw new ConflictException({ code: 'RESIDENCY_7291_ADMISSION_REFUSED' });
    }
    if (await this.readVivaTennisAttempt(context)) {
      throw new ConflictException({ code: 'TOURNAMENT_OPERATION_ALREADY_STARTED' });
    }
    const replay = await this.persistence.readTournamentCheckoutOperation(context.tournament.id, context.actor.phoneNorm, { requestKey: body.operationId });
    const reconciled = replay ? { operation: replay, context } : await this.reconcilePreviousCancellation(context, auth);
    const previous = reconciled.operation;
    context = reconciled.context;
    const assertNoFprDispatch = async () => {
      if (!residency7291 && await this.persistence.hasFprBookingAttempt(context.exerciseId, context.actor.clientId)) {
        throw new ConflictException({ code: 'TOURNAMENT_OPERATION_ALREADY_STARTED' });
      }
    };
    await assertNoFprDispatch();
    if (residency7291 && previous?.state === 'OWNER_CANCELLED') {
      throw new ConflictException({ code: 'TOURNAMENT_OPERATION_ALREADY_STARTED' });
    }
    if (previous && (replay || !permitsFreshAttempt(previous))) {
      if (!this.boundToContext(previous, context)) {
        throw new ForbiddenException({ code: 'TOURNAMENT_IDENTITY_MISMATCH' });
      }
      if (previous.ownerCommand.kind !== 'SUBSCRIPTION'
        || (previous.ownerCommand.residency7291 === true) !== residency7291
        || previous.ownerCommand.requestOperationId !== body.operationId
        || previous.ownerCommand.clientSubscriptionId !== body.clientSubscriptionId) {
        throw new ConflictException({ code: 'TOURNAMENT_OPERATION_ALREADY_STARTED', operationId: previous.transactionId });
      }
      return this.view(previous);
    }
    this.tournaments.assertTournamentOwnerNewOperationsOpen();
    const rule = await this.tournaments.checkCheckoutAdmission(context, auth, 'LK1');
    const operation = this.operation(context, body.operationId, { kind: 'SUBSCRIPTION',
      requestOperationId: body.operationId, clientSubscriptionId: body.clientSubscriptionId,
      ...(residency7291 ? { residency7291: true } : {}) });
    const saved = await this.persistence.reservePublicJoinPayment(context.tournament.id, operation, rule);
    if (!saved) {
      const winner = await this.persistence.readTournamentCheckoutOperation(context.tournament.id, context.actor.phoneNorm);
      if (winner?.ownerCommand?.kind === 'SUBSCRIPTION' && (winner.ownerCommand.residency7291 === true) === residency7291
        && this.boundToContext(winner, context) && winner.ownerCommand.requestOperationId === body.operationId
        && winner.ownerCommand.clientSubscriptionId === body.clientSubscriptionId) {
        await assertNoFprDispatch();
        return this.view(winner);
      }
      if (!residency7291 && !winner && !previous
        && await this.persistence.subscriptionCapacityFull(context.tournament.id, operation, rule)) {
        await assertNoFprDispatch();
        throw new ConflictException({ code: 'TOURNAMENT_FULL', schemaVersion: 1,
          requestOperationId: body.operationId, exerciseId: context.exerciseId, actorClientId: context.actor.clientId,
          clientSubscriptionId: body.clientSubscriptionId });
      }
      throw new ConflictException({ code: 'TOURNAMENT_RULE_OR_CAPACITY_CHANGED' });
    }
    await assertNoFprDispatch();
    return this.view(operation);
  }

  private boundToContext(operation: Row, context: Pick<CheckoutContext, 'actor' | 'exerciseId' | 'studioId' | 'tenantKey'>): boolean {
    return operation.clientId === context.actor.clientId && operation.phone === context.actor.phoneNorm
      && operation.exerciseId === context.exerciseId && operation.studioId === context.studioId
      && operation.widgetId === context.tenantKey && operation.ownerCommand?.version === 1;
  }

  private async readProviderBookings(
    operation: Row, auth?: string, history = false, binding: 'actor' | 'exact-copay-booking' = 'actor'
  ): Promise<Row[]> {
    const storedBooking = operation.providerBookingId ?? operation.ownerReceipt?.bookingId;
    const tx = operation.ownerReceipt?.transactionId;
    if (operation.ownerCommand?.kind === 'CHECKOUT' ? !id(tx) : !id(storedBooking)) return [];
    const page = history ? '/history?includeCanceled=true&size=1000' : '?size=1000';
    const raw = await this.http(`https://api.vivacrm.ru/end-user/api/v2/${encodeURIComponent(operation.widgetId)}/bookings${page}`, auth);
    return this.rows(raw).filter(row => id(row.id)
      && (!storedBooking || row.id === storedBooking)
      && (binding === 'exact-copay-booking' || ((row.exerciseId ?? row.exercise?.id) === operation.exerciseId
        && (row.clientId ?? row.client?.id) === operation.clientId))
      && (operation.ownerCommand.kind !== 'CHECKOUT' || (row.transactionId ?? row.transactionStatus?.transactionId) === tx));
  }

  private rowId(row: unknown): unknown {
    return record(row) ? row.id : undefined;
  }

  private bookingCancelled(booking: Row): boolean {
    const status = String(booking.status ?? '').toUpperCase();
    const flags = [booking.cancelled, booking.canceled, booking.isCancelled];
    if (flags.some(flag => flag === false)) return false;
    return status === 'CANCELLED' || status === 'CANCELED' || (!status && flags.some(flag => flag === true));
  }

  private async readCancelledBooking(operation: Row, auth?: string, bookingId?: string): Promise<Row | undefined> {
    if (bookingId && operation.providerBookingId && bookingId !== operation.providerBookingId) return undefined;
    const history = await this.readProviderBookings(operation, auth, true);
    if (history.length !== 1 || (bookingId && history[0].id !== bookingId) || !this.bookingCancelled(history[0])) return undefined;
    const active = await this.readProviderBookings(operation, auth);
    return active.some(booking => !this.bookingCancelled(booking)) ? undefined : history[0];
  }

  private async reconcilePreviousCancellation(context: CheckoutContext, auth?: string): Promise<{ operation: Row | null; context: CheckoutContext }> {
    const operation = await this.persistence.readTournamentCheckoutOperation(context.tournament.id, context.actor.phoneNorm);
    if (!operation || !this.boundToContext(operation, context) || permitsFreshAttempt(operation)) return { operation, context };
    let booking: Row | undefined;
    try { booking = await this.readCancelledBooking(operation, auth); } catch { return { operation, context }; }
    if (!booking || !await this.persistence.cancelTournamentCheckout(context.tournament.id, operation, booking.id)) return { operation, context };
    // Re-read both the fresh rule revision and a possible concurrent successor.
    const refreshed = await this.tournaments.refreshCheckoutIdentity(context.exerciseId, context.actor);
    if (refreshed.tournament.id !== context.tournament.id || !this.boundToContext(operation, refreshed)) {
      throw new ConflictException({ code: 'TOURNAMENT_TARGET_CHANGED' });
    }
    return { context: refreshed, operation: await this.persistence.readTournamentCheckoutOperation(
      refreshed.tournament.id, refreshed.actor.phoneNorm
    ) };
  }

  async reconcile(ref: string, auth: string | undefined, cancelledBookingId?: unknown): Promise<Row> {
    if (cancelledBookingId !== undefined && !id(cancelledBookingId)) throw new BadRequestException();
    let context: CheckoutContext;
    try {
      context = await this.tournaments.resolveCheckoutIdentity(ref, auth);
    } catch (error) {
      if (!unmapped(error)) throw error;
      const actor = await this.tournaments.resolveVivaTennisCheckoutActor(auth);
      const attempt = await this.persistence.readVivaTennisCheckout(checkoutJournalKey(actor.tenantKey, actor.clientId, ref));
      if (!attempt) throw error;
      return this.vivaTennisAttemptView(attempt, auth, cancelledBookingId as string | undefined);
    }
    const detached = await this.readVivaTennisAttempt(context);
    if (detached) return this.vivaTennisAttemptView(detached, auth, cancelledBookingId as string | undefined);
    const operation = await this.persistence.readTournamentCheckoutOperation(context.tournament.id, context.actor.phoneNorm);
    if (!operation || !this.boundToContext(operation, context)) {
      if (cancelledBookingId) return { state: 'NOT_TRACKED' };
      throw new ConflictException({ code: 'TOURNAMENT_OPERATION_NOT_FOUND' });
    }
    if (operation.state === 'OWNER_CANCELLED') {
      return cancelledBookingId && operation.providerBookingId !== cancelledBookingId
        ? { state: 'NOT_TRACKED' } : this.view(operation);
    }
    let cancelled: Row | undefined;
    try { cancelled = await this.readCancelledBooking(operation, auth, cancelledBookingId); }
    catch (error) { if (cancelledBookingId) throw error; }
    if (cancelled && await this.persistence.cancelTournamentCheckout(context.tournament.id, operation, cancelled.id)) {
      return this.view({ ...operation, state: 'OWNER_CANCELLED' });
    }
    if (operation.ownerCommand?.kind === 'SUBSCRIPTION' && operation.ownerReceipt?.kind === 'COPAY') {
      return cancelledBookingId ? this.subscriptionPaymentView(operation)
        : this.reconcileSubscriptionPayment(context, operation, auth);
    }
    const matches = cancelledBookingId || operation.ownerCommand?.kind !== 'CHECKOUT'
      ? [] : await this.readProviderBookings(operation, auth);
    const booking = matches.length === 1 ? matches[0] : undefined;
    if (booking
      && !booking.cancelled && !booking.canceled && !booking.isCancelled
      && !/CANCEL|REFUND|FAIL|EXPIRE|DELETE/.test(String(booking.status ?? '').toUpperCase())) {
      const status = booking.transactionStatus;
      const paid = ['PAID', 'COMPLETED'].includes(typeof status === 'string' ? status : status?.transactionStatus);
      if (paid) await this.persistence.completeTournamentCheckout(context.tournament.id, operation, booking.id, true);
    }
    if (cancelledBookingId && operation.providerBookingId !== cancelledBookingId && !operation.ownerReceipt?.transactionId) return { state: 'NOT_TRACKED' };
    return cancelledBookingId ? pending(operation) : this.view(operation);
  }

  async completeSubscription(ref: string, auth: string | undefined, token: string | undefined, body: unknown,
    bindCopay = false): Promise<Row> {
    // Only the authenticated Node-RED write owner can attest its durable confirmed result.
    const actor = await this.tournaments.verifyCheckoutOwner(auth, token);
    const context = await this.tournaments.refreshCheckoutIdentity(ref, actor);
    if (!record(body) || !id(body.operationId) || !id(body.clientSubscriptionId) || !id(body.bookingId)
      || bindCopay !== (body.payment !== undefined)) throw new BadRequestException();
    const operation = await this.persistence.readTournamentCheckoutOperation(context.tournament.id, actor.phoneNorm, { requestKey: body.operationId });
    if (!operation) {
      const other = await this.persistence.readTournamentCheckoutOperation(context.tournament.id, actor.phoneNorm);
      if (other || body.ownerOperationId !== undefined || body.payment !== undefined) {
        throw new ConflictException({ code: 'TOURNAMENT_OPERATION_BINDING_MISMATCH' });
      }
      return { state: 'LEGACY_UNTRACKED', requestOperationId: body.operationId };
    }
    if (operation.ownerCommand?.residency7291 === true
      || (body.ownerOperationId !== undefined && operation.transactionId !== body.ownerOperationId)
      || !this.boundToContext(operation, context) || operation.ownerCommand?.kind !== 'SUBSCRIPTION' || operation.ownerCommand.requestOperationId !== body.operationId
      || operation.ownerCommand.clientSubscriptionId !== body.clientSubscriptionId || operation.clientId !== actor.clientId) {
      throw new ConflictException({ code: 'TOURNAMENT_OPERATION_BINDING_MISMATCH' });
    }
    if (operation.state === 'OWNER_CANCELLED') throw new ConflictException({ code: 'TOURNAMENT_BOOKING_CANCELLED' });
    if (body.payment !== undefined) {
      if (!id(body.ownerOperationId) || !record(body.payment) || !id(body.payment.transactionId)
        || !Number.isSafeInteger(body.payment.amountMinor) || body.payment.amountMinor <= 0
        || body.payment.amountMinor > 1_000_000) throw new BadRequestException();
      const receipt = { kind: 'COPAY', bookingId: body.bookingId,
        transactionId: body.payment.transactionId, amountMinor: body.payment.amountMinor };
      const state = await this.persistence.bindTournamentSubscriptionCopay(context.tournament.id, operation, receipt);
      if (!state) throw new ConflictException({ code: 'TOURNAMENT_OPERATION_BINDING_MISMATCH' });
      return { state, requestOperationId: body.operationId, bookingId: body.bookingId,
        transactionId: receipt.transactionId };
    }
    if (operation.ownerReceipt?.kind === 'COPAY' && operation.state !== 'OWNER_COMPLETED') {
      throw new ConflictException({ code: 'TOURNAMENT_PAYMENT_PENDING' });
    }
    if (!await this.persistence.completeTournamentCheckout(context.tournament.id, operation, body.bookingId, false)) {
      throw new ServiceUnavailableException({ code: 'TOURNAMENT_COMPLETION_UNRESOLVED' });
    }
    return { state: 'COMPLETED', requestOperationId: body.operationId, bookingId: body.bookingId };
  }

  async abortSubscription(ref: string, auth: string | undefined, token: string | undefined, body: unknown): Promise<Row> {
    const actor = await this.tournaments.verifyCheckoutOwner(auth, token);
    const context = await this.tournaments.refreshCheckoutIdentity(ref, actor);
    if (!record(body) || !id(body.operationId) || !id(body.ownerOperationId) || !id(body.clientSubscriptionId)
      || body.proof !== 'PRE_DISPATCH_REJECTED_V1'
      || body.code !== 'SUBSCRIPTION_ELIGIBILITY_CHANGED_BEFORE_WRITE') throw new BadRequestException();
    const selector = { transactionId: body.ownerOperationId, requestKey: body.operationId };
    const operation = await this.persistence.readTournamentCheckoutOperation(context.tournament.id, actor.phoneNorm, selector);
    if (!operation || operation.ownerCommand?.kind !== 'SUBSCRIPTION' || operation.ownerCommand.residency7291 === true
      || operation.ownerCommand.requestOperationId !== body.operationId
      || operation.ownerCommand.clientSubscriptionId !== body.clientSubscriptionId
      || operation.clientId !== actor.clientId || operation.widgetId !== context.tenantKey
      || operation.exerciseId !== context.exerciseId || operation.studioId !== context.studioId) {
      throw new ConflictException({ code: 'TOURNAMENT_OPERATION_BINDING_MISMATCH' });
    }
    await this.persistence.abortTournamentSubscription(context.tournament.id, operation, body.code);
    // Read the exact original row after every attempt, including retries after a lost HTTP ACK.
    const current = await this.persistence.readTournamentCheckoutOperation(context.tournament.id, actor.phoneNorm, selector);
    const binding = { ownerOperationId: operation.transactionId, requestOperationId: body.operationId,
      actorClientId: actor.clientId, exerciseId: operation.exerciseId, clientSubscriptionId: body.clientSubscriptionId };
    if (current?.state === 'OWNER_COMPLETED') return { ...binding, state: 'COMPLETED', bookingId: current.providerBookingId };
    if (current && safelyRefused(current) && current.ownerRefusal === body.code) return { ...binding, state: 'ABORTED' };
    throw new ServiceUnavailableException({ code: 'TOURNAMENT_ABORT_UNRESOLVED' });
  }

  private operation(context: CheckoutContext, key: string, command: Row): Row {
    return { transactionId: `tournament-owner:${randomUUID()}`, state: 'PROVIDER_CREATE_PENDING', operationType: 'TRANSACTION',
      ownerCommand: { ...command, version: 1, requestKey: key }, clientId: context.actor.clientId,
      phone: context.actor.phoneNorm, exerciseId: context.exerciseId, studioId: context.studioId, widgetId: context.tenantKey,
      createdAt: new Date().toISOString() };
  }

  private async resume(context: CheckoutContext, auth: string | undefined, operation: Row): Promise<Row> {
    if (!this.boundToContext(operation, context)) {
      throw new ForbiddenException({ code: 'TOURNAMENT_IDENTITY_MISMATCH' });
    }
    if (operation.ownerCommand.kind !== 'CHECKOUT') {
      throw new ConflictException({ code: 'TOURNAMENT_OPERATION_ALREADY_STARTED', operationId: operation.transactionId });
    }
    if (operation.ownerReceipt || operation.state !== 'PROVIDER_CREATE_PENDING') return this.checkoutReceiptView(operation, auth);
    // A persisted preparation is resumable, but never grants a new dispatch on stale facts.
    const currentContext = await this.tournaments.refreshCheckoutIdentity(context.exerciseId, context.actor);
    if (currentContext.tournament.id !== context.tournament.id
      || !this.boundToContext(operation, currentContext)) throw new ConflictException({ code: 'TOURNAMENT_TARGET_CHANGED' });
    let rule;
    try { rule = await this.tournaments.checkCheckoutAdmission(currentContext, auth, 'LK1'); }
    catch (error) {
      const code = (error as any)?.getResponse?.()?.code;
      if (['LEVEL_NOT_ALLOWED', 'PLAYER_LEVEL_REQUIRED', 'PLAYER_LEVEL_UNKNOWN', 'ACTIVITY_LEVEL_INVALID',
        'GENDER_NOT_ALLOWED', 'PLAYER_GENDER_REQUIRED'].includes(code)) {
        await this.persistence.rejectTournamentCheckoutPreparation(context.tournament.id, operation, code);
        const winner = await this.persistence.readTournamentCheckoutOperation(context.tournament.id, context.actor.phoneNorm, { transactionId: operation.transactionId });
        if (winner && winner.transactionId === operation.transactionId && winner.state !== 'FAILED') return this.view(winner);
      }
      throw error;
    }
    const claimed = await this.persistence.claimTournamentCheckout(context.tournament.id, operation, rule, currentContext.mappingChecks);
    if (!claimed) {
      const original = await this.persistence.readTournamentCheckoutOperation(context.tournament.id, context.actor.phoneNorm, {
        transactionId: operation.transactionId, requestKey: operation.ownerCommand.requestKey
      });
      return this.checkoutReceiptView(original ?? operation, auth);
    }
    let result: unknown;
    try {
      result = await this.http(`https://api.vivacrm.ru/end-user/api/v2/${encodeURIComponent(operation.widgetId)}/transactions`, auth, operation.ownerCommand.payload);
    } catch { return pending(operation); }
    if (!record(result)) return pending(operation);
    const transactionId = providerTransactionId(result);
    if (!transactionId) return pending(operation);
    // Retain only response fields used by the widget; no provider identity/profile is exposed.
    const evidence = isResidencyCheckout(operation) ? residencyPaymentEvidence(result, transactionId, operation) : {};
    const paymentUrl = evidence ? str(result, ['paymentUrl', 'checkoutUrl']) : undefined;
    const receipt = { transactionId, ...(paymentUrl ? { paymentUrl } : {}), ...evidence };
    await this.persistence.recordTournamentCheckoutReceipt(context.tournament.id, operation, receipt);
    return this.checkoutReceiptView({ ...operation, ownerReceipt: receipt }, auth);
  }
}
