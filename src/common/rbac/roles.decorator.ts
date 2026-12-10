import { applyDecorators, SetMetadata } from '@nestjs/common';
import { Role } from './role.enum';

export const ROLES_KEY = 'roles';
export const CURRENT_ADMIN_SESSION_KEY = 'current-admin-session';
export const Roles = (...roles: Role[]): ReturnType<typeof SetMetadata> =>
  SetMetadata(ROLES_KEY, roles);

// The handler checks its own permission policy using a verified, current session.
export const CurrentAdminSession = () =>
  applyDecorators(Roles(), SetMetadata(CURRENT_ADMIN_SESSION_KEY, true));
