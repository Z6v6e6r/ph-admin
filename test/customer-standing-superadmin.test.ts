import 'reflect-metadata';
import * as assert from 'node:assert/strict';
import { generateKeyPairSync, randomBytes, randomUUID } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Request, Response } from 'express';
import type { AuthPersistenceService } from '../src/auth/auth-persistence.service';
import { AuthService } from '../src/auth/auth.service';
import { Role } from '../src/common/rbac/role.enum';
import {
  bindCustomerBridge,
  canRun,
  customerBridge,
  readShiftPin,
  readStandingSuperAdminPin
} from '../src/customers/customer-bridge';
import { runCustomerOperation } from '../src/customers/customer-delegation';
import { UiController } from '../src/ui/ui.controller';

async function main() {
  const dir = await mkdtemp(join(tmpdir(), 'cup-customer-standing-'));
  const prior = {
    file: process.env.CUSTOMER_BRIDGE_FILE,
    pin: process.env.CUSTOMER_PILOT_RUN,
    secret: process.env.ADMIN_AUTH_SECRET,
    enabled: process.env.ADMIN_AUTH_ENABLED
  };
  try {
    const site = 'Lyubertsy';
    const user = { id: 'synthetic', login: 'synthetic', password: randomUUID(), active: true,
      roleIds: [Role.SUPER_ADMIN, Role.MANAGER], roles: [Role.SUPER_ADMIN, Role.MANAGER],
      stationIds: [] as string[], connectorRoutes: [] as string[] };
    const admin = { id: Role.SUPER_ADMIN, name: 'Super', permissions: ['*'], stationIds: [] as string[] };
    const manager = { id: Role.MANAGER, name: 'Manager', permissions: ['*'], stationIds: ['Other'] as string[] };
    const store = { isConfigured: () => true, isEnabled: () => true, ensureConnected: async () => true,
      loadUsers: async () => [user], findUserById: async () => user, loadRoles: async () => [admin, manager],
      appendAudit: async () => undefined, seedRoles: async () => undefined, seedUsers: async () => undefined };
    // Match the deployed CUP: its configured random base64url secret is 23 chars.
    process.env.ADMIN_AUTH_SECRET = randomBytes(17).toString('base64url');
    assert.equal(process.env.ADMIN_AUTH_SECRET.length, 23);
    process.env.ADMIN_AUTH_ENABLED = 'true';
    const auth = new AuthService(store as unknown as AuthPersistenceService);
    await auth.onModuleInit();
    const { accessToken } = await auth.login(user.login, user.password);
    const request = { headers: { authorization: 'Bearer ' + accessToken }, protocol: 'https',
      get: () => 'cup.invalid', originalUrl: '/api/ui/admin' } as unknown as Request;

    const tenant = randomUUID();
    const station = randomUUID();
    const run = randomUUID();
    const scope = { tenant, station, cupStation: site, origin: 'https://padlhub.su' };
    const pilot = { run, station, standing: true as const, requiredRole: 'SUPER_ADMIN' as const,
      staff: [user.id], mode: 'READ' as const };
    const pin = readStandingSuperAdminPin({ ...scope, ...pilot });
    assert.match(pin, /^super-admin-read-standing-v1:[0-9a-f]{64}$/);
    assert.equal(pin, readStandingSuperAdminPin({ ...scope, ...pilot, staff: [...pilot.staff].reverse() }));
    // Live CUP still has SUPER_ADMIN supplied by the legacy roles field. It counts
    // exactly like every other normalized admin permission; a non-SUPER legacy
    // role does not.
    const savedRoleIds = user.roleIds, savedRoles = user.roles;
    user.roleIds = [];
    user.roles = [Role.SUPER_ADMIN];
    user.active = undefined as unknown as boolean;
    assert.equal((await auth.resolveCustomerStaff(request, site))?.id, user.id);
    user.active = false;
    assert.equal(await auth.resolveCustomerStaff(request, site), undefined);
    user.active = true;
    user.roles = [Role.MANAGER];
    assert.equal(await auth.resolveCustomerStaff(request, site), undefined);
    user.roleIds = savedRoleIds;
    user.roles = savedRoles;

    const config = { ...scope, host: 'localhost', port: 1, serverName: 'service.invalid',
      ca: 'test', cert: 'test', key: 'test',
      signingKey: generateKeyPairSync('ed25519').privateKey.export({ format: 'pem', type: 'pkcs8' }),
      peer: 'a'.repeat(64), pilot,
      grants: [{ userId: user.id, actions: ['search', 'card'] }] };
    const path = join(dir, 'config.json');
    const write = async (change: object = {}) => writeFile(path, JSON.stringify({ ...config, ...change }), { mode: 0o600 });
    await write();
    process.env.CUSTOMER_BRIDGE_FILE = path;
    process.env.CUSTOMER_PILOT_RUN = pin;
    const bridge = await customerBridge();
    assert.ok(bridge);
    assert.equal(canRun(bridge, user.id, 'search'), true);
    assert.equal(canRun(bridge, user.id, 'card'), true);
    assert.equal(canRun(bridge, user.id, 'queue'), false);
    assert.equal(canRun(bridge, user.id, 'events'), false);
    assert.equal(canRun(bridge, 'other-superadmin', 'search'), false);

    const ui = new UiController(auth);
    const panel = async () => {
      let html = '';
      const response = { setHeader() { return this; }, send(s: string) { html = s; } } as unknown as Response;
      await ui.adminPanel(request, response, {});
      return html;
    };
    const html = await panel();
    const match = html.match(/window\.__PHAB_ADMIN_CONFIG__ = (\{.*\});/);
    assert.ok(match);
    const browserConfig = JSON.parse(match[1]);
    assert.equal(browserConfig.customerStation, site);
    assert.deepEqual(browserConfig.customerPilot, { mode: 'READ', standing: true });
    assert.deepEqual(browserConfig.customerActions, ['search', 'card', 'directoryOnly']);
    assert.ok(html.includes('/api/client-script/customers.js'));

    const binding = bindCustomerBridge(bridge, async () => undefined);
    const card = { action: 'card' as const, id: randomUUID() };
    assert.equal(await runCustomerOperation(auth, request, binding, card, async (signed, check) => {
      assert.ok(await check(signed));
      return 'ok';
    }), 'ok');
    await runCustomerOperation(auth, request, binding, card, async (signed, check) => {
      assert.ok(await check(signed));
      user.roleIds = [Role.MANAGER]; // Current stored role changed after the session token was issued.
      user.roles = [Role.MANAGER];
      assert.equal(await check(signed), false);
    });
    await assert.rejects(runCustomerOperation(auth, request, binding, card, async () => 'must-not-be-returned'),
      /CUSTOMER_ACCESS_DENIED/);
    const hidden = await panel();
    assert.equal(hidden.includes('/api/client-script/customers.js'), false);
    assert.equal(JSON.parse(hidden.match(/window\.__PHAB_ADMIN_CONFIG__ = (\{.*\});/)![1]).customerStation, undefined);
    user.roleIds = [Role.SUPER_ADMIN, Role.MANAGER];
    user.roles = [Role.SUPER_ADMIN, Role.MANAGER];

    for (const change of [
      { pilot: { ...pilot, from: Date.now() - 1000 } },
      { pilot: { ...pilot, until: Date.now() + 60000 } },
      { pilot: { ...pilot, requiredRole: undefined } },
      { pilot: { ...pilot, mode: 'SUPPORT' } },
      { pilot: { ...pilot, staff: [] } },
      { pilot: { ...pilot, staff: [user.id, user.id] } },
      { pilot: { ...pilot, standing: undefined } },
      { tenant: randomUUID() },
      { cupStation: 'other' },
      { origin: 'https://other.invalid' }
    ]) {
      await write(change);
      await assert.rejects(customerBridge(), /UNAVAILABLE/);
    }
    await write();
    process.env.CUSTOMER_PILOT_RUN = readShiftPin({ ...scope, run: pilot.run,
      from: Date.now() - 1000, until: Date.now() + 60000, staff: pilot.staff,
      requiredRole: 'SUPER_ADMIN' });
    await assert.rejects(customerBridge(), /UNAVAILABLE/);
    process.env.CUSTOMER_PILOT_RUN = pin;
    await write({ pilot: { ...pilot, mode: 'STOP' } });
    assert.equal(canRun((await customerBridge())!, user.id, 'search'), false);
    await write();

    // A non-SUPER_ADMIN with a global empty scope remains outside the special branch.
    user.roleIds = [Role.MANAGER];
    user.roles = [Role.MANAGER];
    manager.stationIds = [];
    assert.equal(await auth.resolveCustomerStaff(request, site), undefined);
    user.roleIds = [Role.SUPER_ADMIN, Role.MANAGER];
    user.roles = [Role.SUPER_ADMIN, Role.MANAGER];
    manager.stationIds = ['Other'];

    // A restricted account scope cannot become unrestricted after the SUPER_ADMIN check.
    user.stationIds = ['Other'];
    assert.equal(await auth.resolveCustomerStaff(request, site), undefined);
    user.stationIds = [];

    // A standing pin is bound to the run, station, tenant, approved station and staff.
    assert.notEqual(readStandingSuperAdminPin({ ...scope, ...pilot, run: randomUUID() }), pin);
    assert.notEqual(readStandingSuperAdminPin({ ...scope, ...pilot, station: randomUUID() }), pin);
    assert.notEqual(readStandingSuperAdminPin({ ...scope, ...pilot, tenant: randomUUID() }), pin);
    assert.notEqual(readStandingSuperAdminPin({ ...scope, ...pilot, staff: [...pilot.staff, 'other'] }), pin);
    assert.throws(() => readStandingSuperAdminPin({ ...scope, ...pilot, cupStation: 'other' }));
    assert.throws(() => readStandingSuperAdminPin({ ...scope, ...pilot, origin: 'https://other.invalid' }));
    process.env.CUSTOMER_PILOT_RUN = pilot.run;
    await assert.rejects(customerBridge(), /UNAVAILABLE/);
    process.env.CUSTOMER_PILOT_RUN = pin;
    console.log('PASS standing SUPER_ADMIN no-expiry access, global station scope, UI, revocation and pin separation');
  } finally {
    for (const [key, value] of [
      ['CUSTOMER_BRIDGE_FILE', prior.file], ['CUSTOMER_PILOT_RUN', prior.pin],
      ['ADMIN_AUTH_SECRET', prior.secret], ['ADMIN_AUTH_ENABLED', prior.enabled]
    ] as const) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
    await rm(dir, { recursive: true, force: true });
  }
}
void main().catch(error => { console.error(error); process.exitCode = 1; });
