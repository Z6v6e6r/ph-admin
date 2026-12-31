import { createHash } from 'node:crypto';
import { uuid, type DeskScope } from '../pilot-desk/shift';
import { STAFF_ROLES } from '../common/rbac/role.enum';
import { ensureReport, projectReport, ReportError, validDay } from './report';
import { type PilotReviewPort, projectProfiles, projectSaleTasks, projectVerifiedReport } from './review';

export type ReportScope = Pick<DeskScope, 'user' | 'day' | 'tenantId' | 'stationId'> & { sellerId: string };
export type ReportTarget = Readonly<Omit<ReportScope, 'user'> & { actorId: string }>;
type Permission = 'game_sales.reports.read' | 'game_sales.reports.export' | 'game_sales.shift.read' | 'game_sales.roster.read';
export interface ReportPort {
  // The host binds the current verified actor and checks the seller and station together.
  current(target: ReportTarget, permission: Permission): boolean;
  read(target: ReportTarget): Promise<unknown>;
  // Store the detached digest for independent verification before accounting import.
  auditExport?(event: ReportTarget & {
    batchId: string; digest: string; correlationId: string; asOf: string; entries: number;
  }): Promise<boolean>;
}

function digest(value: unknown) {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

export class PilotReportsService {
  constructor(private readonly port: ReportPort, private readonly clock = Date.now,
    private readonly pilot?: PilotReviewPort) {}

  private authority(scope: ReportScope, need: Permission) {
    ensureReport(scope && uuid(scope.tenantId) && uuid(scope.stationId) && uuid(scope.sellerId) &&
      validDay(scope.day), 'REPORT_FORBIDDEN');
    const { tenantId, stationId, sellerId, day } = scope;
    const target = Object.freeze({ tenantId, stationId, sellerId, day, actorId: scope.user?.id });
    const permitted = (permission: Permission) => {
      const { user } = scope;
      const stations = user?.permissionStationScopes?.[permission];
      return user?.authSource === 'token' && user.storedRightsConfirmed === true &&
        typeof user.id === 'string' && !!user.id.trim() && user.id !== 'anonymous' && user.id === target.actorId &&
        Array.isArray(user.roles) && user.roles.some(role => STAFF_ROLES.includes(role)) &&
        Array.isArray(user.stationIds) && (!user.stationIds.length || user.stationIds.includes(stationId)) &&
        scope.tenantId === tenantId && scope.stationId === stationId && scope.sellerId === sellerId &&
        scope.day === day && Array.isArray(user.permissions) && user.permissions.includes(permission) &&
        Array.isArray(stations) && stations.includes(stationId) && this.port.current(target, permission) === true;
    };
    const allows = (permission: Permission) => {
      try { return permitted(permission); }
      catch { return false; }
    };
    const check = () => {
      const pilot = this.pilot;
      if (pilot !== undefined) {
        ensureReport(pilot?.environment === 'test' && pilot.tenantId === tenantId && pilot.stationId === stationId &&
          uuid(target.actorId) && pilot.actorId === target.actorId, 'REPORT_FORBIDDEN');
      }
      if (need === 'game_sales.roster.read') {
        ensureReport(pilot && allows(need), 'REPORT_FORBIDDEN');
        return;
      }
      ensureReport(allows('game_sales.reports.read') && (need === 'game_sales.reports.read' || allows(need)) &&
        (pilot === undefined || need === 'game_sales.shift.read' || allows('game_sales.shift.read')), 'REPORT_FORBIDDEN');
    };
    check();
    return { target, check, allows };
  }

  private async snapshot(scope: ReportScope, need: Permission = 'game_sales.reports.read') {
    const { target, check, allows } = this.authority(scope, need);
    const pilot = this.pilot;
    let data: unknown;
    try {
      // The strict path must never retry through the legacy reader.
      if (pilot === undefined) data = await this.port.read(target);
      else {
        ensureReport(typeof pilot.readVerified === 'function', 'REPORT_UNAVAILABLE');
        data = await pilot.readVerified(target);
      }
    } catch { check(); throw new ReportError('REPORT_UNAVAILABLE'); }
    check();
    const view = pilot === undefined ? projectReport(data, target, this.clock()) :
      projectVerifiedReport(data, target, this.clock());
    const review = digest([target, view.rows, view.totals]);
    return { target, view, review, check, allows };
  }

  async profileTasks(scope: ReportScope) {
    const { target, check } = this.authority(scope, 'game_sales.roster.read');
    ensureReport(this.pilot?.listProfiles, 'REPORT_UNAVAILABLE');
    let data: unknown;
    try { data = await this.pilot.listProfiles(target); }
    catch { check(); throw new ReportError('REPORT_UNAVAILABLE'); }
    check();
    return projectProfiles(data, target);
  }

  async saleTasks(scope: ReportScope) {
    ensureReport(this.pilot, 'REPORT_FORBIDDEN');
    const { view, check } = await this.snapshot(scope, 'game_sales.shift.read');
    check();
    return projectSaleTasks(view);
  }

  // The host reuses exactly the same live read checks around a separate test journal.
  reviewGuard(scope: ReportScope, section: 'profiles' | 'sales') {
    ensureReport(section === 'profiles' || section === 'sales', 'REPORT_INVALID');
    ensureReport(this.pilot, 'REPORT_FORBIDDEN');
    const { target, check } = this.authority(scope,
      section === 'profiles' ? 'game_sales.roster.read' : 'game_sales.shift.read');
    return { target, check };
  }

  // Local preview only. Proof binds the operator to a specific task revision;
  // it is never sufficient authorization to transfer a task.
  async previewTasks(scope: ReportScope, section: 'profiles' | 'sales', withProof = false) {
    ensureReport(section === 'profiles' || section === 'sales', 'REPORT_INVALID');
    try {
      const { target, check } = this.reviewGuard(scope, section);
      const context = digest(target);
      const envelope = { section, context, day: target.day };
      const ref = (id: string) => digest([target.tenantId, target.stationId, target.day, section, id]).slice(0, 12);
      if (section === 'profiles') {
        const { items } = await this.profileTasks(scope);
        check();
        return { ...envelope, status: items.length ? 'open' : 'empty',
          items: items.map(item => ({ ref: ref(item.taskId), reasons: [item.reason],
            ...(withProof ? { proof: digest([context, section, item]) } : {}) })) };
      }
      // Derive expiry and tasks from the same authorized snapshot.
      const { view } = await this.snapshot(scope, 'game_sales.shift.read');
      check();
      if (view.ageSeconds > 900) return { ...envelope, status: 'stale', items: [] };
      if (view.status === 'incomplete') return { ...envelope, status: 'incomplete', items: [] };
      const ttlMs = Date.parse(view.expiresAt) - this.clock();
      if (!Number.isSafeInteger(ttlMs) || ttlMs < 1 || ttlMs > 900001) {
        return { ...envelope, status: 'stale', items: [] };
      }
      const { items, status } = projectSaleTasks(view);
      const rows = withProof ? new Map(view.rows.map(row => [row.orderId, row])) : null;
      return { ...envelope, status, ttlMs, items: items.map(({ orderId, reasons }) => ({
        ref: orderId === null ? null : ref(orderId), reasons,
        ...(rows && orderId !== null ? { proof: digest([context, section, rows.get(orderId)]) } : {})
      })) };
    } catch (error) {
      const code = error instanceof ReportError ? error.code : null;
      const status = code === 'REPORT_FORBIDDEN' ? 'forbidden' :
        code === 'REPORT_UNAVAILABLE' ? 'unavailable' : 'invalid';
      return { section, status, items: [] };
    }
  }

  async read(scope: ReportScope) {
    const { view, review, check, allows } = await this.snapshot(scope);
    check();
    const canExport = this.pilot === undefined && view.status === 'matched' && typeof this.port.auditExport === 'function' &&
      allows('game_sales.reports.export');
    const rows = view.rows.map(({ entries, ...row }) => row);
    return { ...view, rows, canExport, review: canExport ? review : null, canOpen: allows('game_sales.shift.read') };
  }

  async order(scope: ReportScope, orderId: string) {
    ensureReport(uuid(orderId), 'REPORT_FORBIDDEN');
    const { view, check } = await this.snapshot(scope, 'game_sales.shift.read');
    check();
    const row = view.rows.find(item => item.orderId === orderId);
    ensureReport(row, 'REPORT_FORBIDDEN');
    return { stationId: view.stationId, sellerId: view.sellerId, day: view.day, orderId, serviceDay: row.serviceDay };
  }

  async exportRegister(scope: ReportScope, review: string, correlationId: string) {
    ensureReport(this.pilot === undefined, 'REPORT_FORBIDDEN');
    ensureReport(typeof review === 'string' && /^[a-f0-9]{64}$/.test(review) && uuid(correlationId), 'REPORT_INVALID');
    const snapshot = await this.snapshot(scope, 'game_sales.reports.export');
    const { view, target, check } = snapshot;
    ensureReport(review === snapshot.review && view.status === 'matched', 'REPORT_RECHECK');
    ensureReport(typeof this.port.auditExport === 'function', 'REPORT_UNAVAILABLE');
    const { stationId, sellerId, day, totals } = view;
    const schema = 'game-sales-day-v1';
    const batchId = digest([schema, target.tenantId, stationId, sellerId, day]);
    const entries = view.rows.flatMap(row => row.entries.map(entry => ({
      orderId: row.orderId, orderVersion: row.orderVersion, serviceDay: row.serviceDay, ...entry
    })));
    const register = { schema, batchId, stationId, sellerId, day, timeZone: 'Europe/Moscow', currency: 'RUB',
      totals, entries };
    const checksum = digest(register);
    check();
    let saved = false;
    try {
      saved = await this.port.auditExport({ ...target, correlationId, batchId, digest: checksum,
        asOf: view.asOf, entries: entries.length });
    } catch { /* No export without the trusted audit record. */ }
    check();
    ensureReport(saved === true && this.clock() < Date.parse(view.expiresAt), 'REPORT_UNAVAILABLE');
    return { register, digest: checksum };
  }
}
