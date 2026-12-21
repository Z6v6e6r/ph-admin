// CL-09. Offline comparison for both synthetic tests and independently signed snapshots.
import { isDeepStrictEqual } from 'node:util';
import { createPublicKey, verify } from 'node:crypto';
import { createHash } from 'node:crypto';

const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const hash = v => typeof v === 'string' && /^[a-f0-9]{64}$/.test(v);
const code = v => typeof v === 'string' && /^[A-Z][A-Z_-]{1,39}$/.test(v);
const num = v => Number.isSafeInteger(v) && v >= 0;
const time = v => num(v) && v > 0 && v < 4102444800000;
const exact = (v, keys) => v && typeof v === 'object' && !Array.isArray(v) &&
  Object.keys(v).length === keys.length && keys.every(k => Object.hasOwn(v, k));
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
  const clients = new Set(values('clients').filter(c => c.state === 'ACTIVE').map(c => c.id));
  for (const g of values('guests')) if (g.client && !clients.has(g.client)) issue('guests', 'INVALID_LINK');
  if (!clients.size) issue('clients', 'NO_SAMPLE');
  const bookings = active(values('bookings'));
  for (const who of ['PADLHUB', 'LUNDA']) if (!bookings.some(b => b.seller === who)) issue('bookings', 'NO_SAMPLE');
  const lastEnd = new Map();
  for (const row of bookings.sort((a,b) => a.start-b.start)) {
    if (row.end <= scope.asOf) issue('bookings', 'OUTSIDE_HORIZON');
    if ((lastEnd.get(row.court) || 0) > row.start) issue('bookings', 'DOUBLE_SALE');
    lastEnd.set(row.court, Math.max(lastEnd.get(row.court) || 0, row.end));
    if (!scope.pools.some(p => p.seller === row.seller && p.court === row.court &&
      p.start <= row.start && row.end <= p.end)) issue('bookings', 'OUTSIDE_POOL');
  }
  const blocks = active(values('blocks'));
  const byBooking = new Map(bookings.filter(r => r.seller === 'PADLHUB').map(r => [r.id, r]));
  const countBy = (list,key) => {
    const counts = new Map();
    for (const row of list) counts.set(row[key], (counts.get(row[key]) || 0) + 1);
    return counts;
  };
  const blockCount = countBy(blocks, 'booking');
  for (const b of blocks) {
    // A cancelled local booking is not proof its partner block was released.
    if (scope.pools.some(p => p.seller === 'LUNDA' && overlap(p, b))) issue('blocks', 'PARTNER_POOL_OVERLAP');
    const own = byBooking.get(b.booking);
    if (!own || b.state !== 'MATCHED' || b.expires <= scope.asOf ||
      ['court', 'start', 'end'].some(k => own[k] !== b[k])) issue('blocks', 'UNPROVEN_BLOCK');
  }
  for (const own of bookings.filter(r => r.seller === 'PADLHUB')) {
    if (blockCount.get(own.id) !== 1) issue('blocks', 'BLOCK_COUNT');
  }
  const balances = values('balances');
  if (!balances.some(b => b.remaining === 1)) issue('balances', 'NO_LAST_VISIT_SAMPLE');
  const balanceCount = countBy(balances,'contract');
  for (const c of values('contracts')) {
    if (c.expires <= scope.asOf || !clients.has(c.client)) issue('contracts', 'INVALID_CONTRACT');
    if (balanceCount.get(c.id) !== 1) issue('balances', 'BALANCE_COUNT');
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
  if (!external.some(s => s.minor !== null && index.bookings.get(s.booking)?.row.seller === 'LUNDA'))
    issue('statements','NO_SAMPLE');
  const statementCount = countBy(external, 'booking');
  for (const s of external) if (index.bookings.get(s.booking)?.row.seller !== 'LUNDA') issue('statements', 'FOREIGN_SALE');
  for (const b of values('bookings').filter(r => r.seller === 'LUNDA')) {
    if (statementCount.get(b.id) !== 1) issue('statements', 'SNAPSHOT_COUNT');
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
  READ: { need: ['clients','guests'], proof: ['SEARCH', 'CARD'] },
  SUPPORT: { need: ['clients', 'tickets', 'queue'], proof: ['READ_PILOT', 'ADMIN', 'STOP_WRITES'] },
  LUNDA_READ: { need: ['clients', 'guests', 'events'], proof: ['GUEST', 'CURSOR_TIES', 'OVERLAP_RESCAN'] },
  PADLHUB_FINANCE: { need: ['clients', 'bookings', 'captures', 'refunds'], proof: ['MONEY_OWNER', 'PARTIAL_REFUND'] },
  LUNDA_FINANCE: { need: ['clients', 'guests', 'bookings', 'statements'], proof: ['GUEST', 'CURRENCY_UNIT', 'EXTERNAL_SNAPSHOT'] },
  PADLHUB_SALE: { need: ['clients', 'bookings', 'blocks', 'captures', 'refunds', 'events', 'queue'],
    proof: [...sale, 'LK_FLOW', 'BLOCK_EXCLUSIVE', 'LOST_BLOCK_REPLY', 'EXPLICIT_CANCEL', 'NO_MOVE'] },
  LUNDA_SALE: { need: ['clients', 'guests', 'bookings', 'blocks', 'statements', 'events', 'queue'],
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
  return evaluate(input, 'SYNTHETIC');
}

function evaluate(input, mode) {
  const { scope, before, after, evidence, now } = input ?? {};
  const report = comparePilot(scope, before, after);
  const decisions = {};
  const denyAll = reason => ({ report, decisions: Object.fromEntries(features.map(f => [f, [reason]])),
    candidates: [], productionAuthorized: false });
  if (!report.fingerprint) return denyAll('INVALID_OR_UNSCOPED');
  try {
    check(exact(evidence, ['mode', 'report', 'approved', 'validUntil', 'checks', 'shadow', 'expansion']) &&
      evidence.mode === mode && evidence.report === report.fingerprint && time(now) &&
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

// A report is advisory only. The reviewer signs the exact preliminary fingerprint
// and an independent set of effect counters. Neither file grants runtime access.
const sections = ['clients','guests','contracts','balances','tickets','events','queue'];
const commercial = domains.filter(k => !sections.includes(k));
export function inspectPilot(policy, packet) {
  try {
    const now = Date.now();
    check(exact(policy, ['run','scope','expires','keys']) && exact(packet, ['before','after','commercial','review']) &&
      exact(policy.keys,['before','after','commercial','review']) &&
      typeof policy.run === 'string' && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(policy.run));
    const { run, scope, expires } = policy;
    check(time(expires) && expires > now && time(scope.asOf) && now >= scope.asOf &&
      expires - scope.asOf <= 3600000 && Array.isArray(scope.pools) && scope.pools.length <= 2000);
    const keys = new Map(), used = new Set();
    for (const [part,pem] of Object.entries(policy.keys)) {
      check(typeof pem === 'string' && pem.startsWith('-----BEGIN PUBLIC KEY-----'));
      const key = createPublicKey(pem);
      const thumb = key.export({ type:'spki',format:'der' }).toString('base64');
      check(key.asymmetricKeyType === 'ed25519' && !used.has(thumb));
      used.add(thumb); keys.set(part,key);
    }
    const open = part => {
      const sealed = packet[part];
      check(exact(sealed,['payload','signature']) && typeof sealed.payload === 'string' &&
        typeof sealed.signature === 'string' && /^[A-Za-z0-9_-]{86}$/.test(sealed.signature));
      const signature = Buffer.from(sealed.signature,'base64url');
      check(signature.toString('base64url') === sealed.signature &&
        verify(null,Buffer.from(sealed.payload),keys.get(part),signature));
      const body = JSON.parse(sealed.payload);
      check(exact(body,['purpose','run','scope','part','content']) && body.purpose === 'customer.pilot.v1' &&
        body.run === run && body.part === part && isDeepStrictEqual(body.scope,scope));
      return body.content;
    };
    const capture = (name,allowed) => {
      const v = open(name);
      check(exact(v,['tenant','station','service','asOf','captured','data']) &&
        ['tenant','station','service','asOf'].every(k => v[k] === scope[k]) &&
        time(v.captured) && v.captured >= scope.asOf && v.captured <= now &&
        v.data && typeof v.data === 'object' && !Array.isArray(v.data));
      for (const [key,source] of Object.entries(v.data)) {
        check(allowed.includes(key) && Array.isArray(source?.rows) && source.rows.length <= 10000 &&
          source.through <= v.captured && source.rows.every(r => key !== 'events' ||
            (r.occurred >= scope.from && (r.delivered === null || r.delivered <= v.captured))));
      }
      return v;
    };
    const before = capture('before',domains);
    const after = capture('after',sections);
    check(before.captured <= after.captured);
    const cuts = [before.captured,after.captured];
    if (packet.commercial !== null) {
      const extra = capture('commercial',commercial);
      check(before.captured <= extra.captured);
      cuts.push(extra.captured);
      after.captured = Math.max(after.captured,extra.captured);
      Object.assign(after.data,extra.data);
    }
    const report = comparePilot(scope,before,after);
    check(report.fingerprint);
    const fingerprint = digest([run,report.fingerprint,cuts,packet.before.payload,packet.after.payload,packet.commercial?.payload]);
    let result, deadline=expires;
    if (packet.review !== null) {
      const evidence = open('review');
      check(time(evidence.validUntil) && Date.now() < evidence.validUntil && evidence.report === fingerprint && evidence.validUntil <= expires &&
        Array.isArray(evidence.approved) && new Set(evidence.approved).size === evidence.approved.length &&
        Array.isArray(evidence.checks) && evidence.checks.every(c => c.report === fingerprint));
      deadline=evidence.validUntil;
      // The signed envelope additionally binds the run, all input bytes and source cuts.
      result = evaluate({scope,before,after,now,evidence:{...evidence,report:report.fingerprint,
        checks:evidence.checks.map(c=>({...c,report:report.fingerprint}))}},'SHADOW');
      check(!result.decisions.READ.includes('INVALID_OR_STALE_EVIDENCE'));
    }
    const summary = Object.fromEntries(domains.map(k => {
      const delta = report.differences[k];
      const totals = x => x ? { count:x.count,duplicates:x.duplicates,disputed:x.disputed,rejected:x.rejected,
        missing:x.missing,totals:x.totals,p95ms:x.p95ms } : null;
      return [k,{before:totals(report.before[k]),after:totals(report.after[k]),
        missing:delta.missing.length,extra:delta.extra.length,changed:delta.changed.length}];
    }));
    const finished=Date.now();
    check(finished < deadline && finished >= now);
    if (result?.candidates.includes('PADLHUB_SALE'))
      check(!after.data.blocks.rows.some(b => b.state !== 'CANCELLED' && b.expires <= finished));
    if (result?.candidates.includes('LAST_VISIT'))
      check(!after.data.contracts.rows.some(c => c.expires <= finished));
    return { status: result?'REVIEWED':'AWAITING_REVIEW',fingerprint,station:scope.station,service:scope.service,
      build:scope.build,asOf:scope.asOf,cuts,summary,issues:report.issues,
      candidates:result?.candidates ?? [],decisions:result?.decisions ?? {},productionAuthorized:false };
  } catch {
    return { status:'BLOCKED',reason:'INVALID_PACKAGE_OR_EFFECTS',candidates:[],productionAuthorized:false };
  }
}
