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
const allAccess = { check: true, activate: true, configure: true, analytics: true, salesRead: true, salesCopy: true };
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
    if (url.endsWith('/gift-certificates/lookup')) return Response.json({certificates:[]});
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
    ['POST', '/gift-certificates/lookup', 'check', 'gift_certificates.issued.read', 'application/json', JSON.stringify({code:'PHGC-0000-0000-0000-0000-0000-0000'})],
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
    const [identity, upstream] = calls.slice(required === 'check' ? -3 : -2);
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
  const oversizedLookup = await request('/gift-certificates/lookup', {
    method: 'POST',
    headers: { cookie, origin, 'content-type': 'application/json', 'idempotency-key': 'gift-test-key-0001' },
    body: 'x'.repeat(1025)
  });
  assert.equal(oversizedLookup.status, 413);
  const beforeActivation = calls.length;
  for (const access of [{ check: true }, { activate: true }]) {
    currentOperator = { ...operator, access };
    const activation = await request('/gift-certificates/activate', {
      method: 'POST', headers: { cookie, origin }
    });
    assert.equal(activation.status, 403);
  }
  assert.equal(calls.length, beforeActivation + 2);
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

test('serves journal data and private PDF copies with distinct operator grants', async (t) => {
  let access = { salesRead: true, salesCopy: true };
  let pdfType = 'application/pdf';
  const claimsSent = [];
  const audits = [];
  const orderId = '44444444-4444-4444-8444-444444444444';
  const journal = '/gift-certificate-purchase-attempts';
  const copy = journal + '/' + orderId + '/certificate.pdf';
  const pdf = '%PDF-synthetic';
  const server = createBridge(config, async (url, init) => {
    if (url === 'http://127.0.0.1:3000/api/auth/gift-certificate-access') {
      return Response.json({ ...operator, access });
    }
    const payload = init.headers.Authorization.split('.')[1];
    claimsSent.push(JSON.parse(Buffer.from(payload, 'base64url')));
    assert.equal(init.redirect, 'error');
    if (url.endsWith(copy)) {
      return new Response(pdf, { headers: { 'Content-Type': pdfType } });
    }
    assert.ok(url.endsWith(journal + '?before=' + orderId));
    return Response.json({ items: [{ orderId, certificateReady: true }], nextCursor: null });
  }, (event) => audits.push(event));
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const baseUrl = 'http://127.0.0.1:' + server.address().port + prefix;
  const get = (path) => fetch(baseUrl + path, { headers: { cookie } });

  assert.equal((await fetch(baseUrl + journal)).status, 401);
  assert.equal((await get(journal + '?before=' + orderId + '&other=1')).status, 404);
  assert.equal((await get(journal + '/invalid/certificate.pdf')).status, 404);
  assert.equal((await get(copy + '?download=1')).status, 404);
  access = { salesRead: true };
  assert.equal((await get(copy)).status, 403);
  access = { salesRead: true, salesCopy: true };
  assert.equal(claimsSent.length, 0);

  const list = await get(journal + '?before=' + orderId);
  assert.equal(list.status, 200);
  assert.equal(list.headers.get('cache-control'), 'private, no-store');
  assert.deepEqual((await list.json()).items, [{ orderId, certificateReady: true }]);
  assert.deepEqual(claimsSent[0].permissions, ['gift_certificates.sales.read']);

  const response = await get(copy);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('cache-control'), 'private, no-store');
  assert.equal(response.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(response.headers.get('content-disposition'), 'attachment; filename="gift-certificate.pdf"');
  assert.equal(await response.text(), pdf);
  assert.deepEqual(claimsSent[1].permissions, ['gift_certificates.sales.copy']);
  assert.equal(audits.length, 1);
  assert.equal(audits[0].orderId, orderId);
  assert.match(audits[0].actorRef, /^[a-f0-9]{64}$/);

  pdfType = 'text/html';
  assert.equal((await get(copy)).status, 502);
  assert.equal(audits.length, 1);
});

test('forwards only a permitted analytics GET with its dates and dedicated read permission', async (t) => {
  let access = {};
  const forwarded = [];
  const server = createBridge(config, async (url, init) => {
    if (url === 'http://127.0.0.1:3000/api/auth/gift-certificate-access') {
      return Response.json({ ...operator, access });
    }
    forwarded.push({ url, init });
    return Response.json({ rows: [] });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const url = 'http://127.0.0.1:' + server.address().port + prefix + '/gift-certificate-analytics';
  const query = '?from=2026-12-01&through=2026-12-09';
  assert.equal((await fetch(url + query)).status, 401);
  assert.equal((await fetch(url + query, { headers: { cookie } })).status, 403);

  access = { analytics: true };
  assert.equal((await fetch(url + query + '&tenant=other', { headers: { cookie } })).status, 400);
  assert.equal((await fetch(url + '?from=2026-12-01&from=2026-12-09', { headers: { cookie } })).status, 400);
  assert.equal((await fetch(url + query, { method: 'POST', headers: { cookie, origin } })).status, 404);
  assert.equal(forwarded.length, 0);

  const response = await fetch(url + query, { headers: { cookie } });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('cache-control'), 'private, no-store');
  assert.deepEqual(await response.json(), { rows: [] });
  assert.equal(forwarded.length, 1);
  assert.equal(forwarded[0].url, 'http://127.0.0.1:53007/admin/api/v1/local-padel/gift-certificate-analytics' + query);
  const claims = JSON.parse(Buffer.from(forwarded[0].init.headers.Authorization.split('.')[1], 'base64url'));
  assert.deepEqual(claims.permissions, ['gift_certificates.analytics.read']);
});

test('unified verification never forwards phone or gift106 codes to preview and rechecks access', async t => {
  const calls = [], audits = [];
  let active = true;
  let mode = 'ok';
  const certificate = {
    source: 'GIFT106', certificateNumber: config.actor, amountMinor: 1000, currency: 'RUB',
    issuedAt: '2026-12-10T12:00:00.000Z', paymentStatus: 'PAID', refundStatus: 'NONE',
    activationStatus: 'UNKNOWN', bindingStatus: 'UNKNOWN', status: 'UNKNOWN'
  };
  const server = createBridge({ ...config, privateLookup: async (actor, query) => {
    calls.push(query);
    assert.equal(actor, createHmac('sha256', config.secret).update('cup-gift-audit-v1\nverification-operator').digest('hex'));
    if (mode === 'revoked') active = false;
    if (mode === 'fail') throw new Error('sensitive');
    return { certificates: [{...certificate, buyerPhone: 'sensitive', code: 'sensitive', actor,
      ...(mode === 'malformed' ? {status:'sensitive'} : {}) }] };
  } }, async (url) => {
    assert.equal(url, 'http://127.0.0.1:3000/api/auth/gift-certificate-access');
    return Response.json({actorId: 'verification-operator',access:{check: active}});
  }, event => audits.push(event));
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const url = 'http://127.0.0.1:' + server.address().port + prefix + '/gift-certificates/lookup';
  async function check(body, expected, suffix = '') {
    const response = await fetch(url + suffix, {method:'POST', headers:{
      cookie, origin, 'content-type':'application/json','idempotency-key':'synthetic-test'
    }, body: JSON.stringify(body)});
    assert.equal(response.status, expected);
    assert.equal(response.headers.get('cache-control'),'private, no-store');
    const data = await response.json();
    assert.doesNotMatch(JSON.stringify(data), /sensitive/);
    if(expected === 200) assert.deepEqual(data, { certificates:[certificate] });
  }
  const code = { code:'PhuL02-ABC123' };
  const phone = { phone:'8 (000) 000-00-00' };
  await check(code, 404, '?code=private');
  for(const invalid of [{}, {code:'ab'}, {...code,...phone}, {phone:'12345'}, {...phone,tenant: config.tenant}])
    await check(invalid,400);
  assert.equal(calls.length, 0);
  await check(code,200);
  await check(phone,200);
  assert.deepEqual(calls, [{code:'PHUL02-ABC123'},{phone:'+70000000000'}]);
  mode = 'revoked';
  await check(phone,403);
  active = true;
  for(mode of ['malformed','fail']) await check(code,503);
  mode = 'ok';
  await Promise.all([check(code,200),check(code,200)]);
  await check(code,429);
  assert.equal(calls.length,7);
  assert.doesNotMatch(JSON.stringify(audits), /ABC123|70000000000|sensitive|verification-operator/);
});

test('verification window has a global bound across distinct operators', () => {
  let now = 0;
  const allowed = require('../scripts/gift-verification.cjs').limiter(() => now);
  for(let i=0;i<100;i++) assert.equal(allowed(i),true);
  assert.equal(allowed(101),false);
  now = 60000;
  assert.equal(allowed(101),true);
});

test('preview compatibility preserves dates but removes buyer/recipient contacts', () => {
  const { sanitize } = require('../scripts/gift-verification.cjs');
  const validUntil = '2027-01-09T12:00:00.000Z';
  const [item] = sanitize({certificates:[{
    certificateNumber:'PH-GC-0000000000000000', amountMinor:500000, validUntil,
    validityDays:365, activationDeadlineAt:null, status:'NOT_ACTIVATED',
    buyerEmail:'buyer@example.test',recipientEmail:'recipient@example.test'
  }]},true).certificates;
  assert.equal(item.validUntil,validUntil);
  assert.equal(item.validityDays,365);
  assert.equal(item.source,'LK2_PREVIEW');
  assert.doesNotMatch(JSON.stringify(item),/example.test/);
});

test('operator commands require a fresh authorized actor and one verified sale, never the pilot', async t => {
  const sale = {source:'GIFT04',certificateNumber:config.actor,amountMinor:1000,currency:'RUB',
    paymentStatus:'PAID',activationStatus:'NOT_ACTIVATED',status:'NOT_ACTIVATED',refundStatus:'NONE',
    bindingStatus:'UNBOUND',issuedAt:'2026-12-01T00:00:00.000Z'};
  let extra = {}, actor = operator;
  const calls = [], audits = [];
  const server = createBridge({...config,
    privateLookup:async () => ({certificates:[{...sale,...extra}]}),
    privateService:async input => {
      calls.push(input);
      return { result:'SUCCESS',certificate:{...sale, bindingStatus:'BOUND',serviceStep:'reserve',operatorActions:[],
        phone:'private',code:'private'} };
    }
  }, async () => Response.json(actor), e => audits.push(e));
  await new Promise(resolve => server.listen(0,'127.0.0.1',resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const url = 'http://127.0.0.1:' + server.address().port + prefix + '/gift-certificates/bind-phone';
  const input = {code:'PhuL02-ABC123',phone:'+70000000000',certificateId:config.actor};
  async function send(expected, payload=input) {
    const response = await fetch(url,{method:'POST',headers:{cookie,origin,'content-type':'application/json',
      'idempotency-key':config.session,'x-operator-id':'spoof'},body:JSON.stringify(payload)});
    assert.equal(response.status,expected);
    assert.doesNotMatch(JSON.stringify(await response.json()),/private|70000000000|ABC123/);
  }
  for (extra of [{source:'GIFT106',amountMinor:1000},{paymentStatus:'UNKNOWN'}, {refundStatus:'REFUNDED'},
    {refundStatus:'HOLD'}, {refundStatus:'PARTIAL'}, {activationStatus:'ACTIVATED'}, {bindingStatus:'UNKNOWN'}]) {
    await send(409);
  }
  extra = {};
  await send(400,{...input,actorRef:'spoof'});
  assert.equal(calls.length,0);
  await send(200);
  assert.deepEqual(calls,[{...input,action:'bind-phone',key:config.session,
    actorRef:createHmac('sha256',config.secret).update('cup-gift-audit-v1\ntest-operator').digest('hex')}]);
  assert.doesNotMatch(JSON.stringify(audits),/spoof|70000000000|ABC123/);
});

test('registry history requires current sales access and returns only projected event fields', async t => {
  let access = {check:true, activate:true};
  let revoke = false;
  const calls = [];
  const server = createBridge({...config, privateService: async command => {
    calls.push(command);
    if (revoke) access = {};
    return { next:null, items:[{eventId:config.actor,orderId:config.session,certificateId:config.tenant,
      occurredAt:'2026-12-01T00:00:00Z',actor:'a'.repeat(10),client:'b'.repeat(10),
      kind:'ACTIVATE',result:'SUCCESS',amountMinor:500000,phone:'private',viva_reference:'hidden'}]};
  }},async () => Response.json({actorId:operator.actorId,access}));
  await new Promise(resolve => server.listen(0,'127.0.0.1',resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const url = 'http://127.0.0.1:' + server.address().port + prefix + '/registry/operator-actions';
  const send = body => fetch(url,{method:'POST',headers:{cookie,origin,'content-type':'application/json',
    'idempotency-key':'synthetic-page-0001'},body:JSON.stringify(body)});
  assert.equal((await send({})).status,403);
  access = {salesRead:true};
  assert.equal((await send({tenant:'other'})).status,400);
  assert.equal(calls.length,0);
  const response = await send({before:config.tenant});
  assert.equal(response.status,200);
  assert.doesNotMatch(await response.text(),/private|hidden/);
  assert.equal(calls[0].action,'history');
  revoke = true;
  assert.equal((await send({})).status,403);
});

test('legacy punctuation is literal and cannot broaden new codes or inject queries', () => {
  const {parseInput} = require('../scripts/gift-verification.cjs');
  const parse = code => parseInput(Buffer.from(JSON.stringify({code})));
  assert.deepEqual(parse('old-!@#$%^&()*'), {code:'OLD-!@#$%^&()*'});
  for (const invalid of ['PhuL02-ABC!23','OLD-*/12','OLD-?id=1','OLD-<tag>','OLD-123\nabc'])
    assert.equal(parse(invalid), undefined);
});

test('private issued pages and order copies require both current grants, bound tenant and order', async t => {
  const at = new Date().toISOString();
  const pdf = Buffer.from('%PDF-example').toString('base64');
  const item = {order:config.session,certificate:config.actor,amount:500000,paid:at,issued:at,activated:null,
    validUntil:at,reserved:false,blocked:false,buyer:'Sender',recipient:'Recipient',buyerPhone:'+70000000000',
    phone:null,actor:null,targets:[{address:'sender@example.test',status:'SENT',other:'omit'}],
    code:'PhuL02-ABC123',copy:pdf,other:'omit'};
  let access = {salesRead:true}, revoke = false, foreign = false;
  const calls = [], audits = [];
  const server = createBridge({...config,salesTenant:config.tenant,readRecords:async command => {
    calls.push(command);
    if (revoke) access = {};
    return {tenant:foreign ? config.actor : config.tenant,items:[item],next:null};
  }},async () => Response.json({actorId:operator.actorId,access}),e => audits.push(e));
  await new Promise(resolve => server.listen(0,'127.0.0.1',resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const send = (action,payload) => fetch('http://127.0.0.1:' + server.address().port + prefix + '/registry/' + action,
    {method:'POST',headers:{cookie,origin,'content-type':'application/json','idempotency-key':config.session},body:JSON.stringify(payload)});
  const detail = () => send('detail',{order:item.order});
  assert.equal((await detail()).status,403);
  access = {salesCopy:true};
  assert.equal((await send('issued',{})).status,403);
  access = allAccess;
  assert.equal((await send('issued',{tenant:config.actor})).status,400);
  assert.equal((await send('detail',{order:[item.order]})).status,400);
  assert.equal(calls.length,0);
  revoke = true;
  assert.equal((await detail()).status,403);
  access = allAccess;
  revoke = false;
  foreign = true;
  assert.equal((await detail()).status,502);
  foreign = false;
  assert.equal((await send('detail',{order:config.actor})).status,502);
  item.alfa = {id:config.session,declined:false,code:null};
  const list = await send('issued',{before:config.actor});
  assert.equal(calls.at(-1).before,config.actor);
  assert.match(list.headers.get('cache-control'),/no-store/);
  const page = await list.json();
  assert.equal(page.items[0].targets[0].address,'sender@example.test');
  assert.doesNotMatch(JSON.stringify(page),/ABC123|copy|omit/);
  const result = await (await detail()).json();
  assert.equal(page.items[0].alfa,undefined);
  assert.deepEqual(result.items[0].alfa,{...item.alfa,reason:null});
  assert.equal(result.items[0].code,item.code);
  assert.equal(result.items[0].copy,pdf);
  item.blocked = true;
  assert.doesNotMatch(await (await detail()).text(),/ABC123|copy/);
  item.alfa = {id:config.actor,declined:true,code:-2009,reason:'private-text'};
  assert.equal((await detail()).status,502); // A paid order cannot carry a decline.
  Object.assign(item,{paid:null,issued:null,certificate:null});
  for (const [code,label] of [[-2009,/3-D Secure/],[-2007,/время ввода/],[116,/недостаточно/],
    [98765,/Уточните причину/],[null,/Не удалось уточнить/]]) {
    item.alfa.code = code;
    const response = await (await detail()).json();
    const bank = response.items[0].alfa;
    assert.equal(bank.id,config.actor);
    assert.equal(bank.code,code);
    assert.match(bank.reason,label);
    assert.doesNotMatch(JSON.stringify(response),/private-text|ABC123|copy/);
  }
  for (const code of ['-2007',0,-100,1000000,-0.5]) {
    item.alfa.code = code;
    assert.equal((await detail()).status,502);
  }
  item.alfa = {id:'<script>',declined:false,code:null};
  assert.equal((await detail()).status,502);
  delete item.alfa;
  assert.equal((await detail()).status,200);
  assert.doesNotMatch(JSON.stringify(audits),/ABC123|70000000000|example.test|Sender|private-text|"code":-2009/);
});

test('local activation accepts only code, phone and certificate, and takes actor from CUP', async t => {
  const operator = {actorId:'staff-local',access:allAccess};
  const item = {source:'GIFT04',certificateNumber:config.actor,amountMinor:500000,currency:'RUB',
    paymentStatus:'PAID',activationStatus:'NOT_ACTIVATED',status:'NOT_ACTIVATED',refundStatus:'NONE',
    bindingStatus:'UNBOUND',issuedAt:new Date().toISOString()};
  let current = operator, matches = [item], revoke = false;
  const writes = [];
  const server = createBridge({...config,salesTenant:config.tenant,
    privateLookup:async () => {
      if (revoke) current = {actorId:operator.actorId,access:{check:true}};
      return {certificates:matches};
    },
    privateService:async cmd => {
      writes.push(cmd);
      return {result:'SUCCESS',certificate:{...item,activationStatus:'ACTIVATED',bindingStatus:'BOUND',
        serviceStep:null,operatorActions:[],actorId:cmd.actorId,phone:cmd.phone}};
    }
  }, async () => Response.json(current));
  await new Promise(resolve => server.listen(0,'127.0.0.1',resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const input = {code:'PhuL02-ABC123',phone:'+70000000000',certificateId:item.certificateNumber};
  const send = (extra={}) => fetch('http://127.0.0.1:' + server.address().port + prefix + '/gift-certificates/activate-local',
    {method:'POST',headers:{cookie,origin,'content-type':'application/json','idempotency-key':config.session},
      body:JSON.stringify({...input,...extra})});
  assert.equal((await send({actorId:'spoof'})).status,400);
  matches = [item,item];
  assert.equal((await send()).status,409);
  matches = [item];
  revoke = true;
  assert.equal((await send()).status,403);
  assert.equal(writes.length,0);
  current = operator;
  revoke = false;
  const result = await send();
  assert.equal(result.status,200);
  assert.equal(writes[0].actorId,operator.actorId);
  assert.equal(writes[0].tenant,config.tenant);
  assert.equal(writes[0].action,'activate-local');
  assert.equal(writes[0].key,config.session);
  assert.doesNotMatch(await result.text(),/70000000000|test-operator|ABC123/);
});
