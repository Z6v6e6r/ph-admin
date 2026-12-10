import { createServer, request as httpRequest } from 'node:http';

export const VIVA_TOKEN_SOCKET = '/run/lk-test-viva-token/token.sock';
const NODE_RED_CONTEXT = '/context/global/vivacrm_access_token';
const RELAY_PATH = '/viva-token';
const VIVA_ISSUER = 'https://kc.vivacrm.ru/realms/prod';
const MAX_BYTES = 24_576;
const RELAY_TIMEOUT_MS = 2_000;
const fail = () => new Error('LK_TEST_VIVA_TOKEN_UNAVAILABLE');

function checkedToken(value, now) {
  if (typeof value !== 'string' || value.length > MAX_BYTES - 128
    || !/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(value)) throw fail();
  let claims;
  try { claims = JSON.parse(Buffer.from(value.split('.')[1], 'base64url').toString('utf8')); }
  catch { throw fail(); }
  // This is a freshness check. Viva still verifies the signature and use of the token.
  if (claims?.iss !== VIVA_ISSUER || !Number.isSafeInteger(claims.exp)
    || claims.exp * 1000 <= now() + 10_000) throw fail();
  return value;
}

async function boundedJson(stream) {
  const chunks = [];
  let size = 0;
  for await (const chunk of stream) {
    const bytes = Buffer.from(chunk);
    size += bytes.length;
    if (size > MAX_BYTES) throw fail();
    chunks.push(bytes);
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

function readHttpJson(options, timeout, requestImpl = httpRequest) {
  return new Promise((resolve, reject) => {
    const request = requestImpl({
      ...options, method: 'GET', agent: false, signal: AbortSignal.timeout(timeout)
    }, async response => {
      try {
        if (response.statusCode !== 200) throw fail();
        resolve(await boundedJson(response));
      } catch {
        response.destroy();
        reject(fail());
      }
    });
    request.on('error', () => reject(fail()));
    request.end();
  });
}

export function createNodeRedTokenReader({ contextToken, requestImpl, now = Date.now }) {
  if (typeof contextToken !== 'string' || !/^[A-Za-z0-9._~-]{16,4096}$/.test(contextToken)) throw fail();
  return async () => checkedToken(
    (await readHttpJson({
        host: '127.0.0.1', port: 1880, path: NODE_RED_CONTEXT,
        headers: { Authorization: 'Bearer ' + contextToken, Accept: 'application/json' },
      }, RELAY_TIMEOUT_MS - 250, requestImpl))?.msg, now
  );
}

export function matchesRelaySocket(fdLink, unixSockets) {
  const inode = /^socket:\[(\d+)\]$/.exec(fdLink)?.[1];
  return !!inode && unixSockets.split('\n').some(row => {
    const fields = row.trim().split(/\s+/);
    return fields.length === 8 && fields[3] === '00010000' && fields[4] === '0001'
      && fields[6] === inode && fields[7] === VIVA_TOKEN_SOCKET;
  });
}

export function createVivaTokenRelay({ readToken, now = Date.now }) {
  let running = 0;
  return createServer({ headersTimeout: 2_000, requestTimeout: 2_000 }, async (req, res) => {
    const send = (status, body) => {
      res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify(body));
    };
    if (req.socket.remoteAddress !== undefined || req.method !== 'GET' || req.url !== RELAY_PATH
      || req.headers['transfer-encoding'] !== undefined
      || (req.headers['content-length'] !== undefined && req.headers['content-length'] !== '0')) {
      return send(404, { code: 'NOT_FOUND' });
    }
    if (running >= 4) return send(503, { code: 'LK_TEST_VIVA_TOKEN_UNAVAILABLE' });
    running++;
    try { send(200, { token: checkedToken(await readToken(), now) }); }
    catch { send(503, { code: 'LK_TEST_VIVA_TOKEN_UNAVAILABLE' }); }
    finally { running--; }
  });
}

export function createSocketVivaTokenSource({ socketPath = VIVA_TOKEN_SOCKET, now = Date.now } = {}) {
  return async () => checkedToken(
    (await readHttpJson({ socketPath, path: RELAY_PATH }, RELAY_TIMEOUT_MS))?.token, now
  );
}

// The CUP release is pinned. Its compiled service obtains one token through this
// method before the provider GETs. Never run a Viva module lifecycle hook here.
export function createVivaClient(VivaAdminService, readToken) {
  if (!readToken) return new VivaAdminService();
  if (typeof VivaAdminService.prototype.resolveAccessToken !== 'function') throw fail();
  class RelayVivaService extends VivaAdminService {
    resolveAccessToken() { return readToken(); }
  }
  return new RelayVivaService();
}
