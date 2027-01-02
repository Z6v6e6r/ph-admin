import { Role } from '../../src/common/rbac/role.enum';
import type { ReportScope } from '../../src/pilot-reports/report-service';
import type { ReviewDecision } from '../../src/pilot-admin/review-workplace';
import type { ReviewQuery, TestReviewerSource } from '../../src/pilot-admin/review-verifier';

// Synthetic directory separate from the operator session. Each scenario binds
// a single test station and returns only the named receipt from its own register.
export function reviewerFixture(target: Omit<ReportScope, 'user'>, reviewerId: string,
  read: (query: ReviewQuery) => Promise<ReviewDecision | null>, now: number) {
  const { tenantId, stationId, day, sellerId } = target;
  const permissions = ['game_sales.roster.read', 'game_sales.reports.read', 'game_sales.shift.read'];
  const scope: ReportScope = { tenantId, stationId, day, sellerId, user: {
    id: reviewerId, authSource: 'token', roles: [Role.STATION_ADMIN], connectorRoutes: [],
    storedRightsConfirmed: true, permissions, stationIds: [stationId],
    permissionStationScopes: Object.fromEntries(permissions.map(key => [key, [stationId]]))
  } };
  const reviewer: TestReviewerSource = {
    environment: 'test',
    current: reference => ({ ...reference, environment: 'test', scope, purpose: 'review.decision',
      grantId: '00000000-0000-4000-8000-000000000855',
      validFrom: new Date(now - 60000).toISOString(), expiresAt: new Date(now + 60000).toISOString() }),
    async lookup(query) {
      const row = await read(query);
      return { ...query, complete: true, decisions: row === null ? [] : [row] };
    }
  };
  return { reviewer, scope };
}
