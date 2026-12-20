// CL-03 offline reference. Inputs are synthetic JSON, never HTTP payloads.
// Facts, grants and the per-receipt authenticated context are separate server records.
import { isDeepStrictEqual } from 'node:util';

const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const identity = ['tenantId', 'actorId', 'customerId', 'operationId'];
const binding = [...identity, 'requestId', 'sessionId', 'stationId'];
const results = {
  QUOTE: ['ACTIVE_SERVICES_LIMIT_REACHED', 'DISCOUNT_APPLIED'],
  BOOKING: ['BOOKED', 'CANCELLED', 'SLOT_TAKEN', 'INVALID_INPUT'],
  PAYMENT: ['PAID', 'BANK_DECLINED']
};

function check(ok, code = 'INVALID_CUSTOMER_EVENT') {
  if (!ok) throw new Error(code); // Never include rejected values.
}

function exact(value, fields) {
  check(value && Object.getPrototypeOf(value) === Object.prototype);
  check(Reflect.ownKeys(value).length === fields.length);
  for (const field of fields) check(Object.hasOwn(value, field));
}

function ids(value, keys) {
  for (const key of keys) check(typeof value[key] === 'string' && uuid.test(value[key]));
}

function array(value) {
  check(Array.isArray(value) && Reflect.ownKeys(value).length === value.length + 1);
}

function date(value) {
  check(typeof value === 'string' && value.length === 24 && Number.isFinite(Date.parse(value))
    && new Date(value).toISOString() === value);
}

function station(value) {
  check(typeof value === 'string' && /^[A-Za-z][A-Za-z0-9_-]{0,47}$/.test(value));
}

function validateFact(fact) {
  const keys = [...identity, 'eventId', 'sourceEventId', 'requestId', 'objectId'];
  exact(fact, [...keys, 'schemaVersion', 'stationId', 'channel', 'appVersion', 'source', 'subjects',
    'occurredAt', 'receivedAt', 'objectType', 'objectVersion', 'eventType', 'code']);
  ids(fact, keys);
  check(fact.schemaVersion === 1 && Number.isSafeInteger(fact.objectVersion) && fact.objectVersion > 0);
  station(fact.stationId);
  check(typeof fact.appVersion === 'string' && /^(UNKNOWN|[0-9]{1,4}(\.[0-9]{1,4}){2})$/.test(fact.appVersion));
  check(['LK1', 'WIDGET', 'LK2_WEB', 'IOS', 'ANDROID', 'CUP', 'WORKER'].includes(fact.channel));
  check(['NODE_RED', 'LK2_API', 'CUP', 'WORKER'].includes(fact.source));
  date(fact.occurredAt);
  date(fact.receivedAt);
  check(fact.occurredAt <= fact.receivedAt);
  check(typeof fact.objectType === 'string' && Object.hasOwn(results, fact.objectType));
  check((fact.eventType === 'ATTEMPT' && fact.code === 'STARTED')
    || (fact.eventType === 'FAILURE' && ['TECHNICAL', 'OUTCOME_UNKNOWN'].includes(fact.code))
    || (fact.eventType === 'DECISION' && results[fact.objectType].includes(fact.code)));
  array(fact.subjects);
  check(fact.subjects.length > 0 && fact.subjects.length <= 16);
  const links = new Set();
  for (const subject of fact.subjects) {
    exact(subject, ['customerId', 'role']);
    ids(subject, ['customerId']);
    check(['REQUESTER', 'PLAYER', 'PAYER'].includes(subject.role));
    if (subject.role === 'REQUESTER') check(subject.customerId === fact.customerId);
    links.add(subject.role + ':' + subject.customerId);
  }
  check(links.size === fact.subjects.length && links.has('REQUESTER:' + fact.customerId));
}

// A browser may return only the opaque grant ID and the rendered template identifiers.
// Lookup, clock, authenticated context and verified operation must come from the server.
function shown(receipt, grants, facts) {
  exact(receipt, ['signal', 'authenticated', 'receivedAt']);
  const { signal, authenticated, receivedAt } = receipt;
  exact(signal, ['receiptId', 'templateCode', 'locale']);
  ids(signal, ['receiptId']);
  exact(authenticated, binding);
  date(receivedAt);
  const grant = grants.get(signal.receiptId);
  check(grant && binding.every(key => grant[key] === authenticated[key]), 'UNBOUND_DISPLAY');
  const decision = facts.get(grant.decisionEventId);
  check(decision?.eventType === 'DECISION' && [...identity, 'stationId', 'requestId'].every(
    key => decision[key] === grant[key]), 'UNBOUND_DISPLAY');
  check(decision.occurredAt <= grant.issuedAt && grant.issuedAt <= receivedAt
    && receivedAt < grant.expiresAt, 'EXPIRED_DISPLAY');
  check(signal.templateCode === decision.code && signal.locale === grant.locale, 'DISPLAY_MISMATCH');
  return { ...decision, eventId: grant.shownEventId, sourceEventId: grant.shownEventId, source: 'DISPLAY',
    eventType: 'SHOWN', occurredAt: receivedAt, receivedAt, locale: signal.locale };
}

function compare(a, b) {
  if (a.occurredAt !== b.occurredAt) return a.occurredAt > b.occurredAt ? -1 : 1;
  return a.eventId === b.eventId ? 0 : a.eventId > b.eventId ? -1 : 1;
}

function visible(fact, scope) {
  if (fact.tenantId !== scope.tenantId || fact.stationId !== scope.stationId) return false;
  if (!fact.subjects.some(s => s.customerId === scope.customerId && s.role === scope.role)) return false;
  if (scope.role === 'REQUESTER') return true;
  // Secondary links grant only the relevant domain decision, never the actor's UI history.
  return fact.eventType === 'DECISION' && (scope.role === 'PLAYER'
    ? fact.objectType === 'BOOKING' : fact.objectType === 'PAYMENT');
}

export function replayCustomerEvents(input, scope) {
  exact(input, ['facts', 'grants', 'receipts']);
  const { facts, grants, receipts } = input;
  exact(scope, ['tenantId', 'stationId', 'customerId', 'role']);
  ids(scope, ['tenantId', 'customerId']);
  station(scope.stationId);
  check(['REQUESTER', 'PLAYER', 'PAYER'].includes(scope.role));
  for (const list of [facts, grants, receipts]) array(list);
  const byId = new Map(), bySource = new Map(), operations = new Map(), byGrant = new Map();
  for (const fact of facts) {
    validateFact(fact);
    const sourceKey = [fact.tenantId, fact.source, fact.sourceEventId].join(':');
    const previous = byId.get(fact.eventId) ?? bySource.get(sourceKey);
    if (previous) {
      check(isDeepStrictEqual({ ...previous, receivedAt: fact.receivedAt }, fact), 'EVENT_CONFLICT');
      if (previous.receivedAt <= fact.receivedAt) continue;
    }
    const key = fact.tenantId + ':' + fact.operationId;
    const origin = operations.get(key);
    if (origin) {
      check(['stationId', 'customerId', 'actorId', 'objectType', 'objectId'].every(k => origin[k] === fact[k])
        && isDeepStrictEqual(origin.subjects, fact.subjects), 'OPERATION_CONFLICT');
    } else operations.set(key, fact);
    byId.set(fact.eventId, fact);
    bySource.set(sourceKey, fact);
  }
  const issuedIds = new Set(byId.keys());
  for (const grant of grants) {
    exact(grant, [...binding, 'receiptId', 'shownEventId', 'decisionEventId', 'issuedAt', 'expiresAt', 'locale']);
    ids(grant, [...identity, 'sessionId', 'requestId', 'receiptId', 'shownEventId', 'decisionEventId']);
    station(grant.stationId);
    date(grant.issuedAt);
    date(grant.expiresAt);
    check(['ru-RU', 'en-US'].includes(grant.locale) && grant.issuedAt < grant.expiresAt);
    for (const key of [grant.receiptId, grant.shownEventId]) {
      check(!issuedIds.has(key), 'GRANT_CONFLICT');
      issuedIds.add(key);
    }
    byGrant.set(grant.receiptId, grant);
  }
  for (const receipt of receipts) {
    const event = shown(receipt, byGrant, byId);
    const prior = byId.get(event.eventId);
    if (!prior || prior.receivedAt > event.receivedAt) byId.set(event.eventId, event);
  }

  const rows = [...byId.values()].filter(f => visible(f, scope)).sort(compare);
  const groups = new Map();
  const timeline = [];
  const received = new Map();
  for (const fact of rows) {
    const { eventId, operationId, requestId, occurredAt, receivedAt, objectType, objectId,
      objectVersion, eventType, code, channel, appVersion, source } = fact;
    if (!groups.has(operationId)) groups.set(operationId, {
      operationId, attempts: new Set(), failures: new Set(), shown: 0, decisions: new Map()
    });
    const group = groups.get(operationId);
    if (eventType === 'ATTEMPT') group.attempts.add(requestId);
    if (eventType === 'FAILURE') group.failures.add(code);
    if (eventType === 'SHOWN') group.shown++;
    if (eventType === 'DECISION') {
      const prior = group.decisions.get(objectVersion);
      check(!prior || prior === code, 'DECISION_CONFLICT');
      group.decisions.set(objectVersion, code);
    }
    // Sorted newest first. Late delivery is measured against this total order, including ties on event ID.
    const earliest = received.get(operationId);
    const late = earliest !== undefined && receivedAt > earliest.receivedAt;
    if (!earliest || receivedAt < earliest.receivedAt) received.set(operationId, fact);
    const item = { eventId, occurredAt, objectType, objectId, objectVersion, eventType, code };
    if (scope.role === 'REQUESTER') Object.assign(item, { operationId, requestId, receivedAt,
      source, channel, appVersion, late }, eventType === 'SHOWN' ? { locale: fact.locale } : {});
    timeline.push(item);
  }
  if (scope.role !== 'REQUESTER') return { timeline };
  const summaries = [...groups.values()].map(g => {
    let version = 0;
    for (const key of g.decisions.keys()) version = Math.max(version, key);
    return { operationId: g.operationId, attempts: g.attempts.size, shown: g.shown,
      technicalIncident: g.failures.has('TECHNICAL'), unresolved: !g.decisions.size,
      result: g.decisions.get(version) ?? null };
  });
  return { timeline, operations: summaries };
}
