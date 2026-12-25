import 'reflect-metadata';
import * as assert from 'node:assert/strict';
import { generateKeyPairSync, randomUUID } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Request, Response } from 'express';
import type { AuthPersistenceService } from '../src/auth/auth-persistence.service';
import { AuthService } from '../src/auth/auth.service';
import { Role } from '../src/common/rbac/role.enum';
import { bindCustomerBridge, customerBridge, readShiftPin } from '../src/customers/customer-bridge';
import { runCustomerOperation } from '../src/customers/customer-delegation';
import { UiController } from '../src/ui/ui.controller';

async function main() {
  const dir = await mkdtemp(join(tmpdir(), 'cup-super-read-'));
  try {
    const site = 'Lyubertsy';
    const user = { id: 'synthetic', login: 'synthetic', password: randomUUID(), active: true,
      roleIds: [Role.SUPER_ADMIN, Role.MANAGER], roles: [Role.SUPER_ADMIN], stationIds: [site], connectorRoutes: [] };
    const admin = { id: Role.SUPER_ADMIN, name: 'Super', permissions: ['*'], stationIds: [site] };
    const manager = { id: Role.MANAGER, name: 'Manager', permissions: ['*'], stationIds: [site] };
    const store = { isConfigured: () => true, isEnabled: () => true, ensureConnected: async () => true,
      loadUsers: async () => [user], findUserById: async () => user, loadRoles: async () => [admin, manager],
      appendAudit: async () => undefined, seedRoles: async () => undefined, seedUsers: async () => undefined };
    process.env.ADMIN_AUTH_SECRET = randomUUID();
    process.env.ADMIN_AUTH_ENABLED = 'true';
    const auth = new AuthService(store as unknown as AuthPersistenceService);
    await auth.onModuleInit();
    const { accessToken } = await auth.login(user.login, user.password);
    const request = { headers: { authorization: 'Bearer ' + accessToken }, protocol: 'https',
      get: () => 'cup.invalid', originalUrl: '/api/ui/admin' } as unknown as Request;
    const station = randomUUID();
    const pilot = { run: randomUUID(), station, staff: [user.id], from: Date.now()-1000,
      until: Date.now()+60000, mode: 'READ', requiredRole: 'SUPER_ADMIN' as const };
    const config = { tenant: randomUUID(), station, cupStation: site, origin: 'https://cup.invalid',
      host: 'localhost', port: 1, serverName: 'service.invalid', ca: 'test', cert: 'test', key: 'test',
      signingKey: generateKeyPairSync('ed25519').privateKey.export({ format: 'pem', type: 'pkcs8' }),
      peer: 'a'.repeat(64), pilot, grants: [{ userId: user.id, actions: ['search','card','history'] }] };
    const path = join(dir, 'config.json');
    await writeFile(path, JSON.stringify(config), { mode: 0o600 });
    process.env.CUSTOMER_PILOT_RUN = readShiftPin({ ...config, ...pilot });
    process.env.CUSTOMER_BRIDGE_FILE = path;
    const ui = new UiController(auth);
    const panel = async (visible: boolean) => {
      let html = '';
      const response = { setHeader() { return this; }, send(s: string) { html = s; } } as unknown as Response;
      await ui.adminPanel(request, response, {});
      const match = html.match(/window\.__PHAB_ADMIN_CONFIG__ = (\{.*\});/);
      assert.ok(match);
      const result = JSON.parse(match[1]);
      assert.equal(result.customerStation, visible ? site : undefined);
      assert.equal(html.includes('/api/client-script/customers.js'), visible);
      if (visible) assert.deepEqual(result.customerActions, ['search','card','directoryOnly']);
    };
    const events: string[] = [];
    let demoteOnIssue = false;
    const demote = () => { user.roleIds = [Role.MANAGER]; user.roles = [Role.MANAGER]; };
    const binding = bindCustomerBridge((await customerBridge())!, async e => {
      events.push(e.result);
      if (e.result === 'issued' && demoteOnIssue) demote();
    });
    const card = { action:'card' as const, id: randomUUID() };
    const denied = () => assert.rejects(runCustomerOperation(auth,request,binding,card,
      async () => assert.fail('denied command reached transport')), /CUSTOMER_ACCESS_DENIED/);
    await panel(true);
    await runCustomerOperation(auth, request, binding, card, async (signed, check) => {
      assert.ok(await check(signed));
      demote(); // Stored legacy roles and the token still claim SUPER_ADMIN.
      assert.equal(await check(signed), false);
    });
    assert.deepEqual(events, ['issued','denied']);
    await denied();
    await panel(false);
    user.roleIds = [Role.SUPER_ADMIN, Role.MANAGER];
    user.roles = [Role.SUPER_ADMIN, Role.MANAGER];
    admin.stationIds = ['Other'];
    await denied(); // Manager has the correct station but is not the authorizing role.
    admin.stationIds = [];
    manager.stationIds = ['Other'];
    await denied(); // The original intersection is empty.
    manager.stationIds = [site];
    user.stationIds = [];
    // A globally scoped current SUPER_ADMIN keeps the CUP meaning of an empty station scope.
    await panel(true);
    await runCustomerOperation(auth,request,binding,card, async (signed, check) => {
      assert.ok(await check(signed));
    });
    assert.equal(events.at(-1), 'issued');
    user.stationIds = [site];
    admin.permissions = [];
    await denied();
    admin.permissions = ['*'];
    demoteOnIssue = true;
    await denied();
    assert.deepEqual(events.slice(-2), ['issued','denied']);
    console.log('PASS SUPER_ADMIN session, UI, scopes, stale roles, demotion and audit');
  } finally {
    await rm(dir, { recursive:true, force:true });
  }
}
void main().catch(error => { console.error(error); process.exitCode = 1; });
