import { uuid } from '../pilot-desk/shift';
import { ensureReport, projectReport, record } from './report';
import type { ReportTarget } from './report-service';

// Internal, per-session test ports only. Never accept these bindings or a
// verification flag from the browser, the plain C07 report or another read.
export interface PilotReviewPort {
  readonly environment: 'test';
  readonly tenantId: string;
  readonly stationId: string;
  readonly actorId: string;
  listProfiles?(target: ReportTarget): Promise<unknown>;
  readVerified?(target: ReportTarget): Promise<unknown>;
}

export function projectProfiles(data: unknown, target: ReportTarget) {
  record(data);
  ensureReport(data.tenantId === target.tenantId && data.stationId === target.stationId &&
    data.actorId === target.actorId, 'REPORT_FORBIDDEN');
  ensureReport(data.complete === true && data.nextCursor == null && Array.isArray(data.items) && data.items.length <= 100);
  const seen = new Set<string>();
  const items = [];
  for (const item of data.items) {
    record(item);
    const { taskId, state, reason } = item;
    ensureReport(uuid(taskId) && !seen.has(taskId) && state === 'open' && reason === 'ambiguous_profile');
    seen.add(taskId);
    items.push({ taskId, state, reason });
  }
  return { items };
}

export function projectVerifiedReport(data: unknown, target: ReportTarget, now: number) {
  record(data);
  ensureReport(data.actorId === target.actorId, 'REPORT_FORBIDDEN');
  const view = projectReport(data.report, target, now);
  const proof = data.verification;
  record(proof);
  ensureReport(proof.status === 'verified' || proof.status === 'incomplete');
  // L16 alone has no court identity. Only its owner sees the original booking
  // and block evidence, including separate courts sold for the same interval.
  if (view.status !== 'incomplete' && proof.status === 'verified' && view.rows.length > 0 &&
      proof.customerOrders === view.rows.length &&
      proof.technicalBlocks === view.rows.length && proof.salesFromTechnicalBlocks === 0) return view;
  // Do not guess which order is a duplicate or publish a subtotal as a final figure.
  for (const key of Object.keys(view.totals) as (keyof typeof view.totals)[]) view.totals[key] = null;
  return { ...view, status: 'incomplete', rows: [], totals: view.totals };
}

export function projectSaleTasks(view: ReturnType<typeof projectReport>) {
  const items: { orderId: string | null; state: 'open'; reasons: string[] }[] = [];
  for (const row of view.rows) {
    if (row.status !== 'matched') {
      items.push({ orderId: row.orderId, state: 'open', reasons: row.reasons.length ? row.reasons : [row.status] });
    }
  }
  if (view.status === 'incomplete' || (!items.length && view.status === 'open')) {
    items.push({ orderId: null, state: 'open', reasons: [view.status] });
  }
  return { status: view.status, items };
}
