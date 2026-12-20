import * as assert from 'node:assert/strict';
import { generateKeyPairSync, randomUUID, verify } from 'node:crypto';
import type { Request } from 'express';
import { AuthService } from '../src/auth/auth.service';
import type { AuthPersistenceService } from '../src/auth/auth-persistence.service';
import { Role } from '../src/common/rbac/role.enum';
import { runCustomerOperation } from '../src/customers/customer-delegation';

async function main() {
  process.env.ADMIN_AUTH_SECRET = randomUUID();
  process.env.ADMIN_AUTH_ENABLED = 'true';
  const user = { id: 'test-operator', login: 'test-operator', password: randomUUID(), active: true,
    roleIds: [Role.SUPPORT], stationIds: ['local'], connectorRoutes: [] };
  let online = true;
  const store = {
    isConfigured: () => true, isEnabled: () => online, ensureConnected: async () => online,
    loadUsers: async () => [user], findUserById: async () => user,
    loadRoles: async () => [{ id: Role.SUPPORT, name: 'Support', permissions: ['dialogs:read'], stationIds: ['local'] }],
    appendAudit: async () => undefined, seedRoles: async () => undefined, seedUsers: async () => undefined
  };
  const auth = new AuthService(store as unknown as AuthPersistenceService);
  await auth.onModuleInit();
  const { accessToken } = await auth.login(user.login, user.password);
  const request = { headers: { authorization: 'Bearer ' + accessToken } } as Request;
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const log: unknown[] = [];
  let allowed = true;
  const tenant = randomUUID(), station = randomUUID();
  const binding: Parameters<typeof runCustomerOperation>[2] = {
    tenant, station, cupStation: 'local', key: privateKey,
    audit: async entry => { log.push(entry); },
    permits: async scope => allowed && scope.tenant === tenant && scope.station === station &&
      scope.userId === user.id && scope.cupStation === 'local' && scope.action === 'history'
  };
  const command = { action: 'history' as const, id: randomUUID() };
  const reject = (req = request, input: unknown = command) =>
    assert.rejects(runCustomerOperation(auth, req, binding, input as typeof command,
      async () => assert.fail('denied command reached receiver')), /CUSTOMER_ACCESS_DENIED/);
  await reject({ headers: { 'x-user-id': user.id, 'x-user-roles': 'SUPER_ADMIN' } } as unknown as Request);
  await reject(request, { action: 'attachment', id: command.id });
  await reject(request, { ...command, id: [command.id] });
  await reject(request, { ...command, station });
  await reject(request, { action: 'queue' });
  user.stationIds = ['other'];
  await reject();
  user.stationIds = ['local'];
  user.active = false;
  await reject();
  user.active = true;
  online = false;
  await reject();
  online = true;
  await runCustomerOperation(auth, request, binding, command, async (signed, check) => {
    const [data, signature] = signed.split('.');
    assert.ok(verify(null, Buffer.from(data), publicKey, Buffer.from(signature, 'base64url')));
    const claims = JSON.parse(Buffer.from(data, 'base64url').toString());
    assert.equal(claims.station, station);
    assert.equal(claims.tenant, tenant);
    assert.deepEqual(claims.command, command);
    assert.equal(claims.expires - claims.issued, 15000);
    assert.equal(await check(signed), true);
    assert.equal(await check(signed + 'x'), false);
    allowed = false;
    assert.equal(await check(signed), false);
  });
  assert.equal(log.length, 11);
  const audited: string[] = [];
  allowed = true;
  await assert.rejects(runCustomerOperation(auth, request, {
    ...binding, audit: async entry => { audited.push(entry.result); allowed = false; }
  }, command, async () => assert.fail('transport after revocation')), /CUSTOMER_ACCESS_DENIED/);
  assert.deepEqual(audited, ['issued', 'denied']);
  allowed = true;
  await reject(request, { action: 'diagnostics' });
  for (const action of ['activities', 'sport', 'rights', 'finance']) await reject(request, { action, id: command.id });
  const reader = { ...binding, permits: async () => true };
  const card = { id: command.id, source: randomUUID() };
  const rule = randomUUID();
  const search = {action:'search' as const,query:'PAY-301'};
  await runCustomerOperation(auth,request,{...reader,directoryOnly:true},search,async signed=>{
    const claims=JSON.parse(Buffer.from(signed.split('.')[0],'base64url').toString());
    assert.deepEqual(claims.command,{...search,directoryOnly:true});
  });
  await assert.rejects(runCustomerOperation(auth,request,reader,{...search,directoryOnly:false} as typeof search,
    async()=>assert.fail('untrusted search flag')),/CUSTOMER_ACCESS_DENIED/);
  const spec = { kind:'FAILURE',name:'Сбой записи',assignee:'TEAM',threshold:3,minutes:15,daily:5,delay:0,
    from:'2026-03-01T00:00:00.000Z',until:'2026-03-15T00:00:00.000Z' };
  const draft = { action:'automationSave',rule,version:0,spec,commandKey:randomUUID() };
  const add = { ...card, action: 'noteAdd', body: 'Проверить цену', category: 'PRICE', visibility: 'TEAM',
    pin: null, commandKey: randomUUID(), ref: 'Q-17' };
  for (const data of [draft,{action:'automationList'},{action:'automationPreview',spec},
    {action:'automationState',change:'PUBLISH',rule,version:1,commandKey:randomUUID()},
    {action:'automationRun',rule,version:2,commandKey:randomUUID()},
    {action:'automationPauseAll',commandKey:randomUUID()},
    ...['activities', 'sport', 'rights', 'finance'].map(action => ({ action, id: command.id, after: 'safe_cursor' })),
    { action: 'lunda', id: card.source, userId: null, offset: 0, money: true },
    { action: 'offers', ...card, kind: 'CANCEL' },
    { action: 'requestOwner', ...card, kind: 'CONTACT', plan: randomUUID(), commandKey: randomUUID(), reason: 'CUSTOMER_REQUEST' },
    add, { action: 'notes', ...card, includeQuotes: true }, { action: 'taskQueue' },
    { action: 'tasks', ...card, offset: 20 }, { action: 'preferences', ...card },
    { action: 'rights', id: command.id, checkEvents: true },
    { action: 'facts', id: command.id, days: 90 }, { action: 'incidents', id: command.id },
    { action: 'overview', id: command.id, days: 7 }, { action: 'events', id: command.id, filters: { code: 'BOOKED' } },
    { action: 'search', query: '', level: 'C+', activity: 'ACTIVE', channel: 'WIDGET' }, { action: 'diagnostics' }]) {
    await runCustomerOperation(auth, request, reader, data as unknown as typeof command, async (value, check) => assert.equal(await check(value), true));
  }
  for (const data of [{...draft,spec:{...spec,sql:'private'}},{...draft,spec:{...spec,kind:'REFUND'}},
    {...draft,spec:{...spec,recipient:'guest'}},{...draft,spec:{...spec,daily:101}},{...draft,station},
    {action:'automationState',rule,version:0,change:'PUBLISH',commandKey:randomUUID()},
    {action:'automationPreview',spec,send:true},{action:'automationRun',rule,version:1},
    { action: 'overview', id: command.id, days: 365 }, { action: 'facts', id: command.id, days: 30, station },
    { action: 'events', id: command.id, filters: { station } }, { action: 'search', query: '', entitlement: ['X'] },
    { action: 'finance', id: command.id, station }, { action: 'sport', id: command.id, after: '!' },
    { action: 'rights', id: command.id, grant: 'staff' }, { action: 'activities', id: command.id, commandKey: command.id },
    { action: 'lunda', id: card.source, userId: null, money: 'true' },
    { action: 'lunda', id: card.source, userId: null, station },
    { action: 'offers', ...card, kind: 'PAYMENT' },
    { action: 'requestOwner', ...card, kind: 'CONTACT', plan: randomUUID(), commandKey: randomUUID(), reason: 'CUSTOMER_REQUEST', phone: 'raw' },
    { ...add, visibility: 'PUBLIC' }, { ...add, body: 'Номер 123 4567' }, { ...add, ref: 'Z-590' },
    { ...add, recipient: 'CLIENT' }, { ...add, commandKey: undefined }, { action: 'tasks', ...card, team: randomUUID() },
    { action: 'notes', ...card, item: randomUUID(), query: 'Архив' }, { action: 'notes', ...card, query: 'secret@example.invalid' },
    { action: 'diagnostics', id: command.id }]) {
    await assert.rejects(runCustomerOperation(auth, request, reader, data as unknown as typeof command,
      async () => assert.fail('invalid filter reached receiver')), /CUSTOMER_ACCESS_DENIED/);
  }
  assert.ok(!JSON.stringify(log).includes(add.body));
  const captured = { ...binding, permits: async () => {
    captured.station = randomUUID();
    return true;
  }};
  await runCustomerOperation(auth, request, captured, command, async signed => {
    const data = signed.split('.')[0];
    assert.equal(JSON.parse(Buffer.from(data, 'base64url').toString()).station, station);
  });
  for (const value of [user.login, user.password, accessToken, command.id]) {
    assert.ok(!JSON.stringify(log).includes(value));
  }
  console.log('Customer delegation checks passed');
}
void main().catch(error => { console.error(error); process.exitCode = 1; });
