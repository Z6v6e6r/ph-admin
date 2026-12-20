import { randomUUID } from 'node:crypto';
import { isIP } from 'node:net';
import { connect } from 'node:tls';
import type { LundaSyncConfig } from './lunda-sync';

type Scope = Pick<LundaSyncConfig, 'tenant' | 'station' | 'account'>;
type Ports = Pick<LundaSyncConfig, 'readCursor' | 'receive'>;
type Endpoint = Scope & {
  host: string; port: number; serverName: string;
  peer: string; ca: string; cert: string; key: string;
  timeoutMs?: number;
};

const protocol = 'cup-lunda-import/1';
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const failed = () => new Error('CUSTOMER_LUNDA_TRANSPORT');
const invalid = () => new Error('CUSTOMER_LUNDA_INVALID');
const signaturePattern = /^[a-zA-Z0-9_-]{86}$/;
function exact(value: unknown, fields: string): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value) &&
    Object.keys(value).sort().join(',') === fields;
}

// Server-injected endpoint. No HTTP, proxy, dynamic destination or automatic redelivery.
export function createLundaTransport(input: Endpoint): Ports {
  const { host, port, serverName, peer, ca, cert, key, tenant, station, account, timeoutMs = 4500 } = input;
  if (!isIP(host) || host === '0.0.0.0' || host === '::' || !Number.isInteger(port) || port < 1 || port > 65535 ||
      !/^[a-zA-Z0-9.-]{1,253}$/.test(serverName) || isIP(serverName) || !/^[a-f0-9]{64}$/.test(peer) ||
      ![ca, cert, key].every(v => typeof v === 'string' && v.trim()) ||
      ![tenant, station, account].every(v => typeof v === 'string' && uuid.test(v)) ||
      !Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 10000) throw failed();

  async function exchange(signal: AbortSignal, command: { action: 'cursor' } |
    { action: 'page'; body: string; signature: string }) {
    const nonce = randomUUID();
    let raw = '';
    try {
      if (signal.aborted) throw failed();
      const socket = connect({ host, port, servername: serverName, ca, cert, key,
        minVersion: 'TLSv1.3', ALPNProtocols: [protocol], rejectUnauthorized: true });
      const stop = () => { socket.destroy(); };
      const deadline = setTimeout(stop, timeoutMs);
      signal.addEventListener('abort', stop, { once: true });
      try {
        socket.once('secureConnect', () => {
          const pin = socket.getPeerCertificate()?.fingerprint256?.replaceAll(':', '').toLowerCase();
          if (!socket.authorized || socket.alpnProtocol !== protocol || pin !== peer || signal.aborted) return stop();
          socket.write(JSON.stringify({ nonce, tenant, station, account, ...command }) + '\n');
        });
        let bytes = 0;
        for await (const chunk of socket) {
          bytes += chunk.length;
          if (bytes > 1024) throw failed();
          raw += chunk.toString('utf8');
        }
        if (signal.aborted || !raw.endsWith('\n') || raw.indexOf('\n') !== raw.length - 1) throw failed();
      } finally {
        clearTimeout(deadline);
        signal.removeEventListener('abort', stop);
        socket.destroy();
      }
    } catch { throw failed(); }
    let reply: unknown;
    try { reply = JSON.parse(raw); } catch { throw failed(); }
    if (exact(reply, 'error,nonce') && reply.nonce === nonce) {
      if (reply.error === 'DENIED' && command.action === 'cursor') throw new Error('CUSTOMER_LUNDA_CURSOR_DENIED');
      if (reply.error === 'CONFLICT' && command.action === 'page') throw new Error('CUSTOMER_LUNDA_CURSOR_CONFLICT');
      if (reply.error === 'INVALID' && command.action === 'page') throw invalid();
      throw failed();
    }
    if (!exact(reply, 'data,nonce') || reply.nonce !== nonce) throw failed();
    return reply.data;
  }
  return {
    async readCursor(signal) {
      const cursor = await exchange(signal, { action: 'cursor' });
      if (cursor === null) return null;
      if (typeof cursor !== 'string' || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{6}Z$/.test(cursor) ||
        !Number.isFinite(Date.parse(cursor)) || !new Date(cursor).toISOString().startsWith(cursor.slice(0, 23))) throw failed();
      return cursor;
    },
    async receive(payload, signature, signal) {
      if (typeof payload !== 'string' || !payload || Buffer.byteLength(payload) > 131072 ||
          typeof signature !== 'string' || !signaturePattern.test(signature)) throw invalid();
      const data = await exchange(signal, { action: 'page', body: Buffer.from(payload).toString('base64url'), signature });
      if (!exact(data, 'applied,duplicate,replayed,stale') || typeof data.replayed !== 'boolean') throw failed();
      const { applied, duplicate, stale, replayed } = data;
      if (typeof applied !== 'number' || typeof duplicate !== 'number' || typeof stale !== 'number' ||
        ![applied, duplicate, stale].every(n => Number.isInteger(n) && n >= 0) ||
        applied + duplicate + stale > (replayed ? 0 : 50)) throw failed();
      return { applied, duplicate, stale, replayed };
    }
  };
}
