// CL-08. Deterministic, in-memory acceptance model. Every effect is a synthetic receipt.
import { isDeepStrictEqual } from 'node:util';

const minute = 60000, day = 1440 * minute;
export const start = Date.parse('2027-01-03T08:00:00Z');
const ok = (condition, message = 'INVALID') => { if (!condition) throw new Error(message); };
const code = v => typeof v === 'string' && /^[A-Z][A-Z0-9_-]{0,39}$/.test(v);
const time = v => Number.isSafeInteger(v) && v > 0 && v < 4102444800000;
const only = (obj, keys) => obj && Object.keys(obj).every(k => keys.includes(k));
const distinct = values => [...new Set(values)];
const moscowDay = t => Math.floor((t + 180 * minute) / day);
const atHour = (date, hour) => date * day + (hour - 3) * 60 * minute;
const outOfHours = t => t < atHour(moscowDay(t), 9) || t >= atHour(moscowDay(t), 21);
const presets = {
  BOOKING: { title: 'Сбой записи', goal: 'RECOVERY', trigger: 'ATTEMPT', owner: 'SUPPORT',
    condition: 'TECHNICAL', minimum: 3, windowMinutes: 15, delayMinutes: 0,
    steps: ['TASK'], stop: ['BOOKED'] },
  PAYMENT: { title: 'Деньги без услуги', goal: 'FULFILMENT', trigger: 'CONFIRMED',
    owner: 'OPERATIONS', condition: 'NO_SERVICE', delayMinutes: 5,
    steps: ['CHECK_STATUS', 'URGENT_TASK'], stop: ['FULFILLED', 'REFUNDED'] },
  EXPIRY: { title: 'Право заканчивается', goal: 'RENEWAL', trigger: 'DATE',
    owner: 'SERVICE', condition: 'ACTIVE', daysBefore: 7, delayMinutes: 0,
    steps: ['GROUP'], stop: ['RENEWED', 'EXPIRED'] }
};

// Closed form options. There are no query strings, target addresses or arbitrary dependencies.
export function form(kind, station = 'LYU') {
  ok(Object.hasOwn(presets, kind));
  return structuredClone({ kind, station, ...presets[kind], except: ['GUEST', 'REVOKED', 'UNKNOWN'],
    from: start - day, until: start + 90 * day, dailyLimit: 50, notification: null });
}

function validate(r) {
  const shape = form(r.kind, r.station);
  ok(only(r, Object.keys(shape)) && code(r.station) && typeof r.title === 'string' &&
    /^[А-Яа-яЁё -]{3,60}$/u.test(r.title) && time(r.from) && time(r.until) && r.from < r.until);
  ok(Number.isInteger(r.dailyLimit) && r.dailyLimit > 0 && r.dailyLimit <= 100);
  ok(Number.isInteger(r.delayMinutes) && r.delayMinutes >= 0 && r.delayMinutes <= 1440);
  if (r.kind === 'PAYMENT') ok(r.delayMinutes >= 5);
  if (r.kind === 'BOOKING') ok(Number.isInteger(r.minimum) && r.minimum >= 2 && r.minimum <= 10 &&
    Number.isInteger(r.windowMinutes) && r.windowMinutes > 0 && r.windowMinutes <= 60);
  if (r.kind === 'EXPIRY') ok(Number.isInteger(r.daysBefore) && r.daysBefore > 0 && r.daysBefore <= 30);
  for (const k of Object.keys(shape)) {
    if (!['title', 'dailyLimit', 'notification', 'delayMinutes', 'from', 'until', 'minimum', 'windowMinutes', 'daysBefore'].includes(k))
      ok(isDeepStrictEqual(r[k], shape[k]));
  }
  if (r.notification !== null) ok(r.kind === 'EXPIRY' &&
    isDeepStrictEqual(r.notification, { channel: 'IN_APP', template: 'RIGHT_EXPIRY_V1' }));
}

function validateFact(f, now) {
  ok(f && [f.tenant, f.station, f.client, f.object].every(code) && Object.hasOwn(presets, f.kind));
  ok(only(f, ['tenant', 'station', 'client', 'object', 'kind', 'revision', 'at', 'source', 'state', 'attempts', 'expires']));
  ok(Number.isSafeInteger(f.revision) && f.revision > 0 && time(f.at) && f.at <= now);
  const preset = presets[f.kind];
  ok(['LIVE', 'HISTORY', 'AUTOMATION'].includes(f.source) && [preset.condition, ...preset.stop, 'UNKNOWN'].includes(f.state));
  if (f.kind === 'BOOKING') {
    ok(Array.isArray(f.attempts) && f.attempts.length <= 100);
    const seen = new Map();
    for (const a of f.attempts) {
      ok(only(a, ['id', 'at']) && code(a.id) && time(a.at) && a.at <= f.at);
      ok(!seen.has(a.id) || seen.get(a.id) === a.at, 'ATTEMPT_CONFLICT');
      seen.set(a.id, a.at);
    }
  } else ok(f.attempts === undefined);
  ok(f.kind === 'EXPIRY' ? time(f.expires) : f.expires === undefined);
}

const objectKey = f => [f.tenant, f.station, f.kind, f.object].join('/');
const closed = ['DONE', 'SKIPPED', 'CANCELLED'];
const actionable = ['TASK', 'URGENT_TASK', 'GROUP', 'NOTIFY'];

function match(rule, f, policy, now) {
  if (now < rule.from || now >= rule.until) return 'OUT_OF_TERM';
  if (policy?.guest) return 'GUEST';
  if (!policy?.linked) return 'REVOKED';
  if (!policy.fresh || f.state === 'UNKNOWN') return 'UNKNOWN';
  if (rule.stop.includes(f.state)) return f.state;
  if (rule.kind === 'BOOKING') {
    const attempts = f.attempts.filter(a => a.at >= now - rule.windowMinutes * minute && a.at <= now);
    if (distinct(attempts.map(a => a.id)).length < rule.minimum) return 'TOO_FEW';
  }
  if (rule.kind === 'EXPIRY') {
    if (f.expires <= now) return 'EXPIRED';
    if (moscowDay(f.expires) - moscowDay(now) > rule.daysBefore) return 'NOT_DUE';
  }
  return 'MATCH';
}

// Trusted fixtures replace the staff directory, current business state and effects ledger.
export function automationLab() {
  let now = start, stopped = false, delivery = false, token = 0;
  const actors = new Map([['EDITOR', ['EDIT']], ['OPERATOR', ['RUN']], ['DELIVERY', ['RUN', 'NOTIFY']]]);
  const policies = new Map(['A', 'B'].map(client => [client, { linked: true, fresh: true, consent: false, blocked: false }]));
  const rules = new Map(), facts = new Map(), jobs = new Map(), effects = new Map(), journal = [];
  const allowed = (who, right) => actors.get(who)?.includes(right) === true;
  const requireRight = (who, right) => ok(allowed(who, right), 'DENIED');
  const scope = f => f.tenant === 'DEMO' && f.station === 'LYU' && policies.has(f.client);
  const entry = name => { ok(rules.has(name), 'NOT_FOUND'); return rules.get(name); };
  const emit = (event, data) => journal.push(structuredClone({ at: now, event, ...data }));
  const ruleOf = (name, version) => {
    const r = entry(name).versions[version - 1];
    ok(Number.isInteger(version) && r, 'NOT_FOUND');
    return r;
  };
  function draft(actor, name, input, expected = 0, parent = null) {
    requireRight(actor, 'EDIT');
    ok(code(name) && input?.station === 'LYU', 'DENIED');
    validate(input);
    const e = rules.get(name) || { versions: [], state: 'DRAFT', active: null };
    ok(e.state !== 'ARCHIVED' && e.versions.length === expected, 'STALE_VERSION');
    ok(!expected || e.versions[0].rule.kind === input.kind, 'DIFFERENT_TRIGGER');
    const version = expected + 1;
    e.versions.push({ author: actor, rule: structuredClone(input), checked: false, parent });
    rules.set(name, e);
    emit('DRAFT', { name, version, actor, parent });
    return version;
  }
  function clone(actor, from, version, target, expected = 0) {
    requireRight(actor, 'EDIT');
    return draft(actor, target, ruleOf(from, version).rule, expected, { from, version });
  }
  function verify(actor, name, version) {
    requireRight(actor, 'EDIT');
    const r = ruleOf(name, version);
    ok(entry(name).state !== 'ARCHIVED' && entry(name).versions.length === version, 'STALE_VERSION');
    validate(r.rule);
    r.checked = true;
    emit('CHECKED', { name, version, actor });
  }
  function publish(actor, name, version) {
    requireRight(actor, 'RUN');
    const e = entry(name), r = ruleOf(name, version);
    ok(e.state !== 'ARCHIVED' && e.versions.length === version && e.active !== version, 'STALE_VERSION');
    ok(r.checked, 'NOT_CHECKED');
    if (r.rule.notification) requireRight(actor, 'NOTIFY');
    e.active = version;
    e.operator = actor;
    e.state = 'ACTIVE';
    emit('PUBLISHED', { name, version, actor });
  }
  function control(actor, name, state) {
    requireRight(actor, 'RUN');
    const e = entry(name);
    ok(e.state !== 'ARCHIVED' && e.active && ['PAUSED', 'ACTIVE', 'ARCHIVED'].includes(state));
    if (state === 'ACTIVE' && ruleOf(name, e.active).rule.notification) requireRight(actor, 'NOTIFY');
    e.state = state;
    if (state === 'ACTIVE') e.operator = actor;
    emit(state, { name, version: e.active, actor });
    if (state === 'ARCHIVED') for (const job of jobs.values()) {
      if (job.name === name && ['PLANNED', 'RETRY'].includes(job.state)) finish(job, 'CANCELLED', 'ARCHIVED');
    }
  }
  function policyReason(actor, client) {
    const p = policies.get(client);
    if (!delivery || !allowed(actor, 'NOTIFY')) return 'DELIVERY_OFF';
    if ([...jobs.values()].some(j => j.step === 'NOTIFY' && j.client === client && j.state === 'REVIEW'))
      return 'UNRESOLVED_DELIVERY';
    if (p?.consent !== true || p.blocked !== false) return 'NO_CONSENT';
    if ([...effects.values()].some(e => e.step === 'NOTIFY' && e.client === client && now - e.at < day))
      return 'FREQUENCY';
    return null;
  }
  function preview(actor, name, version, rows, at = now) {
    requireRight(actor, 'EDIT');
    const { rule } = ruleOf(name, version);
    ok(time(at) && at <= now);
    const latest = new Map();
    for (const f of rows) {
      if (!scope(f) || f.kind !== rule.kind || f.at > at || f.source === 'AUTOMATION') continue;
      validateFact(f, at);
      const old = latest.get(objectKey(f));
      if (!old || old.revision < f.revision) latest.set(objectKey(f), f);
      else if (old.revision === f.revision) ok(isDeepStrictEqual(old, f), 'CONFLICT');
    }
    const sample = [], excluded = new Set(), reasons = {}, forecast = {};
    let observed = 0;
    for (const f of latest.values()) {
      const result = match(rule, f, policies.get(f.client), at);
      if (result !== 'UNKNOWN') observed++;
      if (result !== 'MATCH') { excluded.add(f.client); reasons[result] = (reasons[result] || 0) + 1; continue; }
      sample.push(f.client);
      for (const step of rule.steps) forecast[step] = (forecast[step] || 0) + 1;
      if (rule.notification) {
        const why = policyReason(entry(name).operator, f.client);
        if (why) reasons[why] = (reasons[why] || 0) + 1;
        else forecast.NOTIFY = (forecast.NOTIFY || 0) + 1;
      }
    }
    return { eligible: distinct(sample).length, excluded: [...excluded].filter(c => !sample.includes(c)).length, reasons, forecast,
      observed, objects: latest.size, sample: distinct(sample).slice(0, 5), dailyLimit: rule.dailyLimit };
  }

  function finish(job, state, reason, effectId) {
    Object.assign(job, { state, reason, effectId, claim: null });
    emit(state, { key: job.key, version: job.version, attempts: job.attempts, reason, effectId, due: job.due });
  }
  function plan(name, f) {
    const e = entry(name);
    if (!e.active || e.state === 'ARCHIVED') return;
    const { rule } = ruleOf(name, e.active);
    if (f.kind !== rule.kind || f.station !== rule.station) return;
    const reason = match(rule, f, policies.get(f.client), now);
    const object = objectKey(f), window = f.kind === 'EXPIRY' ? f.expires : 'OPERATION';
    const run = [object, name, window].join('/');
    const steps = [...rule.steps, ...(rule.notification ? ['NOTIFY'] : [])];
    if (rule.stop.includes(reason)) {
      for (const step of steps) {
        const previous = jobs.get(run + '/' + step);
        if (previous && !closed.includes(previous.state) && previous.state !== 'REVIEW' && !effects.has(previous.key))
          finish(previous, 'CANCELLED', reason);
      }
      if (!steps.some(step => effects.has(run + '/' + step))) return;
      steps.splice(0, steps.length, 'RESOLVE');
    } else if (reason !== 'MATCH') {
      emit('EXCLUDED', { name, version: e.active, object, reason });
      return;
    }
    for (const step of steps) {
      const key = run + '/' + step;
      if (jobs.has(key)) continue;
      const base = f.kind === 'EXPIRY' ? atHour(moscowDay(f.expires) - rule.daysBefore, 0) : f.at;
      const due = step === 'RESOLVE' ? now : Math.max(now, base + rule.delayMinutes * minute);
      const job = { key, run, name, step, client: f.client, object, due, version: e.active,
        state: 'PLANNED', attempts: 0, origin: f.revision, reason, sequence: jobs.size };
      jobs.set(key, job);
      emit('PLANNED', job);
    }
  }
  function observe(input) {
    const f = structuredClone(input);
    ok(scope(f), 'DENIED');
    validateFact(f, now);
    if (f.source !== 'LIVE') return 'IGNORED';
    const key = objectKey(f), old = facts.get(key);
    if (old) {
      ok(old.client === f.client, 'CLIENT_CONFLICT');
      if (old.revision > f.revision) return 'STALE';
      if (f.kind === 'EXPIRY') ok(f.expires === old.expires, 'DIFFERENT_TERM');
      if (old.revision === f.revision) { ok(isDeepStrictEqual(old, f), 'CONFLICT'); return 'DUPLICATE'; }
      if (presets[old.kind].stop.includes(old.state)) ok(old.state === f.state, 'FINAL');
    }
    facts.set(key, f);
    for (const name of rules.keys()) plan(name, f);
    return 'OBSERVED';
  }

  function claim(worker) {
    ok(code(worker));
    if (stopped) return;
    const queue = [...jobs.values()].sort((a, b) => a.due - b.due || a.sequence - b.sequence);
    for (const j of queue) {
      if (!['PLANNED', 'RETRY'].includes(j.state) || j.due > now || entry(j.name).state !== 'ACTIVE') continue;
      const predecessor = j.step === 'URGENT_TASK' ? 'CHECK_STATUS' : j.step === 'NOTIFY' ? 'GROUP' : null;
      if (predecessor) {
        const prior = jobs.get(j.run + '/' + predecessor);
        if (!prior || !closed.includes(prior.state)) continue;
        if (prior.state !== 'DONE') { finish(j, 'SKIPPED', 'PREREQUISITE'); continue; }
      }
      j.claim = ++token;
      j.state = 'RUNNING';
      j.attempts++;
      emit('RUNNING', { key: j.key, version: j.version, worker, attempt: j.attempts });
      return { key: j.key, claim: j.claim };
    }
  }
  function perform(handle, { lookup, outcome = 'OK' } = {}) {
    const j = jobs.get(handle?.key);
    ok(j && j.state === 'RUNNING' && j.claim === handle.claim, 'CLAIM_LOST');
    ok(['OK', 'TRANSIENT', 'CRASH', 'UNKNOWN'].includes(outcome));
    if (effects.has(j.key)) return finish(j, 'DONE', 'RECEIPT_FOUND', effects.get(j.key).id);
    const e = entry(j.name), { rule } = ruleOf(j.name, j.version), f = facts.get(j.object);
    const cancel = why => finish(j, 'CANCELLED', why);
    const skip = why => finish(j, 'SKIPPED', why);
    const wait = (why, due) => {
      if (due >= rule.until) return skip('OUT_OF_TERM');
      j.due = due;
      finish(j, 'RETRY', why);
    };
    if ((e.active !== j.version && j.step !== 'RESOLVE') || e.state === 'ARCHIVED') return cancel('SUPERSEDED');
    if (stopped || e.state !== 'ACTIVE') return wait('PAUSED', now);
    if (!allowed(e.operator, 'RUN') || !scope(f) || j.client !== f.client) return cancel('DENIED');
    const reason = match(rule, f, policies.get(j.client), now);
    if (j.step === 'RESOLVE') {
      if (!rule.stop.includes(reason)) return skip(reason);
    } else if (reason !== 'MATCH') return rule.stop.includes(reason) ? cancel(reason) : skip(reason);
    if (j.step === 'NOTIFY') {
      const deny = policyReason(e.operator, j.client);
      if (deny) return cancel(deny);
      if (outOfHours(now)) return wait('QUIET_HOURS', atHour(moscowDay(now) + (now >= atHour(moscowDay(now), 21) ? 1 : 0), 9));
    }
    if (actionable.includes(j.step)) {
      if ([...effects.values()].some(r => r.object === j.object && r.step === j.step)) return skip('ALREADY_APPLIED');
      const used = [...effects.values()].filter(r => r.name === j.name && actionable.includes(r.step) && moscowDay(r.at) === moscowDay(now));
      if (used.length >= rule.dailyLimit) return skip('DAILY_LIMIT');
    }
    if (outcome === 'TRANSIENT') {
      if (j.attempts >= 3) return skip('RETRY_LIMIT');
      return wait('BEFORE_EFFECT', now + j.attempts * minute);
    }
    if (j.step === 'CHECK_STATUS') {
      if (!['NO_SERVICE', 'REFUNDED', 'FULFILLED'].includes(lookup)) return skip('UNKNOWN_STATUS');
      if (lookup !== 'NO_SERVICE') return skip(lookup);
    }
    if (j.step === 'URGENT_TASK' && effects.get(j.run + '/CHECK_STATUS')?.revision !== f.revision) return skip('STATUS_CHANGED');
    if (outcome === 'UNKNOWN' && j.step !== 'NOTIFY') return skip('INVALID_OUTCOME');
    const effect = { id: 'E' + (effects.size + 1), key: j.key, name: j.name, step: j.step, object: j.object,
      client: j.client, at: now, revision: f.revision, owner: rule.owner };
    if (j.step === 'TASK' || j.step === 'URGENT_TASK') {
      effect.state = 'OPEN';
      effect.priority = j.step === 'TASK' ? 'NORMAL' : 'URGENT';
      effect.incident = f.object;
    }
    if (j.step === 'GROUP') { effect.state = 'MEMBER'; effect.until = f.expires; }
    if (j.step === 'NOTIFY') {
      effect.state = outcome === 'UNKNOWN' ? 'UNCONFIRMED' : 'SIMULATED';
      effect.template = rule.notification.template;
    }
    if (j.step === 'RESOLVE') {
      for (const step of ['TASK', 'URGENT_TASK', 'GROUP']) {
        const previous = effects.get(j.run + '/' + step);
        if (previous) { previous.state = step === 'GROUP' ? 'REMOVED' : 'CLOSED'; previous.reason = reason; }
      }
    }
    ok(!effects.has(j.key), 'DUPLICATE_EFFECT');
    effects.set(j.key, effect);
    if (outcome === 'CRASH') return; // worker stops after owner receipt, before acknowledging queue
    if (outcome === 'UNKNOWN') return finish(j, 'REVIEW', 'DELIVERY_UNKNOWN', effect.id);
    finish(j, 'DONE', j.step === 'RESOLVE' ? reason : 'SIMULATED', effect.id);
  }

  // Test-only owner port. No callbacks, external sends or business mutations.
  const owner = {
    advance(ms) {
      ok(Number.isSafeInteger(ms) && ms > 0 && time(now + ms));
      now += ms;
      for (const f of facts.values()) if (f.kind === 'EXPIRY') for (const name of rules.keys()) plan(name, f);
    },
    policy(client, values) {
      ok(policies.has(client) && only(values, ['guest', 'linked', 'fresh', 'consent', 'blocked']) &&
        Object.values(values).every(v => typeof v === 'boolean'));
      Object.assign(policies.get(client), values);
      if (values.consent === false || values.blocked || values.guest || values.linked === false) {
        for (const j of jobs.values()) if (j.client === client && j.step === 'NOTIFY' &&
          ['PLANNED', 'RETRY', 'RUNNING'].includes(j.state) && !effects.has(j.key)) finish(j, 'CANCELLED', 'NO_CONSENT');
      }
    },
    revoke(actor) { actors.delete(actor); },
    delivery(enabled) { delivery = enabled === true; },
    stop(actor, value) { requireRight(actor, 'RUN'); ok(typeof value === 'boolean'); stopped = value; emit('GLOBAL_STOP', { actor, stopped }); },
    reconcile(key, result) {
      const job = jobs.get(key);
      ok(job?.state === 'REVIEW' && job.step === 'NOTIFY' && ['FOUND', 'NOT_APPLIED'].includes(result));
      let receipt = effects.get(key);
      if (result === 'NOT_APPLIED') {
        if (receipt) receipt.state = 'NOT_APPLIED';
        finish(job, 'CANCELLED', 'NOT_APPLIED', receipt?.id);
      } else {
        receipt ??= { id: 'E' + (effects.size + 1), key, step: 'NOTIFY', name: job.name, client: job.client,
          object: job.object, at: now };
        receipt.state = 'SIMULATED';
        effects.set(key, receipt);
        finish(job, 'DONE', 'RECEIPT_FOUND', receipt.id);
      }
    },
    recover() {
      for (const j of jobs.values()) if (j.state === 'RUNNING') {
        const result = effects.get(j.key);
        if (result) finish(j, 'DONE', 'RECEIPT_FOUND', result.id);
        else if (j.step === 'NOTIFY') finish(j, 'REVIEW', 'NO_RECEIPT');
        else finish(j, 'RETRY', 'NOT_APPLIED');
      }
    },
    inspect: () => structuredClone({ now, rules: [...rules], jobs: [...jobs.values()], effects: [...effects.values()], journal })
  };
  return { draft: (actor, name, input, expected) => draft(actor, name, input, expected), clone, verify, publish, control,
    preview, observe, claim, perform, owner };
}
