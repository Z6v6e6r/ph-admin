'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { createHmac } = require('node:crypto');
const { createBridge, previewConfig } = require('../scripts/gift-preview-admin-bridge.cjs');

const config = {
  secret: 'synthetic-signing-key-only-32-characters',
  issuer: 'gift-certificates-local',
  tenant: '11111111-1111-4111-8111-111111111111',
  actor: '22222222-2222-4222-8222-222222222222',
  session: '33333333-3333-4333-8333-333333333333'
};
const user = { id: 'test-operator', authSource: 'token', roles: ['SUPER_ADMIN'] };
const cookie = 'phab_admin_token=synthetic.jwt';
const origin = 'https://padlhub.su';
const prefix = '/api/ui/gift-preview-admin';

test('only accepts isolated configuration with a complete synthetic principal', () => {
  assert.throws(() => previewConfig({}));
  assert.deepEqual(previewConfig({
    JWT_ACCESS_SECRET: config.secret,
    JWT_ISSUER: config.issuer,
    GIFT_PREVIEW_ADMIN_TENANT_ID: config.tenant,
    GIFT_PREVIEW_ADMIN_ACTOR_ID: config.actor,
    GIFT_PREVIEW_ADMIN_SESSION_ID: config.session
  }), config);
});

test('scopes every catalog request to a verified CUP session and one preview permission', async (t) => {
  let currentUser = user;
  const calls = [];
  const audits = [];
  const server = createBridge(config, async (url, init) => {
    calls.push({ url, init });
    if (url === 'http://127.0.0.1:3000/api/auth/me') {
      return Response.json({ user: currentUser });
    }
    return Response.json({ result: 'preview' });
  }, (event) => audits.push(event));
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const baseUrl = 'http://127.0.0.1:' + server.address().port + prefix;

  async function request(path, options = {}) {
    return fetch(baseUrl + path, options);
  }
  assert.equal((await request('/session', { headers: { 'x-user-role': 'SUPER_ADMIN' } })).status, 401);
  assert.equal((await request('/session', { headers: { cookie: cookie + '; ' + cookie } })).status, 401);
  assert.equal((await request('/notifications', { headers: { cookie } })).status, 404);
  assert.equal((await request('/gift-certificate-catalog?different=true', { headers: { cookie } })).status, 404);
  assert.equal((await request('/gift-certificate-catalog/draft', {
    method: 'PUT', headers: { cookie, origin: 'https://another.example' },
  })).status, 403);
  assert.equal(calls.length, 0);

  currentUser = { ...user, authSource: 'headers' };
  assert.equal((await request('/gift-certificate-catalog', { headers: { cookie } })).status, 401);
  currentUser = { ...user, roles: ['MANAGER'] };
  assert.equal((await request('/session', { headers: { cookie } })).status, 403);
  currentUser = user;
  assert.equal((await request('/session', { headers: { cookie } })).status, 200);

  for (const [method, path, permission, contentType, body] of [
    ['GET', '/gift-certificate-catalog', 'read'],
    ['PUT', '/gift-certificate-catalog/draft', 'manage', 'application/json', '{}'],
    ['POST', '/gift-certificate-catalog/draft/publish', 'publish', 'application/json', '{}'],
    ['POST', '/gift-certificate-media', 'manage', 'image/png', Buffer.from('synthetic image')],
    ['POST', '/gift-certificates/lookup', 'issued.read', 'application/json', '{"code":"PHGC-ABCD-EF01-2345-6789-ABCD-EF01"}']
  ]) {
    const response = await request(path, {
      method,
      headers: {
        cookie: cookie + '; unrelated=ignored',
        authorization: 'Bearer untrusted',
        origin,
        ...(contentType ? { 'content-type': contentType, 'idempotency-key': 'gift-test-key-0001' } : {})
      },
      body
    });
    assert.equal(response.status, 200);
    const [identity, upstream] = calls.slice(-2);
    assert.deepEqual(identity.init.headers, { Accept: 'application/json', Cookie: cookie });
    assert.equal(upstream.url, 'http://127.0.0.1:53007/admin/api/v1/local-padel' + path);
    assert.equal(upstream.init.headers.Cookie, undefined);
    const token = upstream.init.headers.Authorization.slice('Bearer '.length);
    const [head, payload, signature] = token.split('.');
    assert.equal(signature, createHmac('sha256', config.secret).update(head + '.' + payload).digest('base64url'));
    const claims = JSON.parse(Buffer.from(payload, 'base64url'));
    assert.equal(claims.aud, 'phub-admin');
    assert.equal(claims.sid, config.session);
    assert.equal(claims.exp - claims.iat, 30);
    assert.deepEqual(claims.tenants, [config.tenant]);
    assert.deepEqual(claims.permissions, [
      path === '/gift-certificates/lookup' ? 'gift_certificates.' + permission : 'gift_certificates.catalog.' + permission
    ]);
    assert.equal(response.headers.get('cache-control'), 'private, no-store');
  }
  assert.equal(audits.length, 4);
  assert.match(audits[0].actorRef, /^[a-f0-9]{64}$/);
  assert.doesNotMatch(JSON.stringify(audits), /PHGC-ABCD/);

  assert.equal((await request('/gift-certificate-media', {
    method: 'POST', headers: { cookie, origin, 'content-type': 'image/svg+xml', 'idempotency-key': 'gift-test-key-0001' }, body: '<svg/>'
  })).status, 415);
  assert.equal((await request('/gift-certificate-catalog/draft', {
    method: 'PUT', headers: { cookie, origin, 'content-type': 'application/json', 'idempotency-key': 'gift-test-key-0001' }, body: 'x'.repeat(256 * 1024 + 1)
  })).status, 413);
  assert.equal((await request('/gift-certificate-catalog/draft', {
    method: 'PUT', headers: { cookie, origin, 'content-type': 'application/json' }, body: '{}'
  })).status, 400);
  assert.equal((await request('/gift-certificates/lookup', {
    method: 'POST', headers: { cookie, origin: 'https://another.example', 'content-type': 'application/json' }, body: '{}'
  })).status, 403);
  assert.equal((await request('/gift-certificates/lookup', {
    method: 'POST', headers: { cookie, origin, 'content-type': 'application/json', 'idempotency-key': 'gift-test-key-0001' }, body: 'x'.repeat(1025)
  })).status, 413);
  assert.equal(audits.length, 4);
});
