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
const allAccess = { check: true, activate: true, configure: true, analytics: true };
const operator = { actorId: 'test-operator', access: allAccess };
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

test('scopes every certificate request to a verified CUP session and one preview permission', async (t) => {
  let currentOperator = operator;
  const calls = [];
  const audits = [];
  const server = createBridge(config, async (url, init) => {
    calls.push({ url, init });
    if (url === 'http://127.0.0.1:3000/api/auth/gift-certificate-access') {
      return currentOperator
        ? Response.json(currentOperator)
        : Response.json({}, { status: 401 });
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

  currentOperator = null;
  assert.equal((await request('/gift-certificate-catalog', { headers: { cookie } })).status, 401);
  currentOperator = { ...operator, access: { configure: 'true' } };
  assert.equal((await request('/session', { headers: { cookie } })).status, 403);
  currentOperator = operator;
  const session = await request('/session', { headers: { cookie } });
  assert.equal(session.status, 200);
  assert.deepEqual(await session.json(), { ok: true, access: allAccess });

  const routes = [
    ['GET', '/gift-certificate-catalog', 'configure', 'gift_certificates.catalog.read'],
    ['PUT', '/gift-certificate-catalog/draft', 'configure', 'gift_certificates.catalog.manage', 'application/json', '{}'],
    ['POST', '/gift-certificate-catalog/draft/publish', 'configure', 'gift_certificates.catalog.publish', 'application/json', '{}'],
    ['POST', '/gift-certificate-media', 'configure', 'gift_certificates.catalog.manage', 'image/png', Buffer.from('synthetic image')],
    ['POST', '/gift-certificates/lookup', 'check', 'gift_certificates.issued.read', 'application/json', '{}'],
    ['GET', '/gift-certificate-analytics?from=2026-12-01&through=2026-12-09', 'analytics', 'gift_certificates.analytics.read']
  ];
  for (const [method, path, required, permission, contentType, body] of routes) {
    for (const grant of Object.keys(allAccess)) {
      if (grant === required) continue;
      currentOperator = { ...operator, access: { [grant]: true } };
      const before = calls.length;
      const denied = await request(path, { method, headers: { cookie, origin } });
      assert.equal(denied.status, 403, grant + ' must not authorize ' + path);
      assert.equal(calls.length, before + 1, 'denied request must stop before upstream');
    }
    currentOperator = { ...operator, access: { [required]: true } };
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
    assert.deepEqual(claims.permissions, [permission]);
  }
  assert.equal(audits.length, 4);
  assert.match(audits[0].actorRef, /^[a-f0-9]{64}$/);
  assert.deepEqual(Object.keys(audits[3]).sort(), ['actorRef', 'correlationId', 'operation', 'status']);

  currentOperator = operator;
  const invalidPeriod = await request('/gift-certificate-analytics?from=2026-12-01&from=2026-12-09', {
    headers: { cookie }
  });
  assert.equal(invalidPeriod.status, 400);
  const inactive = await request('/gift-certificates/activate', { method: 'POST', headers: { cookie } });
  assert.equal(inactive.status, 403);
  const beforeActivation = calls.length;
  for (const access of [{ check: true }, { activate: true }]) {
    currentOperator = { ...operator, access };
    const activation = await request('/gift-certificates/activate', {
      method: 'POST', headers: { cookie, origin }
    });
    assert.equal(activation.status, access.activate ? 503 : 403);
    if (access.activate) assert.equal((await activation.json()).code, 'GIFT_CERTIFICATE_ACTIVATION_UNAVAILABLE');
  }
  assert.equal(calls.length, beforeActivation + 2, 'activation must stop at CUP while LK2 has no handler');
  currentOperator = operator;

  assert.equal((await request('/gift-certificate-media', {
    method: 'POST', headers: { cookie, origin, 'content-type': 'image/svg+xml', 'idempotency-key': 'gift-test-key-0001' }, body: '<svg/>'
  })).status, 415);
  assert.equal((await request('/gift-certificate-catalog/draft', {
    method: 'PUT', headers: { cookie, origin, 'content-type': 'application/json', 'idempotency-key': 'gift-test-key-0001' }, body: 'x'.repeat(256 * 1024 + 1)
  })).status, 413);
  assert.equal((await request('/gift-certificate-catalog/draft', {
    method: 'PUT', headers: { cookie, origin, 'content-type': 'application/json' }, body: '{}'
  })).status, 400);
  assert.equal(audits.length, 4);
});
