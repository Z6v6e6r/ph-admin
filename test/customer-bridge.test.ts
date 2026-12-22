import * as assert from 'node:assert/strict';
import { generateKeyPairSync, randomUUID } from 'node:crypto';
import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Request } from 'express';
import { ForbiddenException, NotFoundException } from '@nestjs/common';
import type { AuthService } from '../src/auth/auth.service';
import type { AuthPersistenceService } from '../src/auth/auth-persistence.service';
import { bindCustomerBridge, canRun, customerBridge, readCustomerReply, readShiftPin } from '../src/customers/customer-bridge';
import { lastValueFrom, of } from 'rxjs';
import { CustomerDialogInterceptor } from '../src/customers/customer-dialog.interceptor';
import { MessengerController } from '../src/messenger/messenger.controller';
import { dialogBinding, withDialogSources } from '../src/customers/customer-dialogs';
import type { RequestUser } from '../src/common/rbac/request-user.interface';
import type { StationDialogSummary } from '../src/messenger/messenger.types';
import { CustomersController } from '../src/customers/customers.controller';

async function main() {
  const challenge = () => JSON.stringify({ check: randomUUID() }) + '\n';
  const success = JSON.stringify({ result: { ok: true, data: { version: 3 } } }) + '\n';
  const first = challenge(), second = challenge();
  async function* chunks(data: string) {
    yield data.slice(0, 7);
    yield data.slice(7);
  }
  const receive = (data: string, current = true) => readCustomerReply(
    chunks(data), () => undefined, 'synthetic', async () => current
  );
  const conflict = JSON.stringify({ result: { ok: false, error: 'CUSTOMER_VERSION_CONFLICT' } }) + '\n';
  assert.deepEqual(await receive(first + conflict), { ok: false });
  assert.deepEqual(await receive(first + second + conflict), { ok: false, conflict: true });
  assert.equal((await receive(first + second + success)).ok, true);
  assert.equal((await receive(first + second + success, false)).ok, false);
  await assert.rejects(receive(first + first + success), /INVALID_REPLY/);
  await assert.rejects(receive(first + success), /INVALID_REPLY/);
  await assert.rejects(receive(first + second), /CLOSED/);
  await assert.rejects(receive('x'.repeat(131073)), /CLOSED/);

  const root = await mkdtemp(join(tmpdir(), 'cup-customers-'));
  const original = process.env.CUSTOMER_BRIDGE_FILE;
  const entries: unknown[] = [];
  const controller = new CustomersController({} as AuthService, {
    isEnabled: () => true,
    appendAudit: async (entry: unknown) => { entries.push(entry); }
  } as unknown as AuthPersistenceService);
  const request = { headers: { origin: 'https://cup.invalid', 'x-customer-request': '1' },
    is: () => true } as unknown as Request;
  try {
    delete process.env.CUSTOMER_BRIDGE_FILE;
    assert.equal(await customerBridge(), undefined);
    await assert.rejects(controller.command(request, 'local', { action: 'queue' }), NotFoundException);
    const path = join(root, 'test.json');
    process.env.CUSTOMER_BRIDGE_FILE = path;
    const { privateKey } = generateKeyPairSync('ed25519');
    const config = {
      tenant: randomUUID(), station: randomUUID(), cupStation: 'local', origin: 'https://cup.invalid',
      host: 'localhost', port: 1, serverName: 'service.invalid', ca: 'test', cert: 'test', key: 'test',
      signingKey: privateKey.export({ format: 'pem', type: 'pkcs8' }), peer: 'a'.repeat(64),
      grants: [{ userId: 'operator', actions: ['queue'] }]
    };
    await writeFile(path, JSON.stringify(config), { mode: 0o600 });
    const settings = await customerBridge();
    assert.ok(settings);
    const binding = bindCustomerBridge(settings, async () => undefined);
    const grant = { tenant: config.tenant, station: config.station, cupStation: 'local', userId: 'operator',
      action: 'queue' as const, command: { action: 'queue' as const } };
    assert.equal(await binding.permits(grant), true);
    process.env.CUSTOMER_PILOT_RUN = 'STOP';
    try {
      assert.equal(await customerBridge(), undefined);
      assert.equal(await binding.permits(grant), false);
      assert.equal(canRun(settings,grant.userId,'queue'), false);
      await assert.rejects(controller.command(request, 'local', grant.command), NotFoundException);
      assert.equal(entries.length, 0);
    } finally { delete process.env.CUSTOMER_PILOT_RUN; }
    assert.equal(await binding.permits({ ...grant, station: randomUUID() }), false);
    await assert.rejects(controller.command(request, 'other', grant.command), ForbiddenException);
    const change = { action: 'revoke' as const, id: randomUUID(), commandKey: randomUUID(),
      version: 1, proof: randomUUID(), reason: 'WRONG_PERSON' as const };
    await assert.rejects(controller.command(request, 'local', change), ForbiddenException);
    assert.equal(entries.length, 2);
    for (const value of [change.proof, change.commandKey, change.id]) assert.ok(!JSON.stringify(entries).includes(value));
    const policy = async (actions: string[]) => writeFile(path, JSON.stringify({
      ...config, grants: [{ userId: grant.userId, actions: ['search', 'card', ...actions] }]
    }));
    const launch = { ...grant, action: 'automationRun' as const, command: {
      action: 'automationRun' as const, version: 1, rule: randomUUID(), commandKey: randomUUID()
    } };
    const launchPermissions = ['automationList','events','finance','rights','tasks','taskQueue',
      'automationState','automationRun','taskAdd','taskMove'];
    await policy(launchPermissions);
    assert.equal(await binding.permits(launch), true);
    for (const removed of launchPermissions) {
      await policy(launchPermissions.filter(k => k !== removed));
      assert.equal(await binding.permits(launch), false, removed);
    }
    const write = { ...grant, action: 'noteAdd' as const, command: { action: 'noteAdd' as const, ref: 'Q-17' } };
    const quote = { ...grant, action: 'rights' as const, command: { action: 'rights' as const, id: randomUUID(), checkEvents: true as const } };
    const runId = randomUUID();
    const pilot = {run: runId,station:config.station,until:Date.now()+60000,mode:'READ',staff:[grant.userId]};
    const restrictedActions = ['notes','noteAdd','noteEdit','noteErase','tasks','taskQueue','taskAdd',
      'taskAssign','taskMove','preferences','preferenceEdit','offers','requestOwner',
      'owner.CONTACT','owner.LEVEL','owner.CANCEL','owner.MOVE','owner.RESTORE'] as const;
    const setPilot = async (change: object) => {
      await writeFile(path, JSON.stringify({...config,pilot:{...pilot,...change},grants:[
        {userId:grant.userId,actions:['search','card','overview','facts','lunda',...new Set([...restrictedActions,...launchPermissions])]}
      ]}));
    };
    const prior = process.env.CUSTOMER_PILOT_RUN;
    try {
      process.env.CUSTOMER_PILOT_RUN = runId;
      await assert.rejects(customerBridge(), /UNAVAILABLE/);
      await setPilot({});
      const scoped = bindCustomerBridge((await customerBridge())!,async()=>undefined);
      const readCard = {...grant,action:'card' as const,command:{action:'card' as const,id:randomUUID()}};
      assert.equal(await scoped.permits(readCard),true);
      assert.equal(await scoped.permits(write),false);
      const reading=(await customerBridge())!;
      for(const action of ['lunda','finance','overview','facts','requestOwner','notes','tasks','taskQueue','preferences'] as const)
        assert.equal(canRun(reading,grant.userId,action),false,action);
      await setPilot({mode:'SUPPORT'});
      const supported=(await customerBridge())!;
      for(const action of ['lunda','finance','overview','facts','requestOwner','automationList'] as const)
        assert.equal(canRun(supported,grant.userId,action),false,action);
      assert.equal(await scoped.permits(write),false); // quote references require a separate right
      const plainNote = {...write,command:{action:'noteAdd' as const}};
      assert.equal(await scoped.permits(plainNote),true);
      assert.equal(await scoped.permits(launch),false);
      for (const change of [{staff:[]},{until:Date.now()-1},{mode:'STOP'}]) {
        await setPilot(change);
        assert.equal(await scoped.permits(readCard),false);
        assert.equal(await scoped.permits(plainNote),false);
      }
      for (const change of [{mode:'LIVE'},{station:randomUUID()},{run:randomUUID()},{staff:'operator'}]) {
        await setPilot(change);
        await assert.rejects(customerBridge(),/UNAVAILABLE/);
      }
      const shift = { ...pilot, from:Date.now()-1000, staff:[grant.userId,'manager'] };
      const pin = () => readShiftPin({ ...config, ...shift });
      process.env.CUSTOMER_PILOT_RUN = pin();
      await setPilot(shift);
      const during = (await customerBridge())!;
      assert.equal(canRun(during,grant.userId,'card'),true);
      assert.equal(canRun(during,'manager','card'),false); // roster alone is not a grant
      for (const action of restrictedActions) assert.equal(canRun(during,grant.userId,action),false,action);
      const pinnedRead = bindCustomerBridge(during,async()=>undefined);
      assert.equal(await pinnedRead.permits(readCard),true);
      const strict = { ...shift, requiredRole: 'SUPER_ADMIN' as const };
      await setPilot(strict);
      await assert.rejects(customerBridge(), /UNAVAILABLE/);
      process.env.CUSTOMER_PILOT_RUN = readShiftPin({ ...config, ...strict });
      const strictBridge = (await customerBridge())!;
      assert.equal(bindCustomerBridge(strictBridge, async()=>undefined).requiredRole, 'SUPER_ADMIN');
      assert.ok(canRun(strictBridge,grant.userId,'card'));
      for (const action of restrictedActions) assert.equal(canRun(strictBridge,grant.userId,action),false,action);
      for (const invalid of [shift, {...strict,from:undefined}, {...strict,mode:'SUPPORT'},
        {...strict,requiredRole:'MANAGER'}, {...strict,staff:['other']}]) {
        await setPilot(invalid);
        await assert.rejects(customerBridge(), /UNAVAILABLE/);
      }
      await writeFile(path, JSON.stringify({ ...config, pilot:shift, requiredRole:'SUPER_ADMIN' }));
      await assert.rejects(customerBridge(), /UNAVAILABLE/);
      process.env.CUSTOMER_PILOT_RUN = pin();
      await setPilot({...shift,mode:'STOP'});
      assert.equal(await pinnedRead.permits(readCard),false);
      for (const change of [{mode:'SUPPORT'}, {staff:[...shift.staff,'other']}, {from:shift.from-1},
        {until:shift.until+1}, {run:randomUUID()}, {from:undefined}]) {
        await setPilot({...shift,...change});
        await assert.rejects(customerBridge(),/UNAVAILABLE/);
      }
      for (const change of [{station:randomUUID()},{tenant:randomUUID()},{cupStation:'other'},{origin:'https://other.invalid'}]) {
        await writeFile(path, JSON.stringify({...config,...change,pilot:{...shift,station:change.station ?? config.station}}));
        await assert.rejects(customerBridge(),/UNAVAILABLE/);
      }
      for (const change of [{from:Date.now()+30000}, {from:Date.now()-30000,until:Date.now()-1}]) {
        process.env.CUSTOMER_PILOT_RUN = readShiftPin({...config,...shift,...change});
        await setPilot({...shift,...change});
        assert.equal(canRun((await customerBridge())!,grant.userId,'search'),false);
      }
      process.env.CUSTOMER_PILOT_RUN = runId;
      await setPilot(shift);
      await assert.rejects(customerBridge(),/UNAVAILABLE/);
    } finally {
      if (prior === undefined) delete process.env.CUSTOMER_PILOT_RUN;
      else process.env.CUSTOMER_PILOT_RUN = prior;
    }
    await policy(['noteAdd', 'rights']);
    assert.equal(await binding.permits(write), false);
    assert.equal(await binding.permits(quote), false);
    await policy(['noteAdd', 'notes', 'rights', 'events']);
    assert.equal(await binding.permits(write), true);
    assert.equal(await binding.permits(quote), true);
    await policy(['noteAdd', 'notes']);
    assert.equal(await binding.permits(write), false);
    const lunda = { ...grant, action: 'lunda' as const, command: { action: 'lunda' as const, id: randomUUID(), userId: null, money: true as const } };
    const plan = { ...grant, action: 'offers' as const, command: { action: 'offers' as const, kind: 'CONTACT' as const, id: randomUUID(), source: randomUUID() } };
    await policy(['lunda', 'offers', 'preferences']);
    assert.equal(await binding.permits(lunda), false);
    assert.equal(await binding.permits(plan), false);
    await policy(['lunda', 'finance', 'offers', 'preferences', 'owner.CONTACT']);
    assert.equal(await binding.permits(lunda), true);
    assert.equal(await binding.permits(plan), true);
    await policy(['offers', 'owner.CONTACT']);
    assert.equal(await binding.permits(plan), false);
    const readPanel = { ...grant, action: 'analytics' as const, command: { action:'analytics' as const, period:30 as const } };
    const permissions = ['analytics','finance','events','activities','lunda'];
    for (const omitted of permissions) {
      await policy(permissions.filter(k => k !== omitted));
      assert.equal(await binding.permits(readPanel), false);
    }
    await policy([...permissions,'networkAnalytics']);
    assert.equal(await binding.permits(readPanel), true);
    assert.equal(await binding.permits({ ...grant, action: 'networkAnalytics', command: { action:'networkAnalytics', period:30 } }), false);
    const staff: RequestUser = { authSource: 'token', id: 'operator', roles: [], roleIds: ['SUPPORT'], stationIds: ['local'],
      permissions: ['dialogs:read'], connectorRoutes: ['MAX_BOT'] };
    const dialog = { threadId: 'demo', clientId: 'fixture', stationId: 'local', connector: 'MAX_BOT',
      customerSourceId: randomUUID() } as StationDialogSummary & { customerSourceId: string };
    const decorate = async (viewer: RequestUser | undefined = staff, row = dialog, matches = true) =>
      (await withDialogSources([row], staff, request, { resolveCustomerStaff: async () => viewer }, () => matches))[0]?.customerSourceId;
    assert.equal(await decorate(), undefined);
    const link = { binding: dialogBinding(config, dialog), sourceId: randomUUID(), expiresAt: Date.now() + 60000 };
    const indexed = { ...config, grants: [{ userId: staff.id, actions: ['card', 'search'] }], dialogSources: [link] };
    await writeFile(path, JSON.stringify(indexed));
    assert.equal(await decorate(), link.sourceId);
    try {
      process.env.CUSTOMER_PILOT_RUN = runId;
      const mode = (mode: string) => writeFile(path, JSON.stringify({
        ...indexed, pilot: { ...pilot, mode, staff: [staff.id], until: Date.now() + 60000 }
      }));
      for (const change of ['STOP', 'READ', 'removeLink']) {
        await mode('SUPPORT');
        assert.equal(await decorate(), link.sourceId);
        const rows = await withDialogSources([dialog], staff, request, { resolveCustomerStaff: async () => {
          if (change === 'removeLink') await writeFile(path, JSON.stringify({ ...indexed, dialogSources: [], pilot }));
          else await mode(change);
          return staff;
        } }, () => true);
        assert.equal(rows[0]?.customerSourceId, undefined, change);
      }
    } finally {
      if (prior === undefined) delete process.env.CUSTOMER_PILOT_RUN;
      else process.env.CUSTOMER_PILOT_RUN = prior;
      await writeFile(path, JSON.stringify(indexed));
    }
    assert.equal(await decorate({ ...staff, id: 'other' }), undefined);
    assert.equal(await decorate({ ...staff, authSource: 'headers' }), undefined);
    assert.equal(await decorate({ ...staff, connectorRoutes: ['TG_BOT'] }), undefined);
    assert.equal(await decorate(staff, dialog, false), undefined);
    let legacy = false;
    let route = 'EMAIL';
    const interceptor = new CustomerDialogInterceptor(
      { resolveCustomerStaff: async () => staff } as unknown as AuthService,
      { getThreadById: () => {
        if (legacy) return { ...dialog, id: dialog.threadId };
        throw new NotFoundException();
      } } as never,
      { getDialogSummary: () => ({ ...dialog, dialogId: dialog.threadId, connector: route }) } as never);
    const getRows = async (updates: boolean) => {
      const http = { getRequest: () => ({ ...request, user: staff }),
        getResponse: () => ({ setHeader: (_: string, value: string) => assert.match(value, /no-store/) }) };
      const context = { getType: () => 'http', getClass: () => MessengerController, switchToHttp: () => http,
        getHandler: () => updates ? MessengerController.prototype.listDialogUpdates : MessengerController.prototype.listDialogs };
      const rows = [dialog];
      const result = await lastValueFrom(interceptor.intercept(context as never,
        { handle: () => of(updates ? { dialogs: rows, hasMore: false } : rows) }));
      return (Array.isArray(result) ? result : (result as { dialogs: typeof rows }).dialogs)[0].customerSourceId;
    };
    assert.equal(await getRows(false), undefined);
    route = 'MAX_BOT';
    assert.equal(await getRows(false), undefined);
    legacy = true;
    assert.equal(await getRows(false), link.sourceId);
    assert.equal(await getRows(true), link.sourceId);
    assert.equal(await decorate({ ...staff, permissionStationScopes: { 'dialogs:read': [] } }), undefined);
    for (const change of [{ clientId: 'other' }, { stationId: 'other' }, { currentStationId: 'other' }, { threadId: 'other' }])
      assert.equal(await decorate(staff, { ...dialog, ...change }), undefined);
    await writeFile(path, JSON.stringify({ ...indexed, dialogSources: [link, { ...link, sourceId: randomUUID() }] }));
    assert.equal(await decorate(), undefined);
    await writeFile(path, JSON.stringify({ ...indexed, dialogSources: [{ ...link, expiresAt: 1 }] }));
    assert.equal(await decorate(), undefined);
    await writeFile(path, JSON.stringify({ ...config, grants: [] }));
    assert.equal(await binding.permits(grant), false);
    await chmod(path, 0o644);
    await assert.rejects(customerBridge(), /UNAVAILABLE/);
  } finally {
    if (original === undefined) delete process.env.CUSTOMER_BRIDGE_FILE;
    else process.env.CUSTOMER_BRIDGE_FILE = original;
    await rm(root, { force: true, recursive: true });
  }
  console.log('Customer bridge grant, scope, frame and command key checks passed');
}
void main().catch(error => { console.error(error); process.exitCode = 1; });
