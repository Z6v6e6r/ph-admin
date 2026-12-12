import 'reflect-metadata';
import * as assert from 'node:assert/strict';
import { AuthPersistenceService } from '../src/auth/auth-persistence.service';
import { AuthService } from '../src/auth/auth.service';
import {
  AdminAuditEntry,
  AdminRoleDefinition,
  AdminUserRecord
} from '../src/auth/auth.types';
import { PERMISSIONS_KEY } from '../src/common/rbac/permissions.decorator';
import { Role } from '../src/common/rbac/role.enum';
import { RolesGuard } from '../src/common/rbac/roles.guard';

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

  async loadRoles(): Promise<AdminRoleDefinition[]> {
    return this.roles.map((role) => ({ ...role, permissions: [...role.permissions] }));
  }

  async seedRoles(roles: AdminRoleDefinition[]): Promise<void> {
    for (const role of roles) {
      if (!this.roles.some((item) => item.id === role.id)) {
        this.roles.push({ ...role, permissions: [...role.permissions] });
      }
    }
  }

  async upsertRole(role: AdminRoleDefinition): Promise<void> {
    const index = this.roles.findIndex((item) => item.id === role.id);
    if (index >= 0) {
      this.roles[index] = { ...role, permissions: [...role.permissions] };
      return;
    }
    this.roles.push({ ...role, permissions: [...role.permissions] });
  }

  async appendAudit(entry: AdminAuditEntry): Promise<void> {
    this.audit.push(entry);
  }

  async listAudit(): Promise<AdminAuditEntry[]> {
    return [...this.audit];
  }
}

function guardContext(token: string): unknown {
  return {
    switchToHttp: () => ({
      getRequest: () => ({ headers: { authorization: 'Bearer ' + token } })
    }),
    getHandler: () => ({}),
    getClass: () => ({})
  };
}

function permissionGuard(service: AuthService): RolesGuard {
  const reflector = {
    // No @CurrentAdminSession() on this handler, so the guard reads no current-session metadata.
    get: () => undefined,
    getAllAndOverride: (key: string) =>
      key === PERMISSIONS_KEY ? ['training-restrictions:read'] : undefined
  };
  return new RolesGuard(reflector as never, service);
}

async function main(): Promise<void> {
  const original = {
    users: process.env.ADMIN_AUTH_USERS_JSON,
    secret: process.env.ADMIN_AUTH_SECRET,
    authEnabled: process.env.ADMIN_AUTH_ENABLED,
    requireStaffToken: process.env.ADMIN_AUTH_REQUIRE_STAFF_TOKEN
  };
  process.env.ADMIN_AUTH_SECRET = 'test-secret';
  process.env.ADMIN_AUTH_ENABLED = 'true';
  process.env.ADMIN_AUTH_REQUIRE_STAFF_TOKEN = 'true';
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
    // A deployed environment keeps its stored system role: defaults never overwrite it.
    await persistence.upsertRole({
      id: Role.MANAGER,
      name: 'Управляющий',
      permissions: ['audit:read', 'player-ratings:read'],
      stationIds: [],
      isSystem: true,
      createdAt: '2026-10-01T00:00:00.000Z',
      updatedAt: '2026-10-01T00:00:00.000Z'
    });

    const service = new AuthService(persistence as unknown as AuthPersistenceService);
    await service.onModuleInit();
    const root = await service.login('root_admin', 'RootAdmin123');

    const storedManager = (await service.listAdminRoles()).find((role) => role.id === Role.MANAGER);
    assert.ok(storedManager, 'stored MANAGER role must be loaded');
    assert.equal(storedManager!.permissions.includes('training-restrictions:read'), false);

    await service.createAdminUser(
      {
        login: 'manager_training',
        password: 'ManagerTraining123',
        title: 'Управляющий тренировок',
        roleIds: [Role.MANAGER],
        stationIds: []
      } as never,
      root.user
    );

    const before = await service.login('manager_training', 'ManagerTraining123');
    assert.equal(before.user.permissions?.includes('training-restrictions:read'), false);
    assert.equal(
      await permissionGuard(service).canActivate(guardContext(before.accessToken) as never),
      false,
      'training restrictions read must be denied before the grant'
    );

    const expectedPermissions = [...storedManager!.permissions, 'training-restrictions:read'].sort();
    const updated = await service.updateAdminRole(
      Role.MANAGER,
      { permissions: expectedPermissions } as never,
      root.user
    );
    assert.deepEqual(
      [...updated.permissions].sort(),
      expectedPermissions,
      'the grant must add exactly one permission and keep the stored set'
    );
    assert.equal(updated.permissions.includes('training-restrictions:write'), false);
    assert.equal(updated.permissions.includes('game-restrictions:write'), false);

    const after = await service.login('manager_training', 'ManagerTraining123');
    assert.deepEqual([...(after.user.permissions ?? [])].sort(), expectedPermissions);
    assert.equal(after.user.permissions?.includes('training-restrictions:write'), false);
    assert.equal(after.user.permissions?.includes('game-restrictions:write'), false);
    assert.equal(
      await permissionGuard(service).canActivate(guardContext(after.accessToken) as never),
      true,
      'training restrictions read must be allowed after the grant'
    );

    const audit = await persistence.listAudit();
    assert.ok(
      audit.some(
        (entry) =>
          entry.action === 'ROLE_UPDATED' &&
          entry.targetId === Role.MANAGER &&
          String(entry.metadata?.permissions ?? '').includes('training-restrictions:read')
      ),
      'role update must be audited with the granted permission'
    );

    // A restart proves the grant was saved to the role store, not held in memory.
    const restarted = new AuthService(persistence as unknown as AuthPersistenceService);
    await restarted.onModuleInit();
    const afterRestart = await restarted.login('manager_training', 'ManagerTraining123');
    assert.deepEqual([...(afterRestart.user.permissions ?? [])].sort(), expectedPermissions);
    assert.equal(
      await permissionGuard(restarted).canActivate(guardContext(afterRestart.accessToken) as never),
      true
    );

    console.log('training-restrictions-manager-grant: ok');
  } finally {
    restoreEnv('ADMIN_AUTH_USERS_JSON', original.users);
    restoreEnv('ADMIN_AUTH_SECRET', original.secret);
    restoreEnv('ADMIN_AUTH_ENABLED', original.authEnabled);
    restoreEnv('ADMIN_AUTH_REQUIRE_STAFF_TOKEN', original.requireStaffToken);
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
