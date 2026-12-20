// CL-09. Pure fixture evaluator. No connector, flag writes, customer data or release authority.
import { createHash } from 'node:crypto';

const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const hash = v => typeof v === 'string' && /^[a-f0-9]{64}$/.test(v);
const code = v => typeof v === 'string' && /^[A-Z][A-Z_-]{1,39}$/.test(v);
const num = v => Number.isSafeInteger(v) && v >= 0;
const time = v => num(v) && v > 0 && v < 4102444800000;
const exact = (v, keys) => v && typeof v === 'object' && !Array.isArray(v) &&
  Object.keys(v).sort().join('|') === [...keys].sort().join('|');
function check(valid) {
  if (!valid) throw new Error('INVALID_PILOT_INPUT');
}
const one = (...values) => v => values.includes(v);
const optional = type => v => v === null || type(v);
const currency = v => typeof v === 'string' && /^[A-Z]{3}$/.test(v);
const interval = { court: hash, start: time, end: time };
const amount = { currency, minor: optional(num) };
const seller = one('PADLHUB', 'LUNDA');
const schema = {
  clients: { state: one('ACTIVE', 'REVOKED') },
  guests: { client: optional(hash), state: one('GUEST', 'LINKED', 'REVIEW') },
  bookings: { seller, ...interval, state: one('CONFIRMED', 'CANCELLED', 'PENDING') },
  blocks: { booking: hash, ...interval, expires: time, state: one('MATCHED', 'CANCELLED', 'UNKNOWN') },
  contracts: { client: hash, expires: time },
  balances: { contract: hash, remaining: optional(num), held: num },
  captures: { order: hash, seller: one('PADLHUB'), ...amount },
  refunds: { payment: hash, seller: one('PADLHUB'), ...amount },
  statements: { seller: one('LUNDA'), booking: hash, ...amount },
  tickets: { state: one('OPEN', 'WAITING') },
  events: { occurred: time, delivered: optional(time), source: one('CUP', 'LK', 'LUNDA', 'VIVA') },
  queue: { state: one('PENDING', 'REVIEW') }
};
const domains = Object.keys(schema);
const zeroCounters = ['providerWrites', 'sales', 'charges', 'benefits', 'messages', 'tasks', 'vivaClasses', 'vivaBookings'];
const compareText = (a, b) => a < b ? -1 : a > b ? 1 : 0;
const overlap = (a, b) => a.court === b.court && a.start < b.end && b.start < a.end;
const active = list => list.filter(r => r.state !== 'CANCELLED');

function parse(scope, capture, issue) {
  check(exact(capture, ['tenant', 'station', 'service', 'asOf', 'captured', 'data']) &&
    ['tenant', 'station', 'service', 'asOf'].every(key => scope[key] === capture[key]) &&
    time(capture.captured) && capture.captured >= capture.asOf &&
    capture.data && Object.keys(capture.data).every(k => domains.includes(k)));
  const index = {}, summary = {};
  for (const domain of domains) {
    const source = capture.data[domain];
    const records = new Map();
    index[domain] = records;
    if (!source) { issue(domain, 'MISSING_SOURCE'); continue; }
    check(exact(source, ['version', 'checkpoint', 'from', 'through', 'complete', 'rejected', 'disputed', 'rows']) &&
      hash(source.checkpoint) && num(source.version) && source.version > 0 && time(source.from) &&
      time(source.through) && source.from <= source.through && source.through <= capture.captured &&
      typeof source.complete === 'boolean' && num(source.rejected) && num(source.disputed) && Array.isArray(source.rows));
    if (!source.complete || source.from > scope.from || source.through < scope.asOf) issue(domain, 'GAP');
    if (source.rejected || source.disputed) issue(domain, 'UNRESOLVED');
    const delays = [], totals = {};
    let duplicates = 0, missing = 0;
    for (const row of source.rows) {
      const fields = { id: hash, revision: v => num(v) && v > 0, ...schema[domain] };
      check(exact(row, Object.keys(fields)) && Object.entries(fields).every(([key, valid]) => valid(row[key])));
      if ('start' in row) check(row.start < row.end);
      if (domain === 'events') check(row.occurred <= scope.asOf &&
        (row.delivered === null || (row.occurred <= row.delivered && row.delivered <= capture.captured)));
      const fingerprint = digest(Object.keys(fields).filter(k => k !== 'delivered').map(k => row[k]));
      const seen = records.get(row.id);
      if (seen) {
        duplicates++;
        issue(domain, seen.fingerprint === fingerprint ? 'DUPLICATE' : 'CONFLICT');
        continue;
      }
      records.set(row.id, { fingerprint, row });
      if (domain === 'events') {
        if (row.delivered === null) issue(domain, 'UNDELIVERED');
        else delays.push(row.delivered - row.occurred);
      }
      if ('minor' in row) {
        const bucket = totals[row.currency] ??= { known: 0, missing: 0 };
        if (row.minor === null) { missing++; bucket.missing++; }
        else { bucket.known += row.minor; check(num(bucket.known)); }
      }
      if (domain === 'guests' && (row.state === 'REVIEW' || (row.state === 'LINKED') !== !!row.client)) issue(domain, 'GUEST_REVIEW');
      if (domain === 'balances' && row.remaining === null) issue(domain, 'UNKNOWN_BALANCE');
      if (domain === 'bookings' && row.state === 'PENDING') issue(domain, 'PENDING_BOOKING');
    }
    if (missing) issue(domain, 'UNKNOWN_AMOUNT');
    if (['events','guests'].includes(domain) && !records.size) issue(domain, 'NO_SAMPLE');
    delays.sort((a, b) => a - b);
    const p95ms = delays.length ? delays[Math.ceil(delays.length * 0.95) - 1] : null;
    if (p95ms !== null && p95ms > scope.eventBudgetMs) issue(domain, 'LATE');
    const keys = [...records.keys()].sort(compareText);
    summary[domain] = { version: source.version, checkpoint: source.checkpoint, from: source.from, through: source.through,
      complete: source.complete, rejected: source.rejected, disputed: source.disputed,
      count: records.size, duplicates, missing, totals, p95ms, checksum: digest(keys.map(k => records.get(k).fingerprint)) };
  }
  return { index, summary };
}

function integrity(index, scope, issue) {
  const values = domain => [...index[domain].values()].map(item => item.row);
  const clients = values('clients').filter(c => c.state === 'ACTIVE').map(c => c.id);
  for (const g of values('guests')) if (g.client && !clients.includes(g.client)) issue('guests', 'INVALID_LINK');
  if (!clients.length) issue('clients', 'NO_SAMPLE');
  const bookings = active(values('bookings'));
  for (const who of ['PADLHUB', 'LUNDA']) if (!bookings.some(b => b.seller === who)) issue('bookings', 'NO_SAMPLE');
  for (const [i, row] of bookings.entries()) {
    if (row.end <= scope.asOf) issue('bookings', 'OUTSIDE_HORIZON');
    if (bookings.slice(i + 1).some(b => overlap(row, b))) issue('bookings', 'DOUBLE_SALE');
    if (!scope.pools.some(p => p.seller === row.seller && p.court === row.court &&
      p.start <= row.start && row.end <= p.end)) issue('bookings', 'OUTSIDE_POOL');
  }
  const blocks = active(values('blocks'));
  for (const b of blocks) {
    const own = bookings.find(r => r.id === b.booking && r.seller === 'PADLHUB');
    if (!own || b.state !== 'MATCHED' || b.expires <= scope.asOf ||
      ['court', 'start', 'end'].some(k => own[k] !== b[k])) issue('blocks', 'UNPROVEN_BLOCK');
  }
  for (const own of bookings.filter(r => r.seller === 'PADLHUB')) {
    if (blocks.filter(b => b.booking === own.id).length !== 1) issue('blocks', 'BLOCK_COUNT');
  }
  const balances = values('balances');
  if (!balances.some(b => b.remaining === 1)) issue('balances', 'NO_LAST_VISIT_SAMPLE');
  for (const c of values('contracts')) {
    if (c.expires <= scope.asOf || !clients.includes(c.client)) issue('contracts', 'INVALID_CONTRACT');
    if (balances.filter(b => b.contract === c.id).length !== 1) issue('balances', 'BALANCE_COUNT');
  }
  for (const b of balances) if (!index.contracts.has(b.contract)) issue('balances', 'UNBOUND');
  const orders = new Set(), refunded = new Map();
  if (!index.captures.size) issue('captures', 'NO_SAMPLE');
  for (const c of values('captures')) {
    if (index.bookings.get(c.order)?.row.seller !== 'PADLHUB') issue('captures', 'FOREIGN_SALE');
    if (orders.has(c.order)) issue('captures', 'POSSIBLE_DOUBLE_CHARGE');
    orders.add(c.order);
    if (!c.minor) issue('captures', 'UNPROVEN_CAPTURE');
  }
  for (const r of values('refunds')) {
    const c = index.captures.get(r.payment)?.row;
    if (!c || !r.minor || c.currency !== r.currency || c.minor === null) { issue('refunds', 'UNBOUND'); continue; }
    const total = (refunded.get(r.payment) ?? 0) + r.minor;
    if (total > c.minor) issue('refunds', 'EXCESS_REFUND');
    refunded.set(r.payment, total);
  }
  const external = values('statements');
  for (const s of external) if (index.bookings.get(s.booking)?.row.seller !== 'LUNDA') issue('statements', 'FOREIGN_SALE');
  for (const b of values('bookings').filter(r => r.seller === 'LUNDA')) {
    if (external.filter(s => s.booking === b.id).length !== 1) issue('statements', 'SNAPSHOT_COUNT');
  }
}

function reconcile(scope, before, after) {
  const issues = [];
  const issue = (domain, reason) => {
    if (!issues.some(i => i.domain === domain && i.reason === reason)) issues.push({ domain, reason });
  };
  check(exact(scope, ['tenant', 'station', 'service', 'build', 'from', 'asOf', 'eventBudgetMs', 'pools']) &&
    hash(scope.tenant) && code(scope.station) && code(scope.service) && hash(scope.build) &&
    time(scope.from) && time(scope.asOf) && scope.from < scope.asOf && num(scope.eventBudgetMs) &&
    scope.eventBudgetMs > 0 && Array.isArray(scope.pools));
  for (const p of scope.pools) check(exact(p, ['seller', 'court', 'start', 'end']) && seller(p.seller) &&
    hash(p.court) && time(p.start) && time(p.end) && p.start < p.end);
  for (const who of ['PADLHUB', 'LUNDA']) if (!scope.pools.some(p => p.seller === who)) issue('bookings', 'UNASSIGNED_SELLER');
  for (const [i, p] of scope.pools.entries()) {
    if (scope.pools.slice(i + 1).some(q => p.seller !== q.seller && overlap(p, q))) issue('bookings', 'SHARED_POOL');
  }
  const left = parse(scope, before, issue), right = parse(scope, after, issue);
  check(before.captured <= after.captured);
  const differences = {};
  for (const key of domains) {
    const a = left.index[key], b = right.index[key];
    const missing = [...a.keys()].filter(k => !b.has(k)).sort(compareText);
    const extra = [...b.keys()].filter(k => !a.has(k)).sort(compareText);
    const changed = [...a.keys()].filter(k => b.has(k) && a.get(k).fingerprint !== b.get(k).fingerprint).sort(compareText);
    differences[key] = { missing, extra, changed };
    if (missing.length || extra.length || changed.length) issue(key, 'MISMATCH');
    if (left.summary[key]?.version !== right.summary[key]?.version ||
      left.summary[key]?.checkpoint !== right.summary[key]?.checkpoint) issue(key, 'DIFFERENT_CUT');
  }
  integrity(left.index, scope, issue);
  integrity(right.index, scope, issue);
  const report = { scope: structuredClone(scope), before: left.summary, after: right.summary,
    captured: [before.captured, after.captured], differences, issues };
  return { ...report, fingerprint: digest(report) };
}

const common = ['RELEASE', 'RESTORE', 'STATION_APPROVAL', 'NO_LEAK', 'REVOKE', 'STAFF_GROUP', 'ROUTES_UNCHANGED'];
const sale = ['READ_PILOT', 'ADMIN', 'BANK_DECLINE', 'LATE_PAYMENT', 'CONNECTION_LOSS',
  'RESTORED', 'STOP_PRESERVES_PAYMENTS', 'QUEUE_RETAINED', 'ADJACENT', 'RACE_BOTH_ORDERS',
  'ONE_SELLER_PER_SLOT', 'NO_CHARGE_LOSER', 'PARTNER_POOL', 'LOCAL_POOL'];
const gates = {
  READ: { need: ['clients'], proof: ['SEARCH', 'CARD'] },
  SUPPORT: { need: ['clients', 'tickets', 'queue'], proof: ['READ_PILOT', 'ADMIN', 'STOP_WRITES'] },
  LUNDA_READ: { need: ['clients', 'guests', 'events'], proof: ['GUEST', 'CURSOR_TIES', 'OVERLAP_RESCAN'] },
  PADLHUB_FINANCE: { need: ['clients', 'captures', 'refunds'], proof: ['MONEY_OWNER', 'PARTIAL_REFUND'] },
  LUNDA_FINANCE: { need: ['clients', 'guests', 'statements'], proof: ['GUEST', 'CURRENCY_UNIT', 'EXTERNAL_SNAPSHOT'] },
  PADLHUB_SALE: { need: ['clients', 'bookings', 'blocks', 'captures', 'refunds', 'events', 'queue'],
    proof: [...sale, 'LK_FLOW', 'BLOCK_EXCLUSIVE', 'LOST_BLOCK_REPLY', 'EXPLICIT_CANCEL', 'NO_MOVE'] },
  LUNDA_SALE: { need: ['clients', 'guests', 'bookings', 'statements', 'events', 'queue'],
    proof: [...sale, 'LUNDA_FLOW', 'GUEST', 'CURSOR_TIES', 'OVERLAP_RESCAN'] },
  LAST_VISIT: { need: ['clients', 'contracts', 'balances', 'bookings', 'blocks', 'events', 'queue'],
    proof: ['SUBSCRIBER', 'NETWORK_RESERVE', 'LAST_VISIT_RACE', 'VISIT_EXPIRY', 'RELEASE_VISIT',
      'LOST_VISIT_REPLY', 'NO_VIVA_RECORDS', 'NO_AUTO_CHARGE'] },
  MOVE: { need: [], proof: [] },
  SHARED_POOL: { need: [], proof: [] },
  ANALYTICS: { need: [], proof: [] },
  AUTOMATIONS: { need: [], proof: [] }
};
export const features = Object.freeze(Object.keys(gates));

export function comparePilot(scope, before, after) {
  try { return reconcile(scope, before, after); }
  catch { return { issues: [{ domain: 'scope', reason: 'INVALID_OR_UNSCOPED' }] }; }
}

export function assessPilot(input) {
  const { scope, before, after, evidence, now } = input ?? {};
  const report = comparePilot(scope, before, after);
  const decisions = {};
  const denyAll = reason => ({ report, decisions: Object.fromEntries(features.map(f => [f, [reason]])),
    candidates: [], productionAuthorized: false });
  if (!report.fingerprint) return denyAll('INVALID_OR_UNSCOPED');
  try {
    check(exact(evidence, ['mode', 'report', 'approved', 'validUntil', 'checks', 'shadow', 'expansion']) &&
      evidence.mode === 'SYNTHETIC' && evidence.report === report.fingerprint && time(now) &&
      now >= after.captured && time(evidence.validUntil) && now < evidence.validUntil &&
      Array.isArray(evidence.approved) && evidence.approved.every(f => features.includes(f)) &&
      exact(evidence.shadow, zeroCounters) && zeroCounters.every(k => evidence.shadow[k] === 0));
    const { expansion } = evidence;
    check((scope.station === 'LYUBERTSY') === (expansion === null));
    if (expansion !== null) {
      check(exact(expansion, ['previousStation', 'accepted', 'baseline', 'tickets']) &&
        code(expansion.previousStation) && expansion.previousStation !== scope.station &&
        hash(expansion.baseline) && hash(expansion.tickets) && Array.isArray(expansion.accepted) &&
        expansion.accepted.every(f => features.includes(f)));
    }
    const cases = new Map();
    check(Array.isArray(evidence.checks));
    for (const item of evidence.checks) {
      check(exact(item, ['code', 'report', 'steps', 'result', 'passed']) && item.report === report.fingerprint && code(item.code) &&
        hash(item.steps) && hash(item.result) && typeof item.passed === 'boolean' && !cases.has(item.code));
      cases.set(item.code, item.passed);
    }
    for (const [name, gate] of Object.entries(gates)) {
      const reasons = [];
      if (['MOVE', 'SHARED_POOL', 'ANALYTICS', 'AUTOMATIONS'].includes(name)) reasons.push('SEPARATE_DECISION');
      if (!evidence.approved.includes(name)) reasons.push('NOT_APPROVED');
      if (expansion && !expansion.accepted.includes(name)) reasons.push('NOT_ACCEPTED_IN_PILOT');
      for (const code of [...common, ...gate.proof]) if (!cases.get(code)) reasons.push(code);
      for (const i of report.issues) if (gate.need.includes(i.domain)) reasons.push(i.domain + '/' + i.reason);
      decisions[name] = reasons;
    }
    if (after.data.blocks?.rows.some(b => b.state !== 'CANCELLED' && b.expires <= now)) decisions.PADLHUB_SALE.push('BLOCK_EXPIRED');
    if (after.data.contracts?.rows.some(c => c.expires <= now)) decisions.LAST_VISIT.push('CONTRACT_EXPIRED');
    if (decisions.READ.length) for (const name of features) if (name !== 'READ') decisions[name].push('READ_CLOSED');
    if (decisions.PADLHUB_SALE.length) decisions.LAST_VISIT.push('OWN_SALE_CLOSED');
    return { report, decisions, candidates: features.filter(name => !decisions[name].length), productionAuthorized: false };
  } catch { return denyAll('INVALID_OR_STALE_EVIDENCE'); }
}
