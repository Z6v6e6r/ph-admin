import { createHash } from 'node:crypto';
import { STAFF_ROLES } from '../common/rbac/role.enum';
import { uuid } from '../pilot-desk/shift';
import { ensureReport, ReportError } from '../pilot-reports/report';
import { PilotReportsService, type ReportScope, type ReportTarget } from '../pilot-reports/report-service';
import type { PilotReviewPort } from '../pilot-reports/review';
import type { PilotWorkplace } from './workplace';

type Queue = 'profiles' | 'sales';
export type ReviewHandoff = Readonly<ReportTarget & {
  section: Queue; ref: string; proof: string; key: string; environment: 'test';
}>;
export type ReviewReceipt = Readonly<ReviewHandoff & {
  state: 'accepted'; receiptId: string; acceptedAt: string;
}>;
export type ReviewDecision = Readonly<{
  key: string; receiptId: string; reviewerId: string; decisionId: string;
  outcome: 'resolved' | 'rejected'; decidedAt: string;
}>;
export interface ReviewJournal {
  environment: 'test';
  authorized(target: ReportTarget, section: Queue): boolean;
  // Null means confirmed absence. An unavailable or unverified lookup must fail.
  lookup(command: ReviewHandoff): Promise<unknown>;
  // The test owner rechecks authority and revision before atomically accepting
  // a unique key and recording its audit receipt. A transport ACK is not proof.
  acceptOnce(command: ReviewHandoff, verify: () => Promise<void>, guard?: () => void): Promise<void>;
  // Optional server-only extension. Confirmation consults the independent owner.
  // Readback never calls the owner or changes the journal.
  decisionAllowed?(command: ReviewHandoff, confirm: boolean): boolean;
  decision?(command: ReviewHandoff, confirm: boolean, guard: () => void,
    verify?: () => Promise<void>): Promise<ReviewDecision | null>;
}
const digest = (data: unknown) => createHash('sha256').update(JSON.stringify(data)).digest('hex');
export function handoffKey(target: ReportTarget, section: Queue, ref: string, proof: string) {
  const { tenantId, stationId, sellerId, day, actorId } = target;
  return digest(['review.handoff', { tenantId, stationId, sellerId, day, actorId }, section, ref, proof]);
}

export function validReviewDecision(row: ReviewDecision, receipt: ReviewReceipt, now: number) {
  return row && row.key === receipt.key && row.receiptId === receipt.receiptId &&
    uuid(row.decisionId) && uuid(row.reviewerId) && row.reviewerId !== receipt.actorId &&
    (row.outcome === 'resolved' || row.outcome === 'rejected') && Number.isSafeInteger(now) &&
    typeof row.decidedAt === 'string' && Number.isFinite(Date.parse(row.decidedAt)) &&
    new Date(row.decidedAt).toISOString() === row.decidedAt &&
    Date.parse(receipt.acceptedAt) <= Date.parse(row.decidedAt) && Date.parse(row.decidedAt) <= now;
}

const denied = { status: 'forbidden' } as const;
const unknown = { status: 'unknown' } as const;

// Internal test composition only. No controller, manifest, routing or role changes.
export function bindReviewWorkplace(owner: PilotWorkplace & { environment: 'test' }, scope: ReportScope,
  pilot: PilotReviewPort, journal?: ReviewJournal, clock = Date.now, mode?: 'decision-host') {
  const { reports, sellerId, current } = owner;
  const { tenantId, stationId, day } = scope;
  const actorId = scope.user.id;
  const { listProfiles, readVerified } = pilot;
  const { authorized, lookup, acceptOnce, decisionAllowed, decision } = journal || {};
  ensureReport(reports && owner.environment === 'test' && pilot.environment === 'test', 'REPORT_FORBIDDEN');
  const reportCurrent = reports.current;
  const strict = mode === 'decision-host';
  function sessionCurrent() {
    try {
      const user = scope.user;
      return owner.contractVersion === 1 && owner.environment === 'test' && owner.current === current &&
        owner.reports === reports && reports?.current === reportCurrent && owner.sellerId === sellerId &&
        scope.tenantId === tenantId && scope.stationId === stationId && scope.sellerId === sellerId && scope.day === day &&
        uuid(actorId) && user.id === actorId && user.authSource === 'token' && user.storedRightsConfirmed === true &&
        Array.isArray(user.roles) && user.roles.some(role => STAFF_ROLES.includes(role)) &&
        Array.isArray(user.stationIds) && (!user.stationIds.length || user.stationIds.includes(stationId)) &&
        pilot.environment === 'test' && pilot.actorId === actorId && pilot.tenantId === tenantId && pilot.stationId === stationId &&
        pilot.listProfiles === listProfiles && pilot.readVerified === readVerified &&
        owner.current({ tenantId, stationId, day, actorId, feature: 'reports' }) === true;
    } catch { return false; }
  }
  const accessDenied = () => strict && !sessionCurrent() ? { status: 'session_revoked' } as const : denied;
  const service = new PilotReportsService({
    current(target, permission) {
      return sessionCurrent() && target.sellerId === sellerId && target.tenantId === tenantId &&
        target.stationId === stationId && target.day === day && target.actorId === actorId &&
        reports.current(target, permission) === true;
    },
    read: async () => { throw new ReportError('REPORT_FORBIDDEN'); }
  }, clock, pilot);

  function allowed(target: ReportTarget, section: Queue) {
    try {
      return journal?.environment === 'test' && typeof lookup === 'function' && typeof acceptOnce === 'function' &&
        journal.authorized === authorized && journal.lookup === lookup && journal.acceptOnce === acceptOnce &&
        journal.authorized(target, section) === true;
    } catch { return false; }
  }

  function commandFor(target: ReportTarget, section: Queue, ref: string, proof: string): ReviewHandoff {
    const key = handoffKey(target, section, ref, proof);
    return Object.freeze({ ...target, environment: 'test', section, ref, proof, key });
  }
  function visible(command: ReviewHandoff) {
    try {
      return typeof decisionAllowed === 'function' && journal?.decisionAllowed === decisionAllowed &&
        journal.decisionAllowed(command, false) === true;
    } catch { return false; }
  }

  async function read(section: Queue) {
    ensureReport(section === 'profiles' || section === 'sales', 'REPORT_INVALID');
    try {
      const { target, check } = service.reviewGuard(scope, section);
      const transfer = allowed(target, section);
      if (strict && !transfer) return { section, ...accessDenied(), items: [] };
      const view = await service.previewTasks(scope, section, transfer);
      check();
      if (transfer && !allowed(target, section)) return { section, ...accessDenied(), items: [] };
      if (strict && view.status === 'open') {
        // Filter before serialization. A denied row must not leak its ref, reasons or proof.
        const items = view.items.filter(item => item.ref === null ||
          (item.proof && visible(commandFor(target, section, item.ref, item.proof))));
        check();
        if (!allowed(target, section) || !items.length) return { section, ...accessDenied(), items: [] };
        return { ...view, items };
      }
      return view;
    } catch { return { section, ...accessDenied(), items: [] }; }
  }

  async function operation(action: 'handoff' | 'receipt' | 'decision' | 'confirm' | 'inspect',
    section: Queue, ref: string, proof: string) {
    if (!journal || typeof ref !== 'string' || !/^[0-9a-f]{12}$/.test(ref) ||
        typeof proof !== 'string' || !/^[0-9a-f]{64}$/.test(proof)) return denied;
    try {
      const { target, check } = service.reviewGuard(scope, section);
      const resolve = action === 'decision' || action === 'inspect' || action === 'confirm';
      const command = commandFor(target, section, ref, proof);
      const { key } = command;
      const guard = () => {
        check();
        ensureReport(allowed(target, section) && (!strict || visible(command)) && (!resolve || (typeof decision === 'function' &&
          journal.decision === decision && typeof decisionAllowed === 'function' &&
          journal.decisionAllowed === decisionAllowed && journal.decisionAllowed(command, action === 'confirm') === true)),
          'REPORT_FORBIDDEN');
      };
      guard();
      const verify = async () => {
        guard();
        const view = await service.previewTasks(scope, section, true);
        guard();
        const selected = view.items.filter(item => item.ref === ref);
        ensureReport(view.status === 'open' && selected.length === 1 && selected[0].proof === proof, 'REPORT_RECHECK');
      };
      const recorded = async () => {
        guard();
        let value: unknown;
        try { value = await journal.lookup(command); }
        catch { guard(); return unknown; }
        guard();
        if (value === null) return null;
        if (!value || typeof value !== 'object' || Array.isArray(value)) return unknown;
        const now = clock();
        if (!Number.isSafeInteger(now)) return unknown;
        const row = value as Record<string, unknown>;
        if (row.state !== 'accepted' || !uuid(row.receiptId) ||
            !Object.entries(command).every(([name, v]) => row[name] === v) ||
            typeof row.acceptedAt !== 'string' || !Number.isFinite(Date.parse(row.acceptedAt)) ||
            new Date(row.acceptedAt).toISOString() !== row.acceptedAt || Date.parse(row.acceptedAt) > now) return unknown;
        if (resolve) {
          // A request can import an independent decision only for the visible revision.
          // Pure journal reads remain possible without the task source or reviewer.
          if (action === 'confirm') await verify();
          const outcome = await journal.decision!(command, action === 'confirm', guard, verify);
          guard();
          if (outcome === null && action === 'inspect') {
            const canRequest = journal.decisionAllowed!(command, true) === true;
            guard();
            return { status: 'pending', canRequest, receipt: digest([key, row.receiptId]).slice(0, 12) } as const;
          }
          if (outcome === null) return { status: 'pending' } as const;
          if (!validReviewDecision(outcome, row as ReviewReceipt, clock())) return unknown;
          return { status: outcome.outcome, receipt: digest([key, row.receiptId, outcome.decisionId]).slice(0, 12) } as const;
        }
        return { status: 'accepted', receipt: digest([key, row.receiptId]).slice(0, 12) } as const;
      };
      if (action === 'handoff') await verify();
      const prior = await recorded();
      guard();
      if (prior) return prior;
      if (action !== 'handoff') return { status: 'missing' } as const;
      await verify();
      guard();
      try { await journal.acceptOnce(command, verify, guard); }
      catch { /* Lost response: only authoritative readback can confirm acceptance. */ }
      guard();
      const result = await recorded();
      guard();
      return result || unknown;
    } catch (error) {
      if (error instanceof ReportError && error.code === 'REPORT_FORBIDDEN') {
        if (strict && sessionCurrent()) {
          try {
            const { target, check } = service.reviewGuard(scope, section);
            const command = commandFor(target, section, ref, proof);
            if (allowed(target, section)) {
              if (!visible(command)) {
                check();
                return { status: 'row_forbidden' } as const;
              }
              if (action === 'confirm' && journal.decisionAllowed!(command, true) !== true) {
                check();
                return { status: 'request_forbidden' } as const;
              }
            }
          } catch { /* Section or session no longer active. */ }
        }
        return accessDenied();
      }
      if (error instanceof ReportError && error.code === 'REPORT_RECHECK') return { status: 'recheck' } as const;
      return unknown;
    }
  }

  return Object.freeze({
    sessionCurrent,
    read,
    handoff: (section: Queue, ref: string, proof: string) => operation('handoff', section, ref, proof),
    receipt: (section: Queue, ref: string, proof: string) => operation('receipt', section, ref, proof),
    decision: (section: Queue, ref: string, proof: string) => operation('decision', section, ref, proof),
    inspectDecision: (section: Queue, ref: string, proof: string) => operation('inspect', section, ref, proof),
    confirmDecision: (section: Queue, ref: string, proof: string) => operation('confirm', section, ref, proof)
  });
}
