import * as assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { ForbiddenException, UnauthorizedException } from '@nestjs/common';
import { AuthController } from '../src/auth/auth.controller';
import { AuthPersistenceService } from '../src/auth/auth-persistence.service';
import { AuthService } from '../src/auth/auth.service';
import { getStationScopeForPermission, giftCatalogAccess } from '../src/common/rbac/permissions';
import {
  AdminAuditEntry,
  AdminRoleDefinition,
  AdminUserRecord
} from '../src/auth/auth.types';

class InMemoryAuthPersistence {
  private users: AdminUserRecord[] = [];
  private roles: AdminRoleDefinition[] = [];
  readonly audit: AdminAuditEntry[] = [];

  isEnabled(): boolean {
    return true;
  }

  async loadUsers(): Promise<AdminUserRecord[]> {
    return this.users.map((user) => ({ ...user, roleIds: [...user.roleIds] }));
  }

  async seedUsers(users: AdminUserRecord[]): Promise<void> {
    if (this.users.length === 0) {
      this.users = users.map((user) => ({ ...user, roleIds: [...user.roleIds] }));
    }
  }

  async findUserById(id: string): Promise<AdminUserRecord | null> {
    return this.users.find((user) => user.id === id) ?? null;
  }

  async upsertUser(user: AdminUserRecord): Promise<void> {
    const index = this.users.findIndex((item) => item.id === user.id);
    if (index >= 0) {
      this.users[index] = { ...user, roleIds: [...user.roleIds] };
      return;
    }
    this.users.push({ ...user, roleIds: [...user.roleIds] });
  }

  async deleteUser(id: string): Promise<boolean> {
    const before = this.users.length;
    this.users = this.users.filter((user) => user.id !== id);
    return this.users.length !== before;
  }

  async loadRoles(): Promise<AdminRoleDefinition[]> {
    return this.roles.map((role) => ({ ...role, permissions: role.permissions && role.permissions.slice() }));
  }

  async seedRoles(roles: AdminRoleDefinition[]): Promise<void> {
    for (const role of roles) {
      if (!this.roles.some((item) => item.id === role.id)) {
        this.roles.push({ ...role, permissions: role.permissions && role.permissions.slice() });
      }
    }
  }

  async upsertRole(role: AdminRoleDefinition): Promise<void> {
    const index = this.roles.findIndex((item) => item.id === role.id);
    if (index >= 0) {
      this.roles[index] = { ...role, permissions: role.permissions && role.permissions.slice() };
      return;
    }
    this.roles.push({ ...role, permissions: role.permissions && role.permissions.slice() });
  }

  async deleteRole(id: string): Promise<boolean> {
    const before = this.roles.length;
    this.roles = this.roles.filter((role) => role.id !== id);
    return this.roles.length !== before;
  }

  async appendAudit(entry: AdminAuditEntry): Promise<void> {
    this.audit.push(entry);
  }

  async listAudit(): Promise<AdminAuditEntry[]> {
    return [...this.audit];
  }
}

async function main(): Promise<void> {
  const originalUsers = process.env.ADMIN_AUTH_USERS_JSON;
  const originalSecret = process.env.ADMIN_AUTH_SECRET;
  process.env.ADMIN_AUTH_SECRET = 'test-secret';
  process.env.ADMIN_AUTH_USERS_JSON = JSON.stringify([
    {
      id: 'root-admin',
      login: 'root_admin',
      password: 'RootAdmin123',
      roleIds: ['SUPER_ADMIN'],
      stationIds: []
    }
  ]);

  try {
    const persistence = new InMemoryAuthPersistence();
    const service = new AuthService(persistence as unknown as AuthPersistenceService);
    await service.onModuleInit();

    const superAdmin = await service.login('root_admin', 'RootAdmin123');
    const piterAdmin = await service.createAdminUser(
      {
        login: 'admin_piter',
        password: 'PiterAdmin123',
        title: 'Администратор Питер',
        roleIds: ['STATION_ADMIN'],
        stationIds: ['Piter'],
        connectorRoutes: ['MAX_BOT', 'LK_WEB_MESSENGER']
      },
      superAdmin.user
    );
    const piterLogin = await service.login('admin_piter', 'PiterAdmin123');
    assert.equal(piterLogin.user.id, piterAdmin.id);
    assert.deepEqual(piterLogin.user.roles, ['STATION_ADMIN']);
    assert.deepEqual(piterLogin.user.stationIds, ['Piter']);
    assert.deepEqual(getStationScopeForPermission(piterLogin.user, 'dialogs:read'), ['Piter']);
    assert.equal(piterLogin.user.permissions?.includes('settings:read'), false);
    assert.equal(piterLogin.user.permissions?.includes('admin-users:read'), false);

    const cookieOnlyPiter = await service.resolveUserFromRequest(
      { headers: { cookie: `phab_admin_token=${piterLogin.accessToken}` } } as never,
      { allowHeaderFallback: false }
    );
    assert.equal(cookieOnlyPiter.user?.id, piterAdmin.id);
    assert.deepEqual(cookieOnlyPiter.user?.stationIds, ['Piter']);

    const matchingCookieAndBearer = await service.resolveUserFromRequest(
      {
        headers: {
          authorization: `Bearer ${piterLogin.accessToken}`,
          cookie: `phab_admin_token=${piterLogin.accessToken}`
        }
      } as never,
      { allowHeaderFallback: true }
    );
    assert.equal(matchingCookieAndBearer.user?.id, piterAdmin.id);

    await assert.rejects(
      service.resolveUserFromRequest(
        {
          headers: {
            authorization: `Bearer ${superAdmin.accessToken}`,
            cookie: `phab_admin_token=${piterLogin.accessToken}`
          }
        } as never,
        { allowHeaderFallback: true }
      ),
      /Conflicting authentication credentials/
    );

    const invalidTokenWithPrivilegedHeaders = await service.resolveUserFromRequest(
      {
        headers: {
          authorization: 'Bearer invalid-token',
          'x-user-id': 'legacy-superadmin',
          'x-user-roles': 'SUPER_ADMIN'
        }
      } as never,
      { allowHeaderFallback: true }
    );
    assert.equal(invalidTokenWithPrivilegedHeaders.source, 'anonymous');
    assert.equal(invalidTokenWithPrivilegedHeaders.user, undefined);

    const invalidBearerWithValidCookie = await service.resolveUserFromRequest(
      {
        headers: {
          authorization: 'Bearer invalid-token',
          cookie: `phab_admin_token=${piterLogin.accessToken}`
        }
      } as never,
      { allowHeaderFallback: true }
    );
    assert.equal(invalidBearerWithValidCookie.source, 'anonymous');
    assert.equal(invalidBearerWithValidCookie.user, undefined);

    const malformedBearerWithPrivilegedHeaders = await service.resolveUserFromRequest(
      {
        headers: {
          authorization: 'Bearer   ',
          'x-user-id': 'legacy-superadmin',
          'x-user-roles': 'SUPER_ADMIN'
        }
      } as never,
      { allowHeaderFallback: true }
    );
    assert.equal(malformedBearerWithPrivilegedHeaders.source, 'anonymous');
    assert.equal(malformedBearerWithPrivilegedHeaders.user, undefined);

    const emptyCookieWithPrivilegedHeaders = await service.resolveUserFromRequest(
      {
        headers: {
          cookie: 'phab_admin_token=',
          'x-user-id': 'legacy-superadmin',
          'x-user-roles': 'SUPER_ADMIN'
        }
      } as never,
      { allowHeaderFallback: true }
    );
    assert.equal(emptyCookieWithPrivilegedHeaders.source, 'anonymous');
    assert.equal(emptyCookieWithPrivilegedHeaders.user, undefined);

    const role = await service.createAdminRole(
      {
        id: 'station-games-reader',
        name: 'Чтение игр Ясенево',
        permissions: ['games:read'],
        stationIds: ['Yasenevo']
      },
      superAdmin.user
    );
    const writeRole = await service.createAdminRole(
      {
        id: 'station-games-editor',
        name: 'Изменение игр Бутово',
        permissions: ['games:write'],
        stationIds: ['Butovo']
      },
      superAdmin.user
    );
    const created = await service.createAdminUser(
      {
        login: 'games_reader',
        password: 'GamesReader123',
        title: 'Чтение игр',
        roleIds: [role.id, writeRole.id],
        stationIds: ['Yasenevo', 'Butovo']
      },
      superAdmin.user
    );

    assert.equal('password' in created, false, 'password must never be returned by admin API');
    const login = await service.login('games_reader', 'GamesReader123');
    assert.deepEqual(login.user.permissions, ['games:read', 'games:write']);
    assert.deepEqual(login.user.stationIds, ['Yasenevo', 'Butovo']);
    assert.deepEqual(getStationScopeForPermission(login.user, 'games:read'), ['Yasenevo']);
    assert.deepEqual(getStationScopeForPermission(login.user, 'games:write'), ['Butovo']);

    await service.updateAdminUser(created.id, { active: false }, superAdmin.user);
    const resolved = await service.resolveUserFromRequest(
      { headers: { authorization: `Bearer ${login.accessToken}` } } as never,
      { allowHeaderFallback: false }
    );
    assert.equal(resolved.source, 'anonymous', 'disabled users must lose access immediately');

    const catalogRole = await service.createAdminRole({
      id: 'gift-catalog-operator', name: 'Каталог сертификатов', permissions: ['gift-certificates:manage']
    }, superAdmin.user);
    const catalogPassword = 'FixtureA!' + randomUUID();
    const catalogOperator = await service.createAdminUser({
      login: 'gift_catalog_operator', password: catalogPassword, roleIds: [catalogRole.id]
    }, superAdmin.user);
    const catalogLogin = await service.login('gift_catalog_operator', catalogPassword);
    const catalogRequest = { headers: { cookie: `phab_admin_token=${catalogLogin.accessToken}` } } as never;
    const currentAccess = { allowHeaderFallback: false, requireCurrentAccess: true };
    assert.deepEqual(giftCatalogAccess(catalogLogin.user), { read: true, manage: true, publish: false });
    // Simulate a change by another replica while the operator still has the same cookie.
    await persistence.upsertRole({ ...catalogRole, permissions: ['gift-certificates:read'] });
    const afterRoleChange = await service.resolveUserFromRequest(catalogRequest, currentAccess);
    assert.deepEqual(giftCatalogAccess(afterRoleChange.user), { read: true, manage: false, publish: false });
    await persistence.deleteUser(catalogOperator.id);
    assert.equal((await service.resolveUserFromRequest(catalogRequest, currentAccess)).source, 'anonymous');
    const certificateKeys = {
      check: 'gift-certificates:check',
      activate: 'gift-certificates:activate',
      configure: 'gift-certificates:configure',
      analytics: 'gift-certificates:analytics:read'
    };
    const auth = new AuthController(service);
    const adminSdk = readFileSync('client-sdk/phab-admin-panel.js', 'utf8');
    for (const key of Object.values(certificateKeys)) {
      assert.ok(auth.permissions().catalog.some(({ key: registered }) => registered === key));
      assert.ok(adminSdk.includes(`['${key}',`), `Missing ${key} in the role editor`);
    }
    const noCertificateAccess = { check: false, activate: false, configure: false, analytics: false, salesRead: false, salesCopy: false };
    const certificateRole = await service.createAdminRole({
      id: 'gift-checker', name: 'Проверка сертификатов', permissions: [certificateKeys.check]
    }, superAdmin.user);
    const certificateUser = await service.createAdminUser({
      login: 'gift_checker', password: 'GiftChecker123', roleIds: [certificateRole.id]
    }, superAdmin.user);
    const certificateLogin = await service.login('gift_checker', 'GiftChecker123');
    const certificateRequest = { headers: { cookie: `phab_admin_token=${certificateLogin.accessToken}` } } as never;
    assert.deepEqual(await auth.giftCertificateAccess(certificateRequest), {
      actorId: certificateUser.id, access: { ...noCertificateAccess, check: true }
    });
    const adminRequest = { headers: { cookie: `phab_admin_token=${superAdmin.accessToken}` } } as never;
    assert.deepEqual((await auth.giftCertificateAccess(adminRequest)).access, {
      check: true, activate: true, configure: true, analytics: true, salesRead: true, salesCopy: true
    });
    const builtInRole = (await persistence.loadRoles()).find((role) => role.id === 'SUPER_ADMIN')!;
    await persistence.deleteRole(builtInRole.id);
    assert.deepEqual((await auth.giftCertificateAccess(adminRequest)).access, noCertificateAccess,
      'a missing stored role must not fall back to built-in permissions');
    assert.ok((await service.resolveUserFromRequest(adminRequest)).user?.permissions?.includes('*'),
      'ordinary sessions still use the existing role map');
    await persistence.upsertRole({ ...builtInRole, permissions: undefined! });
    assert.deepEqual((await auth.giftCertificateAccess(adminRequest)).access, noCertificateAccess,
      'an incomplete stored role must not inherit built-in permissions');
    await assert.rejects(() => service.createAdminRole({
      id: 'gift-missing-stored-grant', name: 'Проверка', permissions: [certificateKeys.check]
    }, superAdmin.user), ForbiddenException);
    await persistence.upsertRole(builtInRole);
    const unscopedAdmin = (await persistence.findUserById(superAdmin.user.id))!;
    await persistence.upsertRole({ ...builtInRole, stationIds: ['Terekhovo'] });
    await persistence.upsertUser({ ...unscopedAdmin, stationIds: ['Butovo'] });
    assert.deepEqual((await auth.giftCertificateAccess(adminRequest)).access, noCertificateAccess,
      'disjoint station caps must deny journal and PDF even for a superadmin');
    await persistence.upsertRole(builtInRole);
    await persistence.upsertUser(unscopedAdmin);
    await assert.rejects(() => auth.giftCertificateAccess({
      headers: { 'x-user-role': 'SUPER_ADMIN' }
    } as never), UnauthorizedException);

    // Every request re-reads the role even under the same signed cookie.
    for (const [grant, key] of Object.entries(certificateKeys)) {
      await persistence.upsertRole({ ...certificateRole, permissions: [key] });
      assert.deepEqual((await auth.giftCertificateAccess(certificateRequest)).access, {
        ...noCertificateAccess, [grant]: true
      });
    }
    await persistence.upsertRole({ ...certificateRole, permissions: [certificateKeys.activate], stationIds: ['Butovo'] });
    assert.deepEqual((await auth.giftCertificateAccess(certificateRequest)).access, noCertificateAccess);
    await persistence.upsertRole({ ...certificateRole, permissions: [certificateKeys.activate] });
    await persistence.upsertUser({
      ...(await persistence.findUserById(certificateUser.id))!, stationIds: ['Butovo']
    });
    assert.deepEqual((await auth.giftCertificateAccess(certificateRequest)).access, noCertificateAccess);
    const delegationPermissions = [certificateKeys.activate, 'access:manage', 'admin-users:write'];
    await persistence.upsertRole({ ...certificateRole, permissions: delegationPermissions });
    const certificateRecord = (await persistence.findUserById(certificateUser.id))!;
    await persistence.upsertUser({ ...certificateRecord, stationIds: [] });
    const delegator = (await service.resolveUserFromRequest(certificateRequest)).user!;
    const roleInput = { id: 'gift-activator', name: 'Активация сертификатов', permissions: [certificateKeys.activate] };
    const activationRole = await service.createAdminRole(roleInput, delegator);
    const stationOperator = await service.createAdminUser({
      login: 'gift_station_operator', password: 'GiftStation123', roleIds: [activationRole.id], stationIds: ['Butovo']
    }, delegator);
    await persistence.upsertRole({ ...certificateRole, permissions: delegationPermissions, stationIds: ['Butovo'] });
    await assert.rejects(() => service.createAdminRole({ ...roleInput, id: 'gift-activator-other' }, delegator), ForbiddenException);
    await assert.rejects(() => service.updateAdminRole(activationRole.id, { stationIds: [] }, delegator), ForbiddenException);
    await assert.rejects(() => service.createAdminUser({
      login: 'gift_tenant_operator', password: 'GiftTenant123', roleIds: [activationRole.id]
    }, delegator), ForbiddenException);
    await assert.rejects(() => service.updateAdminUser(stationOperator.id, { stationIds: [] }, delegator), ForbiddenException);
    await assert.rejects(() => service.createAdminRole({
      ...roleInput, id: 'gift-header-activator'
    }, { ...superAdmin.user, authSource: 'headers' }), ForbiddenException);

    await persistence.deleteUser(certificateUser.id);
    await assert.rejects(() => auth.giftCertificateAccess(certificateRequest), UnauthorizedException);
    assert.ok(persistence.audit.some((entry) => entry.action === 'ROLE_CREATED'));
    assert.ok(persistence.audit.some((entry) => entry.action === 'ADMIN_USER_UPDATED'));
    console.log('Auth RBAC persistence test passed');
  } finally {
    restoreEnv('ADMIN_AUTH_USERS_JSON', originalUsers);
    restoreEnv('ADMIN_AUTH_SECRET', originalSecret);
  }
}

function restoreEnv(key: string, value: string | undefined): void {
  if (value === undefined) {
    delete process.env[key];
    return;
  }
  process.env[key] = value;
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
