import { BadRequestException, ConflictException, ForbiddenException, ServiceUnavailableException } from '@nestjs/common';
import type { RequestUser } from '../common/rbac/request-user.interface';
import { isUuid, isVersion } from '../legal-entities/seller-profile';
import { PilotFinanceService } from '../pilot-finance/finance-service';
import { financeAdapter, type FinanceOwner } from './finance-adapter';

type Scope = { tenantId: string; stationId: string; day: string; user: RequestUser };
type SellerScope = Scope & { sellerId: string };
type Day = { stationId: string; day: string };
type Order = { orderId: string; version: number };
type Report = Day & { sellerId: string };
type Link = Day & { orderId: string; differenceId: string; destination: string };

type Subject = Day & { actorId: string; tenantId: string };
type ReportSubject = Subject & { sellerId: string };
type Permission = 'game_sales.reports.read' | 'game_sales.reports.export' | 'game_sales.shift.read';
type Original = Order & {
  stationId: string; paymentStatus: string; refundStatus: string; bookingStatus: string;
  amountMinor: number; currency: string; saleScope: string;
};
type Shift = Subject & {
  asOf: string; orders: readonly Original[]; differences: readonly { orderId: string; reason: string }[];
};
type DeskPort = {
  load(subject: Subject): Promise<Shift>;
  lookup?(subject: Subject, key: string): Promise<{ fingerprint: string } | null>;
  record?(input: Subject & { orderId: string; idempotencyKey: string; body: { reason: string } }): Promise<unknown>;
};
type ReportPort = {
  current(subject: ReportSubject, permission: Permission): boolean;
  read(subject: ReportSubject): Promise<unknown>;
  auditExport?(event: ReportSubject & { batchId: string; digest: string; correlationId: string;
    asOf: string; entries: number }): Promise<boolean>;
};

export interface PilotWorkplace {
  contractVersion: 1;
  current(input: Readonly<Subject & { feature: 'reports' | 'desk' | 'finance' }>): boolean;
  desk?: DeskPort;
  sellerId?: string;
  reports?: ReportPort;
  attendanceEnabled?: true;
  correctionsEnabled?: true;
  exportEnabled?: true;
}

// The session supplies untrusted source data, never a service or browser DTO.
// Only local C05/C07 code validates and projects it. Tests inject local doubles
// at the server composition root, not through the station or request.
export const WORKPLACE_SERVICES = Symbol('WORKPLACE_SERVICES');
export interface WorkplaceServices {
  PilotDeskService?: new (port: DeskPort) => {
    list(scope: Scope): Promise<Day & { orders: Order[] }>;
    order(scope: Scope, id: string): Promise<Day & Order & { asOf: string }>;
    handoff(scope: Scope, id: string, differenceId: string): Promise<Link>;
    submit(scope: Scope, body: unknown, key: string, correlationId: string):
      Promise<{ replayed: boolean; reviewCredit: boolean }>;
  };
  PilotReportsService?: new (port: ReportPort) => {
    read(scope: SellerScope): Promise<Report & { canExport: boolean; canOpen: boolean; review: string | null }>;
    order(scope: SellerScope, id: string): Promise<Report & { orderId: string; serviceDay: string }>;
    exportRegister(scope: SellerScope, review: string, correlationId: string):
      Promise<{ register: Report & { schema: string }; digest: string }>;
  };
}

export function localWorkplaceServices(): WorkplaceServices {
  const services: WorkplaceServices = {};
  // Independent task builds may omit either module. Never resolve a path from
  // a station binding, an environment variable or an incoming request.
  try { services.PilotDeskService = require('../pilot-desk/desk-service').PilotDeskService; }
  catch { /* No C05, no shift in the pilot menu. */ }
  try { services.PilotReportsService = require('../pilot-reports/report-service').PilotReportsService; }
  catch { /* No C07, no report in the pilot menu. */ }
  return Object.freeze(services);
}

export function workplaceAccess(owner: PilotWorkplace | undefined, user: RequestUser, services: WorkplaceServices) {
  const has = (key: string) => user.permissions?.includes('game_sales.' + key) === true;
  const active = owner?.contractVersion === 1 && typeof owner.current === 'function';
  const desk = active && has('shift.read') && typeof owner.desk?.load === 'function' &&
    typeof services.PilotDeskService === 'function';
  const reports = active && isUuid(owner.sellerId) && has('reports.read') &&
    typeof owner.reports?.read === 'function' && typeof owner.reports.current === 'function' &&
    typeof services.PilotReportsService === 'function';
  const attendance = desk && owner.attendanceEnabled === true && has('attendance.write') &&
    typeof owner.desk?.lookup === 'function' && typeof owner.desk.record === 'function';
  return { desk, reports, attendance, corrections: attendance && owner?.correctionsEnabled === true &&
    has('attendance.correct'), canExport: reports && owner?.exportEnabled === true && has('reports.export') &&
    typeof owner.reports?.auditExport === 'function', ...(reports ? { sellerId: owner?.sellerId } : {}) };
}

function validDay(day: unknown): day is string {
  return typeof day === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(day) && Number.isFinite(Date.parse(day)) &&
    new Date(day).toISOString().slice(0, 10) === day;
}
function permit(value: unknown): asserts value {
  if (!value) throw new ForbiddenException();
}
function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new BadRequestException();
  return value as Record<string, unknown>;
}

// C05 and the payment label refer to exactly one L01 shift snapshot.
function payment(snapshot: Shift | undefined, detail: Day & Order & { asOf: string }) {
  permit(snapshot && snapshot.asOf === detail.asOf && snapshot.stationId === detail.stationId &&
    snapshot.day === detail.day);
  const items = snapshot.orders.filter(row => row.orderId === detail.orderId);
  const row = items[0];
  permit(items.length === 1 && row.stationId === detail.stationId && row.version === detail.version &&
    row.saleScope === 'NEW_SALE_PREBLOCKED' && isVersion(row.amountMinor) && row.amountMinor <= 10000000 &&
    row.currency === 'RUB');
  const uncertain = snapshot.differences.some(d => d.orderId === row.orderId &&
    ['UNKNOWN_ATTEMPT', 'CAPTURE_WITHOUT_CONFIRMED_SLOT', 'REFUND_UNVERIFIED'].includes(d.reason));
  const status = uncertain ? 'unknown' :
    row.refundStatus === 'refunded' || row.refundStatus === 'partial' ? row.refundStatus :
    row.refundStatus !== 'none' || !['confirmed', 'completed'].includes(row.bookingStatus) ? 'unknown' :
    ['not_started', 'registered', 'registration_unknown', 'authorized', 'captured', 'declined'].includes(row.paymentStatus)
      ? row.paymentStatus : 'unknown';
  return { paymentStatus: status, amountMinor: row.amountMinor };
}

export async function workplaceOperation(
  services: WorkplaceServices, owner: PilotWorkplace, feature: 'desk' | 'reports', raw: unknown, key: string, correlationId: string,
  station: Omit<Scope, 'day'>, finance: FinanceOwner | undefined, active: () => void
) {
  const input = object(raw);
  const { op, day, orderId, differenceId } = input;
  if (!validDay(day) || typeof op !== 'string') throw new BadRequestException();
  const exact = (...names: string[]) => {
    if (Object.keys(input).length !== names.length + 2 ||
        !['op', 'day', ...names].every(name => Object.prototype.hasOwnProperty.call(input, name))) {
      throw new BadRequestException();
    }
  };
  const access = workplaceAccess(owner, station.user, services);
  const scope = { ...station, day, correctionStationIds: access.corrections ? [station.stationId] : [] };
  const same = (value: Day) => value.stationId === scope.stationId && value.day === day;
  const target = { day, tenantId: station.tenantId, stationId: station.stationId, actorId: station.user.id };
  const canSeeFinance = () => !!finance && owner.current({ ...target, feature: 'finance' }) === true;
  const check = () => {
    active();
    permit(owner.current({ ...target, feature }) === true &&
      JSON.stringify(access) === JSON.stringify(workplaceAccess(owner, station.user, services)));
    if (feature === 'desk' && ['handoff', 'case', 'caseSubmit'].includes(op)) {
      permit(canSeeFinance());
    }
  };
  check();
  try {
    if (feature === 'reports') {
      permit(access.reports && owner.reports && access.sellerId && services.PilotReportsService);
      const source = owner.reports;
      const reports = new services.PilotReportsService({
        current: (s, permission) => {
          check();
          return source.current(s, permission) === true;
        },
        read: s => { check(); return source.read(s); },
        ...(access.canExport ? { auditExport: event => {
          check();
          permit(op === 'export' && owner.exportEnabled === true && source.auditExport);
          return source.auditExport(event);
        } } : {})
      });
      const target = { ...scope, sellerId: access.sellerId };
      const matches = (view: Report) => same(view) && view.sellerId === target.sellerId;
      if (op === 'read') {
        exact();
        const view = await reports.read(target);
        permit(matches(view));
        const canExport = access.canExport && view.canExport === true;
        return { ...view, canOpen: access.desk && view.canOpen === true, canExport,
          review: canExport ? view.review : null };
      }
      if (op === 'order') {
        exact('orderId');
        permit(access.desk && isUuid(orderId));
        const link = await reports.order(target, orderId);
        permit(matches(link) && link.orderId === orderId && validDay(link.serviceDay));
        return link;
      }
      if (op === 'export') {
        exact('review');
        permit(access.canExport && typeof input.review === 'string' &&
          /^[0-9a-f]{64}$/.test(input.review));
        const result = await reports.exportRegister(target, input.review, correlationId);
        permit(matches(result.register) && result.register.schema === 'game-sales-day-v1');
        return result;
      }
      throw new BadRequestException();
    }
    permit(access.desk && owner.desk && services.PilotDeskService);
    const source = owner.desk;
    let shift: Shift | undefined;
    const desk = new services.PilotDeskService({
      load: async subject => {
        check();
        shift = await source.load(subject);
        check();
        return shift;
      },
      ...(access.attendance ? {
        lookup: (subject, token) => {
          check();
          permit(source.lookup);
          return source.lookup(subject, token);
        },
        record: dispatch => {
          check();
          permit(op === 'submit' && owner.attendanceEnabled === true && source.record &&
            (dispatch.body.reason !== 'correction' || access.corrections));
          return source.record(dispatch);
        }
      } : {})
    });
    if (op === 'list') {
      exact();
      const view = await desk.list(scope);
      permit(same(view) && Array.isArray(view.orders));
      return view;
    }
    if (op === 'submit') {
      exact('command');
      const body = object(input.command);
      permit(access.attendance && (body.action !== 'correct' || access.corrections));
      return await desk.submit(scope, body, key, correlationId);
    }
    permit(isUuid(orderId));
    if (op === 'order') {
      exact('orderId');
      const detail = await desk.order(scope, orderId);
      permit(same(detail) && detail.orderId === orderId && isVersion(detail.version));
      check();
      return { ...detail, payment: canSeeFinance() ? payment(shift, detail) : null };
    }
    permit(finance && isUuid(differenceId));
    if (op === 'handoff') {
      exact('orderId', 'differenceId');
      const link = await desk.handoff(scope, orderId, differenceId);
      permit(same(link) && link.orderId === orderId && link.differenceId === differenceId &&
        ['finance', 'operations'].includes(link.destination));
      return link;
    }
    const queue = new PilotFinanceService(financeAdapter(finance, check));
    if (op === 'case') {
      exact('orderId', 'differenceId', 'destination');
      const view = await queue.list(scope);
      const cases = view.cases.filter(row => row.orderId === orderId && row.differenceId === differenceId &&
        row.assigneeRole === input.destination);
      if (cases.length !== 1) throw new ConflictException();
      return { ...view, cases };
    }
    if (op === 'caseSubmit') {
      exact('orderId', 'differenceId', 'command');
      const body = object(input.command);
      permit(body.orderId === orderId && body.differenceId === differenceId);
      // C04 rechecks the order, task, versions and independent reviewer, including
      // receipt lookup on retry when the original task has already disappeared.
      return await queue.submit(scope, body, key, correlationId);
    }
    throw new BadRequestException();
  } catch (error) {
    const code = (error as { code?: string })?.code;
    if (code === 'REPORT_FORBIDDEN' || code === 'DESK_FORBIDDEN') throw new ForbiddenException();
    if (code === 'REPORT_INVALID' || code === 'DESK_INVALID') throw new BadRequestException();
    if (code === 'REPORT_RECHECK' || code === 'DESK_CONFLICT' || code === 'IDEMPOTENCY_KEY_REUSED')
      throw new ConflictException();
    if (code === 'DESK_UNKNOWN') throw new ServiceUnavailableException();
    throw error;
  } finally {
    check();
  }
}
