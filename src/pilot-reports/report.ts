import { uuid, version } from '../pilot-desk/shift';
import type { ReportTarget } from './report-service';

type Code = 'REPORT_FORBIDDEN' | 'REPORT_INVALID' | 'REPORT_INCOMPLETE' | 'REPORT_RECHECK' | 'REPORT_UNAVAILABLE';
export class ReportError extends Error {
  constructor(readonly code: Code) { super(code); }
}
export function ensureReport(value: unknown, code: Code = 'REPORT_INCOMPLETE'): asserts value {
  if (!value) throw new ReportError(code);
}
export function validDay(value: unknown): value is string {
  return typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value) && Number.isFinite(Date.parse(value)) &&
    new Date(value).toISOString().slice(0, 10) === value;
}
function instant(value: unknown): asserts value is string {
  ensureReport(typeof value === 'string' && validDay(value.slice(0, 10)) &&
    /^\d{4}-\d\d-\d\dT(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d+)?(?:Z|[+-](?:(?:0\d|1[0-3]):[0-5]\d|14:00))$/.test(value) &&
    Number.isFinite(Date.parse(value)));
}
function moscowDay(value: string) {
  return new Date(Date.parse(value) + 10800000).toISOString().slice(0, 10);
}
export function record(value: unknown): asserts value is Record<string, unknown> {
  ensureReport(value && typeof value === 'object' && !Array.isArray(value));
}
function oneOf<T extends string>(value: unknown, choices: readonly T[]): T {
  ensureReport(typeof value === 'string' && choices.includes(value as T));
  return value as T;
}
function codes(value: unknown, allowed: readonly string[]) {
  ensureReport(Array.isArray(value) && new Set(value).size === value.length);
  return value.map(v => oneOf(v, allowed)).sort();
}
const reasons = ['CAPTURE_WITHOUT_CONFIRMED_SLOT', 'UNKNOWN_ATTEMPT', 'RECEIPT_OVERDUE', 'REFUND_UNVERIFIED',
  'PAYOUT_MISMATCH', 'PROTECTION_LOST', 'PAYOUT_PENDING', 'SOURCE_MISSING', 'SERVICE_UNKNOWN',
  'DEBT_OPEN', 'PAYMENT_ABANDONED'];
const fields = {
  sale: 'salesMinor', cancellation: 'cancelledMinor', capture: 'capturedMinor', advance: 'advanceMinor',
  service: 'providedMinor', refund: 'refundedMinor', payout: 'payoutMinor', fee: 'feeMinor'
} as const;
const kinds = Object.keys(fields) as (keyof typeof fields)[];
const amounts = [...Object.values(fields), 'debtMinor'] as const;
type Amount = typeof amounts[number];
type Totals = Record<Amount, number | null>;
function money(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}
function zeros(): Totals {
  return { salesMinor: 0, cancelledMinor: 0, capturedMinor: 0, advanceMinor: 0, providedMinor: 0,
    refundedMinor: 0, payoutMinor: 0, feeMinor: 0, debtMinor: 0 };
}
function verifyTotals(value: unknown, sums: Totals) {
  record(value);
  const result = zeros();
  for (const key of amounts) {
    const amount = value[key];
    ensureReport(amount === null || (money(amount) && amount === sums[key]));
    result[key] = amount;
  }
  if (result.capturedMinor !== null && result.advanceMinor !== null)
    ensureReport(result.advanceMinor <= result.capturedMinor);
  return result;
}

// L16 supplies one seller's complete day, not the shift filtered by rental start.
// Never reconstruct receipts, payouts or debt from an L01 booking status.
export function projectReport(input: unknown, target: ReportTarget, now: number) {
  record(input);
  const { stationId, sellerId, day } = target;
  ensureReport(input.tenantId === target.tenantId && input.stationId === stationId && input.sellerId === sellerId &&
    input.day === day, 'REPORT_FORBIDDEN');
  ensureReport(input.version === 1 && input.timeZone === 'Europe/Moscow' && input.currency === 'RUB' &&
    typeof input.complete === 'boolean' && money(input.ageSeconds) && Array.isArray(input.rows) && input.rows.length <= 5000 &&
    input.nextCursor == null && Number.isSafeInteger(now));
  const asOf = input.asOf;
  instant(asOf);
  const observed = Date.parse(asOf);
  ensureReport(observed <= now);
  const ageSeconds = Math.max(input.ageSeconds, Math.ceil((now - observed) / 1000));
  const expiresAt = new Date(now + 1000 * (900 - Math.min(900, ageSeconds)) + 1).toISOString();
  const missingSources = codes(input.missingSources,
    ['orders', 'payments', 'bank', 'receipts', 'services', 'refunds', 'protection']);
  const states = ['matched', 'open', 'incomplete'] as const;
  const sourceStatus = oneOf(input.status, states);
  let incomplete = !input.complete || missingSources.length > 0 || sourceStatus === 'incomplete' || ageSeconds > 900;
  let disputed = sourceStatus === 'open';
  const orders = new Set<string>(), entriesSeen = new Set<string>();
  const combined = zeros();
  const rows = input.rows.map((row: unknown) => {
    record(row);
    ensureReport(row.stationId === stationId && row.sellerId === sellerId, 'REPORT_FORBIDDEN');
    const { orderId, orderVersion, startsAt, endsAt, expectedPayoutDay, debtMinor } = row;
    ensureReport(uuid(orderId) && !orders.has(orderId) && version(orderVersion) &&
      (expectedPayoutDay === null || validDay(expectedPayoutDay)) && (debtMinor === null || money(debtMinor)) &&
      Array.isArray(row.entries) && row.entries.length <= 2048);
    orders.add(orderId);
    instant(startsAt);
    instant(endsAt);
    ensureReport(Date.parse(startsAt) < Date.parse(endsAt));
    const bookingStatus = oneOf(row.bookingStatus, ['confirmed', 'pending', 'cancelled', 'review', 'completed']);
    const paymentStatus = oneOf(row.paymentStatus,
      ['not_started', 'registered', 'authorized', 'registration_unknown', 'unknown', 'captured', 'declined']);
    const receiptStatus = oneOf(row.receiptStatus, ['not_started', 'pending', 'issued', 'failed', 'unknown']);
    const serviceStatus = oneOf(row.serviceStatus, ['not_provided', 'provided', 'cancelled', 'unknown']);
    const refundStatus = oneOf(row.refundStatus, ['none', 'review', 'pending', 'partial', 'refunded', 'failed', 'unknown']);
    const attendanceStatus = row.attendanceStatus === null ? null :
      oneOf(row.attendanceStatus, ['not_marked', 'present', 'absent']);
    const issues = codes(row.reasons, reasons);
    const sums = zeros();
    sums.debtMinor = debtMinor;
    const entries = row.entries.map((entry: unknown) => {
      record(entry);
      const { entryId, occurredAt, amountMinor } = entry;
      const kind = oneOf(entry.kind, kinds);
      instant(occurredAt);
      ensureReport(uuid(entryId) && !entriesSeen.has(entryId) && money(amountMinor) && amountMinor > 0 && amountMinor <= 10000000 &&
        moscowDay(occurredAt) === day && Date.parse(occurredAt) <= observed);
      entriesSeen.add(entryId);
      const field = fields[kind];
      sums[field] = sums[field]! + amountMinor;
      ensureReport(money(sums[field]));
      return { entryId, kind, occurredAt, amountMinor };
    }).sort((a, b) => a.entryId.localeCompare(b.entryId));
    // Different fact IDs must not turn a single order into two sales.
    ensureReport(entries.filter(entry => entry.kind === 'sale').length <= 1);
    const totals = verifyTotals(row.totals, sums);
    ensureReport(totals.debtMinor === debtMinor);
    for (const key of amounts) {
      const amount = totals[key], prior = combined[key];
      combined[key] = amount === null || prior === null ? null : prior + amount;
    }
    const state = oneOf(row.status, states);
    const partial = state === 'incomplete' || Object.values(totals).includes(null) || issues.includes('SOURCE_MISSING');
    const unresolved = state === 'open' || issues.length > 0 || !entries.length || !!debtMinor ||
      ['registration_unknown', 'unknown', 'authorized'].includes(paymentStatus) || bookingStatus === 'review' ||
      (paymentStatus === 'captured' && (receiptStatus !== 'issued' || bookingStatus === 'pending')) ||
      ['pending', 'failed', 'unknown'].includes(receiptStatus) || serviceStatus === 'unknown' ||
      ['review', 'pending', 'failed', 'unknown'].includes(refundStatus);
    if (partial) incomplete = true;
    if (unresolved) disputed = true;
    return { orderId, orderVersion, serviceDay: moscowDay(startsAt), expectedPayoutDay, attendanceStatus,
      status: partial ? 'incomplete' : unresolved ? 'open' : 'matched', reasons: issues, totals, entries };
  }).sort((a, b) => a.orderId.localeCompare(b.orderId));
  const totals = verifyTotals(input.totals, combined);
  if (Object.values(totals).includes(null)) incomplete = true;
  const status = incomplete ? 'incomplete' : !rows.length ? 'empty' : disputed ? 'open' : 'matched';
  return { stationId, sellerId, day, asOf, ageSeconds, expiresAt, missingSources, rows, totals, status };
}
