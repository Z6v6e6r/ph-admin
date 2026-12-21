import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, randomUUID, sign } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { assessPilot, comparePilot, features, inspectPilot } from '../scripts/lib/customer-pilot.mjs';

const hash = value => createHash('sha256').update('synthetic/' + value).digest('hex');
const at = Date.parse('2027-01-03T08:00:00.000Z'), hour = 3600000;
const row = (n, fields) => ({ id: hash(n), revision: 1, ...fields });
const proof = ('RELEASE RESTORE STATION_APPROVAL NO_LEAK REVOKE STAFF_GROUP ROUTES_UNCHANGED SEARCH CARD ' +
  'READ_PILOT ADMIN STOP_WRITES GUEST CURSOR_TIES OVERLAP_RESCAN MONEY_OWNER PARTIAL_REFUND CURRENCY_UNIT ' +
  'EXTERNAL_SNAPSHOT BANK_DECLINE LATE_PAYMENT CONNECTION_LOSS RESTORED STOP_PRESERVES_PAYMENTS QUEUE_RETAINED ' +
  'ADJACENT RACE_BOTH_ORDERS ONE_SELLER_PER_SLOT NO_CHARGE_LOSER PARTNER_POOL LOCAL_POOL LK_FLOW BLOCK_EXCLUSIVE ' +
  'LOST_BLOCK_REPLY EXPLICIT_CANCEL NO_MOVE LUNDA_FLOW SUBSCRIBER NETWORK_RESERVE LAST_VISIT_RACE VISIT_EXPIRY ' +
  'RELEASE_VISIT LOST_VISIT_REPLY NO_VIVA_RECORDS NO_AUTO_CHARGE').split(' ');
function fixture(station = 'LYUBERTSY', cut = at) {
  const at = cut;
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
  blocked(r,'READ','guests/GAP');
  blocked(r,'PADLHUB_FINANCE','READ_CLOSED');
  f.after.data.guests.complete=true;
  assert.ok(evaluate(f).candidates.includes('PADLHUB_FINANCE'));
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

test('CL-09.3 Neither seller can exclude a pending cancellation with missing or ambiguous block data', () => {
  for (const [reason, change] of [
    ['MISSING_SOURCE', data => { delete data.blocks; }],
    ['GAP', data => { data.blocks.complete = false; }],
    ['UNRESOLVED', data => { data.blocks.disputed++; }],
    ['CONFLICT', data => { const b = data.blocks.rows[0]; data.blocks.rows.push({ ...b, end: b.end + 60000 }); }]
  ]) {
    const sample = fixture();
    for (const cut of [sample.before,sample.after]) change(cut.data);
    const r = evaluate(sample);
    for (const f of ['PADLHUB_SALE','LUNDA_SALE']) blocked(r, f, 'blocks/' + reason);
    assert.ok(r.candidates.includes('READ'));
  }
});

test('CL-09.3 An unresolved cancellation inside the partner pool holds both sales, never hides the client', () => {
  const example = fixture();
  for (const cut of [example.before, example.after]) {
    const stale = { ...cut.data.bookings.rows[0], id:hash('OLD'), state:'CANCELLED' };
    stale.start = example.scope.pools[1].start;
    stale.end = stale.start + 1800000;
    cut.data.bookings.rows.push(stale);
    cut.data.blocks.rows.push(row('STALE', { booking:stale.id, court:stale.court,
      start:stale.start, end:stale.end, state:'UNKNOWN', expires:at-1 }));
  }
  const r = evaluate(example);
  for (const f of ['PADLHUB_SALE','LUNDA_SALE']) blocked(r, f, 'blocks/PARTNER_POOL_OVERLAP');
  assert.ok(r.candidates.includes('READ'));
  for (const cut of [example.before,example.after]) cut.data.blocks.rows[1].state='CANCELLED';
  assert.ok(evaluate(example).candidates.includes('LUNDA_SALE'));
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

test('CL-09 detail needs a matched sample and verified booking coverage for the seller', () => {
  const f=fixture();
  for (const cut of [f.before,f.after]) {
    cut.data.statements.rows=[];
    cut.data.bookings.rows=cut.data.bookings.rows.filter(b=>b.seller!=='LUNDA');
  }
  blocked(evaluate(f),'LUNDA_FINANCE','statements/NO_SAMPLE');
  const gap=fixture();
  gap.after.data.bookings.complete=false;
  for(const name of ['PADLHUB_FINANCE','LUNDA_FINANCE']) blocked(evaluate(gap),name,'bookings/GAP');
});

function signed() {
  const data = fixture('LYUBERTSY',Date.now()-120000);
  const {scope,before,after} = data;
  const {evidence} = signoff(data);
  const keys = {}, pairs = {};
  const policy = { run: randomUUID(),scope,expires:Date.now()+60000,keys };
  const packet = {before:null,after:null,commercial:null,review:null};
  for (const part of Object.keys(packet)) {
    pairs[part] = generateKeyPairSync('ed25519');
    keys[part] = pairs[part].publicKey.export({format:'pem',type:'spki'});
  }
  function seal(part,content,change={}) {
    const payload = JSON.stringify({purpose:'customer.pilot.v1',run:policy.run,scope,part,content,...change});
    packet[part] = {payload,signature:sign(null,Buffer.from(payload),pairs[part].privateKey).toString('base64url')};
  }
  const commercial = {...after,data:{}};
  for (const key of ['bookings','blocks','captures','refunds','statements']) {
    commercial.data[key]=after.data[key];delete after.data[key];
  }
  seal('before',before);seal('after',after);seal('commercial',commercial);
  const review = (change={}) => {
    packet.review=null;
    const {fingerprint:report} = inspectPilot(policy,packet);
    assert.ok(report);
    seal('review',{...evidence,report,validUntil:policy.expires,mode:'SHADOW',
      checks:evidence.checks.map(c=>({...c,report})),...change});
  };
  return {policy,packet,review,seal,after,commercial,evidence,run:()=>inspectPilot(policy,packet)};
}

test('CL-09 verifies independent signed projections and returns aggregate evidence only', () => {
  const f=signed();
  assert.equal(f.run().status,'AWAITING_REVIEW');
  assert.deepEqual(f.run().candidates,[]);
  f.review();
  const result=f.run();
  assert.equal(result.status,'REVIEWED');
  assert.equal(result.productionAuthorized,false);
  assert.equal(result.summary.events.after.p95ms,9000);
  assert.equal(result.candidates.length,8);
  assert.equal(result.summary.captures.after.totals.RUB.known,900000);
  for (const value of [hash(1),hash(2),hash(7),hash('TENANT'),f.policy.run,'signature','PUBLIC KEY'])
    assert.ok(!JSON.stringify(result).includes(value));
  f.packet.commercial=null;
  assert.equal(f.run().status,'BLOCKED');
  f.review();
  assert.deepEqual(f.run().candidates,['READ','SUPPORT','LUNDA_READ']);
  blocked(f.run(),'PADLHUB_SALE','blocks/MISSING_SOURCE');
});

test('CL-09 refuses swapped signatures, cross-station runs, suppressed effects and forged completion', () => {
  for (const mutate of [
    f=>{f.packet.before.signature=f.packet.after.signature;},
    f=>{f.policy.keys.before=f.policy.keys.after;},
    f=>{f.packet.before.payload+=' ';},
    f=>{f.policy.run=randomUUID();},
    f=>{f.policy.expires=Date.now()-1;},
    f=>{f.seal('after',f.after,{scope:{...f.policy.scope,station:'OTHER'}});},
    f=>{f.seal('after',f.after,{part:'before'});},
    f=>{f.seal('after',{...f.after,data:{...f.after.data,...f.commercial.data}});},
    f=>{f.seal('commercial',{...f.commercial,captured:Date.now()+5000});},
    f=>{f.review({shadow:{...f.evidence.shadow,vivaBookings:1}});},
    f=>{f.review({mode:'SYNTHETIC'});},
    f=>{f.review({approved:['UNKNOWN']});},
    f=>{f.review({validUntil:f.policy.expires+1});},
    f=>{f.review({checks:[{code:'READ',steps:'untrusted'}]});},
    f=>{f.after.data.clients.rows[0].revision++;f.seal('after',f.after);}
  ]) {
    const f=signed();f.review();mutate(f);
    assert.deepEqual(f.run(),{status:'BLOCKED',reason:'INVALID_PACKAGE_OR_EFFECTS',candidates:[],productionAuthorized:false});
  }
});

test('CL-09 operator CLI rejects public inputs, links and malformed data without echoing values', () => {
  const root=mkdtempSync(join(tmpdir(),'cup-pilot-'));
  try {
    const f=signed();f.review();
    const policy=join(root,'policy.json'), packet=join(root,'bundle.json'), link=join(root,'link');
    const invoke=path=>spawnSync(process.execPath,['scripts/customer-pilot.mjs',policy,path],{encoding:'utf8'});
    writeFileSync(policy,JSON.stringify(f.policy),{mode:0o600});
    writeFileSync(packet,JSON.stringify(f.packet),{mode:0o600});
    const result=invoke(packet);
    assert.equal(result.status,0);
    assert.deepEqual(JSON.parse(result.stdout),JSON.parse(JSON.stringify(f.run())));
    symlinkSync(packet,link);
    assert.equal(invoke(link).status,2);
    chmodSync(packet,0o644);assert.equal(invoke(packet).status,2);
    chmodSync(packet,0o600);writeFileSync(packet,'private-canary');
    const failure=invoke(packet);
    assert.equal(failure.status,2);
    assert.doesNotMatch(failure.stdout+failure.stderr,/private-canary/);
  } finally { rmSync(root,{recursive:true,force:true}); }
});
