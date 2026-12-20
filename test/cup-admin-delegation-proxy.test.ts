import 'reflect-metadata';
import * as assert from 'node:assert/strict';
import { createHash, createHmac } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { METHOD_METADATA, PATH_METADATA } from '@nestjs/common/constants';
import { ForbiddenException, NotFoundException, PayloadTooLargeException, ServiceUnavailableException, UnauthorizedException } from '@nestjs/common';
import { Request, Response } from 'express';
import { RequestWithUser } from '../src/common/rbac/request-user.interface';
import { CURRENT_ADMIN_SESSION_KEY, ROLES_KEY } from '../src/common/rbac/roles.decorator';
import { Role } from '../src/common/rbac/role.enum';
import {
  PADLHUB_ADMIN_PROXY_PREFIX,
  PadlhubAdminProxyService
} from '../src/padlhub-admin-proxy/padlhub-admin-proxy.service';
import { PadlhubAdminProxyController } from '../src/padlhub-admin-proxy/padlhub-admin-proxy.controller';

/**
 * The notification and station-card blocks used to need their own PadlHub operator session inside
 * ЦУП. The bridge replaces it, so these assertions pin the two halves of that contract: the browser
 * reaches only an explicit allowlist of paths, and the upstream call carries the narrow delegation
 * credential — never anything the browser supplied.
 */

const TOKEN = 'cup-admin-delegation-token-at-least-32-chars';
const TENANT = 'local-padel';

interface CapturedResponse {
  statusCode: number;
  headers: Record<string, string>;
  body: Buffer | undefined;
}

function configuredService(overrides: Record<string, string | undefined> = {}) {
  process.env.PADLHUB_NOTIFICATION_API_BASE_URL = 'https://padlhub.test';
  process.env.PADLHUB_ADMIN_DELEGATION_TOKEN = TOKEN;
  process.env.PADLHUB_NOTIFICATION_TENANT_KEY = TENANT;
  for (const [key, value] of Object.entries(overrides)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  return new PadlhubAdminProxyService();
}

function fakeResponse(): { response: Response; captured: CapturedResponse } {
  const captured: CapturedResponse = { statusCode: 200, headers: {}, body: undefined };
  const response = {
    status(code: number) {
      captured.statusCode = code;
      return response;
    },
    setHeader(name: string, value: string) {
      captured.headers[name] = value;
      return response;
    },
    json(payload: unknown) {
      captured.body = Buffer.from(JSON.stringify(payload));
      return response;
    },
    send(payload: Buffer | string) {
      captured.body = Buffer.isBuffer(payload) ? payload : Buffer.from(payload);
      return response;
    }
  } as unknown as Response;
  return { response, captured };
}

function fakeRequest(input: {
  url?: string;
  body?: unknown;
  headers?: Record<string, string>;
}): Request {
  return {
    url: input.url ?? '/api/ui/padlhub-admin/local-padel/notifications/capabilities',
    originalUrl: input.url ?? '/api/ui/padlhub-admin/local-padel/notifications/capabilities',
    headers: input.headers ?? {},
    body: input.body
  } as unknown as Request;
}

async function main(): Promise<void> {
  process.env.PADLHUB_NOTIFICATION_API_BASE_URL = 'https://padlhub.test';
  process.env.PADLHUB_ADMIN_DELEGATION_TOKEN = TOKEN;
  process.env.PADLHUB_NOTIFICATION_TENANT_KEY = TENANT;
  const service = new PadlhubAdminProxyService();
  const controller = new PadlhubAdminProxyController(service);

  assert.equal(PADLHUB_ADMIN_PROXY_PREFIX, '/api/ui/padlhub-admin');
  assert.equal(service.enabled, true);
  assert.equal(service.allowedTenantKey, TENANT);
  assert.equal(
    Reflect.getMetadata(PATH_METADATA, PadlhubAdminProxyController),
    'ui/padlhub-admin/:tenantKey'
  );
  assert.deepEqual(Reflect.getMetadata(ROLES_KEY, PadlhubAdminProxyController), [
    Role.SUPER_ADMIN
  ]);

  // Every forwarded path is declared explicitly: the set below is the whole allowlist.
  const declared = new Set<string>();
  for (const name of Object.getOwnPropertyNames(PadlhubAdminProxyController.prototype)) {
    if (name === 'constructor') continue;
    const descriptor = Object.getOwnPropertyDescriptor(
      PadlhubAdminProxyController.prototype,
      name
    );
    const handler = descriptor?.value as ((...args: never[]) => unknown) | undefined;
    if (typeof handler !== 'function') continue;
    const path = Reflect.getMetadata(PATH_METADATA, handler) as string | undefined;
    const method = Reflect.getMetadata(METHOD_METADATA, handler) as number | undefined;
    if (path === undefined || method === undefined) continue;
    declared.add(`${method}:${path}`);
  }
  const expectedDeclared = new Set([
    // 0 = GET, 1 = POST, 2 = PUT, 3 = DELETE, 4 = PATCH, 5 = ALL ... use RequestMethod values.
    '0:session',
    '0:notifications/capabilities',
    '0:notifications/web-push-subscribers',
    '0:notifications/native-push-subscribers',
    '0:notifications/delivery-stats',
    '1:notifications/recipients/resolve',
    '1:notifications/campaigns',
    '0:notifications/scenarios',
    '0:notifications/scenarios/runs',
    '1:notifications/scenarios',
    '2:notifications/scenarios/:scenarioId',
    '0:locations',
    '0:locations/:locationId',
    '1:locations',
    '4:locations/:locationId',
    '1:location-media',
    '0:gift-certificate-catalog',
    '2:gift-certificate-catalog/draft',
    '1:gift-certificate-catalog/draft/publish',
    '1:gift-certificate-media'
  ]);
  assert.deepEqual(declared, expectedDeclared, 'controller route allowlist changed');

  // Upstream call shape: delegation credential, CUP platform header, query string and idempotency key.
  const calls: Array<{ url: string; init: RequestInit }> = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(url), init: init ?? {} });
    return new Response(JSON.stringify({ channels: [] }), {
      status: 200,
      headers: { 'content-type': 'application/json' }
    });
  }) as typeof fetch;
  try {
    const { response, captured } = fakeResponse();
    await controller.capabilities(
      TENANT,
      fakeRequest({
        url: '/api/ui/padlhub-admin/local-padel/notifications/capabilities?probe=1',
        headers: { 'x-correlation-id': 'correlation-test-0001', authorization: 'Bearer browser-supplied' }
      }),
      response
    );
    assert.equal(captured.statusCode, 200);
    assert.equal(calls.length, 1);
    assert.equal(
      calls[0].url,
      // The probe query is not a forwarded parameter, so it must not reach the upstream call.
      'https://padlhub.test/admin/api/v1/local-padel/notifications/capabilities'
    );
    const headers = calls[0].init.headers as Record<string, string>;
    // The shared secret never travels: the console sends a short-lived HMAC over tenant + timestamp.
    const assertion = /^Bearer cupv1\.(\d{10,16})\.([0-9a-f]{64})$/.exec(
      headers.Authorization ?? ''
    );
    assert.ok(assertion, `unexpected delegation header: ${String(headers.Authorization)}`);
    const issuedAtMs = Number(assertion[1]);
    assert.ok(Math.abs(Date.now() - issuedAtMs) < 5_000, 'assertion must be minted for now');
    assert.equal(
      assertion[2],
      createHmac('sha256', TOKEN).update(`cupv1\n${TENANT}\n${assertion[1]}`).digest('hex')
    );
    assert.equal(headers['X-App-Platform'], 'cup-admin');
    // Correlation is generated server-side: a browser value must never reach the LK2 audit trail.
    assert.notEqual(headers['X-Correlation-ID'], 'correlation-test-0001');
    assert.match(String(headers['X-Correlation-ID']), /^[0-9a-f-]{36}$/);
    assert.equal(captured.headers['X-Correlation-ID'], headers['X-Correlation-ID']);

    // express leaves `req.body = {}` on a bodyless GET; forwarding it would make Node's fetch throw
    // TypeError ("GET with body") and the operator would see 502 на обоих блоках.
    assert.equal(calls[0].init.method, 'GET');
    assert.equal(calls[0].init.body, undefined);

    const bodylessGet = fakeResponse();
    await controller.listLocations(
      TENANT,
      fakeRequest({
        url: '/api/ui/padlhub-admin/local-padel/locations',
        body: {}
      }),
      bodylessGet.response
    );
    assert.equal(bodylessGet.captured.statusCode, 200);
    assert.equal(calls[calls.length - 1].init.method, 'GET');
    assert.equal(calls[calls.length - 1].init.body, undefined);

    const native = fakeResponse();
    await controller.nativeSubscribers(TENANT, fakeRequest({
      url: '/api/ui/padlhub-admin/local-padel/notifications/native-push-subscribers?platform=IOS&limit=20&cursor=next-page&appId=foreign&environment=PRODUCTION', body: {}
    }), native.response);
    assert.equal(native.captured.statusCode, 200);
    const nativeCall = calls[calls.length - 1];
    assert.equal(nativeCall.url, 'https://padlhub.test/admin/api/v1/local-padel/notifications/native-push-subscribers?platform=IOS&limit=20&cursor=next-page');
    assert.equal(nativeCall.init.method, 'GET');
    assert.equal(nativeCall.init.body, undefined);
    assert.equal(native.captured.headers['Cache-Control'], 'no-store');
    const callsBeforeDenied = calls.length;
    await assert.rejects(() => controller.nativeSubscribers('other-tenant', fakeRequest({}), fakeResponse().response), NotFoundException);
    assert.equal(calls.length, callsBeforeDenied);

    // A campaign carries the operator Idempotency-Key through, and refuses to invent one.
    const campaign = fakeResponse();
    await controller.createCampaign(
      TENANT,
      fakeRequest({
        url: '/api/ui/padlhub-admin/local-padel/notifications/campaigns',
        headers: { 'idempotency-key': 'cup-campaign-key-0001' },
        body: { phones: ['+79990000001'], title: 'Тест', body: 'Текст', channels: ['IN_APP'] }
      }),
      campaign.response
    );
    const campaignCall = calls[calls.length - 1];
    const campaignHeaders = campaignCall.init.headers as Record<string, string>;
    assert.equal(campaignHeaders['Idempotency-Key'], 'cup-campaign-key-0001');
    assert.equal(campaignHeaders['Content-Type'], 'application/json');
    assert.deepEqual(JSON.parse(String(campaignCall.init.body)), {
      phones: ['+79990000001'],
      title: 'Тест',
      body: 'Текст',
      channels: ['IN_APP']
    });

    const beforeMissingKey = calls.length;
    const missingKey = fakeResponse();
    await controller.createLocation(
      TENANT,
      fakeRequest({
        url: '/api/ui/padlhub-admin/local-padel/locations',
        body: { slug: 'test' }
      }),
      missingKey.response
    );
    assert.equal(missingKey.captured.statusCode, 400);
    assert.equal(
      calls.length,
      beforeMissingKey,
      'a command without an idempotency key must not reach PadlHub'
    );
  } finally {
    globalThis.fetch = originalFetch;
  }

  // Query strings are filtered: only the parameters the forwarded routes read survive.
  globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(url), init: init ?? {} });
    return new Response(JSON.stringify({ channels: [] }), {
      status: 200,
      headers: { 'content-type': 'application/json' }
    });
  }) as typeof fetch;
  try {
    const queryCall = fakeResponse();
    await controller.deliveryStats(
      TENANT,
      fakeRequest({
        url: '/api/ui/padlhub-admin/local-padel/notifications/delivery-stats?days=7&tenantKey=other&debug=1'
      }),
      queryCall.response
    );
    assert.equal(
      calls[calls.length - 1].url,
      'https://padlhub.test/admin/api/v1/local-padel/notifications/delivery-stats?days=7'
    );
  } finally {
    globalThis.fetch = originalFetch;
  }

  // The console refuses an oversized photo itself instead of buffering it in memory.
  process.env.PADLHUB_ADMIN_PROXY_MAX_MEDIA_BYTES = '1024';
  const smallService = new PadlhubAdminProxyService();
  const smallConsole = new PadlhubAdminProxyController(smallService);
  await assert.rejects(
    async () =>
      smallConsole.uploadLocationMedia(
        TENANT,
        fakeRequest({
          url: '/api/ui/padlhub-admin/local-padel/location-media',
          headers: { 'content-type': 'image/png', 'content-length': '4096' }
        }),
        fakeResponse().response,
        'cup-media-oversized-0001'
      ),
    (error: unknown) => error instanceof PayloadTooLargeException
  );
  delete process.env.PADLHUB_ADMIN_PROXY_MAX_MEDIA_BYTES;

  // No implicit tenant: a token without PADLHUB_NOTIFICATION_TENANT_KEY leaves the bridge off.
  const missingTenant = configuredService({ PADLHUB_NOTIFICATION_TENANT_KEY: undefined });
  assert.equal(missingTenant.enabled, false);
  process.env.PADLHUB_NOTIFICATION_TENANT_KEY = TENANT;

  // Tenant and configuration guards fail closed.
  const { response: wrongTenantResponse } = fakeResponse();
  await assert.rejects(
    async () =>
      controller.capabilities(
        'another-padel',
        fakeRequest({ url: '/api/ui/padlhub-admin/another-padel/notifications/capabilities' }),
        wrongTenantResponse
      ),
    (error: unknown) => error instanceof NotFoundException
  );

  const disabledService = configuredService({ PADLHUB_ADMIN_DELEGATION_TOKEN: undefined });
  assert.equal(disabledService.enabled, false);
  await assert.rejects(
    async () =>
      new PadlhubAdminProxyController(disabledService).session(
        TENANT,
        fakeRequest({ url: '/api/ui/padlhub-admin/local-padel/session' }),
        fakeResponse().response
      ),
    (error: unknown) => error instanceof ServiceUnavailableException
  );

  // The panel must actually use the bridge and drop the operator login card when it is announced.
  const panelSource = readFileSync(
    join(__dirname, '..', 'client-sdk', 'phab-admin-panel.js'),
    'utf8'
  );
  assert.match(panelSource, /padlhubAdminProxyBaseUrl: ''/);
  assert.match(panelSource, /proxyBaseUrl \+ '\/' \+ tenantKey/);
  assert.match(panelSource, /request\(adminRoot \+ '\/session', \{ method: 'GET'/);
  assert.match(
    panelSource,
    /if \(cfg\.padlhubAdminProxyBaseUrl\) \{\s*\/\/ The console authorizes this block/
  );

  await checkGiftRoutes();

  process.stdout.write('cup-admin-delegation proxy: ok\n');
}

async function checkGiftRoutes(): Promise<void> {
  const giftToken = 'separate-gift-delegation-fixture-credential';
  const service = configuredService({ PADLHUB_GIFT_CATALOG_DELEGATION_TOKEN: giftToken });
  const controller = new PadlhubAdminProxyController(service);
  const png = Buffer.from('synthetic image bytes');
  const incomingKey = 'cup-gift-test-command-0001';
  const headers: Record<string, string> = {
    origin: 'https://cup.test', host: 'cup.test', 'sec-fetch-site': 'same-origin',
    'content-type': 'application/json', 'idempotency-key': incomingKey
  };
  function request(permission: string, extra: Partial<RequestWithUser> = {}, scope: string[] | null = null) {
    const requestHeaders = (extra.headers ?? headers) as Record<string, string>;
    return {
      protocol: 'https', headers: requestHeaders, get: (name: string) => requestHeaders[name],
      is: (type: string) => requestHeaders['content-type'] === type,
      authSource: 'token',
      user: { id: 'cup-catalog-operator', roles: [], stationIds: [], connectorRoutes: [],
        permissions: [permission], permissionStationScopes: { [permission]: scope } },
      body: { expectedRevision: null, catalog: {} },
      async *[Symbol.asyncIterator]() { yield png; },
      ...extra
    } as unknown as RequestWithUser;
  }
  const read = 'gift-certificates:read';
  const manage = 'gift-certificates:manage';
  const publish = 'gift-certificates:publish';
  const originalFetch = globalThis.fetch;
  const calls: Array<{ url: string; init: RequestInit }> = [];
  globalThis.fetch = (async (url, init) => {
    calls.push({ url: String(url), init: init ?? {} });
    return Response.json({ draft: null, published: null });
  }) as typeof fetch;
  try {
    for (const handler of [controller.getGiftCatalog, controller.saveGiftDraft, controller.publishGiftDraft, controller.uploadGiftMedia]) {
      assert.equal(Reflect.getMetadata(CURRENT_ADMIN_SESSION_KEY, handler), true);
      assert.deepEqual(Reflect.getMetadata(ROLES_KEY, handler), []);
    }
    const response = () => fakeResponse().response;
    await assert.rejects(() => controller.getGiftCatalog(TENANT, request(read, { authSource: 'headers' }), response()), UnauthorizedException);
    await assert.rejects(() => controller.getGiftCatalog(TENANT, request(read, { user: undefined }), response()), UnauthorizedException);
    await assert.rejects(() => controller.getGiftCatalog(TENANT, request(read, {}, []), response()), ForbiddenException);
    await assert.rejects(() => controller.saveGiftDraft(TENANT, request(read), response()), ForbiddenException);
    await assert.rejects(() => controller.publishGiftDraft(TENANT, request(manage), response()), ForbiddenException);
    await assert.rejects(() => controller.uploadGiftMedia(TENANT, request(publish), response()), ForbiddenException);
    await assert.rejects(() => controller.getGiftCatalog('other-tenant', request(read), response()), NotFoundException);
    await assert.rejects(() => controller.saveGiftDraft(TENANT, request(manage, { headers: { ...headers, origin: 'https://other.test' } }), response()), ForbiddenException);
    const badKey = fakeResponse();
    await controller.saveGiftDraft(TENANT, request(manage, { headers: { ...headers, 'idempotency-key': 'short' } }), badKey.response);
    assert.equal(badKey.captured.statusCode, 400);
    assert.equal(calls.length, 0);

    await controller.getGiftCatalog(TENANT, request(read), response());
    await controller.saveGiftDraft(TENANT, request(manage), response());
    await controller.publishGiftDraft(TENANT, request(publish), response());
    await controller.uploadGiftMedia(TENANT, request(manage, { headers: { ...headers, 'content-type': 'image/png' } }), response());
    assert.deepEqual(calls.map(({ url, init }) => `${init.method} ${new URL(url).pathname}`), [
      'GET /admin/api/v1/local-padel/gift-certificate-catalog',
      'PUT /admin/api/v1/local-padel/gift-certificate-catalog/draft',
      'POST /admin/api/v1/local-padel/gift-certificate-catalog/draft/publish',
      'POST /admin/api/v1/local-padel/gift-certificate-media'
    ]);
    assert.deepEqual(calls[3].init.body, png);
    for (const { url, init } of calls) {
      const forwarded = init.headers as Record<string, string>;
      const proof = /^Bearer cupgiftv1\.(\d{10,16})\.([0-9a-f]{64})$/.exec(forwarded.Authorization);
      assert.ok(proof);
      const scopedKey = init.method === 'GET' ? '' : 'cup-gift:' + createHash('sha256')
        .update(JSON.stringify(['cup-catalog-operator', incomingKey])).digest('hex');
      assert.equal(forwarded['Idempotency-Key'] ?? '', scopedKey);
      const bodyHash = createHash('sha256').update(init.body as Buffer ?? '').digest('hex');
      const path = new URL(url).pathname.slice('/admin/api/v1/local-padel'.length);
      assert.equal(proof[2], createHmac('sha256', giftToken).update(JSON.stringify([
        'cupgiftv1', TENANT, proof[1], init.method, path, forwarded['X-Correlation-ID'],
        scopedKey, forwarded['Content-Type'] ?? '', bodyHash
      ])).digest('hex'));
    }
    const disabled = new PadlhubAdminProxyController(configuredService({ PADLHUB_GIFT_CATALOG_DELEGATION_TOKEN: TOKEN }));
    await assert.rejects(() => disabled.getGiftCatalog(TENANT, request(read), response()), ServiceUnavailableException);
    assert.equal(calls.length, 4);
  } finally {
    globalThis.fetch = originalFetch;
    delete process.env.PADLHUB_GIFT_CATALOG_DELEGATION_TOKEN;
  }
}

main().catch((error) => {
  process.stderr.write(`${error instanceof Error ? error.stack : String(error)}\n`);
  process.exitCode = 1;
});
