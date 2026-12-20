import { createLundaPageReader } from './lunda-import';

type Reader = Parameters<typeof createLundaPageReader>[0];
type Receipt = { replayed: boolean; applied: number; duplicate: number; stale: number };
type Window = { dateFrom: string; dateTo: string };
type Failure = 'STOPPED' | 'DENIED' | 'TIMEOUT' | 'READ_FAILED' | 'REVIEW' | 'CURSOR_CONFLICT' | 'RECEIPT_UNKNOWN';
type Progress = 'COMPLETE' | 'MORE' | Failure;
export type LundaSyncReport = {
  changes: Progress;
  snapshot: Progress | 'SKIPPED';
  pages: number;
  replayed: number;
  applied: number;
  duplicate: number;
  stale: number;
  placeholders: number;
};

export type LundaSyncConfig = Reader & {
  // Both ports must be bound to the same tenant, station and partner account by the host.
  readCursor: (signal: AbortSignal) => Promise<string | null>;
  receive: (payload: string, signature: string, signal: AbortSignal) => Promise<Receipt>;
  window: () => Window;
  report: (result: Readonly<LundaSyncReport>) => void;
  pollMs: number;
  reconcileMs: number;
  timeoutMs?: number;
  maxPages?: number;
};

class SyncFailure extends Error {
  constructor(readonly code: Failure) { super(code); }
}

const canonical = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{6}Z$/;
function positive(value: number, max = 2147483647) {
  if (!Number.isSafeInteger(value) || value < 1 || value > max) throw new Error('LUNDA_SYNC_CONFIG');
  return value;
}

// A single coordinator handles one fixed account. Only an explicit start() installs a timer.
export function createLundaSync(config: LundaSyncConfig) {
  const { read, stillCurrent, receive, readCursor, window, report } = config;
  const poll = positive(config.pollMs);
  const interval = positive(config.reconcileMs);
  const timeout = positive(config.timeoutMs ?? 5000, 60000);
  const budget = positive(config.maxPages ?? 20, 1000);
  const lifetime = new AbortController();
  let active: Promise<LundaSyncReport> | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let started = false;
  let nextSnapshot = 0;
  let pending: (Window & { offset: number }) | undefined;
  const seen = new Set<string>();

  // Racing the deadline also bounds an adapter that ignores cancellation. A timed-out
  // delivery may have committed; the next attempt always starts at the durable cursor.
  async function bounded<T>(work: (signal: AbortSignal) => Promise<T>, parent?: AbortSignal): Promise<T> {
    if (lifetime.signal.aborted) throw new SyncFailure('STOPPED');
    const deadline = new AbortController();
    const signal = AbortSignal.any([lifetime.signal, deadline.signal, ...(parent ? [parent] : [])]);
    const alarm = setTimeout(() => deadline.abort(), timeout);
    let cancel: () => void;
    const aborted = new Promise<never>((_, reject) => {
      cancel = () => reject(new SyncFailure(lifetime.signal.aborted ? 'STOPPED' : 'TIMEOUT'));
      signal.addEventListener('abort', cancel, { once: true });
    });
    try {
      if (signal.aborted) throw new SyncFailure('TIMEOUT');
      return await Promise.race([aborted, work(signal)]);
    } finally {
      clearTimeout(alarm);
      signal.removeEventListener('abort', cancel!);
    }
  }

  async function authorized() {
    const granted = await bounded(() => stillCurrent()).catch(error => {
      if (error instanceof SyncFailure) throw error;
      return false;
    });
    if (granted !== true) throw new SyncFailure('DENIED');
    return true;
  }

  // The reader deliberately sanitizes adapter exceptions. Preserve only our local
  // classification, never provider messages, payloads, keys or customer values.
  let readFailure: Failure | undefined;
  async function checked<T>(work: () => Promise<T>) {
    try { return await work(); }
    catch (error) {
      readFailure = error instanceof SyncFailure ? error.code : 'READ_FAILED';
      throw error;
    }
  }
  const load = createLundaPageReader({
    ...config,
    read: (path, query, signal) => checked(() => bounded(s => read(path, query, s), signal)),
    stillCurrent: () => checked(authorized)
  });

  async function cursor() {
    await authorized();
    const value = await bounded(readCursor).catch(error => {
      if (error instanceof SyncFailure) throw error;
      if (error instanceof Error && error.message === 'CUSTOMER_LUNDA_CURSOR_DENIED')
        throw new SyncFailure('DENIED');
      throw new SyncFailure('CURSOR_CONFLICT');
    });
    if (value !== null && (typeof value !== 'string' || !canonical.test(value) || !Number.isFinite(Date.parse(value))))
      throw new SyncFailure('CURSOR_CONFLICT');
    return value;
  }

  async function deliver(payload: string, signature: string) {
    await authorized();
    try {
      const row = await bounded(s => receive(payload, signature, s));
      if (typeof row?.replayed !== 'boolean' || ![row.applied, row.duplicate, row.stale].every(
        value => Number.isSafeInteger(value) && value >= 0
      )) throw new SyncFailure('RECEIPT_UNKNOWN');
      const count = JSON.parse(payload).orders.length;
      if (row.applied + row.duplicate + row.stale !== (row.replayed ? 0 : count))
        throw new SyncFailure('RECEIPT_UNKNOWN');
      return row;
    } catch (error) {
      if (error instanceof SyncFailure) throw error;
      if (error instanceof Error && error.message === 'CUSTOMER_LUNDA_CURSOR_CONFLICT')
        throw new SyncFailure('CURSOR_CONFLICT');
      if (error instanceof Error && /^CUSTOMER_LUNDA_(INVALID|GUEST_REVIEW|VERSION_CONFLICT)$/.test(error.message))
        throw new SyncFailure('REVIEW');
      throw new SyncFailure('RECEIPT_UNKNOWN');
    }
  }

  async function drain(result: LundaSyncReport, snapshot: boolean): Promise<Progress> {
    readFailure = undefined;
    try {
      if (snapshot && !pending) {
        const { dateFrom, dateTo } = window();
        pending = { dateFrom, dateTo, offset: 0 };
        seen.clear();
      }
      let position = snapshot ? null : await cursor();
      for (let i = 0; i < budget; i++) {
        const page = await load(snapshot ? pending! : { cursor: position });
        if (page.idle) return 'COMPLETE';
        if (snapshot) {
          // Keep the entire offset window, including technical blocks, across runs.
          // A repeated boundary or an empty advertised tail cannot certify coverage.
          if ((seen.size && !page.scanKeys.size) || seen.size + page.scanKeys.size > 10000)
            throw new SyncFailure('REVIEW');
          for (const key of page.scanKeys) {
            if (seen.has(key)) throw new SyncFailure('REVIEW');
            seen.add(key);
          }
        }
        const receipt = await deliver(page.payload, page.signature);
        result.pages++;
        if (receipt.replayed) result.replayed++;
        result.applied += receipt.applied;
        result.duplicate += receipt.duplicate;
        result.stale += receipt.stale;
        result.placeholders += page.placeholders;
        if (snapshot) {
          if (!page.more) { pending = undefined; seen.clear(); }
          else if (pending && page.offset !== null && page.offset > pending.offset) pending.offset = page.offset;
          else throw new SyncFailure('REVIEW');
        } else {
          position = await cursor();
          if (position !== page.after) throw new SyncFailure('CURSOR_CONFLICT');
        }
        if (!page.more) return 'COMPLETE';
      }
      return 'MORE';
    } catch (error) {
      if (snapshot) { pending = undefined; seen.clear(); }
      if (lifetime.signal.aborted) return 'STOPPED';
      if (error instanceof SyncFailure) return error.code;
      if (readFailure) return readFailure;
      return error instanceof Error && error.message === 'LUNDA_PAGE_REVIEW' ? 'REVIEW' : 'READ_FAILED';
    }
  }

  async function cycle(): Promise<LundaSyncReport> {
    const result: LundaSyncReport = {
      changes: 'MORE', snapshot: 'SKIPPED', pages: 0, replayed: 0,
      applied: 0, duplicate: 0, stale: 0, placeholders: 0
    };
    result.changes = await drain(result, false);
    if (result.changes !== 'COMPLETE') nextSnapshot = 0;
    if (['COMPLETE', 'MORE', 'READ_FAILED'].includes(result.changes) &&
        (pending || Date.now() >= nextSnapshot)) {
      result.snapshot = await drain(result, true);
      if (result.snapshot === 'COMPLETE') {
        nextSnapshot = Date.now() + interval;
        // The stream could have moved while offset pages were being read.
        if (result.changes !== 'READ_FAILED') result.changes = await drain(result, false);
      }
    }
    if (result.changes !== 'COMPLETE') nextSnapshot = 0;
    return result;
  }

  function run(): Promise<LundaSyncReport> {
    if (lifetime.signal.aborted) return Promise.reject(new Error('LUNDA_SYNC_STOPPED'));
    if (!active) active = cycle().finally(() => { active = undefined; });
    return active;
  }
  async function tick() {
    const result = await run();
    if (lifetime.signal.aborted) return;
    try { await bounded(async () => report(Object.freeze({ ...result }))); }
    catch { /* The next scan must survive an unavailable observer. */ }
    if (!lifetime.signal.aborted) timer = setTimeout(tick, poll);
  }
  return {
    run,
    start() {
      if (lifetime.signal.aborted) throw new Error('LUNDA_SYNC_STOPPED');
      if (!started) { started = true; void tick(); }
    },
    async stop() {
      lifetime.abort();
      clearTimeout(timer);
      await active;
    }
  };
}
