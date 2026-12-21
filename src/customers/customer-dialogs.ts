import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type { Request } from 'express';
import type { AuthService } from '../auth/auth.service';
import { getStationScopeForPermission, hasAdminPermission } from '../common/rbac/permissions';
import type { RequestUser } from '../common/rbac/request-user.interface';
import type { StationDialogSummary } from '../messenger/messenger.types';
import { canRun, customerBridge, type Bridge } from './customer-bridge';

type DialogRow = StationDialogSummary & { customerSourceId?: string };

export function dialogBinding(scope: Pick<Bridge, 'tenant' | 'station'>, row: StationDialogSummary) {
  return createHash('sha256').update(JSON.stringify([
    'cup-dialog-v1', scope.tenant, scope.station, row.stationId, row.connector, row.threadId, row.clientId
  ])).digest('hex');
}

// Only decorate already authorized rows. Do not copy identity hints from a message or the connector.
export async function withDialogSources(rows: DialogRow[], user: RequestUser, request: Request,
  auth: Pick<AuthService, 'resolveCustomerStaff'>, matches: (row: StationDialogSummary, staff: RequestUser) => boolean) {
  const clean = rows.map(row => {
    if (!('customerSourceId' in row)) return row;
    const copy = { ...row };
    delete copy.customerSourceId;
    return copy;
  });
  if (user.authSource !== 'token' || !request || !auth || !clean.length || !process.env.CUSTOMER_BRIDGE_FILE) return clean;
  try {
    const config = await customerBridge();
    if (!config || (config.pilot && config.pilot.mode !== 'SUPPORT') || !Array.isArray(config.dialogSources) || !config.dialogSources.length) return clean;
    const staff = await auth.resolveCustomerStaff(request);
    // Grants and links can change while the session store resolves the employee.
    if (!isDeepStrictEqual(config, await customerBridge())) return clean;
    if (!staff?.roleIds?.length || staff.authSource !== 'token' || staff.storedRightsConfirmed === false || staff.id !== user.id ||
        !hasAdminPermission(staff.permissions, 'dialogs:read') ||
        !staff.stationIds.includes(config.cupStation) || !canRun(config, staff.id, 'search') ||
        !canRun(config, staff.id, 'card')) return clean;
    const routes = (viewer: RequestUser) => JSON.stringify([...viewer.connectorRoutes].sort());
    if (routes(user) !== routes(staff)) return clean;
    const scope = getStationScopeForPermission(staff, 'dialogs:read');
    if (scope && !scope.includes(config.cupStation)) return clean;
    const sources = new Map<string, string | null>();
    for (const entry of config.dialogSources) {
      if (!Number.isSafeInteger(entry.expiresAt) || entry.expiresAt <= Date.now()) continue;
      const valid = typeof entry.sourceId === 'string' &&
        /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(entry.sourceId);
      sources.set(entry.binding, valid && !sources.has(entry.binding) ? entry.sourceId : null);
    }
    return clean.map(row => {
      if ((staff.connectorRoutes.length && !staff.connectorRoutes.includes(row.connector)) ||
          row.stationId !== config.cupStation || !row.threadId || !row.clientId || !row.connector ||
          (row.currentStationId && row.currentStationId !== row.stationId)) return row;
      const customerSourceId = sources.get(dialogBinding(config, row));
      return customerSourceId && matches(row, staff) ? { ...row, customerSourceId } : row;
    });
  } catch {
    return clean;
  }
}
