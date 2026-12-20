import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { assessPilot, comparePilot, features } from '../scripts/lib/customer-pilot.mjs';

const hash = value => createHash('sha256').update('synthetic/' + value).digest('hex');
const at = Date.parse('2027-01-03T08:00:00.000Z'), hour = 3600000;
const row = (n, fields) => ({ id: hash(n), revision: 1, ...fields });
const proof = ('RELEASE RESTORE STATION_APPROVAL NO_LEAK REVOKE STAFF_GROUP ROUTES_UNCHANGED SEARCH CARD ' +
  'READ_PILOT ADMIN STOP_WRITES GUEST CURSOR_TIES OVERLAP_RESCAN MONEY_OWNER PARTIAL_REFUND CURRENCY_UNIT ' +
  'EXTERNAL_SNAPSHOT BANK_DECLINE LATE_PAYMENT CONNECTION_LOSS RESTORED STOP_PRESERVES_PAYMENTS QUEUE_RETAINED ' +
  'ADJACENT RACE_BOTH_ORDERS ONE_SELLER_PER_SLOT NO_CHARGE_LOSER PARTNER_POOL LOCAL_POOL LK_FLOW BLOCK_EXCLUSIVE ' +
  'LOST_BLOCK_REPLY EXPLICIT_CANCEL NO_MOVE LUNDA_FLOW SUBSCRIBER NETWORK_RESERVE LAST_VISIT_RACE VISIT_EXPIRY ' +
  'RELEASE_VISIT LOST_VISIT_REPLY NO_VIVA_RECORDS NO_AUTO_CHARGE').split(' ');
function fixture(station = 'LYUBERTSY') {
  const tenant = hash('TENANT'), service = 'RENTAL', from = at - hour;
  const slot = { court: hash(1), start: at + 7 * hour, end: at + 8.5 * hour };
  const adjacent = { ...slot, start: slot.end, end: slot.end + hour };
  const pools = [{ ...slot, seller: 'PADLHUB' }, { ...adjacent, seller: 'LUNDA' }];
  const scope = { tenant, station, service, build: hash('SDK'), from, asOf: at, eventBudgetMs: 60000, pools };
  const data = {
    clients: [row(2, { state: 'ACTIVE' })],
    guests: [row(3, { state: 'GUEST', client: null })],
    bookings: pools.map((p, i) => row(4 + i, { ...p, state: 'CONFIRMED' })),
    blocks: [row(6, { ...slot, booking: hash(4), state: 'MATCHED', expires: slot.start })],
    contracts: [row(7, { client: hash(2), expires: at + 72 * hour })],
    balances: [row(8, { contract: hash(7), remaining: 1, held: 0 })],
    captures: [row(9, { seller: 'PADLHUB', order: hash(4), currency: 'RUB', minor: 900000 })],
    refunds: [row(10, { seller: 'PADLHUB', payment: hash(9), currency: 'RUB', minor: 200000 })],
    statements: [row(11, { seller: 'LUNDA', booking: hash(5), currency: 'RUB', minor: 320000 })],
    tickets: [row(12, { state: 'WAITING' })],
    events: [row(13, { occurred: at - 10000, delivered: at - 1000, source: 'CUP' })],
    queue: [row(14, { state: 'REVIEW' })]
  };
  const before = { tenant, station, service, asOf: at, captured: at,
    data: Object.fromEntries(Object.entries(data).map(([domain, rows]) => [domain, {
      version: 1, checkpoint: hash(domain), from, through: at, complete: true, rejected: 0, disputed: 0, rows
    }])) };
  const after = structuredClone(before);
  after.captured += 100000;
  return { scope, before, after, now: after.captured };
}
function signoff(input) {
  const report = comparePilot(input.scope, input.before, input.after).fingerprint;
  return { ...input, evidence: { mode: 'SYNTHETIC', report, approved: [...features], validUntil: input.now + 12 * hour,
    checks: proof.map(code => ({ code, report, passed: true, steps: hash(code), result: hash('OK-' + code) })),
    shadow: { providerWrites: 0, sales: 0, charges: 0, benefits: 0, messages: 0, tasks: 0, vivaClasses: 0, vivaBookings: 0 },
    expansion: null } };
}
const evaluate = f => assessPilot(signoff(f));
const blocked = (r, feature, reason) => assert.ok(r.decisions[feature].includes(reason), JSON.stringify(r.decisions[feature]));

test('CL-09.1 Aligned cut and separate money including successful partial refund. Never authorize a release', () => {
  const input = fixture(), copy = structuredClone(input);
  const r = evaluate(input);
  assert.deepEqual(input, copy);
  assert.equal(r.productionAuthorized, false);
  assert.deepEqual(r.report.issues, []);
  assert.equal(r.report.after.captures.totals.RUB.known, 900000);
  assert.equal(r.report.after.refunds.totals.RUB.known, 200000);
  assert.equal(r.report.after.statements.totals.RUB.known, 320000);
  assert.equal(r.report.after.events.p95ms, 9000);
  assert.deepEqual(r.candidates, ['READ', 'SUPPORT', 'LUNDA_READ', 'PADLHUB_FINANCE', 'LUNDA_FINANCE',
    'PADLHUB_SALE', 'LUNDA_SALE', 'LAST_VISIT']);
  for (const k of ['MOVE', 'SHARED_POOL', 'ANALYTICS', 'AUTOMATIONS']) blocked(r, k, 'SEPARATE_DECISION');
});

test('CL-09.1 Equal counts do not hide replacements and balance changes. Limit the affected function', () => {
  const f = fixture();
  f.after.data.tickets.rows[0].id = hash('NEW');
  f.after.data.balances.rows[0].remaining = 0;
  const r = evaluate(f);
  assert.deepEqual(r.report.differences.tickets, { missing: [hash(12)], extra: [hash('NEW')], changed: [] });
  assert.deepEqual(r.report.differences.balances.changed, [hash(8)]);
  blocked(r, 'SUPPORT', 'tickets/MISMATCH');
  blocked(r, 'LAST_VISIT', 'balances/MISMATCH');
  assert.ok(r.candidates.includes('PADLHUB_SALE'));
});

test('CL-09.1 Missing or partial source, conflict, unknown amounts and different checkpoints', () => {
  const f = fixture();
  delete f.after.data.contracts;
  f.after.data.statements.rows[0].minor = null;
  f.after.data.tickets.disputed++;
  f.after.data.guests.complete = false;
  f.after.data.queue.checkpoint = hash('STALE');
  const r = evaluate(f);
  blocked(r, 'LAST_VISIT', 'contracts/MISSING_SOURCE');
  blocked(r, 'LUNDA_FINANCE', 'statements/UNKNOWN_AMOUNT');
  blocked(r, 'LUNDA_READ', 'guests/GAP');
  blocked(r, 'SUPPORT', 'tickets/UNRESOLVED');
  blocked(r, 'PADLHUB_SALE', 'queue/DIFFERENT_CUT');
  assert.equal(r.report.after.statements.totals.RUB.missing, 1);
  assert.ok(r.candidates.includes('PADLHUB_FINANCE'));
});

test('CL-09.2 Duplicates, missing event and p95 lag are explicit. Shadow must never produce effects', () => {
  const f = fixture();
  const events = f.after.data.events.rows;
  events[0].delivered = at + 55000;
  events.push({ ...events[0] }, { ...events[0], id: hash('GAP'), delivered: null });
  const r = evaluate(f);
  for (const reason of ['DUPLICATE', 'UNDELIVERED', 'LATE']) blocked(r, 'LUNDA_READ', 'events/' + reason);
  const input = signoff(f);
  for (const name of Object.keys(input.evidence.shadow)) {
    const bad = structuredClone(input);
    bad.evidence.shadow[name]++;
    assert.deepEqual(assessPilot(bad).candidates, []);
  }
});

test('CL-09.3 Adjacent intervals allowed. Overlap in either order and competing pool both block sales', () => {
  for (const reverse of [true, false]) {
    const f = fixture();
    f.scope.pools[1].start -= 30 * 60000;
    for (const s of [f.before, f.after]) {
      s.data.bookings.rows[1].start -= 30 * 60000;
      if (reverse) s.data.bookings.rows.reverse();
    }
    const r = evaluate(f);
    for (const feature of ['PADLHUB_SALE', 'LUNDA_SALE']) {
      blocked(r, feature, 'bookings/DOUBLE_SALE');
      blocked(r, feature, 'bookings/SHARED_POOL');
    }
    assert.ok(r.candidates.includes('READ'));
  }
});

test('CL-09.3 Matched block never proves the last visit. Invalid block, expiry or missing evidence holds own sale', () => {
  const f = signoff(fixture());
  f.evidence.checks.find(c => c.code === 'NETWORK_RESERVE').passed = false;
  const r = assessPilot(f);
  blocked(r, 'LAST_VISIT', 'NETWORK_RESERVE');
  assert.ok(r.candidates.includes('PADLHUB_SALE'));
  for (const patch of [{ booking: hash(5) }, { state: 'UNKNOWN' }, { court: hash(2) }, { end: at + 8 * hour }]) {
    const other = fixture();
    Object.assign(other.after.data.blocks.rows[0], patch);
    blocked(evaluate(other), 'PADLHUB_SALE', 'blocks/UNPROVEN_BLOCK');
  }
  f.now += 8 * hour;
  blocked(assessPilot(f), 'PADLHUB_SALE', 'BLOCK_EXPIRED');
  f.evidence.checks = f.evidence.checks.filter(c => c.code !== 'BLOCK_EXCLUSIVE');
  blocked(assessPilot(f), 'PADLHUB_SALE', 'BLOCK_EXCLUSIVE');
});

test('CL-09.3 Lost replies, bank refusal, late payment, administrator and guest require independent step evidence', () => {
  for (const name of ['BANK_DECLINE', 'LATE_PAYMENT', 'CONNECTION_LOSS', 'RESTORED', 'ADMIN', 'NO_CHARGE_LOSER', 'PARTNER_POOL']) {
    const input = signoff(fixture());
    input.evidence.checks.find(c => c.code === name).passed = false;
    for (const feature of ['PADLHUB_SALE', 'LUNDA_SALE']) blocked(assessPilot(input), feature, name);
  }
  const guest = signoff(fixture());
  guest.evidence.checks.find(c => c.code === 'GUEST').passed = false;
  blocked(assessPilot(guest), 'LUNDA_SALE', 'GUEST');
});

test('CL-09.3 One charge per order in pilot. Wrong currency, excess refund or double charge stop own finance', () => {
  const f = fixture();
  const c = f.after.data.captures.rows[0];
  f.after.data.captures.rows.push({ ...c, id: hash('EXTRA') });
  f.after.data.refunds.rows[0].minor = 900001;
  const r = evaluate(f);
  blocked(r, 'PADLHUB_FINANCE', 'captures/POSSIBLE_DOUBLE_CHARGE');
  blocked(r, 'PADLHUB_SALE', 'refunds/EXCESS_REFUND');
  f.after.data.refunds.rows[0].currency = 'EUR';
  blocked(evaluate(f), 'PADLHUB_FINANCE', 'refunds/UNBOUND');
  f.after.data.captures.rows[0].order = hash(5);
  blocked(evaluate(f), 'PADLHUB_SALE', 'captures/FOREIGN_SALE');
});

test('CL-09.4 Stop preserves accepted money and pending queue. Leak holds all features', () => {
  const f = signoff(fixture());
  f.evidence.checks.find(c => c.code === 'QUEUE_RETAINED').passed = false;
  blocked(assessPilot(f), 'PADLHUB_SALE', 'QUEUE_RETAINED');
  f.evidence.checks.find(c => c.code === 'NO_LEAK').passed = false;
  assert.deepEqual(assessPilot(f).candidates, []);
  const pending = fixture();
  pending.after.data.queue.rows = [];
  blocked(evaluate(pending), 'LUNDA_SALE', 'queue/MISMATCH');
});

test('CL-09.5 No inherited approval. New station limited to accepted functions and its own route evidence', () => {
  const newSite = signoff(fixture('TEREKHOVO'));
  assert.deepEqual(assessPilot(newSite).candidates, []);
  newSite.evidence.expansion = { previousStation: 'LYUBERTSY', accepted: ['READ', 'SUPPORT'],
    baseline: hash('BASELINE'), tickets: hash('CASES') };
  newSite.evidence.approved = ['READ', 'PADLHUB_SALE'];
  assert.deepEqual(assessPilot(newSite).candidates, ['READ']);
  newSite.evidence.checks.find(c => c.code === 'ROUTES_UNCHANGED').passed = false;
  assert.deepEqual(assessPilot(newSite).candidates, []);
});

test('CL-09 Invalid, stale, unscoped, duplicate proof, unknown schema and personal text fail closed without echo', () => {
  assert.deepEqual(assessPilot().candidates, []);
  for (const patch of [f => delete f.evidence, f => { f.now = f.evidence.validUntil; },
    f => { f.after.station = 'OTHER'; }, f => { f.scope.service = 'GROUP'; },
    f => { f.after.data.clients.rows[0].name = 'PRIVATE'; },
    f => { f.evidence.checks.push(f.evidence.checks[0]); }, f => { f.evidence.checks[0].steps = ''; },
    f => { f.evidence.checks[0].report = hash('OTHER'); }, f => { f.evidence.mode = 'LIVE'; }]) {
    const input = signoff(fixture());
    patch(input);
    const r = assessPilot(input);
    assert.deepEqual(r.candidates, []);
    assert.doesNotMatch(JSON.stringify(r), /PRIVATE/);
  }
});

test('CL-09.1 Two equally empty snapshots prove no scenario', () => {
  const f = fixture();
  for (const snapshot of [f.before, f.after]) for (const entry of Object.values(snapshot.data)) entry.rows = [];
  const report = evaluate(f);
  assert.deepEqual(report.candidates, []);
  blocked(report, 'READ', 'clients/NO_SAMPLE');
});
