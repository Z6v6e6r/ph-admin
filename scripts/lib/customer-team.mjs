// CL-05 acceptance fixture only. No clients, credentials, I/O, timers or payment commands.
import { createHash } from 'node:crypto';

const scope = { tenant: 'NETWORK', station: 'LYUBERTSY', customer: 'PH-1042' };
const code = v => typeof v === 'string' && /^[A-Z][A-Z0-9_-]{0,39}$/.test(v);
const time = v => typeof v === 'string' && Number.isFinite(Date.parse(v)) && new Date(v).toISOString() === v;
const matches = (entry, viewer) => entry?.tenant === viewer.tenant &&
  entry.station === viewer.station && entry.customer === viewer.customer;
function requireThat(condition, status = 422, message = 'INVALID') {
  if (!condition) throw Object.assign(new Error(message), { status });
}
const allowed = value => requireThat(value, 403, 'DENIED');
const visible = value => requireThat(value, 404, 'NOT_FOUND');
const current = value => requireThat(value, 409, 'CONFLICT');
const fingerprint = fields => createHash('sha256')
  .update(JSON.stringify(Object.keys(fields).sort().map(k => [k, fields[k]]))).digest('hex');

// Keys are opaque server references within a synthetic tenant. The actor never supplies station or grants.
const commands = new Map([
  ['cases', ['cases.read', '']],
  ['open', ['cases.read', 'ticket']],
  ['notes', ['notes.read', 'query']],
  ['addNote', ['notes.write', 'ticket kind visibility text pinUntil']],
  ['editNote', ['notes.write', 'id version text']],
  ['eraseNote', ['notes.erase', 'id version']],
  ['queue', ['tasks.read', 'team']],
  ['addTask', ['tasks.write', 'ticket team assignee due priority']],
  ['assign', ['tasks.write', 'id version assignee']],
  ['transition', ['tasks.write', 'id version state reason']],
  ['profile', ['profile.read', '']],
  ['editProfile', ['profile.write', 'version field value reason']],
  ['contact', ['contact.verify', 'version contactRef proof reason']],
  ['preview', ['actions.read', 'target action']],
  ['confirm', ['actions.read', 'preview reason']],
  ['audit', ['audit.read', '']]
]);
const mutations = new Set(['addNote', 'editNote', 'eraseNote', 'addTask', 'assign',
  'transition', 'editProfile', 'contact', 'confirm']);
const transitions = {
  NEW: ['IN_PROGRESS', 'CANCELLED'], IN_PROGRESS: ['WAITING', 'RESOLVED', 'CANCELLED'],
  WAITING: ['IN_PROGRESS', 'RESOLVED', 'CANCELLED'], RESOLVED: ['NEW'], CANCELLED: ['NEW']
};
const closed = state => ['RESOLVED', 'CANCELLED'].includes(state);
const actions = new Map([
  ['MOVE', ['BOOKING', 'booking.move', 'SCHEDULING', 'RECHECK_SLOT_AND_PRICE']],
  ['CANCEL', ['BOOKING', 'booking.cancel', 'SCHEDULING', 'RELEASE_PLACE_AFTER_CONFIRMATION']],
  ['RESTORE', ['BENEFIT', 'benefit.restore', 'ENTITLEMENTS', 'RESTORE_ONE_EXISTING_DEBIT']],
  ['LEVEL', ['RATING', 'level.change', 'PLAYER_RATINGS', 'RECHECK_ADMISSION']],
  ['REVIEW_PAYMENT', ['PAYMENT', 'finance.review', 'CHECKOUT', 'RECONCILE_ONLY']]
]);

// Only an internal source adapter can supply these envelopes. No borrowed text, channel URL or media URL.
function indexCases(events) {
  const cases = new Map(), messages = new Map();
  for (const e of events) {
    requireThat([e.tenant, e.station, e.customer, e.source, e.message, e.thread, e.channel,
      e.operation, e.staff].every(code) && time(e.opened) && (e.answered === null ||
        (time(e.answered) && e.answered >= e.opened)) && ['OPEN', 'RESOLVED'].includes(e.state));
    requireThat(Array.isArray(e.attachments) && e.attachments.every(a => code(a.id) && typeof a.permitted === 'boolean'));
    const key = [e.tenant, e.source, e.message].join('/');
    const signature = fingerprint({ station: e.station, customer: e.customer, thread: e.thread, channel: e.channel });
    if (messages.has(key)) {
      current(messages.get(key) === signature);
      continue;
    }
    const id = [e.source, e.thread].join('/');
    const target = e.tenant + '/' + id;
    const existing = cases.get(target);
    if (existing) current(matches(existing, e) && existing.channel === e.channel);
    const ticket = existing ?? {
      tenant: e.tenant, station: e.station, customer: e.customer, id, channel: e.channel,
      source: e.source, thread: e.thread, state: e.state, staff: e.staff, operation: e.operation,
      responseMs: e.answered === null ? null : Date.parse(e.answered) - Date.parse(e.opened),
      messages: []
    };
    ticket.messages.push({ id: e.message, attachments: e.attachments.filter(a => a.permitted).map(a => a.id) });
    messages.set(key, signature);
    cases.set(target, ticket);
  }
  return cases;
}

export function sampleMessage() {
  return { ...scope, source: 'SUPPORT', channel: 'MAX_BOT', thread: 'D-8', message: 'M-1',
    state: 'OPEN', staff: 'OP', operation: 'Q-17', opened: '2026-12-20T08:40:00.000Z',
    answered: '2026-12-20T08:42:00.000Z', attachments: [
      { id: 'FILE-1', permitted: true }, { id: 'FILE-2', permitted: false }
    ] };
}

export function teamFixture(events = [sampleMessage(), sampleMessage()]) {
  const tickets = indexCases(events);
  const support = ['cases.read', 'notes.read', 'notes.write', 'tasks.read', 'tasks.write'];
  const management = [...support, 'media.read', 'notes.erase', 'profile.read', 'profile.write',
    'actions.read', 'booking.move', 'booking.cancel', 'level.change', 'tasks.manage', 'audit.read'];
  const staff = new Map();
  function grant(id, team, rights, overrides = {}) {
    staff.set(id, { ...scope, id, team, rights: new Set(rights), channels: ['MAX_BOT'], ...overrides });
  }
  grant('OP', 'SUPPORT', support);
  grant('BACKUP', 'SUPPORT', support);
  grant('LEAD', 'SUPPORT', [...management, 'contact.verify', 'benefit.restore', 'finance.approve', 'finance.review']);
  grant('SECOND', 'STATION', management);
  grant('OTHER', 'SUPPORT', management, { station: 'TEREKHOVO' });
  grant('EXTERNAL', 'SUPPORT', management, { tenant: 'OTHER' });
  grant('COACH', 'SPORT', []);
  grant('ACCOUNTING', 'FINANCE', ['actions.read', 'finance.review']);
  const notes = new Map(), tasks = new Map(), previews = new Map(), receipts = new Map();
  const audit = [], outbox = [];
  let now = '2026-12-20T08:45:00.000Z';
  let auditReady = true;
  const profile = { version: 1, language: 'RU', salutation: 'NEUTRAL', contactRef: 'CONTACT-A', login: 'LOGIN-1' };
  const overridden = new Set();
  let importVersion = 1;
  const proof = { token: 'PROOF-1', contactRef: 'CONTACT-B', until: '2026-12-20T09:00:00.000Z', used: false };
  const targets = new Map([
    ['B-401', { kind: 'BOOKING', before: 'SLOT-1', after: 'SLOT-2', finance: true }],
    ['B-402', { kind: 'BOOKING', before: 'SLOT-3', after: 'SLOT-4' }],
    ['A-7', { kind: 'BENEFIT', before: 'DEBIT-4', after: 'REVERSED', finance: true }],
    ['L-42', { kind: 'RATING', before: 'C', after: 'C+' }],
    ['PAY-1', { kind: 'PAYMENT', before: 'PAID_WITHOUT_SERVICE', after: 'UNDER_REVIEW' }],
    ['LUNDA-1', { kind: 'BOOKING', seller: 'LUNDA' }]
  ].map(([id, t]) => [id, { ...scope, id, version: 1, seller: 'PADLHUB', ...t }]));

  function canSeeCase(user, row) {
    return !!row && matches(row, user) && user.rights.has('cases.read') && user.channels.includes(row.channel);
  }
  function ticketFor(user, id) {
    const row = tickets.get(user.tenant + '/' + id);
    visible(canSeeCase(user, row));
    return row;
  }
  function caseView(user, row) {
    return { ...row, messages: row.messages.map(m => ({
      id: m.id, ...(user.rights.has('media.read') ? { attachments: m.attachments } : {})
    })) };
  }
  const inTeam = (user, team) => user.team === team || user.rights.has('tasks.manage');
  const readableNote = (user, row) => !!row && matches(row, user) &&
    (row.visibility === 'STATION' || row.team === user.team) &&
    canSeeCase(user, tickets.get(user.tenant + '/' + row.ticket));
  const readableTask = (user, row) => !!row && matches(row, user) && inTeam(user, row.team) &&
    canSeeCase(user, tickets.get(user.tenant + '/' + row.ticket));

  function authorizeAction(user, target, action) {
    const spec = actions.get(action);
    requireThat(spec);
    visible(matches(target, user));
    allowed(user.rights.has(spec[1]) && target.kind === spec[0] && target.seller === 'PADLHUB');
    if (target.finance) allowed(user.rights.has('finance.approve'));
    return spec;
  }

  function authorize(user, op, args) {
    const spec = commands.get(op);
    requireThat(spec && args && Object.getPrototypeOf(args) === Object.prototype);
    allowed(user.rights.has(spec[0]));
    requireThat(Object.keys(args).every(k => /^[a-zA-Z]+$/.test(k)) &&
      Object.keys(args).sort().join(' ') === spec[1].split(' ').sort().join(' ') &&
      Object.values(args).every(v => v === null || ['string', 'number'].includes(typeof v)));
    if (['open', 'addNote', 'addTask'].includes(op)) ticketFor(user, args.ticket);
    if (['editNote', 'eraseNote'].includes(op)) visible(readableNote(user, notes.get(args.id)));
    if (['assign', 'transition'].includes(op)) visible(readableTask(user, tasks.get(args.id)));
    if (['queue', 'addTask'].includes(op)) allowed(inTeam(user, args.team));
    if (['addNote', 'editNote', 'eraseNote'].includes(op)) allowed(user.rights.has('notes.read'));
    if (['addTask', 'assign', 'transition'].includes(op)) allowed(user.rights.has('tasks.read'));
    if (op === 'preview') authorizeAction(user, targets.get(args.target), args.action);
    if (op === 'confirm') {
      const plan = previews.get(args.preview);
      visible(plan && matches(plan, user) && plan.actor === user.id);
      authorizeAction(user, targets.get(plan.target), plan.action);
    }
    if (['editProfile', 'contact', 'profile', 'audit'].includes(op)) visible(matches(scope, user));
  }

  function apply(user, op, a) {
    const actor = user.id;
    switch (op) {
      case 'cases':
        return [...tickets.values()].filter(t => canSeeCase(user, t)).map(t => caseView(user, t));
      case 'open': {
        const { thread, channel, source } = ticketFor(user, a.ticket);
        return { source, thread, channel };
      }
      case 'notes':
        requireThat(typeof a.query === 'string' && a.query.length <= 80);
        return [...notes.values()].filter(n => readableNote(user, n))
          .filter(n => !a.query || n.revisions.at(-1).text?.toLowerCase().includes(a.query.toLowerCase()))
          .map(n => ({ ...n, pinned: !n.erased && n.pinUntil !== null && n.pinUntil > now }))
          .sort((x, y) => Number(y.pinned) - Number(x.pinned) || y.id.localeCompare(x.id));
      case 'addNote':
      case 'editNote':
      case 'eraseNote': {
        const create = op === 'addNote';
        if (create) {
          requireThat(['PRICE', 'FOLLOW_UP'].includes(a.kind) && ['TEAM', 'STATION'].includes(a.visibility));
          requireThat(a.pinUntil === null || (time(a.pinUntil) && a.pinUntil > now));
        }
        const note = create ? { ...scope, id: 'N-' + (notes.size + 1), team: user.team, author: actor,
          kind: a.kind, visibility: a.visibility, pinUntil: a.pinUntil, version: 0,
          ticket: a.ticket, object: ticketFor(user, a.ticket).operation, revisions: [] } : notes.get(a.id);
        current(create || (!note.erased && note.version === a.version));
        if (op === 'eraseNote') {
          note.erased = true;
          for (const rev of note.revisions) rev.text = null;
        } else {
          // Deliberately narrow fixture grammar. Real free text requires a separate content policy.
          requireThat(typeof a.text === 'string' && a.text.trim() && a.text.length <= 280 &&
            /^[А-Яа-яЁё ,.!?-]+$/u.test(a.text) && !/парол|токен|секрет|паспорт|телефон|адрес/iu.test(a.text));
        }
        note.revisions.push({ actor, at: now, version: ++note.version, text: note.erased ? null : a.text.trim() });
        notes.set(note.id, note);
        return { id: note.id, version: note.version, author: note.author, state: note.erased ? 'ERASED' : 'INTERNAL' };
      }
      case 'queue':
        return [...tasks.values()].filter(t => t.team === a.team && readableTask(user, t))
          .map(t => ({ ...t, overdue: !closed(t.state) && t.due <= now }))
          .sort((x, y) => Number(y.overdue) - Number(x.overdue) || x.priority - y.priority || x.due.localeCompare(y.due));
      case 'addTask':
      case 'assign':
      case 'transition': {
        const create = op === 'addTask';
        if (create) requireThat(time(a.due) && a.due > now && [1, 2, 3].includes(a.priority));
        const task = create ? { ...scope, id: 'T-' + (tasks.size + 1), team: a.team, author: actor,
          due: a.due, priority: a.priority, ticket: a.ticket, object: ticketFor(user, a.ticket).operation,
          state: 'NEW', version: 0, history: [] } : tasks.get(a.id);
        current(create || task.version === a.version);
        if (op === 'transition') {
          current(transitions[task.state].includes(a.state));
          const reason = { CANCELLED: 'DUPLICATE', RESOLVED: 'VERIFIED', NEW: 'REOPENED' }[a.state] ?? null;
          requireThat(a.reason === reason);
          task.state = a.state;
        } else {
          const person = staff.get(a.assignee);
          allowed(person?.team === task.team && person.rights.has('tasks.write') && readableTask(person, task));
          current(!closed(task.state) && task.assignee !== a.assignee);
          task.assignee = a.assignee;
        }
        task.history.push({ actor, at: now, version: ++task.version, state: task.state,
          assignee: task.assignee, reason: a.reason ?? null });
        tasks.set(task.id, task);
        return { id: task.id, version: task.version, author: task.author, state: task.state };
      }
      case 'profile':
        return { version: profile.version, language: profile.language, salutation: profile.salutation,
          ...(user.rights.has('contact.verify') ? { contactRef: profile.contactRef } : {}) };
      case 'editProfile':
      case 'contact': {
        current(a.version === profile.version);
        requireThat(['CLIENT_REQUEST', 'CORRECTION'].includes(a.reason));
        const field = op === 'contact' ? 'contactRef' : a.field;
        if (op === 'contact') {
          allowed(!proof.used && proof.until > now && a.proof === proof.token && a.contactRef === proof.contactRef);
          proof.used = true;
          profile.contactRef = a.contactRef;
        } else {
          requireThat((field === 'language' && ['RU', 'EN'].includes(a.value)) ||
            (field === 'salutation' && ['FORMAL', 'NEUTRAL'].includes(a.value)));
          profile[field] = a.value;
        }
        overridden.add(field);
        return { id: user.customer, field, version: ++profile.version };
      }
      case 'preview': {
        const target = targets.get(a.target);
        const [, , owner, consequence] = authorizeAction(user, target, a.action);
        current(!target.pending && !target.done);
        const plan = { ...scope, id: 'P-' + (previews.size + 1), actor, target: a.target, action: a.action,
          owner, consequence, version: target.version, before: target.before,
          after: a.action === 'CANCEL' ? 'CANCELLED' : target.after,
          financialReview: !!target.finance, chargeAllowed: false,
          until: new Date(Date.parse(now) + 60000).toISOString() };
        previews.set(plan.id, plan);
        return plan;
      }
      case 'confirm': {
        requireThat(['CLIENT_REQUEST', 'CORRECTION'].includes(a.reason));
        const plan = previews.get(a.preview);
        const target = targets.get(plan.target);
        current(!target.pending && !target.done && now < plan.until && target.version === plan.version);
        // Model the owner's inbox only. No business effect is performed in the customer module.
        const id = 'OP-' + (outbox.length + 1);
        outbox.push({ id, owner: plan.owner, target: plan.target, action: plan.action, until: plan.until,
          expectedVersion: plan.version, after: plan.after, actor, reason: a.reason });
        target.pending = id;
        return { id, status: 202, owner: plan.owner, state: 'RECONCILE' };
      }
      case 'audit':
        return audit.filter(e => matches(e, user));
    }
  }

  function run(actor, op, args = {}, key) {
    const user = staff.get(actor);
    const entry = { request: 'R-' + (audit.length + 1), at: now, actor: user?.id ?? null,
      operation: commands.has(op) ? op : 'UNKNOWN', tenant: user?.tenant ?? null,
      station: user?.station ?? null, customer: user?.customer ?? null };
    requireThat(auditReady, 503, 'AUDIT_UNAVAILABLE');
    try {
      requireThat(user, 401, 'SESSION_REQUIRED');
      authorize(user, op, args);
      const change = mutations.has(op);
      if (change) requireThat(code(key));
      else requireThat(key === undefined);
      const receiptKey = [user.tenant, actor, op, key].join('/');
      const prior = change && receipts.get(receiptKey);
      if (prior) current(prior.digest === fingerprint(args));
      const result = prior ? prior.result : apply(user, op, args);
      if (change && !prior) receipts.set(receiptKey, { digest: fingerprint(args), result });
      entry.decision = prior ? 'REPLAY' : 'ALLOWED';
      entry.object = result.id ?? result.thread ?? user.customer;
      if (change) {
        entry.reason = args.reason ?? op;
        entry.before = args.version ?? null;
        entry.after = result.version ?? null;
        entry.field = result.field ?? null;
      }
      return structuredClone(result);
    } catch (error) {
      entry.decision = 'DENIED';
      entry.status = error.status ?? 422;
      throw error;
    } finally {
      audit.push(entry);
    }
  }

  // Test harness, deliberately separate from run(). Never exposed to an application.
  const owner = {
    advance(instant) { requireThat(time(instant) && instant >= now); now = instant; },
    revoke(actor, right) { staff.get(actor).rights.delete(right); },
    signOut(actor) { staff.delete(actor); },
    changeChannel(actor) { staff.get(actor).channels = ['TG_BOT']; },
    disableAudit() { auditReady = false; },
    importProfile(version, language) {
      requireThat(Number.isSafeInteger(version) && ['EN', 'RU'].includes(language));
      if (version <= importVersion) return 'STALE';
      importVersion = version;
      if (overridden.has('language')) return 'LOCAL_OVERRIDE';
      profile.language = language;
      profile.version++;
      return 'IMPORTED';
    },
    revise(id) { targets.get(id).version++; },
    dispatch(id) {
      // The simulated worker checks the actual initiator again, not a stored permission snapshot.
      const job = outbox.find(j => j.id === id);
      visible(job);
      const target = targets.get(job.target);
      const actor = staff.get(job.actor);
      requireThat(auditReady, 503, 'AUDIT_UNAVAILABLE');
      const entry = { ...scope, request: 'R-' + (audit.length + 1), at: now, actor: job.actor,
        operation: 'DISPATCH', object: job.target, reason: job.reason, decision: 'DENIED' };
      try {
        allowed(actor?.rights.has('actions.read'));
        authorizeAction(actor, target, job.action);
        if (job.sent) {
          entry.decision = 'REPLAY';
          return id;
        }
        current(target.pending === id && target.version === job.expectedVersion && now < job.until);
        job.sent = now;
        entry.decision = 'ALLOWED';
        return id;
      } finally {
        audit.push(entry);
      }
    },
    reconcile(id) {
      const job = outbox.find(j => j.id === id);
      visible(job);
      const target = targets.get(job.target);
      current(job.sent && target.pending === id && target.version === job.expectedVersion);
      target.pending = null;
      target.done = true;
      target.version++;
    },
    jobs() { return structuredClone(outbox); },
    deliveries() { return structuredClone(outbox.filter(job => job.sent)); },
    // Separate projections. No spread of a staff workspace into non-staff recipients.
    projections() {
      return {
        cabinet: { customer: scope.customer, language: profile.language, login: profile.login },
        reply: { source: 'SUPPORT', thread: 'D-8' },
        marketing: { language: profile.language },
        trainer: { participant: scope.customer }
      };
    }
  };
  return { run, owner };
}
