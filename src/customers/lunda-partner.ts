import { randomUUID } from 'node:crypto';
import { checkLundaQuery, inspectLundaWindow } from './lunda-import';
import { createLundaSync, type LundaSyncConfig } from './lunda-sync';
import { createLundaTransport } from './lunda-transport';

type Feed = Omit<LundaSyncConfig, 'readCursor' | 'receive' | 'read'>;
type Partner = Pick<Feed, 'station'|'account'|'stillCurrent'> & {
  apiKey: string;
  // Share the scheduling owner's quota across club readers and mirrors.
  defer: (station: string, account: string, until: number, signal: AbortSignal) => Promise<void>;
  govern: (station: string, account: string, signal: AbortSignal) => Promise<void>;
};
const failure = () => new Error('LUNDA_READ_UNAVAILABLE');
const paths = new Set(['/v1/bookings','/v1/bookings/changes','/v1/bookings/load']);

// The authenticated owner binds one account, API key and quota. Never derive them from
// customer commands. Only read-only Partner API operations are available on this port.
export function createLundaPartnerRead(config: Partner, transport: typeof fetch = fetch): LundaSyncConfig['read'] {
  const { station, account, apiKey, govern, defer, stillCurrent } = config;
  if (typeof apiKey !== 'string' || !/^[\x21-\x7e]{1,2048}$/.test(apiKey) || typeof govern !== 'function' || typeof defer !== 'function') throw failure();
  let resume = 0;
  return async (path, query, parent) => {
    const signal = AbortSignal.any([parent, AbortSignal.timeout(4500)]);
    let stream: ReadableStreamDefaultReader<Uint8Array> | undefined;
    try {
      if (!paths.has(path) || signal.aborted || Date.now() < resume) throw failure();
      const params = { ...query };
      checkLundaQuery(path, params);
      const url = new URL(path,'https://partner-api.lundapadel.app');
      url.search = new URLSearchParams(params).toString();
      await govern(station, account, signal);
      if (await stillCurrent() !== true || signal.aborted || Date.now() < resume) throw failure();
      const response = await transport(url.toString(), { method:'GET', redirect:'error', signal,
        headers:{ 'X-Api-Key':apiKey, 'X-Correlation-ID':randomUUID(), Accept:'application/json' } });
      stream = response.body?.getReader();
      if (response.status === 429) {
        const value = response.headers.get('retry-after') || '60';
        const now = Date.now();
        const until = /^\d+$/.test(value) ? now + Number(value) * 1000 : Date.parse(value);
        resume = Math.max(resume, Number.isSafeInteger(until) && until > now ? until : now + 60000);
        await defer(station, account, resume, signal);
      }
      if (!stream || response.status !== 200 || response.redirected || !/^application\/json(?:\s*;|$)/i.test(response.headers.get('content-type') || ''))
        throw failure();
      const chunks: Buffer[] = [];
      let size = 0;
      while (!signal.aborted) {
        const part = await stream.read();
        if (part.done) break;
        size += part.value.byteLength;
        if (size > 262144) throw failure();
        chunks.push(Buffer.from(part.value));
      }
      if (signal.aborted) throw failure();
      const data: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      if (!data || typeof data !== 'object' || !('result' in data) || 'errorType' in data && data.errorType) throw failure();
      return data;
    } catch { throw failure(); }
    finally { await stream?.cancel().catch(() => undefined); }
  };
}

// A server-owned lifecycle. Explicit start and stop; no timer installed at construction.
export function createLundaCustomerFeed(config: Feed & Partner & {
  receiver: Omit<Parameters<typeof createLundaTransport>[0], 'tenant' | 'station' | 'account'>;
}) {
  const { tenant, station, account, receiver, apiKey, govern, defer, ...feed } = config;
  const read = createLundaPartnerRead({ station, account, apiKey, govern, defer, stillCurrent:feed.stillCurrent });
  const ports = createLundaTransport({ ...receiver, tenant, station, account });
  return createLundaSync({ ...feed, tenant, station, account, ...ports, read });
}

// Explicit preflight only. Quota and authorization are shared with the actual import.
export async function previewLundaCustomers(
  config: Partner & Omit<Parameters<typeof inspectLundaWindow>[0], 'read'>,
  window: { dateFrom: string; dateTo: string },
  transport: typeof fetch = fetch
) {
  const signal = AbortSignal.timeout(60000);
  const read = createLundaPartnerRead(config, transport);
  const unavailable = new Promise<never>((_, reject) => {
    signal.addEventListener('abort', () => reject(failure()), { once:true });
  });
  const result = inspectLundaWindow({
    ...config, stillCurrent: async () => !signal.aborted && await config.stillCurrent() === true && !signal.aborted,
    read: (path, query, parent) => read(path, query, AbortSignal.any([signal, parent]))
  }, window.dateFrom, window.dateTo);
  try { return await Promise.race([result, unavailable]); }
  catch (error) {
    if (error instanceof Error && error.message === 'LUNDA_PAGE_REVIEW') throw Error('LUNDA_PAGE_REVIEW');
    throw failure();
  }
}
