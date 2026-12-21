// CL-04 acceptance model. Synthetic, already scoped observations only. No service imports.
import { isDeepStrictEqual } from 'node:util';
import { pathToFileURL } from 'node:url';

function requireValue(ok, reason = 'INVALID_OBSERVATION') {
  if (!ok) throw new Error(reason);
}

const id = value => typeof value === 'string' && /^[A-Z][A-Z0-9_-]{0,30}$/.test(value);
const count = value => Number.isSafeInteger(value) && value >= 0;
const instant = value => typeof value === 'string' && Number.isFinite(Date.parse(value)) &&
  new Date(value).toISOString() === value;
function freeze(value) {
  if (value && typeof value === 'object') {
    Object.values(value).forEach(freeze);
    Object.freeze(value);
  }
  return value;
}

// The input order is durable acceptance order. A delayed cancellation cannot edit an older quote.
export function quoteHistory(contract, observations) {
  const { customer, agreement, pool, stations, product, source, version, limit, total, spent,
    validFrom, validUntil, frozen } = contract;
  requireValue([customer, agreement, pool, product, source].every(id) && stations.length && stations.every(id));
  requireValue([limit, version, total, spent].every(count) && version && limit && spent <= total);
  requireValue(instant(validFrom) && instant(validUntil) && validFrom < validUntil && typeof frozen === 'boolean');
  const bookings = new Map(), quotes = new Map();
  let previous = validFrom;
  for (const step of observations) {
    requireValue(instant(step.at) && step.at >= previous && id(step.id));
    previous = step.at;
    if (step.kind === 'CONFIRMED') {
      requireValue(!bookings.has(step.id) && id(step.station) && instant(step.start) && step.start > step.at);
      requireValue(typeof step.reserved === 'boolean' && id(step.pool));
      bookings.set(step.id, { id: step.id, station: step.station, pool: step.pool,
        start: step.start, reserved: step.reserved, cancelled: false });
      continue;
    }
    if (['CANCEL_PENDING', 'CANCEL_CONFIRMED'].includes(step.kind)) {
      const row = bookings.get(step.id);
      requireValue(row && !row.cancelled, 'UNBOUND_CANCELLATION');
      if (step.kind === 'CANCEL_CONFIRMED') row.cancelled = true;
      continue;
    }
    requireValue(step.kind === 'QUOTE' && !quotes.has(step.id) && stations.includes(step.station));
    requireValue(id(step.service) && instant(step.start) && step.start > step.at && instant(step.checkedAt) &&
      step.checkedAt <= step.at && count(step.baseMinor) && count(step.discountMinor) && step.discountMinor <= step.baseMinor);
    requireValue(['BEFORE_RESERVES', 'AFTER_RESERVES', 'UNKNOWN'].includes(step.balanceMode));
    const applicable = [...bookings.values()].filter(b => !b.cancelled && b.pool === pool && stations.includes(b.station));
    const future = applicable.filter(b => b.start > step.at).map(b => b.id).sort();
    const reserves = applicable.filter(b => b.reserved).map(b => b.id).sort();
    const known = step.balanceMode !== 'UNKNOWN';
    const deducted = step.balanceMode === 'AFTER_RESERVES';
    const expected = total - spent - reserves.length;
    requireValue(!known || (count(step.balance) && expected >= 0 &&
      step.balance - (deducted ? 0 : reserves.length) === expected), 'BALANCE_MISMATCH');
    const code = !known ? 'SOURCE_UNKNOWN' : frozen ? 'FROZEN' :
      step.start < validFrom || step.start >= validUntil ? 'OUTSIDE_CONTRACT' :
        future.length >= limit ? 'ACTIVE_SERVICES_LIMIT_REACHED' :
          !expected ? 'NO_FREE_VISITS' : 'DISCOUNT_APPLIED';
    // Price shown, never an instruction to charge.
    quotes.set(step.id, freeze({
      id: step.id, customer, station: step.station, service: step.service, start: step.start,
      at: step.at, checkedAt: step.checkedAt, timeZone: 'Europe/Moscow',
      agreement, source, product, version, validFrom, validUntil, pool, frozen, unit: 'VISIT',
      total, spent, reserves, free: known ? expected : null, balanceMode: step.balanceMode,
      limit, used: future.length, future, code, currency: 'RUB', baseMinor: step.baseMinor,
      priceMinor: !known ? null : step.baseMinor - (code === 'DISCOUNT_APPLIED' ? step.discountMinor : 0)
    }));
  }
  return freeze([...quotes.values()]);
}

// A place is not a court. Attendance is evidence about one participant, not the group.
export function groupState(session, changes) {
  requireValue(id(session.id) && id(session.court) && count(session.capacity) && session.capacity > 0);
  const places = new Map();
  for (const { kind, participant } of changes) {
    requireValue(id(participant));
    const state = places.get(participant);
    if (kind === 'JOIN') {
      requireValue(!state && places.size < session.capacity, 'PLACE_UNAVAILABLE');
      places.set(participant, 'UNKNOWN');
    } else if (kind === 'CANCEL') {
      requireValue(state === 'UNKNOWN');
      places.delete(participant);
    } else {
      requireValue((state === 'UNKNOWN' && ['ATTENDED', 'NO_SHOW'].includes(kind)) ||
        (kind === 'RESTORED' && state === 'NO_SHOW'));
      places.set(participant, kind === 'RESTORED' ? 'ATTENDED' : kind);
    }
  }
  return freeze({ session: session.id, court: session.court, courtState: 'HELD',
    available: session.capacity - places.size, participants: places.size,
    visits: [...places.values()].filter(s => s === 'ATTENDED').length,
    unknown: [...places.values()].filter(s => s === 'UNKNOWN').length });
}

export function levelDecision({ id: decision, before, after, actor, basis, decidedAt, deliveredAt }) {
  const levels = ['D', 'D+', 'C', 'C+', 'B', 'B+', 'A'];
  requireValue([decision, actor, basis].every(id) && levels.includes(before) && levels.includes(after));
  requireValue(instant(decidedAt) && (deliveredAt === null || (instant(deliveredAt) && deliveredAt >= decidedAt)));
  return freeze({ id: decision, before, after, actor, basis, decidedAt, deliveredAt,
    delivery: deliveredAt ? 'DELIVERED' : 'PENDING', correctionModule: 'LEVEL' });
}

const key = (seller, account, operation) => [seller, account, operation].join('/');
function add(a, b) {
  requireValue(Number.isSafeInteger(a + b), 'UNSAFE_SUM');
  return a + b;
}

// Notifications may arrive in any order. An order is local to one seller and provider account.
export function reconcileOrders(orders, notifications) {
  const rows = new Map(), facts = new Map(), refunds = new Map();
  const totals = {};
  for (const o of orders) {
    const orderKey = key(o.seller, o.account, o.id);
    requireValue(!rows.has(orderKey) && ['PADLHUB', 'LUNDA'].includes(o.seller));
    requireValue([o.account, o.id, o.item, o.payer, o.participant, o.channel].every(id) && o.currency === 'RUB');
    requireValue(count(o.priceMinor) && count(o.discountMinor) && o.priceMinor >= o.discountMinor);
    requireValue(['ISSUED', 'PENDING', 'MISSING'].includes(o.service) && (o.certificate === null || id(o.certificate)));
    totals[o.seller] ??= { currency: 'RUB', received: 0, refunded: 0, net: 0, unknown: 0 };
    rows.set(orderKey, { id: o.id, account: o.account, seller: o.seller, item: o.item,
      payer: o.payer, participant: o.participant, channel: o.channel, certificate: o.certificate,
      service: o.service, expected: o.priceMinor - o.discountMinor, received: 0, refunded: 0,
      unknown: 0, operations: [], flags: [] });
  }
  for (const n of notifications) {
    const order = rows.get(key(n.seller, n.account, n.orderId));
    requireValue(order && [n.id, n.attempt, n.orderId, n.account, n.seller].every(id) && n.currency === 'RUB');
    requireValue(n.amountMinor === null || (count(n.amountMinor) && n.amountMinor > 0));
    requireValue((n.kind === 'CAPTURE' && n.paymentId === null) || (n.kind === 'REFUND' && id(n.paymentId)));
    requireValue(n.receipt === null || id(n.receipt));
    const fact = { id: n.id, orderId: n.orderId, kind: n.kind, attempt: n.attempt,
      amountMinor: n.amountMinor, paymentId: n.paymentId, receipt: n.receipt };
    const operation = key(n.seller, n.account, n.id);
    if (facts.has(operation)) {
      requireValue(isDeepStrictEqual(facts.get(operation), fact), 'CONFLICTING_DELIVERY');
      continue;
    }
    facts.set(operation, fact);
    order.operations.push(fact);
  }
  for (const order of rows.values()) {
    const t = totals[order.seller];
    const flags = new Set();
    order.operations.sort((a, b) => a.id.localeCompare(b.id));
    for (const f of order.operations) {
      if (!f.receipt) flags.add('RECEIPT_MISSING');
      if (f.kind === 'REFUND') {
        const original = key(order.seller, order.account, f.paymentId);
        const payment = facts.get(original);
        requireValue(payment?.kind === 'CAPTURE' && payment.orderId === order.id, 'UNBOUND_REFUND');
        if (payment.amountMinor !== null && f.amountMinor !== null) {
          const sum = add(refunds.get(original) ?? 0, f.amountMinor);
          requireValue(sum <= payment.amountMinor, 'EXCESS_REFUND');
          refunds.set(original, sum);
        }
      }
      if (f.amountMinor === null) {
        order.unknown++;
        t.unknown++;
        flags.add('AMOUNT_UNKNOWN');
        continue;
      }
      const field = f.kind === 'CAPTURE' ? 'received' : 'refunded';
      order[field] = add(order[field], f.amountMinor);
      t[field] = add(t[field], f.amountMinor);
    }
    t.net = t.unknown ? null : t.received - t.refunded;
    if (!order.unknown && order.received !== order.expected) flags.add('AMOUNT_MISMATCH');
    if (order.received > order.refunded && order.service === 'MISSING') flags.add('PAID_WITHOUT_SERVICE');
    if (order.service === 'PENDING') flags.add('ENTITLEMENT_PENDING');
    order.flags = [...flags];
    order.review = flags.size ? { owner: order.seller, operationIds: order.operations.map(f => f.id),
      chargeAllowed: false, issueAllowed: false } : null;
  }
  return freeze({ totals, orders: [...rows.values()] });
}

export function exampleJourney() {
  const contract = { customer: 'PH-1042', agreement: 'A-7', pool: 'ALL', stations: ['LYUBERTSY', 'TEREKHOVO'],
    product: 'START', source: 'VIVA', version: 3, limit: 2, total: 10, spent: 4, frozen: false,
    validFrom: '2026-12-01T00:00:00.000Z', validUntil: '2027-01-01T00:00:00.000Z' };
  const observations = [
    { kind: 'CONFIRMED', id: 'B-401', pool: 'ALL', station: 'LYUBERTSY', reserved: true,
      at: '2026-12-20T06:45:00.000Z', start: '2026-12-21T15:00:00.000Z' },
    { kind: 'CONFIRMED', id: 'B-405', pool: 'ALL', station: 'TEREKHOVO', reserved: true,
      at: '2026-12-20T07:21:00.000Z', start: '2026-12-23T07:30:00.000Z' },
    { kind: 'QUOTE', id: 'Q-17', station: 'LYUBERTSY', service: 'GROUP', start: '2026-12-24T10:00:00.000Z',
      at: '2026-12-20T08:39:00.000Z', checkedAt: '2026-12-20T08:38:00.000Z',
      balanceMode: 'AFTER_RESERVES', balance: 4, baseMinor: 380000, discountMinor: 380000 },
    { kind: 'CANCEL_CONFIRMED', id: 'B-405', at: '2026-12-20T09:00:00.000Z' }
  ];
  observations.push({ ...observations[2], id: 'Q-18', balance: 5,
    at: '2026-12-20T09:01:00.000Z', checkedAt: '2026-12-20T09:00:30.000Z' });
  return { contract, observations };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { contract, observations } = exampleJourney();
  console.log(JSON.stringify(quoteHistory(contract, observations), null, 2));
}
