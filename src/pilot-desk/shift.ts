import type { RequestUser } from '../common/rbac/request-user.interface';
import { STAFF_ROLES } from '../common/rbac/role.enum';

export interface DeskScope {
  tenantId: string;
  stationId: string;
  day: string;
  user: RequestUser;
  // Verified separately by the host. A general attendance grant never implies correction.
  correctionStationIds?: readonly string[];
}
export type DeskTarget = Pick<DeskScope, 'tenantId' | 'stationId' | 'day'> & { actorId: string };
export type Visit = 'not_marked' | 'present' | 'absent';
export type Service = 'not_provided' | 'provided';
export type Facts = { attendanceStatus: Visit; serviceStatus: Service };
type Reason = 'attendance_error' | 'service_error';
type RecordRow = Facts & {
  version: number; recordedAt: string; actorId: string; source: 'desk' | 'lk2';
  explanation?: Reason; correctionEvidenceId?: string;
};
type Subject = {
  tenantId: string; stationId: string; orderId: string; bookingId: string;
  participantId: string; orderVersion: number;
};
export type DeskHistory = Subject & {
  asOf: string; validUntil: string; records: readonly RecordRow[];
  // A pre-audited correction on one axis. No operator-entered free text or identity in the command.
  corrections: readonly (Subject & Facts & { actorId: string; evidenceId: string; explanation: Reason })[];
};
const issues = ['CAPTURE_WITHOUT_CONFIRMED_SLOT', 'UNKNOWN_ATTEMPT', 'RECEIPT_OVERDUE',
  'REFUND_UNVERIFIED', 'PAYOUT_MISMATCH', 'PROTECTION_LOST'] as const;
export type DeskDifference = {
  orderId: string; differenceId: string; assigneeRole: 'finance' | 'operations';
  dueAt: string; reason: typeof issues[number]; blockNewSale: boolean;
};

export interface DeskSnapshot {
  tenantId: string; actorId: string; stationId: string; day: string; asOf: string; nextCursor: string | null;
  // Projection of the complete L01 shift, assembled on the server. No local calendar fallback.
  orders: readonly {
    orderId: string; bookingId: string; stationId: string; courtId: string; startsAt: string; endsAt: string;
    version: number; serviceStatus: Service | 'cancelled' | 'unknown'; saleScope: 'NEW_SALE_PREBLOCKED';
    bookingStatus: 'confirmed' | 'pending' | 'cancelled' | 'review' | 'completed';
    paymentStatus: 'not_started' | 'registered' | 'authorized' | 'registration_unknown' | 'unknown' | 'captured' | 'declined';
    refundStatus: 'none' | 'review' | 'pending' | 'partial' | 'refunded' | 'failed' | 'unknown';
  }[];
  differences: readonly DeskDifference[];
  // Optional owner audit projection. No history is distinct from a verified empty history.
  historyByOrder?: ReadonlyMap<string, DeskHistory>;
}

type Code = 'DESK_FORBIDDEN' | 'DESK_INCOMPLETE' | 'DESK_INVALID' | 'DESK_CONFLICT' |
  'IDEMPOTENCY_KEY_REUSED' | 'DESK_UNKNOWN';
export class DeskError extends Error {
  constructor(readonly code: Code) { super(code); }
}
export function check(value: unknown, code: Code = 'DESK_INCOMPLETE'): asserts value {
  if (!value) throw new DeskError(code);
}
export const uuid = (value: unknown): value is string => typeof value === 'string' &&
  /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(value);
export const version = (value: unknown): value is number =>
  typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= 2147483647;
function calendar(day: string) {
  return typeof day === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(day) && Number.isFinite(Date.parse(day)) &&
    new Date(day).toISOString().slice(0, 10) === day;
}
function instant(value: string) {
  check(typeof value === 'string' && calendar(value.slice(0, 10)) &&
    /^\d{4}-\d{2}-\d{2}T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d+)?(?:Z|[+-](?:(?:0\d|1[0-3]):[0-5]\d|14:00))$/.test(value));
  return Date.parse(value);
}

// Both timestamps have passed instant(). PostgreSQL may preserve fractions below
// the millisecond that Date.parse truncates, including on the rental boundary.
function atOrAfter(at: string, boundary: string) {
  const delta = Date.parse(at) - Date.parse(boundary);
  if (delta !== 0) return delta > 0;
  const fraction = (s: string) => /\.(\d+)/.exec(s)?.[1] ?? '';
  const a = fraction(at), b = fraction(boundary);
  return a.padEnd(b.length, '0') >= b.padEnd(a.length, '0');
}

export function grant(scope: DeskScope, permission: 'game_sales.shift.read' | 'game_sales.attendance.write') {
  const user = scope?.user;
  const stations = user?.permissionStationScopes?.[permission];
  return user?.authSource === 'token' && user.storedRightsConfirmed === true &&
    typeof user.id === 'string' && !!user.id.trim() && user.id !== 'anonymous' &&
    Array.isArray(user.roles) && user.roles.some(role => STAFF_ROLES.includes(role)) &&
    Array.isArray(user.permissions) && user.permissions.includes(permission) &&
    Array.isArray(stations) && stations.includes(scope.stationId) &&
    Array.isArray(user.stationIds) && (!user.stationIds.length || user.stationIds.includes(scope.stationId));
}
export function target(scope: DeskScope): DeskTarget {
  check(uuid(scope?.tenantId) && uuid(scope.stationId) && calendar(scope.day) &&
    grant(scope, 'game_sales.shift.read'), 'DESK_FORBIDDEN');
  return { tenantId: scope.tenantId, stationId: scope.stationId, day: scope.day, actorId: scope.user.id };
}

type Order = DeskSnapshot['orders'][number];
export function readShift(scope: DeskScope, data: DeskSnapshot) {
  const subject = target(scope);
  check(data && data.tenantId === subject.tenantId && data.actorId === subject.actorId &&
    data.stationId === subject.stationId && data.day === subject.day && data.nextCursor === null &&
    Array.isArray(data.orders) && Array.isArray(data.differences));
  check(instant(data.asOf) <= Date.now());
  const byOrder = new Map<string, DeskDifference[]>();
  const bookings = new Set<string>();
  for (const o of data.orders) {
    check(o && o.stationId === subject.stationId && o.saleScope === 'NEW_SALE_PREBLOCKED' &&
      uuid(o.orderId) && uuid(o.bookingId) && uuid(o.courtId) && version(o.version) &&
      !byOrder.has(o.orderId) && !bookings.has(o.bookingId) &&
      ['confirmed', 'pending', 'cancelled', 'review', 'completed'].includes(o.bookingStatus) &&
      ['not_provided', 'provided', 'cancelled', 'unknown'].includes(o.serviceStatus) &&
      ['not_started', 'registered', 'authorized', 'registration_unknown', 'unknown', 'captured', 'declined'].includes(o.paymentStatus) &&
      ['none', 'review', 'pending', 'partial', 'refunded', 'failed', 'unknown'].includes(o.refundStatus));
    const start = instant(o.startsAt);
    check(start < instant(o.endsAt) && new Date(start + 3 * 3600000).toISOString().slice(0, 10) === subject.day);
    byOrder.set(o.orderId, []);
    bookings.add(o.bookingId);
  }
  const seen = new Set<string>();
  for (const d of data.differences) {
    check(d && uuid(d.differenceId) && !seen.has(d.differenceId) && byOrder.has(d.orderId) &&
      issues.includes(d.reason) && ['finance', 'operations'].includes(d.assigneeRole) &&
      typeof d.blockNewSale === 'boolean');
    instant(d.dueAt);
    seen.add(d.differenceId);
    byOrder.get(d.orderId)!.push({ differenceId: d.differenceId, orderId: d.orderId, reason: d.reason,
      assigneeRole: d.assigneeRole, dueAt: d.dueAt, blockNewSale: d.blockNewSale });
  }
  const orders = data.orders.map((o: Order) => ({
    orderId: o.orderId, version: o.version, courtId: o.courtId, startsAt: o.startsAt, endsAt: o.endsAt,
    bookingStatus: o.bookingStatus, serviceStatus: o.serviceStatus, differences: byOrder.get(o.orderId)!
  })).sort((a, b) => Date.parse(a.startsAt) - Date.parse(b.startsAt));
  return { stationId: subject.stationId, day: subject.day, asOf: data.asOf, orders };
}

function change(before: Facts, after: Facts) {
  check(after && ['present', 'absent', 'not_marked'].includes(after.attendanceStatus) &&
    ['provided', 'not_provided'].includes(after.serviceStatus));
  const visit = before.attendanceStatus !== after.attendanceStatus;
  const service = before.serviceStatus !== after.serviceStatus;
  check(visit !== service);
  return visit ? 'attendance_error' : 'service_error';
}

export function deskDetail(scope: DeskScope, data: DeskSnapshot, orderId: string, writable: boolean) {
  const shift = readShift(scope, data);
  const row = shift.orders.find(o => o.orderId === orderId);
  check(row, 'DESK_FORBIDDEN');
  const order = data.orders.find(o => o.orderId === orderId)!;
  const history = data.historyByOrder?.get(orderId);
  const base = { stationId: shift.stationId, day: shift.day, asOf: shift.asOf, ...row };
  if (!history) return { ...base, history: null, canMark: false, canComplete: false, corrections: [] };
  const same = (s: Subject) => s && s.tenantId === scope.tenantId && s.stationId === scope.stationId &&
    s.orderId === orderId && s.bookingId === order.bookingId && s.orderVersion === order.version &&
    s.participantId === history.participantId;
  check(same(history) && uuid(history.participantId) && history.asOf === shift.asOf &&
    instant(history.validUntil) > Date.parse(history.asOf) &&
    Array.isArray(history.records) && Array.isArray(history.corrections));
  let previous: Facts = { attendanceStatus: 'not_marked', serviceStatus: 'not_provided' };
  let marked = false;
  let closed = false;
  let revision = 0;
  let time: string | undefined;
  const seen = new Set<string>();
  const records = history.records.map((r: RecordRow) => {
    check(r && version(r.version) && r.version > revision && r.version <= row.version &&
      typeof r.actorId === 'string' && !!r.actorId.trim() && ['desk', 'lk2'].includes(r.source));
    instant(r.recordedAt);
    check((time === undefined || atOrAfter(r.recordedAt, time)) && atOrAfter(shift.asOf, r.recordedAt));
    const axis = change(previous, r);
    if (axis === 'service_error' && r.serviceStatus === 'provided') check(atOrAfter(r.recordedAt, order.endsAt));
    if (r.correctionEvidenceId !== undefined || r.explanation !== undefined) {
      check(uuid(r.correctionEvidenceId) && !seen.has(r.correctionEvidenceId) && r.explanation === axis &&
        (axis === 'attendance_error' ? marked : closed));
      seen.add(r.correctionEvidenceId);
    } else {
      check(axis === 'attendance_error' ? !marked : !closed);
    }
    if (axis === 'attendance_error') marked = true;
    else closed = true;
    previous = r;
    revision = r.version;
    time = r.recordedAt;
    return { version: r.version, recordedAt: r.recordedAt, source: r.source, explanation: r.explanation,
      attendanceStatus: r.attendanceStatus, serviceStatus: r.serviceStatus, own: r.actorId === scope.user.id };
  });
  const current: Facts = records.at(-1) ?? { attendanceStatus: 'not_marked', serviceStatus: 'not_provided' };
  check(current.serviceStatus === order.serviceStatus || ['unknown', 'cancelled'].includes(order.serviceStatus));
  const editable = writable && Date.parse(history.validUntil) > Date.now() &&
    current.serviceStatus === order.serviceStatus && grant(scope, 'game_sales.attendance.write') &&
    Date.parse(order.startsAt) <= Date.parse(shift.asOf) &&
    ['confirmed', 'completed'].includes(order.bookingStatus) && order.paymentStatus === 'captured' &&
    ['none', 'partial'].includes(order.refundStatus) && !row.differences.length;
  const corrections: (Facts & { evidenceId: string; explanation: Reason })[] = [];
  if (editable && Array.isArray(scope.correctionStationIds) && scope.correctionStationIds.includes(scope.stationId)) {
    for (const c of history.corrections) {
      check(same(c) && c.actorId === scope.user.id && uuid(c.evidenceId) && !seen.has(c.evidenceId) &&
        (c.explanation === 'attendance_error' ? marked : closed) &&
        c.explanation === change(current, c));
      seen.add(c.evidenceId);
      corrections.push({ evidenceId: c.evidenceId, explanation: c.explanation,
        attendanceStatus: c.attendanceStatus, serviceStatus: c.serviceStatus });
    }
  }
  return { ...base, history: records, attendanceStatus: current.attendanceStatus,
    canMark: editable && !marked,
    canComplete: editable && !closed && atOrAfter(shift.asOf, order.endsAt),
    corrections };
}
