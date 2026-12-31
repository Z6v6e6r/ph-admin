import { createHash } from 'node:crypto';
import { uuid } from '../pilot-desk/shift';
import { ensureReport, ReportError } from '../pilot-reports/report';
import { PilotReportsService, type ReportScope, type ReportTarget } from '../pilot-reports/report-service';
import type { PilotReviewPort } from '../pilot-reports/review';
import type { PilotWorkplace } from './workplace';

type Queue = 'profiles' | 'sales';
export type ReviewHandoff = Readonly<ReportTarget & {
  section: Queue; ref: string; proof: string; key: string; environment: 'test';
}>;
export interface ReviewJournal {
  environment: 'test';
  authorized(target: ReportTarget, section: Queue): boolean;
  // Null means confirmed absence. An unavailable or unverified lookup must fail.
  lookup(command: ReviewHandoff): Promise<unknown>;
  // The test owner rechecks authority and revision before atomically accepting
  // a unique key and recording its audit receipt. A transport ACK is not proof.
  acceptOnce(command: ReviewHandoff, verify: () => Promise<void>): Promise<void>;
}
const digest = (data: unknown) => createHash('sha256').update(JSON.stringify(data)).digest('hex');
const denied = { status: 'forbidden' } as const;
const unknown = { status: 'unknown' } as const;

// Internal test composition only. No controller, manifest, routing or role changes.
export function bindReviewWorkplace(owner: PilotWorkplace & { environment: 'test' }, scope: ReportScope,
  pilot: PilotReviewPort, journal?: ReviewJournal, clock = Date.now) {
  const { reports, sellerId, current } = owner;
  const { tenantId, stationId, day } = scope;
  const actorId = scope.user.id;
  const { listProfiles, readVerified } = pilot;
  const { authorized, lookup, acceptOnce } = journal || {};
  ensureReport(reports && owner.environment === 'test' && pilot.environment === 'test', 'REPORT_FORBIDDEN');
  const reportCurrent = reports.current;
  const service = new PilotReportsService({
    current(target, permission) {
      return owner.contractVersion === 1 && owner.environment === 'test' && owner.current === current &&
        owner.reports === reports && reports.current === reportCurrent && owner.sellerId === sellerId && target.sellerId === sellerId &&
        target.tenantId === tenantId && target.stationId === stationId && target.day === day && target.actorId === actorId &&
        pilot.listProfiles === listProfiles && pilot.readVerified === readVerified &&
        owner.current({ tenantId, stationId, day, actorId, feature: 'reports' }) === true &&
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

  async function read(section: Queue) {
    ensureReport(section === 'profiles' || section === 'sales', 'REPORT_INVALID');
    try {
      const { target, check } = service.reviewGuard(scope, section);
      const transfer = allowed(target, section);
      const view = await service.previewTasks(scope, section, transfer);
      check();
      if (transfer && !allowed(target, section)) return { section, ...denied, items: [] };
      return view;
    } catch { return { section, ...denied, items: [] }; }
  }

  async function operation(send: boolean, section: Queue, ref: string, proof: string) {
    if (!journal || typeof ref !== 'string' || !/^[0-9a-f]{12}$/.test(ref) ||
        typeof proof !== 'string' || !/^[0-9a-f]{64}$/.test(proof)) return denied;
    try {
      const { target, check } = service.reviewGuard(scope, section);
      const guard = () => {
        check();
        ensureReport(allowed(target, section), 'REPORT_FORBIDDEN');
      };
      guard();
      const key = digest(['review.handoff', target, section, ref, proof]);
      const command: ReviewHandoff = Object.freeze({ ...target, environment: 'test', section, ref, proof, key });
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
        return { status: 'accepted', receipt: digest([key, row.receiptId]).slice(0, 12) } as const;
      };
      if (send) await verify();
      const prior = await recorded();
      guard();
      if (prior) return prior;
      if (!send) return { status: 'missing' } as const;
      await verify();
      guard();
      try { await journal.acceptOnce(command, verify); }
      catch { /* Lost response: only authoritative readback can confirm acceptance. */ }
      guard();
      const result = await recorded();
      guard();
      return result || unknown;
    } catch (error) {
      if (error instanceof ReportError && error.code === 'REPORT_FORBIDDEN') return denied;
      if (error instanceof ReportError && error.code === 'REPORT_RECHECK') return { status: 'recheck' } as const;
      return unknown;
    }
  }

  return Object.freeze({
    read,
    handoff: (section: Queue, ref: string, proof: string) => operation(true, section, ref, proof),
    receipt: (section: Queue, ref: string, proof: string) => operation(false, section, ref, proof)
  });
}
