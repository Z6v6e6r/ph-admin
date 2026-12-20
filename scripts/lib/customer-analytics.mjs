// CL-07. In-memory acceptance model for synthetic, already attributed facts.
// No production data access, scheduling, SDK, delivery or automation.
import { isDeepStrictEqual } from 'node:util';

const sources = {
  VISIT: 'CL04.attendance', BOOKING: 'CL04.booking', REGISTER: 'CL01.registration',
  PURCHASE: 'CL04.fullyPaidOrder', PAYMENT: 'CL04.receipt', REFUND: 'CL04.refund',
  OPERATION: 'CL03.operation', TICKET: 'CL05.ticket'
};
const anchors = ['VISIT', 'PURCHASE', 'REGISTER'];
const moneyTypes = ['PAYMENT', 'REFUND', 'PURCHASE'];
const dimensions = ['station', 'seller', 'channel', 'product', 'platform', 'appVersion'];
const dictionary = [
  ['visits', 'count distinct', 'явка', 'VISIT', 'station+client+lesson', 'услуга', 'Расписание'],
  ['players', 'count distinct linked', 'игрок', 'VISIT', 'client', 'услуга', 'Аналитика'],
  ['frequency', 'linked visits / players', 'явок на игрока', 'VISIT', 'client+station+lesson', 'услуга', 'Аналитика'],
  ['bookings', 'count distinct', 'запись', 'BOOKING', 'station+id', 'создание', 'Расписание'],
  ['cancelled', 'count cancelled as of snapshot', 'запись', 'BOOKING', 'station+id', 'создание', 'Расписание'],
  ['noShow', 'count completed and absent and not cancelled', 'запись', 'BOOKING', 'station+id', 'услуга', 'Расписание'],
  ['net', 'sum PAYMENT - sum REFUND per seller and currency', 'минимальная единица валюты',
    'PAYMENT REFUND', 'seller+account+id', 'подтверждение движения', 'Финансы'],
  ['averageOrder', 'sum PURCHASE / count PURCHASE per seller and currency', 'минимальная единица валюты',
    'PURCHASE', 'seller+account+order', 'первая полная оплата', 'Финансы'],
  ['technicalRate', 'started with technical failure / started', 'доля', 'OPERATION', 'operationId', 'начало', 'Инженерия'],
  ['unanswered', 'count without human reply', 'обращение', 'TICKET', 'station+id', 'открытие', 'Поддержка'],
  ['cohortSize', 'count distinct linked by first event', 'игрок', 'VISIT PURCHASE REGISTER', 'client', 'месяц входа', 'Аналитика'],
  ['returnRate', 'linked with later visit / mature linked', 'доля', 'VISIT', 'client', 'месяц входа', 'Аналитика'],
  ['repeatRate', 'linked with a second purchase / mature linked', 'доля', 'PURCHASE', 'client', 'месяц входа', 'Аналитика']
];
export const metricCatalog = Object.freeze(Object.fromEntries(dictionary.map(([name, formula, unit, events, key, date, owner]) =>
  [name, Object.freeze({ formula, unit, events, key, date, owner, version: 1,
    sources: events.split(' ').map(type => sources[type]).join(', '),
    window: date === 'месяц входа' ? 'month, follow-up days 1..N' : '[from,until)',
    missing: 'mark incomplete, unknown denominator or money => null' })])));

function check(value, code = 'INVALID') {
  if (!value) throw new Error(code);
}
const id = value => typeof value === 'string' && /^[A-Z][A-Z0-9._-]{0,31}$/.test(value);
const day = value => typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value) &&
  Number.isFinite(Date.parse(value)) && new Date(value).toISOString().slice(0, 10) === value;
const shift = (date, n) => new Date(Date.parse(date) + n * 86400000).toISOString().slice(0, 10);
const ratio = (a, b) => b ? a / b : null;
const within = (value, { from, until }) => value >= from && value < until;
const unique = list => [...new Set(list)];
const allowedKeys = (obj, keys) => obj && Object.keys(obj).every(k => keys.includes(k));
const keyOf = row => moneyTypes.includes(row.type) ? ['MONEY', row.seller, row.account, row.type === 'PURCHASE' ? 'ORDER' : 'TX', row.id].join('|')
  : ['FACT', row.station, row.type, row.id].join('|');

function periodRange(snapshot, period) {
  const { until } = snapshot;
  if ([7, 30, 90].includes(period)) return { from: shift(until, -period), until };
  if (period === 'ALL') return { from: snapshot.from, until };
  if (period === 'YEAR') {
    const prior = String(Number(until.slice(0, 4)) - 1) + until.slice(4);
    return { from: day(prior) ? prior : prior.slice(0, 8) + '28', until };
  }
  check(day(period?.from) && day(period.until) && period.from < period.until && period.until <= until, 'INVALID_RANGE');
  return { from: period.from, until: period.until };
}

function prepare(input, permitted) {
  const { from, until, facts, gaps = [], fullHistory = false } = structuredClone(input);
  check(day(from) && day(until) && from < until && typeof fullHistory === 'boolean');
  const seen = new Map(), latest = new Map();
  let duplicates = 0;
  for (const row of facts) {
    if (!permitted(row)) continue;
    check(allowedKeys(row, [...dimensions, 'tenant', 'client', 'id', 'revision', 'type', 'day', 'void', 'lesson',
      'service', 'status', 'account', 'currency', 'minor', 'technical', 'answered']));
    check(Object.hasOwn(sources, row.type) && id(row.id) && day(row.day) && within(row.day, { from, until }));
    check(Number.isSafeInteger(row.revision) && row.revision >= 1);
    check(row.void === undefined || typeof row.void === 'boolean');
    check(dimensions.every(k => row[k] === undefined || id(row[k]) ||
      (k === 'appVersion' && typeof row[k] === 'string' && /^\d{1,4}(?:\.\d{1,4}){1,3}$/.test(row[k]))));
    if (row.type === 'VISIT') check(id(row.lesson));
    if (row.type === 'BOOKING') check(day(row.service) && ['ACTIVE', 'CANCELLED', 'VISITED', 'ABSENT'].includes(row.status));
    if (row.type === 'OPERATION') check(typeof row.technical === 'boolean');
    if (row.type === 'TICKET') check(typeof row.answered === 'boolean');
    if (moneyTypes.includes(row.type)) {
      check(['PADLHUB', 'LUNDA'].includes(row.seller) && id(row.account) && /^[A-Z]{3}$/.test(row.currency));
      check(row.minor === null || (Number.isSafeInteger(row.minor) && row.minor > 0));
    }
    const key = keyOf(row), version = key + '|' + row.revision;
    if (seen.has(version)) {
      check(isDeepStrictEqual(seen.get(version), row), 'CONFLICT');
      duplicates++;
      continue;
    }
    seen.set(version, row);
    const prev = latest.get(key);
    check(!prev || (prev.type === row.type && prev.currency === row.currency), 'CONFLICT');
    if (!prev || prev.revision < row.revision) latest.set(key, row);
  }
  const normalized = new Map();
  for (const row of latest.values()) {
    if (row.void) continue;
    const key = row.type === 'VISIT' ? ['LESSON', row.station, row.client, row.lesson].join('|') : keyOf(row);
    const prior = normalized.get(key);
    if (prior) {
      check(isDeepStrictEqual({ ...prior, id: row.id, revision: row.revision }, row), 'CONFLICT');
      duplicates++;
    } else normalized.set(key, row);
  }
  for (const gap of gaps) check(day(gap.from) && day(gap.until) && gap.from < gap.until && id(gap.station) && Object.hasOwn(sources, gap.type));
  return { from, until, fullHistory, gaps, rows: [...normalized.values()], duplicates, corrections: seen.size - latest.size };
}

function complete(snapshot, range, types, stations) {
  return range.from >= snapshot.from && range.until <= snapshot.until &&
    !snapshot.gaps.some(g => stations.includes(g.station) && types.includes(g.type) && g.from < range.until && g.until > range.from);
}

function totals(rows) {
  const result = new Map();
  for (const { type, id, seller, account, currency, minor, day, client } of rows) {
    if (!moneyTypes.includes(type)) continue;
    const key = seller + '/' + currency;
    if (!result.has(key)) result.set(key, { seller, currency, knownNet: 0, missing: 0, operations: [], orders: [] });
    const bucket = result.get(key);
    const operation = { type, id, seller, account, currency, minor, day, client };
    if (type === 'PURCHASE') bucket.orders.push(operation);
    else {
      bucket.operations.push(operation);
      if (minor === null) bucket.missing++;
      else bucket.knownNet += type === 'REFUND' ? -minor : minor;
      check(Number.isSafeInteger(bucket.knownNet), 'OVERFLOW');
    }
  }
  return [...result.values()].map(b => {
    const paid = b.orders.reduce((sum, o) => sum + o.minor, 0);
    check(Number.isSafeInteger(paid), 'OVERFLOW');
    return { ...b, net: b.missing ? null : b.knownNet, missingRate: ratio(b.missing, b.operations.length),
      averageOrder: b.orders.some(o => o.minor === null) ? null : ratio(paid, b.orders.length) };
  });
}

// Conditions operate on verified facts. Three-valued logic also applies under NOT.
function evaluate(rule, snapshot, person, stations, depth = 0) {
  check(rule && depth < 10, 'INVALID_RULE');
  for (const op of ['all', 'any', 'not']) {
    if (!Object.hasOwn(rule, op)) continue;
    check(allowedKeys(rule, [op]));
    const children = op === 'not' ? [rule.not] : rule[op];
    check(Array.isArray(children) && children.length > 0, 'INVALID_RULE');
    const parts = children.map(r => evaluate(r, snapshot, person, stations, depth + 1));
    const values = parts.map(p => p.result);
    const decisive = op === 'any';
    const result = op === 'not' ? values[0] === null ? null : !values[0]
      : values.includes(decisive) ? decisive : values.includes(null) ? null : !decisive;
    return { op, result, parts };
  }
  const { type, days, min, station } = rule;
  check(allowedKeys(rule, ['type', 'days', 'min', 'station']) && Object.hasOwn(sources, type) &&
    Number.isInteger(days) && days > 0 && days <= 3650 && Number.isSafeInteger(min) && min > 0, 'INVALID_RULE');
  check(station === undefined || stations.includes(station), 'DENIED');
  const range = { from: shift(snapshot.until, -days), until: snapshot.until };
  const scope = station ? [station] : stations;
  const count = snapshot.rows.filter(r => r.client === person.id && r.type === type &&
    scope.includes(r.station) && within(r.day, range)).length;
  const known = scope.every(s => person.stations.includes(s)) && complete(snapshot, range, [type], scope);
  return { type, min, station, ...range, count, result: count >= min ? true : known ? false : null };
}

export function createAnalytics(scope) {
  const { tenant, stations, clients } = structuredClone(scope);
  check(id(tenant) && stations.length && stations.every(id) && clients.every(c => id(c.id) && c.stations.every(id)));
  const visible = clients.filter(c => c.stations.some(s => stations.includes(s)));
  check(unique(visible.map(c => c.id)).length === visible.length && visible.some(c => !c.guest), 'DENIED');
  const person = key => visible.find(c => c.id === key);
  const versions = [], segments = new Map(), changes = [];
  const snapshot = v => {
    check(Number.isInteger(v) && versions[v - 1], 'UNKNOWN_VERSION');
    return versions[v - 1];
  };
  const stationScope = station => {
    check(station === undefined || stations.includes(station), 'DENIED');
    return station ? [station] : stations;
  };
  function first(snapshot, by, station) {
    check(anchors.includes(by));
    const sites = stationScope(station);
    const result = new Map();
    for (const row of snapshot.rows) {
      if (!sites.includes(row.station) || row.type !== by || person(row.client).guest) continue;
      if (!result.has(row.client) || row.day < result.get(row.client)) result.set(row.client, row.day);
    }
    return result;
  }

  function preview(rule, v = versions.length) {
    const source = snapshot(v);
    const decisions = visible.filter(c => !c.guest).map(c => ({ client: c.id, why: evaluate(rule, source, c, stations) }));
    const members = decisions.filter(d => d.why.result === true).map(d => d.client);
    return { size: members.length, sample: members.slice(0, 5), unknown: decisions.filter(d => d.why.result === null).length, decisions };
  }
  function recalculate(name, trigger) {
    const entry = segments.get(name);
    const version = entry.rules.length, v = versions.length;
    const { decisions } = preview(entry.rules.at(-1), v);
    for (const { client, why } of decisions) {
      const was = entry.last.get(client);
      if (was !== why.result || trigger === 'RULE') {
        changes.push({ name, version, snapshot: v, until: snapshot(v).until, trigger, client, why,
          transition: was === true && why.result !== true ? 'EXIT' : was !== true && why.result === true ? 'ENTER' : 'CHECK' });
      }
      entry.last.set(client, why.result);
    }
  }
  function publish(input, trigger = 'FACT') {
    check(['FACT', 'TIME', 'CORRECTION'].includes(trigger));
    const next = prepare(input, r => r.tenant === tenant && stations.includes(r.station) && person(r.client)?.stations.includes(r.station));
    check(!versions.length || next.until >= versions.at(-1).until, 'OLD_TIME');
    versions.push(next);
    for (const [name, entry] of segments) if (!entry.archived) recalculate(name, trigger);
    return versions.length;
  }
  function save(name, rule, expected = 0) {
    check(id(name));
    const entry = segments.get(name) || { rules: [], last: new Map() };
    check(!entry.archived && entry.rules.length === expected, 'CONFLICT');
    preview(rule);
    entry.rules.push(structuredClone(rule));
    segments.set(name, entry);
    recalculate(name, 'RULE');
    return entry.rules.length;
  }
  function getRule(name, version) {
    const rule = segments.get(name)?.rules[version - 1];
    check(Number.isInteger(version) && rule, 'UNKNOWN_RULE');
    return structuredClone(rule);
  }
  function archive(name, expected) {
    const entry = segments.get(name);
    check(entry && !entry.archived && entry.rules.length === expected, 'CONFLICT');
    entry.archived = true;
    for (const [client, value] of entry.last) if (value === true) {
      changes.push({ name, version: expected, client, snapshot: versions.length, until: snapshot(versions.length).until,
        trigger: 'ARCHIVE', transition: 'EXIT', why: { result: false, reason: 'ARCHIVED' } });
    }
  }

  function panel(v, options = {}) {
    check(allowedKeys(options, [...dimensions, 'client', 'group', 'period', 'compare']));
    const s = snapshot(v), sites = stationScope(options.station);
    const { client, group, period = 30, compare = period !== 'ALL' } = options;
    check(typeof compare === 'boolean');
    if (client !== undefined) check(person(client)?.stations.some(station => sites.includes(station)), 'DENIED');
    let members;
    if (group?.by) {
      check(allowedKeys(group, ['by', 'month']) && day(group.month + '-01'));
      members = new Set([...first(s, group.by, options.station)].filter(([, d]) => d.startsWith(group.month)).map(([k]) => k));
    } else if (group !== undefined) {
      check(allowedKeys(group, ['name', 'version']));
      const decisions = preview(getRule(group.name, group.version), v).decisions;
      members = new Set(decisions.filter(d => d.why.result === true).map(d => d.client));
    }
    const selected = s.rows.filter(row => (!members || members.has(row.client)) && (!client || row.client === client) &&
      dimensions.every(k => options[k] === undefined || row[k] === options[k]));
    function calculate(range) {
      const rows = selected.filter(row => within(row.day, range));
      const visits = rows.filter(r => r.type === 'VISIT');
      const linked = visits.filter(r => !person(r.client).guest);
      const players = unique(linked.map(r => r.client)).length;
      const bookings = rows.filter(r => r.type === 'BOOKING');
      const ops = rows.filter(r => r.type === 'OPERATION');
      const incomplete = Object.keys(sources).filter(type =>
        (period === 'ALL' && !s.fullHistory) || !complete(s, range, [type], sites));
      const money = totals(rows);
      for (const b of money) {
        if (incomplete.includes('PAYMENT') || incomplete.includes('REFUND')) b.net = null;
        if (incomplete.includes('PURCHASE')) b.averageOrder = null;
      }
      return { ...range, incomplete, visits: visits.length, players, frequency: incomplete.includes('VISIT') ? null : ratio(linked.length, players),
        guestVisits: visits.length - linked.length, bookings: bookings.length,
        cancelled: bookings.filter(r => r.status === 'CANCELLED').length,
        noShow: selected.filter(r => r.type === 'BOOKING' && r.status === 'ABSENT' && within(r.service, range)).length,
        technicalRate: incomplete.includes('OPERATION') ? null : ratio(ops.filter(o => o.technical).length, ops.length),
        unanswered: rows.filter(r => r.type === 'TICKET' && !r.answered).length, money };
    }
    const range = periodRange(s, period);
    const length = (Date.parse(range.until) - Date.parse(range.from)) / 86400000;
    return { version: v, catalog: 1, zone: 'Europe/Moscow', asOf: s.until, current: calculate(range),
      previous: compare ? calculate({ from: shift(range.from, -length), until: range.from }) : null };
  }

  function cohorts(v, { by, station, days = 30 }) {
    const s = snapshot(v), sites = stationScope(station);
    check(Number.isInteger(days) && days > 0 && days <= 3650);
    const months = new Map();
    for (const [client, date] of first(s, by, station)) {
      const month = date.slice(0, 7);
      if (!months.has(month)) months.set(month, { month, days, size: 0, observedOnly: 0, immature: 0,
        returnBase: 0, repeatBase: 0, returned: 0, repeated: 0 });
      const row = months.get(month);
      row.size++;
      const end = shift(date, days + 1);
      const from = s.from;
      const history = { from, until: shift(date, 1) };
      if (!s.fullHistory || !sites.every(st => person(client).stations.includes(st)) || !complete(s, history, [by], sites)) {
        row.observedOnly++;
        continue;
      }
      if (end > s.until) { row.immature++; continue; }
      for (const type of ['VISIT', 'PURCHASE']) {
        const visit = type === 'VISIT';
        if (!complete(s, { from, until: end }, [type], sites)) continue;
        row[visit ? 'returnBase' : 'repeatBase']++;
        const events = s.rows.filter(r => r.type === type && sites.includes(r.station) && r.client === client && r.day < end);
        if (events.length > 1 && events.some(r => r.day > date)) row[visit ? 'returned' : 'repeated']++;
      }
    }
    return [...months.values()].sort((a, b) => a.month.localeCompare(b.month)).map(m => ({
      ...m, returnRate: ratio(m.returned, m.returnBase), repeatRate: ratio(m.repeated, m.repeatBase)
    }));
  }
  function quality(v) {
    const s = snapshot(v);
    const external = s.rows.filter(r => r.seller === 'LUNDA' && r.type === 'BOOKING');
    return { duplicates: s.duplicates, corrections: s.corrections,
      gaps: s.gaps.filter(g => stations.includes(g.station)).map(g => ({
        station: g.station, type: g.type, from: g.from, until: g.until })),
      unlinked: unique(s.rows.filter(r => person(r.client).guest).map(r => r.client)).length,
      matchedExternal: ratio(external.filter(r => !person(r.client).guest).length, external.length) };
  }
  return { publish, panel, card(v, client, options) {
      check(id(client), 'DENIED');
      return panel(v, { ...options, client });
    }, quality, cohorts,
    save, preview, archive, rule: getRule, copy: (name, version, target) => save(target, getRule(name, version)),
    history: name => structuredClone(changes.filter(item => item.name === name)) };
}
