'use strict';

const { createHmac, createHash, randomUUID } = require('node:crypto');
const salesFeed = require('./gift-sales-feed.cjs');
// GIFT04 public cutover on 147. Earlier 100 RUB purchases were private controls.
const publicSalesStart = Date.parse('2026-12-16T14:32:47Z');
const registry = require('./gift-registry.cjs');
const pilot = require('./gift-pilot-view.cjs');
const { createServer } = require('node:http');

const records = require('./gift-records.cjs');
const operator = require('./gift-operator.cjs');
const verification = require('./gift-verification.cjs');
const allowed = verification.limiter();
const previewOrigin = 'https://padlhub.su';
const basePath = '/api/ui/gift-preview-admin';
const previewAPI = 'http://127.0.0.1:53007/admin/api/v1/local-padel';
const cupAccessURL = 'http://127.0.0.1:3000/api/auth/gift-certificate-access';
const operations = new Map([
  ['GET /gift-certificate-catalog', ['configure', 'gift_certificates.catalog.read']],
  ['POST /gift-certificate-media', ['configure', 'gift_certificates.catalog.manage']],
  ['PUT /gift-certificate-catalog/draft', ['configure', 'gift_certificates.catalog.manage']],
  ['POST /gift-certificate-catalog/draft/publish', ['configure', 'gift_certificates.catalog.publish']],
  ['POST /gift-certificates/lookup', ['check', 'gift_certificates.issued.read']],
  ['POST /gift-certificates/bind-phone', ['activate']],
  ['POST /gift-certificates/resume', ['activate']],
  ['POST /gift-certificates/reserve', ['activate']],
  ['POST /gift-certificates/activate', ['activate']],
  ['POST /gift-certificates/activate-local', ['activate']],
  ['POST /registry/issued', ['salesRead']],
  ['POST /registry/detail', ['salesRead']],
  ['POST /registry/operator-actions', ['salesRead']],
  ['GET /gift-certificate-analytics', ['analytics', 'gift_certificates.analytics.read']]
]);
const bodyLimits = new Map([
  ['/gift-certificate-media', 8 * 1024 * 1024],
  ['/gift-certificates/lookup', 1024]
]);
const imgTypes = new Set(['image/jpeg', 'image/png', 'image/webp']);
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

const journalPath = '/gift-certificate-purchase-attempts';
const uuidSource = '[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}';
const journalPages = new RegExp('^' + journalPath + '(?:\\?before=' + uuidSource + ')?$', 'i');
const journalPdf = new RegExp('^' + journalPath + '/(' + uuidSource + ')/certificate\\.pdf$', 'i');
const registryDocument = new RegExp('^/registry/(' + uuidSource + ')/(receipt|certificate[.]pdf)$');
const maximumPdfBytes = 8 * 1024 * 1024;

async function readPdf(upstream) {
  const size = Number(upstream.headers.get('content-length'));
  if (!upstream.body || size > maximumPdfBytes || upstream.headers.get('content-type') !== 'application/pdf') {
    throw new Error('Invalid certificate PDF response');
  }
  const reader = upstream.body.getReader();
  const chunks = [];
  let total = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maximumPdfBytes) throw new Error('Certificate PDF exceeds limit');
      chunks.push(value);
    }
    const pdf = Buffer.concat(chunks, total);
    if (pdf.subarray(0, 5).toString('ascii') !== '%PDF-') throw new Error('Invalid certificate PDF body');
    return pdf;
  } finally {
    await reader.cancel().catch(() => undefined);
  }
}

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
  const salesTenant = environment.GIFT04_REGISTRY_TENANT;
  if (salesTenant !== undefined && !uuid.test(salesTenant)) throw Error('Invalid sales tenant');
  return { secret, issuer, tenant, actor, session, ...(salesTenant ? { salesTenant } : {}) };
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

function createBridge(config, fetchRequest = fetch, audit = () => {}, readPilot = pilot.readPilot, readPilotPdf = pilot.readPdf, readRegistry = registry.readRegistry, readSales = salesFeed.readSales) {
  async function handle(request, response) {
    const target = request.url ?? '';
    const queryStart = target.indexOf('?');
    const pathname = queryStart === -1 ? target : target.slice(0, queryStart);
    const path = pathname.slice(basePath.length);
    const isPilotPage = request.method === 'GET' && target === basePath + '/pilot-10';
    const document = request.method === 'GET' && queryStart === -1 && registryDocument.exec(path);
    const isRegistry = request.method === 'GET' && target === basePath + '/registry';
    const isReceipt = document && document[2] === 'receipt';
    const isPilotPdf = (document && document[2] === 'certificate.pdf') || request.method === 'GET' && target === basePath + '/pilot-10/certificate.pdf';
    const isPilot = isPilotPdf || isPilotPage || (request.method === 'GET' && target === basePath + '/pilot-journal');
    const refuse = (status, body) => isPilotPage ? pilot.denied(response, status) : respond(response, status, body);
    const isSession = request.method === 'GET' && path === '/session';
    const pdfOrder = request.method === 'GET' && queryStart === -1 ? journalPdf.exec(path)?.[1] : undefined;
    const isJournal = request.method === 'GET' && journalPages.test(target.slice(basePath.length));
    const summary = config.salesTenant && request.method === 'GET' && path === '/sales-summary';
    if (config.salesTenant && (isPilot || isJournal || pdfOrder || path === '/gift-certificate-analytics')) {
      return respond(response, 404, { code: 'NOT_FOUND' });
    }
    const operation = summary ? ['analytics'] : isPilot || isRegistry || isReceipt ? ['salesRead'] : pdfOrder ? ['salesCopy', 'gift_certificates.sales.copy']
      : isJournal ? ['salesRead', 'gift_certificates.sales.read']
      : operations.get(request.method + ' ' + path);
    if (!pathname.startsWith(basePath + '/') || (!isSession && !operation) ||
        (queryStart !== -1 && path !== '/gift-certificate-analytics' && !isJournal && !summary)) {
      return respond(response, 404, { code: 'GIFT_PREVIEW_ROUTE_NOT_FOUND' });
    }
    const write = request.method !== 'GET';
    if (write && request.headers.origin !== previewOrigin) {
      return respond(response, 403, { code: 'GIFT_PREVIEW_ORIGIN_REQUIRED', message: 'Откройте редактор в ЦУП.' });
    }
    const cookie = cupCookie(request.headers.cookie);
    if (!cookie) return refuse(401, { code: 'CUP_SESSION_REQUIRED', message: 'Войдите в ЦУП.' });
    const identityResponse = await fetchRequest(cupAccessURL, {
      headers: { Accept: 'application/json', Cookie: cookie },
      redirect: 'error',
      signal: AbortSignal.timeout(3000)
    });
    if (identityResponse.status === 401 || identityResponse.status === 403) {
      return refuse(401, { code: 'CUP_SESSION_REQUIRED', message: 'Войдите в ЦУП.' });
    }
    if (!identityResponse.ok) throw new Error('CUP identity unavailable');
    const { actorId, access } = await identityResponse.json();
    if (typeof actorId !== 'string' || !actorId || actorId === 'anonymous') {
      return refuse(401, { code: 'CUP_SESSION_REQUIRED', message: 'Войдите в ЦУП.' });
    }
    const granted = {
      check: access?.check === true,
      activate: access?.activate === true,
      configure: access?.configure === true,
      analytics: access?.analytics === true,
      salesRead: access?.salesRead === true,
      salesCopy: access?.salesCopy === true
    };
    if (isSession && Object.values(granted).some(Boolean)) return respond(response, 200, { ok: true, access: granted, ...(config.salesTenant ? {localService:true} : {}) });
    if (!operation || !granted[operation[0]]) {
      return refuse(403, {
        code: 'GIFT_PREVIEW_PERMISSION_REQUIRED',
        message: 'У вашей роли ЦУП нет права на эту операцию с сертификатами.'
      });
    }
    if (isRegistry || isReceipt || summary) {
      if (isReceipt && (!granted.salesCopy || request.headers['sec-fetch-site'] === 'cross-site'))
        return refuse(403, { code: 'GIFT_RECEIPT_DENIED' });
      const actorRef = createHmac('sha256', config.secret).update('cup-gift-audit-v1\n' + actorId).digest('hex');
      if (config.salesTenant && (isRegistry || summary)) {
        let payload;
        if (summary) {
          const period = records.analyticsPeriod(queryStart === -1 ? null : target.slice(queryStart+1));
          if (!period) return refuse(400, {code:'GIFT_ANALYTICS_PERIOD_INVALID'});
          const report = await (config.readRecords ?? records.read)({
            action:'analytics',tenant:config.salesTenant,actorRef,...period
          });
          const aggregate = records.analytics(report,config.salesTenant);
          const {checked,more,orders,paid,amount,refunds,issued} = aggregate;
          payload = queryStart === -1 ? {checked,more,orders,paid,amount,refunds,issued} : aggregate;
        } else {
          const view = salesFeed.combine({items:[]}, await readSales(), config.salesTenant);
          const items = view.items.filter(row => row.amount >= 500000 ||
            (row.amount >= 1000 && Date.parse(row.created) >= publicSalesStart));
          payload = {...view,items};
        }
        const again = await fetchRequest(cupAccessURL, {
          headers:{ Accept:'application/json', Cookie:cookie }, redirect:'error', signal:AbortSignal.timeout(3000)
        });
        const current = again.ok && await again.json();
        if (current.actorId !== actorId || current.access?.[operation[0]] !== true ||
            (!summary && granted.salesCopy && current.access.salesCopy !== true))
          return refuse(403, { code:'GIFT_SESSION_CHANGED' });
        audit({ operation:summary ? 'gift-sales-summary' : 'gift-registry-read', actorRef, correlationId:randomUUID(), status:200 });
        return respond(response,200,payload);
      }
      const raw = registry.validate(await readRegistry());
      if (isRegistry) {
        const view = await registry.list(raw, granted.salesCopy ? actorRef : null, readPilot);
        audit({ operation:'gift-registry-read', actorRef, correlationId:randomUUID(), status:200 });
        return respond(response, 200, view);
      }
      const row = raw.items.find(r => r.order === document[1]);
      const location = registry.receiptFor(row, actorRef);
      if (!location) return refuse(404, { code:'GIFT_RECEIPT_UNAVAILABLE' });
      const confirm = await fetchRequest(cupAccessURL, {
        headers:{ Accept:'application/json', Cookie:cookie }, redirect:'error', signal:AbortSignal.timeout(3000)
      });
      const current = confirm.ok && await confirm.json();
      if (current.actorId !== actorId || current.access?.salesRead !== true || current.access.salesCopy !== true)
        return refuse(403, { code:'GIFT_SESSION_CHANGED' });
      response.once('finish', () => audit({ operation:'gift-receipt-open', actorRef,
        correlationId:randomUUID(), status:303, order:row.order }));
      response.writeHead(303, { Location:location, 'Cache-Control':'private, no-store',
        'Referrer-Policy':'no-referrer', 'X-Robots-Tag':'noindex, nofollow' });
      return response.end();
    }
    if (isPilot) {
      if (isPilotPdf && !granted.salesCopy) return refuse(403, { code: 'PILOT_COPY_REQUIRED' });
      const raw = await readPilot();
      const view = pilot.snapshot(raw);
      const actorRef = createHmac('sha256', config.secret).update('cup-gift-audit-v1\n' + actorId).digest('hex');
      const digest = granted.salesCopy && pilot.permittedPdf(raw, view, actorRef);
      if (isPilotPdf) {
        const hold = () => refuse(409, { code: 'PILOT_COPY_HELD' });
        if (!digest || (document && document[1] !== view.attempt.order) || request.headers.range || request.headers['sec-fetch-site'] === 'cross-site') return hold();
        const pdf = await readPilotPdf();
        if (!Buffer.isBuffer(pdf) || pdf.length < 4096 || pdf.length > 900000 ||
            pdf.subarray(0, 5).toString('ascii') !== '%PDF-' ||
            createHash('sha256').update(pdf).digest('hex') !== digest) return hold();
        const confirm = await fetchRequest(cupAccessURL, {
          headers: { Accept: 'application/json', Cookie: cookie },
          redirect: 'error', signal: AbortSignal.timeout(3000)
        });
        if (!confirm.ok) return refuse(403, { code: 'PILOT_SESSION_CHANGED' });
        const current = await confirm.json();
        if (current.actorId !== actorId || current.access?.salesRead !== true || current.access.salesCopy !== true)
          return refuse(403, { code: 'PILOT_SESSION_CHANGED' });
        const latest = await readPilot();
        const refreshed = pilot.snapshot(latest);
        if (pilot.permittedPdf(latest, refreshed, actorRef) !== digest ||
            refreshed.attempt.id !== view.attempt.id || refreshed.attempt.order !== view.attempt.order) return hold();
        const correlationId = randomUUID();
        response.once('finish', () => audit({ operation: 'gift-pilot-pdf-served', actorRef,
          correlationId, status: 200, order: view.attempt.order, attempt: view.attempt.id }));
        response.writeHead(200, {
          'Content-Type': 'application/pdf', 'Content-Length': pdf.length,
          'Content-Disposition': 'attachment; filename="PadlHub-gift.pdf"',
          'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff',
          'Content-Security-Policy': "default-src 'none'; frame-ancestors 'none'; sandbox",
          'Cross-Origin-Resource-Policy': 'same-origin', 'Referrer-Policy': 'no-referrer',
          'X-Robots-Tag': 'noindex, nofollow'
        });
        return response.end(pdf);
      }
      audit({ operation: 'gift-pilot-read', actorRef, correlationId: randomUUID(), status: 200 });
      return isPilotPage ? pilot.showPilot(response, view, Boolean(digest)) : respond(response, 200, view);
    }
    const [, upstreamPermission] = operation;
    const service = operation[0] === 'activate';
    const record = path === '/registry/issued' || path === '/registry/detail';
    if (record && (!config.salesTenant || !granted.salesCopy))
      return refuse(403, {code:'GIFT_RECORD_ACCESS'});
    if (service && config.salesTenant && path !== '/gift-certificates/activate-local')
      return refuse(409, {code:'GIFT_REFRESH_REQUIRED',message:'Обновите страницу для активации по телефону.'});
    if (path === '/gift-certificates/activate-local' && !config.salesTenant)
      return refuse(403, {code:'GIFT_SALES_REQUIRED'});
    if (service && !granted.check) {
      return respond(response, 403, { code: 'GIFT_CHECK_REQUIRED', message: 'Нужно право проверки сертификата.' });
    }
    let upstreamPath = isJournal ? target.slice(basePath.length) : path;
    if (path === '/gift-certificate-analytics') {
      const period = new URLSearchParams(queryStart === -1 ? '' : target.slice(queryStart + 1));
      const from = period.get('from');
      const through = period.get('through');
      const isoDate = /^\d{4}-\d{2}-\d{2}$/;
      if (period.size !== 2 || !isoDate.test(from ?? '') || !isoDate.test(through ?? '')) {
        return respond(response, 400, { code: 'GIFT_ANALYTICS_PERIOD_INVALID', message: 'Укажите период анализа.' });
      }
      upstreamPath += '?' + new URLSearchParams({ from, through }).toString();
    }

    const correlationId = randomUUID();
    const headers = {
      Accept: pdfOrder ? 'application/pdf, application/json' : 'application/json',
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
      const maximum = record || path === '/gift-certificates/lookup' || path === '/registry/operator-actions' ? 1024 : service ? 2048 : upload ? 8 * 1024 * 1024 : 256 * 1024;
      body = await bodyWithLimit(request, maximum);
      if (!body) return respond(response, 413, { code: 'GIFT_PREVIEW_BODY_TOO_LARGE', message: 'Файл превышает допустимый размер.' });
      headers['Content-Type'] = contentType;
      headers['Idempotency-Key'] = idempotency;
    }
    if (record) {
      const input = records.parse(body, path.split('/').pop());
      if (!input) return refuse(400, {code:'GIFT_RECORD_INPUT'});
      const actorRef = createHmac('sha256', config.secret).update('cup-gift-audit-v1\n' + actorId).digest('hex');
      const command = {...input,tenant:config.salesTenant,actorRef};
      const data = await (config.readRecords ?? records.read)(command);
      const again = await fetchRequest(cupAccessURL, {
        headers:{Accept:'application/json',Cookie:cookie},redirect:'error',signal:AbortSignal.timeout(3000)
      });
      const current = again.ok && await again.json();
      if (current.actorId !== actorId || current.access?.salesRead !== true || current.access.salesCopy !== true)
        return refuse(403, {code:'GIFT_SESSION_CHANGED'});
      const page = records.clean(data,command);
      audit({operation:path,actorRef,correlationId,status:200,...(input.order ? {orderId:input.order} : {})});
      return respond(response,200,page);
    }
    if (path === '/registry/operator-actions') {
      const actorRef = createHmac('sha256', config.secret).update('cup-gift-audit-v1\n' + actorId).digest('hex');
      let page;
      try { page = JSON.parse(body.toString('utf8')); } catch { page = null; }
      if (!page || typeof page !== 'object' || Array.isArray(page) ||
          Object.keys(page).some(k => k !== 'before') || ('before' in page && !uuid.test(page.before))) {
        return respond(response, 400, {code:'GIFT_HISTORY_INPUT'});
      }
      const history = await (config.privateService ?? operator.privateService)({action:'history',actorRef,...page});
      const fresh = await fetchRequest(cupAccessURL, {
        headers:{Accept:'application/json',Cookie:cookie},redirect:'error',signal:AbortSignal.timeout(3000)
      });
      const current = fresh.ok && await fresh.json();
      if (current.actorId !== actorId || current.access?.salesRead !== true)
        return respond(response,403,{code:'GIFT_PREVIEW_PERMISSION_REQUIRED'});
      const pageResult = operator.historyPage(history);
      audit({operation:path, actorRef, correlationId, status:200});
      return respond(response,200,pageResult);
    }
    if (service || path === '/gift-certificates/lookup') {
      const actorRef = createHmac('sha256', config.secret).update('cup-gift-audit-v1\n' + actorId).digest('hex');
      function finish(status, result) {
        audit({ operation: path, actorRef, correlationId, status });
        return respond(response, status, result);
      }
      if (!allowed(actorRef)) return finish(429, { code: 'GIFT_LOOKUP_LIMIT', message:'Слишком много запросов. Подождите минуту.' });
      const action = path.split('/').pop();
      const input = service && operator.parse(body, action);
      if (service && !input) return finish(400, { code:'GIFT_INPUT', message:operator.errors.INPUT });
      const query = service ? {code: input.code.toUpperCase()} : verification.parseInput(body);
      if (!query) return finish(400, { code: 'GIFT_LOOKUP_INPUT' });
      try {
        let data;
        if (config.salesTenant && query.preview) return finish(200, { certificates: [] });
        if (query.preview) {
          headers.Authorization = 'Bearer ' + mintToken(config, upstreamPermission);
          const preview = await fetchRequest(previewAPI + path, {
            method: 'POST', headers, body: JSON.stringify({code: query.code}),
            redirect: 'error', signal: AbortSignal.timeout(5000)
          });
          if (!preview.ok) throw new Error('Preview unavailable');
          data = await preview.json();
        } else {
          data = await (config.privateLookup ?? verification.privateLookup)(actorRef, query);
        }
        const result = verification.sanitize(data, query.preview);
        const fresh = await fetchRequest(cupAccessURL, {
          headers: { Accept: 'application/json', Cookie: cookie }, redirect: 'error', signal: AbortSignal.timeout(3000)
        });
        const current = fresh.ok && await fresh.json();
        if (current.actorId !== actorId || current.access?.check !== true || (service && current.access?.activate !== true))
          return finish(403, { code: 'GIFT_PREVIEW_PERMISSION_REQUIRED', message: 'Сессия или права изменились. Обновите страницу.' });
        const item = result.certificates.length === 1 && result.certificates[0];
        const sales = item && item.source === 'GIFT04' && query.code && /^PHUL02-[A-Z0-9]{6}$/.test(query.code);
        const run = config.privateService ?? operator.privateService;
        if (service) {
          if (!sales || item.certificateNumber !== input.certificateId || !Number.isSafeInteger(item.amountMinor) || item.amountMinor < 1000 ||
              !item.issuedAt || item.activationStatus === 'UNKNOWN' || item.bindingStatus === 'UNKNOWN')
            return finish(409, {code:'GIFT_INELIGIBLE',message:operator.errors.INELIGIBLE});
          const reason = item.refundStatus !== 'NONE' ? 'REFUND'
            : item.paymentStatus !== 'PAID' ? 'STALE'
            : item.activationStatus === 'ACTIVATED' ? 'USED'
            : item.status !== 'NOT_ACTIVATED' ? 'INELIGIBLE' : null;
          if (reason) return finish(409, {code:'GIFT_' + reason, message:operator.errors[reason]});
          const saved = await run({ ...input, action, actorRef, ...(action === 'activate-local' ? {actorId,tenant:config.salesTenant} : {}), key:headers['Idempotency-Key'] });
          if (Object.hasOwn(operator.errors, saved.error)) {
            return finish(saved.error === 'INPUT' ? 400 : 409,
              {code:'GIFT_' + saved.error, message:operator.errors[saved.error]});
          }
          if (saved.result !== 'SUCCESS' || (action === 'activate-local' && saved.certificate?.activationStatus !== 'ACTIVATED')) throw new Error('Unknown outcome');
          return finish(200, {result:'SUCCESS',certificate:operator.decorate(item, saved.certificate)});
        }
        if (sales && current.access.activate === true) {
          try {
            const state = await run({action:'lookup',actorRef,code:query.code});
            result.certificates = [operator.decorate(item,state.certificate)];
          } catch {
            item.serviceMessage = 'Не удалось проверить операции. Повторите проверку позже.';
          }
        }
        if (config.salesTenant) result.certificates = result.certificates.filter(row => row.source !== 'GIFT106');
        return finish(200, result);
      } catch {
        return finish(503, { code: 'GIFT_LOOKUP_UNAVAILABLE', message: 'Не удалось проверить реестры сертификатов.' });
      }
    }
    headers.Authorization = 'Bearer ' + mintToken(config, upstreamPermission);

    const upstream = await fetchRequest(previewAPI + upstreamPath, {
      method: request.method,
      headers,
      body,
      redirect: 'error',
      signal: AbortSignal.timeout(15000)
    });
    if (pdfOrder && upstream.status === 200) {
      const pdf = await readPdf(upstream);
      const actorRef = createHmac('sha256', config.secret).update('cup-gift-audit-v1\n' + actorId).digest('hex');
      audit({ operation: 'gift-certificate-pdf-copy', orderId: pdfOrder, actorRef, correlationId, status: 200 });
      response.writeHead(200, {
        'Content-Type': 'application/pdf',
        'Content-Disposition': 'attachment; filename="gift-certificate.pdf"',
        'Content-Length': pdf.length,
        'Cache-Control': 'private, no-store',
        'X-Content-Type-Options': 'nosniff'
      });
      return response.end(pdf);
    }
    if (!upstream.headers.get('content-type')?.startsWith('application/json')) {
      throw new Error('Invalid gift preview response');
    }
    if (upstream.status >= 500) throw new Error('Gift preview unavailable');
    const result = await upstream.json();
    if (write) {
      const actorRef = createHmac('sha256', config.secret).update('cup-gift-audit-v1\n' + actorId).digest('hex');
      audit({ operation: path, actorRef, correlationId, status: upstream.status });
    }
    respond(response, upstream.status, result);
  }

  return createServer((request, response) => {
    void handle(request, response).catch(() => {
      if (!response.headersSent) {
        if (request.method === 'GET' && request.url === basePath + '/pilot-10') return pilot.denied(response, 503);
        respond(response, 502, {
          code: 'GIFT_PREVIEW_ADMIN_UNAVAILABLE',
          message: 'Раздел сертификатов временно недоступен.'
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
