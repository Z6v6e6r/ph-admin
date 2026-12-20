import test from 'node:test';
import assert from 'node:assert/strict';
import { automationLab, form, start } from '../scripts/lib/customer-automations.mjs';

const minute = 60000, day = 1440 * minute;
const attempt = i => ({ id: 'F' + i, at: start - (3 - i) * minute });
const booking = { tenant: 'DEMO', station: 'LYU', client: 'A', object: 'OP', source: 'LIVE',
  kind: 'BOOKING', at: start, revision: 1, state: 'TECHNICAL', attempts: [1, 2, 3].map(attempt) };
const payment = { tenant: 'DEMO', station: 'LYU', client: 'A', object: 'PAY', source: 'LIVE',
  kind: 'PAYMENT', at: start, revision: 1, state: 'NO_SERVICE' };
const expiry = { tenant: 'DEMO', station: 'LYU', client: 'A', object: 'RIGHT', source: 'LIVE',
  kind: 'EXPIRY', at: start, revision: 1, state: 'ACTIVE', expires: start + 7 * day };
const reminder = { ...form('EXPIRY'), notification: { channel: 'IN_APP', template: 'RIGHT_EXPIRY_V1' } };
function setup(r = form('BOOKING')) {
  const m = automationLab();
  m.draft('EDITOR', 'RULE', r);
  m.verify('EDITOR', 'RULE', 1);
  m.publish(r.notification ? 'DELIVERY' : 'OPERATOR', 'RULE', 1);
  return m;
}
function step(m, options) {
  const h = m.claim('W1');
  assert.ok(h);
  m.perform(h, options);
  return m.owner.inspect().jobs.find(j => j.key === h.key);
}
function readyReminder() {
  const m = setup(reminder);
  m.owner.delivery(true);
  m.owner.policy('A', { consent: true });
  m.observe(expiry);
  return m;
}

test('CL-08.1 Only structured internal forms. No code, arbitrary destinations, cycles or protected business changes', () => {
  const m = automationLab();
  for (const kind of ['BOOKING', 'PAYMENT', 'EXPIRY']) assert.equal(m.draft('EDITOR', kind, form(kind)), 1);
  for (const step of ['REFUND', 'CHARGE', 'GRANT', 'CHANGE_LOGIN', 'CHANGE_LEVEL', 'CHANGE_LIMIT', 'TRIGGER']) {
    assert.throws(() => m.draft('EDITOR', 'OTHER', { ...form('BOOKING'), steps: [step] }), /INVALID/);
  }
  for (const rule of [{ ...reminder, sql: 'arbitrary' }, { ...reminder, url: 'untrusted' },
    { ...reminder, trigger: 'GROUP' }, { ...reminder, notification: { channel: 'SMS', template: 'OTHER' } },
    { ...form('PAYMENT'), delayMinutes: 0 }]) assert.throws(() => m.draft('EDITOR', 'OTHER', rule), /INVALID/);
  assert.throws(() => m.draft('EDITOR', 'OTHER', form('PAYMENT', 'TER')), /DENIED/);
});

test('CL-08.2 Historical preview is read only, filters before counting and explains uncertainty', () => {
  const m = setup();
  const prior = m.owner.inspect();
  const history = { ...booking, source: 'HISTORY' };
  const unknown = { ...history, client: 'B', object: 'OP2', state: 'UNKNOWN' };
  const preview = m.preview('EDITOR', 'RULE', 1,
    [history, history, unknown, { ...history, station: 'TER' }, { ...history, tenant: 'OTHER' }, { ...history, client: 'C' }]);
  assert.deepEqual(preview, { eligible: 1, excluded: 1, reasons: { UNKNOWN: 1 }, forecast: { TASK: 1 },
    observed: 1, objects: 2, sample: ['A'], dailyLimit: 50 });
  assert.equal(m.observe(history), 'IGNORED');
  assert.equal(m.observe({ ...booking, source: 'AUTOMATION' }), 'IGNORED');
  assert.throws(() => m.observe({ ...booking, tenant: 'OTHER' }), /DENIED/);
  assert.throws(() => m.observe({ ...booking, phone: 'synthetic' }), /INVALID/);
  assert.deepEqual(m.owner.inspect(), prior);
});

test('CL-08.3 Version lifecycle, stale publish, traced rollback, copy and archive', () => {
  const m = automationLab();
  const r = form('BOOKING');
  assert.throws(() => m.draft('OPERATOR', 'RULE', r), /DENIED/);
  m.draft('EDITOR', 'RULE', r);
  assert.throws(() => m.publish('EDITOR', 'RULE', 1), /DENIED/);
  assert.throws(() => m.publish('OPERATOR', 'RULE', 1), /NOT_CHECKED/);
  m.verify('EDITOR', 'RULE', 1);
  m.draft('EDITOR', 'RULE', { ...r, minimum: 4 }, 1);
  assert.throws(() => m.publish('OPERATOR', 'RULE', 1), /STALE_VERSION/);
  m.verify('EDITOR', 'RULE', 2);
  m.publish('OPERATOR', 'RULE', 2);
  assert.equal(m.clone('EDITOR', 'RULE', 1, 'RULE', 2), 3);
  assert.deepEqual(m.owner.inspect().journal.at(-1).parent, { from: 'RULE', version: 1 });
  assert.equal(m.clone('EDITOR', 'RULE', 1, 'COPY'), 1);
  m.verify('EDITOR', 'RULE', 3);
  m.publish('OPERATOR', 'RULE', 3);
  m.observe(booking);
  m.control('OPERATOR', 'RULE', 'ARCHIVED');
  assert.equal(m.owner.inspect().jobs[0].reason, 'ARCHIVED');
  assert.throws(() => m.control('OPERATOR', 'RULE', 'ACTIVE'), /INVALID/);
  assert.throws(() => m.draft('EDITOR', 'RULE', r, 3), /STALE_VERSION/);
});

test('T09 Three distinct attempts, two workers, duplicate event, crash after task, success closes exactly one', () => {
  const m = setup();
  for (let revision = 1; revision <= 3; revision++) {
    const event = { ...booking, revision, attempts: booking.attempts.slice(0, revision) };
    assert.equal(m.observe(event), 'OBSERVED');
    assert.equal(m.observe(event), 'DUPLICATE');
    if (revision < 3) assert.equal(m.claim('W1'), undefined);
  }
  const h = m.claim('W1');
  assert.equal(m.claim('W2'), undefined);
  m.perform(h, { outcome: 'CRASH' });
  assert.equal(m.owner.inspect().jobs[0].state, 'RUNNING');
  m.owner.recover();
  assert.throws(() => m.perform(h), /CLAIM_LOST/);
  assert.equal(m.owner.inspect().jobs[0].reason, 'RECEIPT_FOUND');
  assert.equal(m.owner.inspect().effects[0].state, 'OPEN');
  m.observe({ ...booking, revision: 4 });
  assert.equal(m.claim('W2'), undefined);
  m.observe({ ...booking, revision: 5, state: 'BOOKED' });
  assert.equal(step(m).reason, 'BOOKED');
  const tasks = m.owner.inspect().effects.filter(e => e.step === 'TASK');
  assert.equal(tasks.length, 1);
  assert.deepEqual([tasks[0].state, tasks[0].incident, tasks[0].reason], ['CLOSED', 'OP', 'BOOKED']);
  assert.equal(m.observe(booking), 'STALE');
  assert.throws(() => m.observe({ ...booking, revision: 6 }), /FINAL/);
});

test('CL-08.4 Same attempt twice, separate objects or 15 minutes plus 1 ms do not meet the threshold', () => {
  const m = setup();
  m.observe({ ...booking, attempts: [attempt(1), attempt(2), attempt(2)] });
  m.observe({ ...booking, object: 'SECOND', attempts: [{ ...attempt(1), at: start - 15 * minute - 1 }, attempt(2), attempt(3)] });
  assert.equal(m.claim('W1'), undefined);
  assert.throws(() => m.observe(booking), /CONFLICT/);
  assert.throws(() => m.observe({ ...booking, client: 'B', revision: 2 }), /CLIENT_CONFLICT/);
  m.observe({ ...booking, revision: 2, attempts: [{ ...attempt(1), at: start - 15 * minute }, attempt(2), attempt(3)] });
  assert.equal(step(m).state, 'DONE');
});

test('CL-08.4 Paid without service requires a new status read after five minutes. One urgent task, then refund', () => {
  const m = setup(form('PAYMENT'));
  m.observe(payment);
  m.owner.advance(5 * minute - 1);
  assert.equal(m.claim('W1'), undefined);
  m.owner.advance(1);
  const check = m.claim('W1');
  assert.equal(m.claim('W2'), undefined);
  m.perform(check, { lookup: 'NO_SERVICE' });
  assert.equal(step(m).step, 'URGENT_TASK');
  assert.equal(m.observe(payment), 'DUPLICATE');
  assert.equal(m.owner.inspect().effects[1].priority, 'URGENT');
  m.observe({ ...payment, state: 'REFUNDED', revision: 2 });
  step(m);
  assert.equal(m.owner.inspect().effects[1].reason, 'REFUNDED');
  assert.equal(m.owner.inspect().effects[1].state, 'CLOSED');
});

test('CL-08.4 Fulfilment, insufficient evidence or a changed status suppresses escalation', () => {
  for (const lookup of ['FULFILLED', 'REFUNDED', 'UNKNOWN']) {
    const m = setup(form('PAYMENT'));
    m.observe(payment);
    m.owner.advance(5 * minute);
    assert.equal(step(m, { lookup }).state, 'SKIPPED');
    assert.equal(m.claim('W1'), undefined);
    assert.equal(m.owner.inspect().effects.length, 0);
  }
  const m = setup(form('PAYMENT'));
  m.observe(payment);
  m.owner.advance(5 * minute);
  step(m, { lookup: 'NO_SERVICE' });
  m.observe({ ...payment, state: 'FULFILLED', revision: 2 });
  step(m);
  assert.equal(m.owner.inspect().effects.some(e => e.step === 'URGENT_TASK'), false);
});

test('CL-08.4 Date trigger, Moscow midnight, quiet hours, group membership and renewal', () => {
  const m = setup(reminder);
  m.owner.delivery(true);
  m.owner.policy('A', { consent: true });
  m.observe({ ...expiry, expires: start + 8 * day });
  assert.equal(m.claim('W1'), undefined);
  m.owner.advance(13 * 60 * minute);
  assert.equal(step(m).step, 'GROUP');
  assert.equal(step(m).reason, 'QUIET_HOURS');
  m.owner.advance(9 * 60 * minute);
  assert.equal(step(m).state, 'DONE');
  m.observe({ ...expiry, expires: start + 8 * day, state: 'RENEWED', revision: 2 });
  step(m);
  const [group, notification] = m.owner.inspect().effects;
  assert.equal(group.state, 'REMOVED');
  assert.equal(notification.state, 'SIMULATED');
});

test('CL-08.4 Pauses before and after claim, global stop and current permissions', () => {
  const m = setup();
  m.observe(booking);
  const h = m.claim('W1');
  m.control('OPERATOR', 'RULE', 'PAUSED');
  m.perform(h);
  assert.equal(m.claim('W2'), undefined);
  m.owner.stop('OPERATOR', true);
  m.control('OPERATOR', 'RULE', 'ACTIVE');
  assert.equal(m.claim('W2'), undefined);
  m.owner.stop('OPERATOR', false);
  m.owner.policy('A', { fresh: false });
  assert.equal(step(m).reason, 'UNKNOWN');
  assert.equal(m.owner.inspect().effects.length, 0);
  const other = setup();
  other.observe(booking);
  other.owner.revoke('OPERATOR');
  assert.equal(step(other).reason, 'DENIED');
});

test('CL-08.4 Retry only before effect, bounded attempts, stale receipts and no repeat after publication', () => {
  const m = setup();
  m.observe(booking);
  const lost = m.claim('W1');
  m.owner.recover();
  assert.throws(() => m.perform(lost), /CLAIM_LOST/);
  const pending = step(m, { outcome: 'TRANSIENT' });
  assert.equal(pending.state, 'RETRY');
  assert.equal(m.claim('W1'), undefined);
  m.owner.advance(2 * minute);
  step(m);
  m.clone('EDITOR', 'RULE', 1, 'RULE', 1);
  m.verify('EDITOR', 'RULE', 2);
  m.publish('OPERATOR', 'RULE', 2);
  m.observe({ ...booking, revision: 2, at: start + 2 * minute });
  assert.equal(m.claim('W2'), undefined);
  assert.equal(m.owner.inspect().effects.length, 1);
});

test('CL-08.4 Per-rule cap and equivalent copied actions', () => {
  const m = setup({ ...form('BOOKING'), dailyLimit: 1 });
  m.clone('EDITOR', 'RULE', 1, 'COPY');
  m.verify('EDITOR', 'COPY', 1);
  m.publish('OPERATOR', 'COPY', 1);
  m.observe(booking);
  assert.equal(step(m).state, 'DONE');
  assert.equal(step(m).reason, 'ALREADY_APPLIED');
  m.observe({ ...booking, object: 'OTHER' });
  assert.equal(step(m).reason, 'DAILY_LIMIT');
});

test('CL-08.5 Separate channel grant, delivery off by default and no guest consent', () => {
  const m = automationLab();
  m.draft('EDITOR', 'RULE', reminder);
  m.verify('EDITOR', 'RULE', 1);
  assert.throws(() => m.publish('OPERATOR', 'RULE', 1), /DENIED/);
  m.publish('DELIVERY', 'RULE', 1);
  m.observe(expiry);
  step(m);
  assert.equal(step(m).reason, 'DELIVERY_OFF');
  const guest = readyReminder();
  guest.owner.policy('A', { guest: true });
  assert.equal(step(guest).reason, 'GUEST');
  assert.equal(guest.owner.inspect().effects.length, 0);
});

test('CL-08.5 Revocation during delay is terminal, even if permission is later restored', () => {
  const m = setup({ ...reminder, delayMinutes: 1440 });
  m.owner.delivery(true);
  m.owner.policy('A', { consent: true });
  m.observe(expiry);
  assert.equal(m.claim('W1'), undefined);
  m.owner.policy('A', { consent: false });
  m.owner.policy('A', { consent: true });
  m.owner.advance(day);
  assert.equal(step(m).step, 'GROUP');
  assert.equal(m.claim('W1'), undefined);
  assert.equal(m.owner.inspect().jobs[1].reason, 'NO_CONSENT');
  assert.equal(m.owner.inspect().effects.length, 1);
});

test('CL-08.5 Unknown delivery requires reconciliation. No blind resend, including another right in 24 h', () => {
  const m = readyReminder();
  step(m);
  const j = step(m, { outcome: 'UNKNOWN' });
  assert.equal(j.state, 'REVIEW');
  m.owner.recover();
  assert.equal(m.claim('W2'), undefined);
  m.owner.reconcile(j.key, 'FOUND');
  assert.throws(() => m.owner.reconcile(j.key, 'FOUND'), /INVALID/);
  m.observe({ ...expiry, object: 'RIGHT2' });
  step(m);
  assert.equal(step(m).reason, 'FREQUENCY');
  const sends = m.owner.inspect().effects.filter(e => e.step === 'NOTIFY');
  assert.equal(sends.length, 1);
  assert.equal(sends[0].state, 'SIMULATED');
});

test('CL-08.5 Stop before a notification receipt, reconcile safely and never resend this step', () => {
  const m = readyReminder();
  step(m);
  const handle = m.claim('W1');
  m.owner.recover();
  assert.throws(() => m.perform(handle), /CLAIM_LOST/);
  assert.equal(m.owner.inspect().jobs[1].reason, 'NO_RECEIPT');
  m.observe({ ...expiry, object: 'RIGHT2' });
  step(m);
  assert.equal(step(m).reason, 'UNRESOLVED_DELIVERY');
  m.owner.reconcile(handle.key, 'NOT_APPLIED');
  assert.equal(m.claim('W2'), undefined);
  assert.equal(m.owner.inspect().effects.some(e => e.step === 'NOTIFY'), false);
});

test('CL-08.4 Superseded, paused and expired plans cannot execute. Renewal cancels pending reminder', () => {
  const m = setup();
  m.observe(booking);
  m.clone('EDITOR', 'RULE', 1, 'RULE', 1);
  m.verify('EDITOR', 'RULE', 2);
  m.publish('OPERATOR', 'RULE', 2);
  assert.equal(step(m).reason, 'SUPERSEDED');
  const inactive = setup({ ...form('BOOKING'), until: start + 1 });
  inactive.observe(booking);
  inactive.owner.advance(minute);
  assert.equal(step(inactive).reason, 'OUT_OF_TERM');
  const r = readyReminder();
  step(r);
  r.control('OPERATOR', 'RULE', 'PAUSED');
  r.observe({ ...expiry, revision: 2, state: 'RENEWED' });
  assert.equal(r.claim('W1'), undefined);
  r.control('DELIVERY', 'RULE', 'ACTIVE');
  assert.equal(step(r).step, 'RESOLVE');
  const s = r.owner.inspect();
  assert.equal(s.effects[0].state, 'REMOVED');
  assert.equal(s.effects.some(e => e.step === 'NOTIFY'), false);
});
