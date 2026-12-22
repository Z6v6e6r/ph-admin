import { matchesUnpaidObservation } from '../integrations/lunda-observation';
import { createHmac, sign, type KeyObject } from 'node:crypto';

// Server-only port of the scheduling owner. No API credentials, writes, or arbitrary URLs.
type Read = (path: '/v1/bookings' | '/v1/bookings/changes' | '/v1/bookings/load',
  query: Readonly<Record<string, string>>, signal: AbortSignal) => Promise<unknown>;
type Binding = {
  tenant: string; station: string; account: string; courts: ReadonlyMap<string, string>;
  signingKey: KeyObject; pseudonymKey: KeyObject;
  read: Read; stillCurrent: () => Promise<boolean>;
  // The public YAML does not define the monetary unit. No inferred rubles by default.
  amountUnit?: 'RUB' | 'KOPECK';
  signedLedgerVerified?: boolean;
};
type Window = { cursor: string | null } | { dateFrom: string; dateTo: string; offset: number };
const identifier = /^[a-zA-Z0-9_-]{1,128}$/;
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
function ensure(valid: unknown): asserts valid {
  if (!valid) throw new Error('LUNDA_PAGE_REVIEW');
}
function record(v: unknown) {
  ensure(v && typeof v === 'object' && !Array.isArray(v));
  return v as Record<string, unknown>;
}
function utc(v: unknown) {
  ensure(typeof v === 'string');
  const match = /^(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d)(?:\.(\d{1,6}))?Z$/.exec(v);
  ensure(match && Number.isFinite(Date.parse(v)) && new Date(v).toISOString().startsWith(match[1]));
  return match[1] + '.' + (match[2] || '').padEnd(6, '0') + 'Z';
}
function local(v: unknown) {
  ensure(typeof v === 'string' && /^\d{4}-\d\d-\d\dT\d\d:\d\d(?::00(?:\.0+)?)?$/.test(v));
  const canonical = v.slice(0, 16) + ':00';
  utc(canonical + 'Z');
  // Lyubertsy only, fixed Moscow offset. The partner uses club local time without a zone.
  return new Date(canonical + '+03:00').toISOString();
}
// Validate a snapshot before sending it to the fixed partner origin.
export function checkLundaQuery(path: Parameters<Read>[0], query: Record<string, string>) {
  const keys = Object.keys(query);
  const exact = (...names: string[]) => keys.length === names.length && names.every(k => keys.includes(k));
  ensure(keys.every(k => typeof query[k] === 'string' && query[k].length <= 128));
  if (path === '/v1/bookings/load') {
    ensure(exact('uid') && identifier.test(query.uid));
  } else if (path === '/v1/bookings/changes') {
    ensure(query.limit === '25' && (exact('limit') || exact('limit','cursor')));
    if (keys.includes('cursor')) utc(query.cursor);
  } else {
    ensure(path === '/v1/bookings' && exact('dateFrom','dateTo','limit','offset') && query.limit === '25' &&
      /^(0|[1-9][0-9]{0,9})$/.test(query.offset) && Number(query.offset) <= 2147483647 &&
      local(query.dateFrom) < local(query.dateTo));
  }
}
function money(row: Record<string, unknown>, unit: Binding['amountUnit'], ledger: boolean) {
  const unknown = { paidMinor: null, refundedMinor: null, netMinor: null };
  if (!unit || row.currency !== 'RUB') return unknown;
  const minor = (value: unknown) => {
    if (typeof value !== 'number' || !Number.isFinite(value)) return null;
    const scaled = value * (unit === 'RUB' ? 100 : 1);
    return Math.abs(scaled) <= 10000000000 && Math.abs(scaled - Math.round(scaled)) < 0.00001
      ? Math.round(scaled) : null;
  };
  const total = minor(row.payedSum);
  if (total === null || total < 0) return unknown;
  if (!ledger || !Array.isArray(row.payments) || !row.payments.length) return { ...unknown, netMinor: total };
  let paid = 0, refund = 0;
  for (const payment of row.payments) {
    const n = minor(record(payment).amount);
    if (!n) return unknown;
    if (n > 0) paid += n;
    else refund -= n;
  }
  return paid - refund === total ? { paidMinor: paid, refundedMinor: refund, netMinor: total } : unknown;
}

// Accept only an exact, unpaid, locally owned placeholder. Absence, a timeout and a 404
// are all inconclusive. An explicit cancellation must name both IDs.
export function inspectLyubertsyBlock(input: unknown, expected: {
  externalId: string; uid: string; courtUid: string; begin: string; duration: number;
}) {
  try {
    const item = record(input);
    if (![expected.uid, expected.externalId, expected.courtUid].every(v => typeof v === 'string' && identifier.test(v)) ||
      item.uid !== expected.uid || item.externalId !== expected.externalId || item.placeholder !== true ||
      item.customer !== null || item.forSplitGame !== false || item.payedSum !== 0 ||
      !Array.isArray(item.payments) || item.payments.length ||
      !Array.isArray(item.extraServices) || item.extraServices.length) return 'REVIEW';
    if (item.status === 'CANCELLED') return 'CANCELLED';
    if (item.status !== 'NOT_PAID' || item.cancellation !== null || !Array.isArray(item.slots) || item.slots.length !== 1)
      return 'REVIEW';
    const slot = record(item.slots[0]);
    return slot.courtUid === expected.courtUid && local(slot.begin) === local(expected.begin) &&
      Number.isInteger(expected.duration) && expected.duration > 0 && expected.duration <= 1440 &&
      slot.duration === expected.duration ? 'MATCHED' : 'REVIEW';
  } catch { return 'REVIEW'; }
}

// Diagnostic preflight only. A matching block never authorizes payment or a Viva write.
export function lyubertsyEligibility(input: { useVivaVisit: boolean; sharedPool: boolean; isolatedPoolVerified: boolean;
  block: ReturnType<typeof inspectLyubertsyBlock>; expires: number }, now = Date.now()) {
  if (input.useVivaVisit !== false) return 'RESERVE_UNPROVEN';
  if (input.sharedPool !== false || input.isolatedPoolVerified !== true) return 'POOL_UNPROVEN';
  if (input.block !== 'MATCHED' || !Number.isSafeInteger(input.expires) || input.expires <= now) return 'BLOCK_UNPROVEN';
  return 'OWNER_CHECK_REQUIRED';
}

type ReadBinding = Omit<Binding, 'signingKey'>;
function readOrders(config: ReadBinding, preview = false) {
  const { tenant, station, account, pseudonymKey, read, stillCurrent, amountUnit } = config;
  const courts = new Map(config.courts);
  const ledger = config.signedLedgerVerified === true;
  ensure(amountUnit === undefined || amountUnit === 'RUB' || amountUnit === 'KOPECK');
  ensure([tenant, station, account].every(v => uuid.test(v)) &&
    pseudonymKey.type === 'secret' &&
    Number(pseudonymKey.symmetricKeySize) >= 32 && courts.size && new Set(courts.values()).size === courts.size &&
    [...courts].every(([external, internal]) => identifier.test(external) && uuid.test(internal)));
  const get = async (path: Parameters<Read>[0], query: Record<string, string>) => {
    const signal = AbortSignal.timeout(5000);
    try {
      if (await stillCurrent() !== true) throw new Error();
      const raw = record(await read(path, query, signal));
      ensure(!signal.aborted && !raw.errorType);
      return record('result' in raw ? raw.result : raw);
    } catch { throw new Error('LUNDA_READ_UNAVAILABLE'); }
  };
  return async (input: Window) => {
    const query: Record<string, string> = { limit: '25' };
    const changes = 'cursor' in input;
    const before = changes && input.cursor !== null ? utc(input.cursor) : null;
    if (changes) {
      if (before) query.cursor = before;
    } else {
      ensure(local(input.dateFrom) < local(input.dateTo) && Number.isSafeInteger(input.offset) && input.offset >= 0);
      Object.assign(query, { dateFrom: input.dateFrom, dateTo: input.dateTo, offset: String(input.offset) });
    }
    const list = await get(changes ? '/v1/bookings/changes' : '/v1/bookings', query);
    ensure(Array.isArray(list.items) && list.items.length <= 25 && typeof list.hasNext === 'boolean' &&
      (!list.hasNext || list.items.length > 0));
    const after = changes ? utc(list.nextCursor) : null;
    if (changes && after && before && after === before && !list.items.length && !list.hasNext)
      return { idle: true as const, after };
    ensure(!before || (after && after > before));
    const orders = [];
    const scanKeys = new Set<string>();
    const revisions: string[] = [];
    let placeholders = 0;
    for (const raw of list.items) {
      const row = record(raw);
      ensure(typeof row.uid === 'string' && identifier.test(row.uid) && typeof row.placeholder === 'boolean');
      const updated = utc(row.updatedAt);
      ensure((!after || updated <= after) && (!before || updated >= before));
      const booking = createHmac('sha256', pseudonymKey)
        .update(JSON.stringify([tenant, station, account, row.uid])).digest('hex');
      ensure(!scanKeys.has(booking));
      scanKeys.add(booking);
      if (preview) revisions.push(updated);
      if (row.placeholder) {
        // Never skip an apparent customer payment while moving the cursor.
        ensure((row.status === 'NOT_PAID' || row.status === 'CANCELLED') &&
          (row.payedSum === undefined || row.payedSum === 0));
        placeholders++;
        continue;
      }
      const item = await get('/v1/bookings/load', { uid: row.uid });
      ensure((row.payedSum === undefined || row.payedSum === item.payedSum) &&
        (row.externalId === undefined || row.externalId === item.externalId));
      ensure(item.uid === row.uid && item.placeholder === false && item.status === row.status &&
        (utc(item.updatedAt) === updated || (preview && !changes &&
          matchesUnpaidObservation(row, item, uid => courts.has(uid)))) && typeof item.status === 'string' &&
        ['NOT_PAID','PAID','DEPOSIT','OVERPAYMENT','CANCELLED'].includes(item.status));
      const slots = item.slots ?? [];
      ensure(Array.isArray(slots) && slots.length <= 24 && (item.status === 'CANCELLED' || slots.length));
      orders.push({
        booking,
        updated: utc(item.updatedAt), guest: null, status: item.status,
        slots: slots.map(s => {
          const slot = record(s);
          ensure(typeof slot.courtUid === 'string' && courts.has(slot.courtUid) &&
            Number.isInteger(slot.duration) && Number(slot.duration) > 0 && Number(slot.duration) <= 1440);
          return { court: courts.get(slot.courtUid), start: local(slot.begin), minutes: slot.duration };
        }),
        ...money(item, amountUnit, ledger)
      });
    }
    ensure(await stillCurrent() === true);
    const position = changes ? { before, after } : null;
    return { idle:false as const, orders, position, scanKeys, revisions, placeholders, after, more:list.hasNext,
      offset:changes ? null : input.offset + list.items.length };
  };
}

export function createLundaPageReader(config: Binding) {
  const { tenant, station, account, signingKey, pseudonymKey } = config;
  ensure(signingKey.type === 'private' && signingKey.asymmetricKeyType === 'ed25519');
  const read = readOrders(config);
  return async (input: Window) => {
    const result = await read(input);
    if (result.idle) return { idle:true as const, after:result.after };
    const { orders, position, scanKeys, placeholders, after, more, offset } = result;
    // Keep the receipt key stable across process restarts and re-signing after a lost reply.
    const raw = createHmac('sha256', pseudonymKey).update(JSON.stringify([
      'cup.lunda.page.v1', tenant, station, account, position, orders
    ])).digest('hex');
    const page = [raw.slice(0,8), raw.slice(8,12), '8' + raw.slice(13,16), 'a' + raw.slice(17,20), raw.slice(20,32)].join('-');
    const payload = JSON.stringify({ purpose: 'cup.lunda.v1', tenant, station, account, page,
      issued: Date.now(), position, orders });
    ensure(Buffer.byteLength(payload) <= 131072);
    return { idle: false as const, payload, signature: sign(null, Buffer.from(payload), signingKey).toString('base64url'),
      scanKeys, placeholders, after, more, offset };
  };
}

// Readiness check before connecting the customer receiver. No signing key, receiver,
// durable cursor or identity matching. Never return individual orders or identifiers.
export async function inspectLundaWindow(config: ReadBinding, dateFrom: string, dateTo: string) {
  const span = Date.parse(local(dateTo)) - Date.parse(local(dateFrom));
  ensure(span > 0 && span <= 14 * 86400000);
  const read = readOrders(config, true);
  async function scan() {
    const seen = new Set<string>();
    const totals = { orders:0, cancelled:0, slots:0, placeholders:0, unknownAmounts:0 };
    const digest = createHmac('sha256', config.pseudonymKey);
    let offset = 0;
    for (let i=0; i<20; i++) {
      const page = await read({ dateFrom, dateTo, offset });
      ensure(!page.idle && page.offset !== null && (!offset || page.scanKeys.size));
      for (const key of page.scanKeys) {
        ensure(!seen.has(key));
        seen.add(key);
      }
      digest.update(JSON.stringify([[...page.scanKeys], page.revisions, page.orders]));
      totals.placeholders += page.placeholders;
      for (const order of page.orders) {
        totals.orders++;
        totals.slots += order.slots.length;
        if (order.status === 'CANCELLED') totals.cancelled++;
        if (order.netMinor === null) totals.unknownAmounts++;
      }
      if (!page.more) return { totals, fingerprint:digest.digest('hex') };
      offset = page.offset;
    }
    throw Error('LUNDA_PAGE_REVIEW');
  }
  const first = await scan(), second = await scan();
  ensure(first.fingerprint === second.fingerprint);
  return second.totals;
}
