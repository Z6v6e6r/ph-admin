import 'reflect-metadata';
import * as assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, randomBytes, randomUUID, sign } from 'node:crypto';
import { test } from 'node:test';
import {
  Logger,
  NotFoundException,
  UnauthorizedException,
  ServiceUnavailableException
} from '@nestjs/common';
import { Lk2PlayerCardController } from '../src/lk-identity/lk2-player-card.controller';
import { signature } from '../src/lk-identity/player-card-protocol';
import { VivaAdminService } from '../src/integrations/viva/viva-admin.service';
import { playerAccount } from '../src/integrations/viva/viva-player-card';

const key = randomBytes(32).toString('base64url');
const account = {
  baseUrl: 'https://api.vivacrm.ru',
  tokenUrl: 'https://kc.vivacrm.ru/realms/prod/protocol/openid-connect/token',
  clientId: 'fixture-app',
  username: 'fixture-user',
  password: 'fixture-password'
};
const pin = createHash('sha256')
  .update(JSON.stringify([account.clientId, account.username]))
  .digest('hex');
const phone = '+79990000001';
const client = { id: randomUUID(), phone: phone.slice(1), deleted: false };
const page = {
  content: [client],
  first: true,
  last: true,
  size: 2,
  empty: false,
  number: 0,
  totalElements: 1,
  numberOfElements: 1,
  totalPages: 1
};
function challenge(id: string, expires = Date.now() + 10000) {
  const binding = signature(key, 'binding', 'tenant', 'actor', 'session', randomUUID(), phone);
  return { binding, expires, proof: signature(key, 'challenge', id, binding, expires) };
}
function ticket(api: Lk2PlayerCardController) {
  const id = randomUUID(),
    start = challenge(id);
  const { nonce, proof } = api.challenge(id, start);
  assert.equal(proof, signature(key, 'ticket', id, start.binding, start.expires, nonce));
  return {
    id,
    start,
    body: {
      nonce,
      phone,
      proof: signature(key, 'resolve', id, start.binding, start.expires, nonce, phone)
    }
  };
}

test('signed two-step OTP delegation and strict Viva reads', async (t) => {
  const logs: string[] = [];
  t.mock.method(Logger.prototype, 'log', (v: unknown) => logs.push(JSON.stringify(v)));
  t.mock.method(Logger.prototype, 'warn', (v: unknown) => logs.push(JSON.stringify(v)));
  const old = process.env;
  process.env = {
    ...old,
    VIVA_ADMIN_API_BASE_URL: account.baseUrl,
    VIVA_ADMIN_TOKEN_URL: account.tokenUrl,
    VIVA_ADMIN_CLIENT_ID: account.clientId,
    VIVA_ADMIN_USERNAME: account.username,
    VIVA_ADMIN_PASSWORD: account.password,
    VIVA_ADMIN_API_TOKEN: '',
    MONGODB_URI: ''
  };
  t.after(() => {
    process.env = old;
  });
  delete process.env.CUP_PLAYER_LOOKUP_SECRET;
  delete process.env.CUP_PLAYER_LOOKUP_ORGANIZATION_IDS;
  const api = new Lk2PlayerCardController(new VivaAdminService());
  const id = randomUUID();
  assert.throws(() => api.challenge(id, challenge(id)), NotFoundException);
  process.env.CUP_PLAYER_LOOKUP_SECRET = key;
  process.env.CUP_PLAYER_LOOKUP_ACCOUNT_SHA256 = pin;
  process.env.CUP_PLAYER_LOOKUP_BINDING = 'other:local-padel';
  assert.throws(() => api.challenge(id, challenge(id)), NotFoundException);
  process.env.CUP_PLAYER_LOOKUP_BINDING = 'iSkq6G:local-padel';
  process.env.LK_IDENTITY_EXPECTED_TENANT_KEY = 'iSkq6G';
  process.env.PADLHUB_PLAYER_LEVEL_PROJECTION_TENANT_KEY = 'local-padel';
  process.env.CUP_PLAYER_LOOKUP_ORGANIZATION_ID = 'fixture-org';
  const sent: string[] = [];
  let result: unknown = page;
  let card: unknown = client;
  t.mock.method(globalThis, 'fetch', async (input: URL | string, init: RequestInit) => {
    const url = new URL(input);
    sent.push(url.pathname);
    assert.equal(init.redirect, 'error');
    assert.ok(init.signal);
    if (url.href === account.tokenUrl) {
      assert.equal(init.method, 'POST');
      return Response.json({ access_token: 'synthetic-bearer', expires_in: 60 });
    }
    assert.equal(init.method, 'GET');
    assert.equal(url.origin, account.baseUrl);
    assert.equal(new Headers(init.headers).get('Authorization'), 'Bearer synthetic-bearer');
    if (url.pathname === '/api/v1/clients') {
      assert.equal(url.search, '?phone=' + phone.slice(1) + '&page=0&size=2');
      return Response.json(result);
    }
    assert.equal(url.pathname, '/api/v1/clients/' + client.id);
    return Response.json(card);
  });
  assert.throws(() => api.challenge(id, challenge(id, Date.now() - 1)), UnauthorizedException);
  assert.throws(() => api.challenge(id, { ...challenge(id), tenant: 'other' }), UnauthorizedException);
  assert.throws(() => api.challenge(id, challenge(randomUUID())), UnauthorizedException);
  assert.throws(
    () => api.challenge(id, { ...challenge(id), proof: '0'.repeat(64) }),
    UnauthorizedException
  );
  const good = ticket(api);
  await assert.rejects(
    api.resolve(good.id, { ...good.body, phone: '+79990000002' }),
    UnauthorizedException
  );
  await assert.rejects(
    api.resolve(good.id, { ...good.body, clientId: client.id }),
    UnauthorizedException
  );
  await assert.rejects(api.resolve(id, good.body), UnauthorizedException);
  await assert.rejects(
    new Lk2PlayerCardController(new VivaAdminService()).resolve(good.id, good.body),
    UnauthorizedException
  );
  assert.equal(sent.length, 0);
  const pending = api.resolve(good.id, good.body);
  const parallel = ticket(api);
  const concurrent = api.resolve(parallel.id, parallel.body);
  await assert.rejects(api.resolve(good.id, good.body), UnauthorizedException);
  assert.deepEqual(await pending, {
    kind: 'MATCHED',
    providerClientId: client.id,
    proof: signature(
      key,
      'result',
      good.id,
      good.start.binding,
      good.start.expires,
      good.body.nonce,
      'MATCHED',
      client.id
    )
  });
  assert.equal((await concurrent).kind, 'MATCHED');
  assert.equal(sent.length, 5);
  assert.equal(sent.filter((path) => path.includes('openid-connect/token')).length, 1);
  async function lookup() {
    const next = ticket(api);
    return api.resolve(next.id, next.body);
  }
  result = { content: [], totalElements: 0 };
  assert.equal((await lookup()).kind, 'NOT_FOUND');
  for (result of [
    { ...page, content: [client, client] },
    { ...page, last: false },
    { ...page, totalElements: 2 },
    { ...page, content: [{ ...client, phone: '89990000002' }] },
    { ...page, content: [{ ...client, deleted: undefined }] }
  ]) {
    assert.equal((await lookup()).kind, 'AMBIGUOUS');
  }
  result = page;
  for (card of [
    { ...client, organizationId: 'other' },
    { ...client, organization: { id: 'other' } },
    { ...client, organizations: ['fixture-org', 'other'] },
    { ...client, tenantKey: 'other' },
    { ...client, deleted: true },
    { ...client, deleted: undefined },
    { ...client, id: randomUUID() },
    { ...client, phone: '89990000002' }
  ]) {
    assert.equal((await lookup()).kind, 'AMBIGUOUS');
  }
  const count = sent.length;
  assert.equal(playerAccount(account), pin);
  for (const config of [
    { ...account, username: 'different' },
    { ...account, tokenUrl: 'https://example.invalid' },
    { ...account, baseUrl: 'https://example.invalid' },
    { ...account, staticToken: 'fixture' }
  ]) {
    assert.notEqual(playerAccount(config), pin);
  }
  assert.equal(sent.length, count);
  process.env.CUP_PLAYER_LOOKUP_ACCOUNT_SHA256 = '0'.repeat(64);
  await assert.rejects(lookup(), ServiceUnavailableException);
  assert.equal(sent.length, count);
  process.env.CUP_PLAYER_LOOKUP_ACCOUNT_SHA256 = pin;
  card = { ...client, organization: { id: 'fixture-org' }, tenantKey: 'iSkq6G' };
  assert.equal((await lookup()).kind, 'MATCHED');
  result = null;
  for (let i = 0; i < 3; i++) await assert.rejects(lookup(), ServiceUnavailableException);
  assert.throws(() => ticket(api), ServiceUnavailableException);
  for (const value of [phone.slice(1), client.id, key, 'synthetic-bearer', account.password])
    assert.ok(!logs.join('').includes(value));
});

// Fixed vectors calculated independently from the wire contract. Keep in both repositories.
test('matches the LK2 / CUP v1 signature vectors', () => {
  const fixtureKey = Buffer.from(Array.from({ length: 32 }, (_, i) => i)).toString('base64url');
  const id = '11111111-1111-4111-8111-111111111111';
  const expires = 1700000000000;
  const nonce = 'a'.repeat(64);
  const number = '+79990000001';
  const binding = signature(fixtureKey, 'binding', 'tenant', 'actor', 'session', 'otp', number);
  const actual = [
    binding,
    signature(fixtureKey, 'challenge', id, binding, expires),
    signature(fixtureKey, 'ticket', id, binding, expires, nonce),
    signature(fixtureKey, 'resolve', id, binding, expires, nonce, number),
    signature(fixtureKey, 'result', id, binding, expires, nonce, 'MATCHED', id),
    signature(fixtureKey, 'result', id, binding, expires, nonce, 'AMBIGUOUS', ''),
    signature(fixtureKey, 'result', id, binding, expires, nonce, 'NOT_FOUND', '')
  ];
  assert.deepEqual(actual, [
    'af1b24d9033d722a24cf67bcd34aeed51343921dfb8c5a45ad5b49c36810f4a3',
    '8a29cfe3d973c9f1f1ea7af0ca8905354dfe1d5af4cebab0c16eed10429fa823',
    'ef217ac0d7c9a1c17fd0bd8a205877160d4f55174958506f1ad07bf87aeba734',
    'ce43861f67945b81568c7024408b64f042db5fe1089f8e640abdbd3d15dcb2ef',
    '1aa72211dec9405ddb4fb950b2caa7e86326cc1b8205bd2f97d18fef43884262',
    'd8e8ae321c57af3ecf06c9a45c1378b3f3fa1fdfe80a6e77a421c9acdde140bf',
    'b56a4a13116f062e9dfa7e9fd3b8b2566fc3d5aaf6f849bb93b347dfa85b6cc5'
  ]);
});

test('shared directory requires a signed tenant and the exact approved organizations before sending a phone', async t => {
  const old = process.env;
  const ids = Array.from({ length: 6 }, () => randomUUID());
  process.env = {
    ...old,
    VIVA_ADMIN_API_BASE_URL: account.baseUrl,
    VIVA_ADMIN_TOKEN_URL: account.tokenUrl,
    VIVA_ADMIN_CLIENT_ID: account.clientId,
    VIVA_ADMIN_USERNAME: account.username,
    VIVA_ADMIN_PASSWORD: account.password,
    VIVA_ADMIN_API_TOKEN: '',
    MONGODB_URI: '',
    CUP_PLAYER_LOOKUP_SECRET: key,
    CUP_PLAYER_LOOKUP_ACCOUNT_SHA256: pin,
    CUP_PLAYER_LOOKUP_BINDING: 'iSkq6G:local-padel',
    LK_IDENTITY_EXPECTED_TENANT_KEY: 'iSkq6G',
    PADLHUB_PLAYER_LEVEL_PROJECTION_TENANT_KEY: 'local-padel'
  };
  t.after(() => { process.env = old; });
  t.mock.method(Logger.prototype, 'log', () => {});
  t.mock.method(Logger.prototype, 'warn', () => {});
  delete process.env.CUP_PLAYER_LOOKUP_ORGANIZATION_ID;
  const controller = () => new Lk2PlayerCardController(new VivaAdminService());
  for (const list of ['', '*', ids.slice(1).join(','), [...ids, randomUUID()].join(','),
    [...ids.slice(1), ids[1]].join(','), [...ids.slice(1), 'not-an-id'].join(',')]) {
    process.env.CUP_PLAYER_LOOKUP_ORGANIZATION_IDS = list;
    assert.throws(() => ticket(controller()), NotFoundException);
  }
  process.env.CUP_PLAYER_LOOKUP_ORGANIZATION_IDS = ids.join(',');
  process.env.CUP_PLAYER_LOOKUP_ORGANIZATION_ID = ids[0];
  assert.throws(() => ticket(controller()), NotFoundException);
  delete process.env.CUP_PLAYER_LOOKUP_ORGANIZATION_ID;
  const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const jwk = { ...publicKey.export({ format: 'jwk' }), alg: 'RS256', use: 'sig', kid: 'example' };
  const now = Math.floor(Date.now() / 1000);
  const claims = { tenant_key: 'iSkq6G', azp: account.clientId, typ: 'Bearer', sub: randomUUID(),
    iss: 'https://kc.vivacrm.ru/realms/prod', iat: now, exp: now + 600, aud: ['account'] };
  const jwt = (changes = {}, alg = 'RS256') => {
    const data = [{ alg, kid: jwk.kid, typ: 'JWT' }, { ...claims, ...changes }]
      .map(x => Buffer.from(JSON.stringify(x)).toString('base64url')).join('.');
    return data + '.' + sign('RSA-SHA256', Buffer.from(data), privateKey).toString('base64url');
  };
  const studios = [...ids, ids[0]].map(id => ({ id: randomUUID(), organization: { id, franchise: false } }));
  const inventory = { ...page, content: studios, size: 100, totalElements: 7, numberOfElements: 7 };
  let directory: unknown = inventory;
  let token = jwt();
  let keys = [jwk];
  let search: unknown = page;
  let card: unknown = client;
  let searches = 0;
  let enumerations = 0;
  t.mock.method(globalThis, 'fetch', async (input: string | URL, init: RequestInit) => {
    assert.equal(init.redirect, 'error');
    assert.ok(init.signal);
    const url = new URL(input);
    if (url.href === account.tokenUrl) return Response.json({ access_token: token, expires_in: 600 });
    assert.equal(init.method, 'GET');
    const auth = new Headers(init.headers).get('Authorization');
    if (url.href === claims.iss + '/protocol/openid-connect/certs') {
      assert.equal(auth, null);
      return Response.json({ keys });
    }
    assert.equal(url.origin, account.baseUrl);
    assert.equal(auth, 'Bearer ' + token);
    if (url.pathname === '/api/v1/studios') {
      enumerations++;
      assert.equal(url.search, '?size=100&page=0');
      return Response.json(directory);
    }
    searches++;
    if (url.pathname === '/api/v1/clients') {
      assert.equal(url.search, '?phone=' + phone.slice(1) + '&page=0&size=2');
      return Response.json(search);
    }
    assert.equal(url.pathname, '/api/v1/clients/' + client.id);
    return Response.json(card);
  });
  const lookup = (api = controller()) => {
    const next = ticket(api);
    return api.resolve(next.id, next.body);
  };
  for (token of ['opaque', jwt() + 'A', jwt({}, 'none'), jwt({ exp: now - 1 }), jwt({ iat: now + 90 }),
    jwt({ nbf: now + 60 }), jwt({ tenant_key: undefined }), jwt({ tenant_key: 'wrong' }),
    jwt({ tenant: 'foreign' }), jwt({ aud: ['other'] }), jwt({ azp: 'other' }), jwt({ iss: 'other' })]) {
    await assert.rejects(lookup(), ServiceUnavailableException);
  }
  token = jwt();
  for (keys of [[], [jwk, jwk], [{ ...jwk, kid: 'other' }]]) {
    await assert.rejects(lookup(), ServiceUnavailableException);
  }
  keys = [jwk];
  assert.equal(enumerations, 0);
  const replace = (row: object) => ({ ...inventory, content: [row, ...studios.slice(1)] });
  for (directory of [{ ...inventory, last: false }, { ...inventory, totalElements: 8 },
    { ...inventory, totalPages: 2 }, replace(studios[1]), replace({ ...studios[0], tenantKey: 'other' }),
    replace({ ...studios[0], organization: { id: ids[0], franchise: true } }),
    replace({ ...studios[0], organization: { id: randomUUID(), franchise: false } }),
    { ...inventory, content: studios.map(s => ({ ...s, organization: studios[0].organization })) }]) {
    await assert.rejects(lookup(), ServiceUnavailableException);
  }
  assert.equal(searches, 0);
  directory = inventory;
  const api = controller();
  assert.equal((await lookup(api)).providerClientId, client.id);
  directory = { ...inventory, first: false };
  await assert.rejects(lookup(api), ServiceUnavailableException);
  assert.equal(searches, 2);
  directory = inventory;
  search = { ...page, content: [{ ...client, organizationId: ids[3] }] };
  card = { ...client, organization: { id: ids[3] } };
  assert.equal((await lookup(api)).kind, 'MATCHED');
  for (card of [{ ...client, organizationId: ids[1] }, { ...client, organization_id: randomUUID() },
    { ...client, tenant_key: 'other' }, { ...client, organization_ids: [ids[3]] }]) {
    assert.equal((await lookup(api)).kind, 'AMBIGUOUS');
  }
  search = { ...page, content: [client, { ...client, id: randomUUID() }], totalElements: 2 };
  assert.equal((await lookup(api)).kind, 'AMBIGUOUS');
});
