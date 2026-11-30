import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { createServer } from 'node:http';
import { exactKeys, uuid } from './store.mjs';

export const CUP_ROUTE = '/api/internal/subscriptions/lk-test-residency-quote-context';
export const LK_ROUTE = '/internal/lk-test/quote-read';
export const PORT = 18943;
const MAX_BODY = 4096;
const MAX_RESPONSE = 512 * 1024;
const MAX_IN_FLIGHT = 4;
const RECEIPT_LIFETIME_MS = 30_000;
const tokenPattern = /^[A-Za-z0-9_-]{32,128}$/;
const bearerPattern = /^Bearer [\w.-]{3,12000}$/;
const remoteLoopback = new Set(['127.0.0.1', '::ffff:127.0.0.1']);
const receiptFormat = /^(\d{13})\.([A-Za-z0-9_-]{43})$/;

const statusError = status => Object.assign(new Error('BROKER_REFUSED'), { status });
const readJson = async (stream, cap) => {
  let size = 0;
  const chunks = [];
  for await (const part of stream) {
    const buffer = Buffer.from(part);
    size += buffer.length;
    if (size > cap) throw statusError(413);
    chunks.push(buffer);
  }
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8')); }
  catch { throw statusError(400); }
};

function response(res, status, body) {
  const json = JSON.stringify(body);
  if (Buffer.byteLength(json) > MAX_RESPONSE) return response(res, 503, { code: 'LK_TEST_READ_UNAVAILABLE' });
  res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  res.end(json);
}

function equivalentToken(value, key) {
  return typeof value === 'string' && tokenPattern.test(value) && Buffer.byteLength(value) === key.length
    && timingSafeEqual(Buffer.from(value), key);
}

export function createBroker({ token, authorizeLk, findLk, readCup, observe = () => {}, now = Date.now }) {
  if (!tokenPattern.test(token ?? '')) throw new Error('INVALID_BROKER_TOKEN');
  const key = Buffer.from(token);
  const receiptKey = randomBytes(32);
  const signature = (deadline, authorization, binding) => createHmac('sha256', receiptKey)
    .update(JSON.stringify(['lk-test-metadata-v1', deadline, authorization, binding])).digest('base64url');
  let inFlight = 0;
  const server = createServer(async (req, res) => {
    if (!remoteLoopback.has(req.socket.remoteAddress) || req.method !== 'POST'
      || ![LK_ROUTE, CUP_ROUTE].includes(req.url)) return response(res, 404, { code: 'NOT_FOUND' });
    const authorization = req.headers.authorization;
    if (req.headers['x-subscriptions-integration-token'] !== undefined
      || req.headers['x-residency-quote-context-token'] !== undefined
      || !equivalentToken(req.headers['x-lk-test-broker-token'], key)
      || !bearerPattern.test(authorization ?? '')) return response(res, 403, { code: 'LK_TEST_READ_FORBIDDEN' });
    if (String(req.headers['content-type'] ?? '').split(';')[0] !== 'application/json') return response(res, 415, { code: 'INVALID_MEDIA_TYPE' });
    if (Number(req.headers['content-length']) > MAX_BODY) return response(res, 413, { code: 'BODY_TOO_LARGE' });
    if (inFlight >= MAX_IN_FLIGHT) return response(res, 429, { code: 'LK_TEST_READ_BUSY' });
    inFlight++;
    const stage = req.url === CUP_ROUTE ? 'cup_context' : 'lk_find';
    let status = 200;
    try {
      const input = await readJson(req, MAX_BODY);
      if (stage === 'cup_context') {
        if (!exactKeys(input, ['clientSubscriptionId']) || !uuid(input.clientSubscriptionId)) throw statusError(400);
        const result = await readCup(authorization, { clientSubscriptionId: input.clientSubscriptionId });
        response(res, 200, result);
      } else {
        const first = input?.operation === 'metadata';
        if (!exactKeys(input, first ? ['operation', 'subscriptionIds'] : ['operation', 'subscriptionIds', 'receipt'])
          || !['metadata', 'catalog', 'operations'].includes(input.operation)
          || !Array.isArray(input.subscriptionIds) || input.subscriptionIds.length < 1 || input.subscriptionIds.length > 20
          || !input.subscriptionIds.every(uuid) || new Set(input.subscriptionIds.map(id => id.toLowerCase())).size !== input.subscriptionIds.length) throw statusError(400);
        const previous = first ? null : typeof input.receipt === 'string' && receiptFormat.exec(input.receipt);
        if (!first && (!previous || Number(previous[1]) <= now())) throw statusError(409);
        await authorizeLk(authorization);
        let receipt;
        const rows = await findLk(input.operation, input.subscriptionIds, binding => {
          if (first) {
            const deadline = String(now() + RECEIPT_LIFETIME_MS);
            receipt = deadline + '.' + signature(deadline, authorization, binding);
          } else if (Number(previous[1]) <= now() || !timingSafeEqual(
            Buffer.from(previous[2]), Buffer.from(signature(previous[1], authorization, binding))
          )) throw statusError(409);
        });
        response(res, 200, { rows, ...(first ? { receipt } : {}) });
      }
    } catch (error) {
      const code = typeof error?.getStatus === 'function' ? error.getStatus() : error?.status;
      status = [400, 401, 403, 409, 413].includes(code) ? code : 503;
      if (!res.destroyed && !res.headersSent) response(res, status, { code: status < 500 ? 'LK_TEST_READ_REFUSED' : 'LK_TEST_READ_UNAVAILABLE' });
    } finally {
      inFlight--;
      observe({ stage, status: res.headersSent ? res.statusCode : status });
    }
  });
  server.requestTimeout = 10000;
  server.headersTimeout = 5000;
  server.keepAliveTimeout = 2000;
  return server;
}

export function createBrokerClient({ token, port = PORT, send = fetch }) {
  if (!tokenPattern.test(token ?? '') || !Number.isSafeInteger(port) || port < 1 || port > 65535) throw new Error('INVALID_BROKER_CLIENT');
  const post = (path, authorization, body, signal) => send('http://127.0.0.1:' + port + path, {
    method: 'POST', redirect: 'error',
    headers: { Authorization: authorization, 'X-Lk-Test-Broker-Token': token, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(9500)]) : AbortSignal.timeout(9500)
  });
  return Object.freeze({
    cupContext: (authorization, clientSubscriptionId, signal) => post(CUP_ROUTE, authorization, { clientSubscriptionId }, signal),
    async lkFind(authorization, operation, subscriptionIds, { signal, receipt } = {}) {
      const res = await post(LK_ROUTE, authorization, { operation, subscriptionIds, receipt }, signal);
      if (!res.ok || !res.body) throw new Error('LK_TEST_READ_UNAVAILABLE');
      return readJson(res.body, MAX_RESPONSE);
    }
  });
}
