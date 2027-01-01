import { STAFF_ROLES } from '../common/rbac/role.enum';
import { uuid } from '../pilot-desk/shift';
import { ensureReport } from '../pilot-reports/report';
import type { ReportScope } from '../pilot-reports/report-service';
import { validReviewDecision, type ReviewDecision, type ReviewReceipt } from './review-workplace';

type Reference = Readonly<Pick<ReviewReceipt, 'key' | 'receiptId' | 'section'>>;
export type ReviewerAssignment = Reference & Readonly<{
  environment: 'test'; purpose: 'review.decision';
  scope: ReportScope; grantId: string; validFrom: string; expiresAt: string;
}>;
export type ReviewQuery = Reference & Readonly<{ grantId: string }>;

// Independent Node-side staff directory and read-only decision register. The
// operator, browser and decision payload cannot grant the reviewer's access.
export interface TestReviewerSource {
  environment: 'test';
  current(reference: Reference): ReviewerAssignment | null;
  lookup(query: ReviewQuery): Promise<ReviewQuery & { complete: true; decisions: readonly ReviewDecision[] }>;
}

function instant(value: string) {
  const ms = Date.parse(value);
  ensureReport(typeof value === 'string' && Number.isFinite(ms) &&
    new Date(ms).toISOString() === value, 'REPORT_UNAVAILABLE');
  return ms;
}

export function validateReviewerAssignment(grant: ReviewerAssignment | null, receipt: ReviewReceipt, now: number) {
  ensureReport(grant && grant.environment === 'test' && grant.purpose === 'review.decision' &&
    grant.key === receipt.key && grant.receiptId === receipt.receiptId && grant.section === receipt.section &&
    uuid(grant.grantId), 'REPORT_UNAVAILABLE');
  const { scope } = grant;
  const { user, stationId } = scope;
  ensureReport(scope.tenantId === receipt.tenantId && stationId === receipt.stationId &&
    scope.sellerId === receipt.sellerId && scope.day === receipt.day &&
    uuid(user.id) && user.id !== receipt.actorId && user.authSource === 'token' && user.storedRightsConfirmed === true &&
    Array.isArray(user.roles) && user.roles.some(role => STAFF_ROLES.includes(role)) &&
    Array.isArray(user.stationIds) && (!user.stationIds.length || user.stationIds.includes(stationId)),
    'REPORT_UNAVAILABLE');
  const required = grant.section === 'profiles' ? ['game_sales.roster.read'] :
    ['game_sales.reports.read', 'game_sales.shift.read'];
  for (const permission of required) {
    const stations = user.permissionStationScopes?.[permission];
    ensureReport(Array.isArray(user.permissions) && user.permissions.includes(permission) &&
      Array.isArray(stations) && stations.includes(stationId), 'REPORT_UNAVAILABLE');
  }
  const start = instant(grant.validFrom), end = instant(grant.expiresAt);
  ensureReport(Number.isSafeInteger(now) && start <= now && now < end, 'REPORT_UNAVAILABLE');
  return { grantId: grant.grantId, reviewerId: user.id, start, end };
}

export function bindTestReviewer(source: TestReviewerSource | undefined, clock: () => number) {
  const { current, lookup } = source ?? {};
  const configured = () => source?.environment === 'test' && typeof current === 'function' &&
    typeof lookup === 'function' && source.current === current && source.lookup === lookup;
  function verify(receipt: ReviewReceipt) {
    ensureReport(source && configured(), 'REPORT_UNAVAILABLE');
    const reference = Object.freeze({ key: receipt.key, receiptId: receipt.receiptId, section: receipt.section });
    const first = validateReviewerAssignment(source.current(reference), receipt, clock());
    const query = Object.freeze({ ...reference, grantId: first.grantId });
    function check() {
      ensureReport(source && configured(), 'REPORT_UNAVAILABLE');
      const latest = validateReviewerAssignment(source.current(reference), receipt, clock());
      ensureReport(first.grantId === latest.grantId && first.reviewerId === latest.reviewerId &&
        first.start === latest.start && first.end === latest.end, 'REPORT_UNAVAILABLE');
    }
    const read = async () => {
      check();
      const page = await source.lookup(query);
      check();
      ensureReport(page?.complete === true && Object.keys(page).length === 6 &&
        page.key === query.key && page.receiptId === query.receiptId && page.grantId === query.grantId &&
        page.section === query.section && Array.isArray(page.decisions) && page.decisions.length <= 1,
        'REPORT_UNAVAILABLE');
      if (page.decisions.length === 0) return null;
      const decision = { ...page.decisions[0] };
      ensureReport(Object.keys(decision).length === 6 && decision.reviewerId === first.reviewerId &&
        validReviewDecision(decision, receipt, clock()) &&
        instant(decision.decidedAt) >= first.start && instant(decision.decidedAt) < first.end, 'REPORT_UNAVAILABLE');
      return Object.freeze(decision);
    };
    return { check, read };
  }
  return { configured, verify };
}
