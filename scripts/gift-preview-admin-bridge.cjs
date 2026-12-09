'use strict';

const { createHmac, randomUUID } = require('node:crypto');
const { createServer } = require('node:http');

const previewOrigin = 'https://padlhub.su';
const basePath = '/api/ui/gift-preview-admin';
const previewAPI = 'http://127.0.0.1:53007/admin/api/v1/local-padel';
const cupIdentityURL = 'http://127.0.0.1:3000/api/auth/me';
const permissions = {
  'GET /gift-certificate-analytics': 'gift_certificates.analytics.read',
  'GET /gift-certificate-catalog': 'gift_certificates.catalog.read',
  'POST /gift-certificate-media': 'gift_certificates.catalog.manage',
  'PUT /gift-certificate-catalog/draft': 'gift_certificates.catalog.manage',
  'POST /gift-certificate-catalog/draft/publish': 'gift_certificates.catalog.publish'
};
const imgTypes = new Set(['image/jpeg', 'image/png', 'image/webp']);
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

function previewConfig(environment) {
  const {
    JWT_ACCESS_SECRET: secret,
    JWT_ISSUER: issuer,
    GIFT_PREVIEW_ADMIN_TENANT_ID: tenant,
    GIFT_PREVIEW_ADMIN_ACTOR_ID: actor,
    GIFT_PREVIEW_ADMIN_SESSION_ID: session
  } = environment;
  if (!secret || secret.length < 32 || issuer !== 'gift-certificates-local' ||
      ![tenant, actor, session].every((id) => uuid.test(id || ''))) {
    throw new Error('Invalid isolated gift preview configuration');
  }
  return { secret, issuer, tenant, actor, session };
}

function mintToken(config, permission) {
  const now = Math.floor(Date.now() / 1000);
  const claims = {
    iss: config.issuer,
    aud: 'phub-admin',
    sub: config.actor,
    tenants: [config.tenant],
    sid: config.session,
    roles: ['admin'],
    permissions: [permission],
    iat: now,
    exp: now + 30
  };
  const encoded = (data) => Buffer.from(JSON.stringify(data)).toString('base64url');
  const message = encoded({ alg: 'HS256' }) + '.' + encoded(claims);
  return message + '.' + createHmac('sha256', config.secret).update(message).digest('base64url');
}

function cupCookie(header) {
  const credentials = (header || '').split(';').map((part) => part.trim())
    .filter((part) => part.startsWith('phab_admin_token='));
  if (credentials.length !== 1 || credentials[0].length > 4096) return;
  if (!/^phab_admin_token=[a-zA-Z0-9._%-]+$/.test(credentials[0])) return;
  return credentials[0];
}

function respond(response, status, body) {
  response.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'private, no-store',
    'X-Content-Type-Options': 'nosniff'
  });
  response.end(JSON.stringify(body));
}

async function bodyWithLimit(request, maximum) {
  const declared = request.headers['content-length'];
  if (declared !== undefined && Number(declared) > maximum) return;
  const chunks = [];
  let size = 0;
  // Do not tear down the socket on a size rejection before the HTTP error is sent.
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > maximum) return;
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

function createBridge(config, fetchRequest = fetch, audit = () => {}) {
  async function handle(request, response) {
    const rawPath = request.url?.slice(basePath.length);
    const queryStart = rawPath?.indexOf('?') ?? -1;
    const path = queryStart < 0 ? rawPath : rawPath.slice(0, queryStart);
    const isAnalytics = request.method === 'GET' && path === '/gift-certificate-analytics';
    const isSession = request.method === 'GET' && path === '/session';
    const permission = permissions[request.method + ' ' + path];
    if (!request.url?.startsWith(basePath + '/') || (!isSession && !permission) || (queryStart >= 0 && !isAnalytics)) {
      return respond(response, 404, { code: 'GIFT_PREVIEW_ROUTE_NOT_FOUND' });
    }
    const write = request.method !== 'GET';
    if (write && request.headers.origin !== previewOrigin) {
      return respond(response, 403, { code: 'GIFT_PREVIEW_ORIGIN_REQUIRED', message: 'Откройте редактор в ЦУП.' });
    }
    const cookie = cupCookie(request.headers.cookie);
    if (!cookie) return respond(response, 401, { code: 'CUP_SESSION_REQUIRED', message: 'Войдите в ЦУП.' });
    const identityResponse = await fetchRequest(cupIdentityURL, {
      headers: { Accept: 'application/json', Cookie: cookie },
      redirect: 'error',
      signal: AbortSignal.timeout(3000)
    });
    if (identityResponse.status === 401 || identityResponse.status === 403) {
      return respond(response, 401, { code: 'CUP_SESSION_REQUIRED', message: 'Войдите в ЦУП.' });
    }
    if (!identityResponse.ok) throw new Error('CUP identity unavailable');
    const { user } = await identityResponse.json();
    if (user?.authSource !== 'token' || typeof user.id !== 'string' || !user.id || user.id === 'anonymous') {
      return respond(response, 401, { code: 'CUP_SESSION_REQUIRED', message: 'Войдите в ЦУП.' });
    }
    if (!Array.isArray(user.roles) || !user.roles.includes('SUPER_ADMIN')) {
      return respond(response, 403, { code: 'GIFT_PREVIEW_PERMISSION_REQUIRED', message: 'У вашей роли ЦУП нет доступа к тестовому каталогу.' });
    }
    if (isSession) return respond(response, 200, { ok: true });

    const correlationId = randomUUID();
    const headers = {
      Accept: 'application/json',
      'X-App-Platform': 'cup-admin',
      'X-Correlation-ID': correlationId
    };
    let body;
    if (write) {
      const upload = path === '/gift-certificate-media';
      const contentType = request.headers['content-type'];
      if (upload ? !imgTypes.has(contentType) : contentType !== 'application/json') {
        return respond(response, 415, { code: 'GIFT_PREVIEW_MEDIA_TYPE_INVALID', message: 'Проверьте формат данных.' });
      }
      const idempotency = request.headers['idempotency-key'];
      if (typeof idempotency !== 'string' || !/^[a-zA-Z0-9._-]{8,128}$/.test(idempotency)) {
        return respond(response, 400, { code: 'IDEMPOTENCY_KEY_REQUIRED' });
      }
      body = await bodyWithLimit(request, upload ? 8 * 1024 * 1024 : 256 * 1024);
      if (!body) return respond(response, 413, { code: 'GIFT_PREVIEW_BODY_TOO_LARGE', message: 'Файл превышает допустимый размер.' });
      headers['Content-Type'] = contentType;
      headers['Idempotency-Key'] = idempotency;
    }
    headers.Authorization = 'Bearer ' + mintToken(config, permission);

    let query = '';
    if (isAnalytics) {
      const params = new URLSearchParams(queryStart < 0 ? '' : rawPath.slice(queryStart + 1));
      const from = params.get('from');
      const through = params.get('through');
      const calendarDate = /^\d{4}-\d{2}-\d{2}$/;
      if (params.size !== 2 || !calendarDate.test(from || '') || !calendarDate.test(through || '')) {
        return respond(response, 400, { code: 'GIFT_ANALYTICS_PERIOD_INVALID', message: 'Укажите начало и конец периода.' });
      }
      query = '?' + new URLSearchParams({ from, through });
    }
    const upstream = await fetchRequest(previewAPI + path + query, {
      method: request.method,
      headers,
      body,
      redirect: 'error',
      signal: AbortSignal.timeout(15000)
    });
    if (!upstream.headers.get('content-type')?.startsWith('application/json')) {
      throw new Error('Invalid gift preview response');
    }
    if (upstream.status >= 500) throw new Error('Gift preview unavailable');
    const result = await upstream.json();
    if (write) {
      const actorRef = createHmac('sha256', config.secret).update('cup-gift-audit-v1\n' + user.id).digest('hex');
      audit({ operation: path, actorRef, correlationId, status: upstream.status });
    }
    respond(response, upstream.status, result);
  }

  return createServer((request, response) => {
    void handle(request, response).catch(() => {
      if (!response.headersSent) {
        respond(response, 502, {
          code: 'GIFT_PREVIEW_ADMIN_UNAVAILABLE',
          message: 'Тестовый каталог временно недоступен.'
        });
      }
    });
  });
}

if (require.main === module) {
  const config = previewConfig(process.env);
  createBridge(config, fetch, (entry) => console.log(JSON.stringify(entry))).listen(15575, '127.0.0.1');
}

module.exports = { createBridge, previewConfig };
