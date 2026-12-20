import test from 'node:test';
import assert from 'node:assert/strict';
import { createAnalytics, metricCatalog } from '../scripts/lib/customer-analytics.mjs';

const stations = ['LYU', 'TER'];
const scope = { tenant: 'FIXTURE', stations, clients: [
  { id: 'A', stations }, { id: 'B', stations }, { id: 'G', guest: true, stations: ['LYU'] },
  { id: 'HIDDEN', stations: ['OUTSIDE'] }
] };
const fact = (type, id, day, extra = {}) => ({ tenant: 'FIXTURE', station: 'LYU', client: 'A',
  revision: 1, type, id, day, ...extra });
const visit = (id, day, extra) => fact('VISIT', id, day, { lesson: id, ...extra });
const tx = (type, id, minor, extra) => fact(type, id, '2027-01-21',
  { seller: 'PADLHUB', account: 'AC1', currency: 'RUB', minor, ...extra });
const snapshot = (facts, extra) => ({ facts, from: '2026-01-01', until: '2027-02-01', fullHistory: true, ...extra });
const gap = type => ({ station: 'LYU', type, from: '2027-01-10', until: '2027-01-11' });
const active = { type: 'VISIT', min: 1, days: 30 };

test('CL-07.1 Every published metric has a complete definition and version', () => {
  for (const definition of Object.values(metricCatalog)) {
    for (const key of ['formula', 'unit', 'events', 'key', 'window', 'date', 'sources', 'missing', 'owner', 'version']) {
      assert.ok(definition[key]);
    }
    assert.ok(Object.isFrozen(definition));
  }
  assert.ok(metricCatalog.visits && metricCatalog.net && metricCatalog.returnRate);
});

test('CL-07.1 Same player, filters, snapshot and access produce the same panel and card. Dimensions intersect', () => {
  const m = createAnalytics(scope);
  const tags = { channel: 'IOS', station: 'LYU', seller: 'PADLHUB', product: 'RA', platform: 'IOS', appVersion: '2.1.0' };
  const rows = [visit('GOOD', '2027-01-26', tags), tx('PAYMENT', 'P', 9300, tags)];
  for (const key of Object.keys(tags)) {
    rows.push(visit('OTHER-' + key.toUpperCase(), '2027-01-26', { ...tags, [key]: key === 'station' ? 'TER' : 'OTHER' }));
  }
  const v = m.publish(snapshot(rows));
  const card = m.card(v, 'A', tags);
  assert.deepEqual(card, m.panel(v, { ...tags, client: 'A' }));
  assert.equal(card.current.visits, 1);
  assert.equal(card.current.money[0].net, 9300);
  assert.throws(() => m.panel(v, { typo: 'LYU' }), /INVALID/);
});

test('CL-07.2 Network distinct, no duplicate attendance, unknown guest distinct from linked players, quality', () => {
  const m = createAnalytics(scope);
  const row = visit('X', '2027-01-21');
  m.publish(snapshot([row, row, { ...row, id: 'FEED2' }, { ...row, station: 'TER' },
    { ...row, id: 'GUEST', client: 'G' }, ...['A', 'G'].map(client =>
      fact('BOOKING', 'BOOK-' + client, row.day, { seller: 'LUNDA', service: row.day, status: 'VISITED', client }))]));
  const { current } = m.panel(1);
  assert.deepEqual([current.visits, current.players, current.frequency, current.guestVisits], [3, 1, 2, 1]);
  assert.equal(m.panel(1, { station: 'TER' }).current.players, 1);
  assert.equal(m.panel(1, { station: 'LYU' }).current.players, 1);
  assert.deepEqual(m.quality(1), { duplicates: 2, corrections: 0, unlinked: 1, gaps: [], matchedExternal: 0.5 });
  assert.equal(m.cohorts(1, { by: 'VISIT' })[0].size, 1);
  assert.deepEqual(m.preview(active).sample, ['A']);
});

test('CL-07.2 7, 30, 90, calendar year, all, custom, comparison and incomplete windows', () => {
  const m = createAnalytics(scope);
  m.publish(snapshot(['2026-01-31', '2026-02-01', '2026-11-03', '2027-01-01', '2027-01-02', '2027-01-25']
    .map((day, i) => visit('V' + i, day))));
  assert.deepEqual([7, 30, 90, 'YEAR', 'ALL'].map(period => m.panel(1, { period }).current.visits), [1, 2, 4, 5, 6]);
  assert.equal(m.panel(1).previous.visits, 1);
  assert.equal(m.panel(1, { period: 'ALL' }).previous, null);
  const period = { from: '2027-01-01', until: '2027-01-02' };
  assert.equal(m.panel(1, { period }).current.visits, 1);
  assert.ok(m.panel(1, { period: 'YEAR' }).previous.incomplete.includes('VISIT'));
  assert.throws(() => m.panel(1, { period: { ...period, until: '2028-01-01' } }), /INVALID_RANGE/);
  m.publish(snapshot([], { from: '2027-01-15' }));
  assert.ok(m.panel(2).current.incomplete.includes('VISIT'));
  assert.equal(m.panel(2).current.frequency, null);
  assert.equal(m.quality(2).matchedExternal, null);
});

test('CL-07.2 Movements drill down to unique operations. Orders, sellers, currencies and missing amounts stay separate', () => {
  const m = createAnalytics(scope);
  const p = tx('PAYMENT', 'P', 900000), r = tx('REFUND', 'R', 200000);
  const facts = [p, r, p, r, tx('PURCHASE', 'P', 900000), tx('PURCHASE', 'O2', 700000),
    tx('PAYMENT', 'P', 1000, { seller: 'LUNDA' }), tx('PAYMENT', 'Q', null, { seller: 'LUNDA' }),
    tx('PAYMENT', 'FX', 100, { currency: 'EUR' })];
  m.publish(snapshot(facts));
  const [ours, external, euro] = m.panel(1).current.money;
  assert.equal(ours.net, 700000);
  assert.equal(ours.averageOrder, 800000);
  assert.deepEqual(ours.operations.map(o => o.id), ['P', 'R']);
  assert.deepEqual([external.net, external.knownNet, external.missingRate], [null, 1000, 0.5]);
  assert.deepEqual([euro.currency, euro.net], ['EUR', 100]);
  ours.operations[0].minor = 1;
  assert.equal(m.panel(1).current.money[0].operations[0].minor, 900000);
  m.publish(snapshot(facts, { gaps: [gap('REFUND')] }));
  assert.equal(m.panel(2).current.money[0].net, null);
  assert.throws(() => m.publish(snapshot([p, { ...p, minor: 5 }])), /CONFLICT/);
  assert.throws(() => m.publish(snapshot([tx('PAYMENT', 'P', -5)])), /INVALID/);
});

test('CL-07.2 Different dates for cancellation and no-show. Operation retries and human reply', () => {
  const m = createAnalytics(scope);
  const op = fact('OPERATION', 'X', '2027-01-10', { technical: true });
  m.publish(snapshot([op, op, { ...op, id: 'Y', technical: false },
    fact('BOOKING', 'B1', '2026-12-10', { service: op.day, status: 'ABSENT' }),
    fact('BOOKING', 'B2', op.day, { service: '2027-02-05', status: 'CANCELLED' }),
    fact('TICKET', 'T', op.day, { answered: false })]));
  const c = m.panel(1).current;
  assert.deepEqual([c.bookings, c.cancelled, c.noShow, c.visits, c.technicalRate, c.unanswered], [1, 1, 1, 0, 0.5, 1]);
});

test('CL-07.3 First visit per station and network. Late fact creates a new cohort, old version is reproducible', () => {
  const m = createAnalytics(scope);
  const rows = [visit('A1', '2027-01-01'), visit('A2', '2027-01-31'), visit('B1', '2027-01-02', { client: 'B' })];
  const v = m.publish(snapshot(rows));
  const before = m.cohorts(v, { by: 'VISIT' });
  assert.deepEqual(before.map(r => [r.month, r.size, r.immature, r.returnBase, r.returnRate]), [['2027-01', 2, 1, 1, 1]]);
  rows.push(visit('EARLY', '2026-12-01', { station: 'TER' }));
  m.publish(snapshot(rows), 'CORRECTION');
  const after = m.cohorts(2, { by: 'VISIT' });
  assert.deepEqual(after.map(r => [r.month, r.size, r.returnRate]), [['2026-12', 1, 0], ['2027-01', 1, null]]);
  assert.deepEqual(m.cohorts(2, { by: 'VISIT', station: 'LYU' }), before);
  assert.deepEqual(m.cohorts(v, { by: 'VISIT' }), before);
  assert.equal(m.panel(2, { group: { by: 'VISIT', month: '2026-12' } }).current.visits, 1);
});

test('CL-07.3 Registration, full payment, repeat days 1..30, no zero denominator or invented first date', () => {
  const m = createAnalytics(scope);
  const rows = [fact('REGISTER', 'R', '2026-12-30'), tx('PURCHASE', 'A', 5000, { day: '2027-01-01' }),
    tx('PURCHASE', 'B', 2000, { day: '2027-01-31' }), visit('V1', '2027-01-01'), visit('V2', '2027-01-01')];
  m.publish(snapshot(rows));
  assert.equal(m.cohorts(1, { by: 'REGISTER' })[0].repeatRate, 0);
  assert.equal(m.cohorts(1, { by: 'PURCHASE' })[0].repeatRate, 1);
  assert.equal(m.cohorts(1, { by: 'PURCHASE', days: 7 })[0].repeatRate, 0);
  assert.equal(m.cohorts(1, { by: 'VISIT' })[0].returnRate, 0);
  m.publish(snapshot(rows, { fullHistory: false }));
  const partial = m.cohorts(2, { by: 'VISIT' })[0];
  assert.deepEqual([partial.observedOnly, partial.returnRate], [1, null]);
  m.publish(snapshot(rows, { gaps: [gap('PURCHASE')] }));
  assert.equal(m.cohorts(3, { by: 'VISIT' })[0].repeatRate, null);
});

test('CL-07.4 Nested all/any and exclusions. Gaps remain unknown even under NOT', () => {
  const m = createAnalytics(scope);
  const rule = { all: [{ any: [{ ...active, station: 'TER' }, { ...active, min: 4 }] }, { not: { ...active, type: 'PURCHASE' } }] };
  const rows = [visit('X', '2027-01-10', { station: 'TER' })];
  m.publish(snapshot(rows, { gaps: [gap('PURCHASE')] }));
  assert.deepEqual([m.preview(rule).size, m.preview(rule).unknown], [0, 1]);
  m.publish(snapshot(rows));
  assert.deepEqual(m.preview(rule).sample, ['A']);
  m.publish(snapshot([...rows, tx('PURCHASE', 'P', 500)]));
  assert.equal(m.preview(rule).size, 0);
  assert.throws(() => m.preview({ any: [] }), /INVALID_RULE/);
  assert.throws(() => m.preview({ ...active, send: true }), /INVALID_RULE/);
  assert.throws(() => m.preview({ ...active, station: 'OUTSIDE' }), /DENIED/);
});

test('CL-07.4 Save, optimistic version, copy, archive, group filter and prior definition', () => {
  const m = createAnalytics(scope);
  m.publish(snapshot([visit('X', '2027-01-15')]));
  assert.equal(m.save('REGULAR', active), 1);
  assert.equal(m.save('REGULAR', { ...active, min: 4 }, 1), 2);
  assert.throws(() => m.save('REGULAR', active, 1), /CONFLICT/);
  assert.deepEqual(m.rule('REGULAR', 1), active);
  const group = version => ({ group: { name: 'REGULAR', version } });
  assert.deepEqual([1, 2].map(v => m.panel(1, group(v)).current.visits), [1, 0]);
  assert.equal(m.copy('REGULAR', 1, 'COPY'), 1);
  m.archive('COPY', 1);
  const history = m.history('COPY');
  assert.equal(history.at(-1).trigger, 'ARCHIVE');
  assert.throws(() => m.save('COPY', active, 1), /CONFLICT/);
  m.publish(snapshot([]));
  assert.deepEqual(m.history('COPY'), history);
  assert.equal(m.preview(m.rule('COPY', 1), 1).size, 1);
});

test('CL-07.5 Fact, clock at day 30 and correction change membership. Replay without actions', () => {
  const m = createAnalytics(scope);
  const row = visit('V', '2027-01-02');
  m.publish(snapshot([]));
  m.save('ACTIVE', active);
  m.publish(snapshot([row]));
  m.publish(snapshot([row]));
  m.publish(snapshot([row], { until: '2027-02-02' }), 'TIME');
  const changed = { ...row, revision: 2, day: '2027-01-03' };
  m.publish(snapshot([changed, row], { until: '2027-02-02' }), 'CORRECTION');
  const history = m.history('ACTIVE').filter(h => h.client === 'A' && h.transition !== 'CHECK');
  assert.deepEqual(history.map(h => [h.transition, h.trigger, h.snapshot, h.version, h.why.count]), [
    ['ENTER', 'FACT', 2, 1, 1], ['EXIT', 'TIME', 4, 1, 0], ['ENTER', 'CORRECTION', 5, 1, 1]
  ]);
  assert.equal(m.quality(5).corrections, 1);
  assert.equal(m.panel(4).current.visits, 0);
  assert.equal(m.panel(5).current.visits, 1);
  assert.deepEqual(Object.keys(m).sort(), ['archive', 'card', 'cohorts', 'copy', 'history', 'panel', 'preview', 'publish', 'quality', 'rule', 'save']);
});

test('CL-07 Tenant, station, client boundary before aggregation or sample. No personal text', () => {
  const m = createAnalytics({ ...scope, stations: ['LYU'] });
  const row = visit('X', '2027-01-03');
  m.publish(snapshot([row, { ...row, tenant: 'OTHER' }, { ...row, station: 'TER' }, { ...row, client: 'HIDDEN' }]));
  assert.equal(m.panel(1).current.visits, 1);
  assert.equal(m.quality(1).duplicates, 0);
  assert.equal(m.preview(active).decisions.length, 2);
  assert.throws(() => m.card(1, 'HIDDEN'), /DENIED/);
  assert.throws(() => m.panel(1, { station: 'TER' }), /DENIED/);
  assert.throws(() => m.publish(snapshot([{ ...row, text: 'not-an-analytics-field' }])), /INVALID/);
  assert.throws(() => m.panel(2), /UNKNOWN_VERSION/);
});

test('CL-07 Partial history does not verify lifetime totals. Conflicting currency cannot replace an operation', () => {
  const m = createAnalytics(scope);
  const payment = tx('PAYMENT', 'P', 5400);
  m.publish(snapshot([payment], { fullHistory: false }));
  assert.equal(m.panel(1, { period: 'ALL' }).current.money[0].net, null);
  assert.equal(m.panel(1).current.money[0].net, 5400);
  assert.throws(() => m.publish(snapshot([payment, { ...payment, revision: 2, currency: 'EUR' }])), /CONFLICT/);
  assert.throws(() => m.card(1), /DENIED/);
  assert.throws(() => m.publish(snapshot([{ ...payment, void: 'no' }])), /INVALID/);
  m.publish(snapshot([payment, { ...payment, revision: 2, void: true }]));
  assert.deepEqual(m.panel(2).current.money, []);
  assert.equal(m.panel(1).current.money[0].net, 5400);
});
