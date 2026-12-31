import { ForbiddenException } from '@nestjs/common';
import type { AdminRoleDefinition } from '../../auth/auth.types';
import { LEGAL_ENTITIES_SCOPE } from '../../legal-entities/seller-profile';
import type { RequestUser } from './request-user.interface';
import { Role, STAFF_ROLES } from './role.enum';

const stationKeys = ['shift.read', 'refund.read', 'refund.request', 'refund.decide',
  'refund.record', 'refund.verify', 'attendance.write', 'attendance.correct',
  'reports.read', 'reports.export', 'roster.read', 'roster.invite'].map(key => 'game_sales.' + key);

export interface StationAuthority {
  cupStationKey: string;
  stationId: string;
  grants: readonly string[];
  sellerPublisher: boolean;
}

// Called with current persisted staff only. CUP station keys and LK2 station
// UUIDs are distinct namespaces. Never union unrelated roles' station caps.
export function gameSalesAccess(staff: RequestUser, roles: readonly AdminRoleDefinition[], owner: StationAuthority) {
  const { cupStationKey, stationId, grants } = owner;
  if (staff.authSource !== 'token' || staff.storedRightsConfirmed !== true || !staff.id ||
      staff.id === 'anonymous' || !staff.roles.some(role => STAFF_ROLES.includes(role)) ||
      !staff.roleIds?.length || !Array.isArray(staff.stationIds) || !Array.isArray(grants) ||
      !Array.isArray(staff.permissions) || !staff.permissionStationScopes ||
      (staff.stationIds.length > 0 && !staff.stationIds.includes(cupStationKey))) throw new ForbiddenException();
  const assigned = roles.filter(role => staff.roleIds!.includes(role.id) && role.id !== Role.CLIENT);
  if (new Set(assigned.map(r => r.id)).size !== assigned.length) throw new ForbiddenException();
  const scopes = staff.permissionStationScopes;
  const permits = (key: string, wildcard = false) => {
    const cap = scopes[key];
    return (cap === null || (Array.isArray(cap) && cap.includes(cupStationKey))) &&
      staff.permissions!.some(p => p === key || (wildcard && p === '*')) &&
      assigned.some(role => role.permissions.some(p => p === key || (wildcard && p === '*')) &&
        (role.stationIds.length === 0 || role.stationIds.includes(cupStationKey)));
  };
  const catalog = permits('schedule:write', true) && grants.includes('game_sales.schedule.write');
  // A null effective scope is possible only when the persisted account has
  // no station cap. Verify the built-in role's own cap independently.
  const seller = owner.sellerPublisher === true && staff.stationIds.length === 0 &&
    scopes['schedule:write'] === null && staff.permissions.includes('*') &&
    assigned.some(role => role.id === Role.SUPER_ADMIN && role.isSystem === true &&
      role.permissions.includes('*') && role.stationIds.length === 0);
  const permissions = stationKeys.filter(key => permits(key) && grants.includes(key));
  const finance = permissions.includes('game_sales.shift.read') && permissions.includes('game_sales.refund.read');
  const user: RequestUser = {
    id: staff.id, roles: staff.roles, roleIds: staff.roleIds, stationIds: staff.stationIds,
    connectorRoutes: [], authSource: 'token', storedRightsConfirmed: true,
    permissions: [...(seller ? ['*'] : []), ...(catalog ? ['schedule:write'] : [])],
    permissionStationScopes: {
      ...(seller ? { [LEGAL_ENTITIES_SCOPE]: null } : {}),
      ...(catalog ? { 'schedule:write': [cupStationKey] } : {})
    }
  };
  const financeUser: RequestUser = {
    ...user, stationIds: [stationId], permissions,
    permissionStationScopes: Object.fromEntries(permissions.map(key => [key, [stationId]]))
  };
  return { seller, catalog, finance, user, financeUser };
}
