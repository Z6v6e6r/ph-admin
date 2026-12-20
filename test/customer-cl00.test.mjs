// Acceptance vectors only. No application, provider, credentials or runtime configuration.
import test from 'node:test';
import { isDeepStrictEqual } from 'node:util';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const data = JSON.parse(readFileSync(new URL('./fixtures/customer-cl00.json', import.meta.url), 'utf8'));
const { scope, clients, lunda, deliveryOrder, moneyMinor, right, history, expected } = data;

test('one network identity per player, neither the contact nor the station identifies a person', () => {
  assert.equal(new Set(clients.map(c => c.contact)).size, 1);
  assert.equal(new Set(clients.map(c => c.id)).size, 2);
  assert.equal(clients.flatMap(c => c.stations).length, 3);
  assert.deepEqual(clients.filter(c => c.stations.includes('Terehovo')).map(c => c.id), ['player-a']);
});

// Simplified oracle for full booking snapshots within one club. No transaction IDs inferred.
function reconcile(snapshots) {
  const latest = new Map();
  for (const row of snapshots) {
    assert.ok(row.uid && Number.isFinite(Date.parse(row.updatedAt)));
    assert.equal(typeof row.placeholder, 'boolean');
    const old = latest.get(row.uid);
    if (old && Date.parse(row.updatedAt) === Date.parse(old.updatedAt)) {
      assert.deepEqual(row, old, 'ambiguous revision requires reconciliation');
    }
    if (!old || Date.parse(row.updatedAt) > Date.parse(old.updatedAt)) latest.set(row.uid, row);
  }
  return latest;
}

// The fixture represents one locally recorded block in one account. Unverified
// occupancy is never an instruction to cancel someone else's booking.
function ownActiveBlock(row) {
  return row.uid === expected.activeBlocks[0] && row.externalId === expected.ownExternalId
    && row.placeholder === true && row.status === 'NOT_PAID' && !row.cancellation
    && row.customer === null && row.forSplitGame === false && row.payedSum === 0
    && isDeepStrictEqual(row.payments, []) && isDeepStrictEqual(row.slots, expected.ownSlots);
}

test('replay, move, delayed old version, unknown amount and technical block', () => {
  const latest = reconcile(deliveryOrder.map(index => lunda[index]));
  assert.deepEqual(latest, reconcile(lunda));
  const rows = [...latest.values()];
  assert.equal(latest.get('ext-1').slots[0].begin, expected.latestStart);
  const external = rows.filter(row => !row.placeholder);
  const keys = external.map(row => [scope.tenant, scope.club, row.uid, 'customer'].join('/'));
  assert.deepEqual(keys.sort(), expected.guestKeys);
  assert.deepEqual(rows.filter(ownActiveBlock).map(r => r.uid), expected.activeBlocks);
  const known = external.filter(row => row.currency === scope.currency && Number.isFinite(row.payedSum));
  assert.equal(external.length - known.length, expected.externalUnknown);
  assert.equal(known.reduce((sum, row) => sum + row.payedSum, 0), expected.externalPaidRub);
});

test('a placeholder alone cannot prove ownership, absence of payment or current occupancy', () => {
  const block = lunda.find(row => row.placeholder);
  for (const patch of [
    { externalId: 'foreign' }, { uid: 'foreign' }, { customer: { name: 'Guest B' } },
    { payments: [{ amount: 1 }] }, { payedSum: 1 }, { payments: undefined },
    { forSplitGame: true }, { slots: [] }, { status: 'CANCELLED' }
  ]) assert.equal(ownActiveBlock({ ...block, ...patch }), false);
  const cancelled = { ...block, updatedAt: '2026-12-20T08:30:00Z', status: 'CANCELLED' };
  const latest = reconcile([block, cancelled, block]);
  assert.equal(ownActiveBlock(latest.get(block.uid)), false);
});

test('same revision with divergent contents cannot silently win', () => {
  assert.throws(() => reconcile([lunda[1], { ...lunda[1], payedSum: 0 }]), /ambiguous revision/);
});

function net(entries) {
  const seen = new Map();
  for (const row of entries) {
    assert.equal(row.seller, 'PadlHub');
    assert.ok(Number.isSafeInteger(row.amount) && row.amount > 0);
    assert.ok(['PAYMENT', 'REFUND'].includes(row.kind));
    if (seen.has(row.id)) assert.deepEqual(seen.get(row.id), row, 'conflicting payment');
    seen.set(row.id, row);
  }
  let sum = 0;
  const refunded = new Map();
  for (const row of seen.values()) {
    if (row.kind === 'PAYMENT') {
      sum += row.amount;
      continue;
    }
    const original = seen.get(row.payment);
    assert.ok(original?.kind === 'PAYMENT' && original.order === row.order, 'unmatched refund');
    const total = (refunded.get(row.payment) ?? 0) + row.amount;
    assert.ok(total <= original.amount, 'refund exceeds payment');
    refunded.set(row.payment, total);
    sum -= row.amount;
  }
  return sum;
}

test('settled money is counted once per seller, late and excessive refunds are distinguished', () => {
  assert.equal(net([...moneyMinor, ...moneyMinor].reverse()), expected.padlhubNetMinor);
  assert.throws(() => net([{ ...moneyMinor[0], seller: 'Lunda' }]), /PadlHub/);
  assert.throws(() => net([...moneyMinor, { ...moneyMinor[0], amount: 1 }]), /conflicting payment/);
  assert.throws(() => net([moneyMinor[2]]), /unmatched refund/);
  assert.throws(() => net([...moneyMinor, { ...moneyMinor[2], id: 'r2', amount: 800000 }]), /refund exceeds/);
});

test('two attempts, one historical quote, then cancellation and new capacity', () => {
  const reserved = new Set();
  const quotes = new Map();
  const attempts = new Set();
  for (const event of history) {
    if (event.kind === 'RESERVE') reserved.add(event.booking);
    else if (event.kind === 'RELEASE') assert.ok(reserved.delete(event.booking));
    else {
      assert.equal(event.kind, 'QUOTE');
      assert.ok(!attempts.has(event.request));
      attempts.add(event.request);
      if (!quotes.has(event.operation)) {
        quotes.set(event.operation, {
          operation: event.operation, policy: right.policy, bookings: [...reserved],
          free: right.capacity - right.spent - reserved.size,
          reason: reserved.size >= right.maxActive ? 'ACTIVE_SERVICES_LIMIT_REACHED' : 'ELIGIBLE',
          attempts: 0
        });
      }
      quotes.get(event.operation).attempts++;
    }
  }
  assert.deepEqual([...quotes.values()], expected.decisions);
});

// Check candidate evidence, not the concurrent behaviour of either external service.
function validateTrace(trace) {
  const spends = new Set();
  for (const step of trace) {
    if (step.station === scope.station && step.system === 'Viva') {
      assert.ok(['AUTH', 'RIGHT_READ', 'TECHNICAL_BLOCK'].includes(step.action), 'forbidden Viva operation');
      if (step.action === 'TECHNICAL_BLOCK') {
        assert.deepEqual(Object.keys(step).sort(), ['action', 'block', 'station', 'system']);
        assert.equal(step.block, 'cup-occ-1');
      }
    }
    if (step.action === 'SPENT_LAST_VISIT') {
      assert.ok(!spends.has(step.right), 'double spend');
      spends.add(step.right);
    }
  }
  assert.equal(spends.size, 1, 'no successful claim');
}

test('Lyubertsy forbids Viva classes and bookings even when the last visit is contested', () => {
  const local = { station: scope.station, system: 'Viva' };
  const winner = { station: scope.station, system: 'CUP', action: 'SPENT_LAST_VISIT', right: 'R-1' };
  const other = { ...winner, station: 'Terehovo', system: 'Viva' };
  const block = { ...local, action: 'TECHNICAL_BLOCK', block: 'cup-occ-1' };
  for (const success of [winner, other]) validateTrace([{ ...local, action: 'RIGHT_READ' }, block, success]);
  assert.throws(() => validateTrace([winner, other]), /double spend/);
  assert.throws(() => validateTrace([block]), /no successful claim/);
  for (const action of ['CREATE_BOOKING', 'CREATE_EXERCISE']) {
    assert.throws(() => validateTrace([winner, { ...local, action }]), /forbidden Viva/);
  }
  assert.throws(() => validateTrace([winner, { ...block, customer: 'player-a' }]), assert.AssertionError);
});
