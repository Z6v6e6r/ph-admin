// Offline only. No application bootstrap, automatic URI fallback, enqueue or ACK.
import { closeSync, existsSync, fstatSync, fsyncSync, lstatSync, openSync, readFileSync, writeFileSync, constants } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { createHash } from 'node:crypto';
import { parseArgs } from 'node:util';
import { pathToFileURL } from 'node:url';
import { BSON, MongoClient } from 'mongodb';

const routes = {
  web: ['LK_WEB_MESSENGER', 'LK_ACADEMY_WEB_MESSENGER'],
  max: ['MAX_BOT', 'MAX_ACADEMY_BOT']
};
const read = { readPreference: 'primary', readConcern: { level: 'majority' }, maxTimeMS: 30000 };
const iso = value => typeof value === 'string' && Number.isFinite(Date.parse(value))
  && new Date(value).toISOString() === value;
const key = value => typeof value === 'string' && value.trim().length > 0;
const hash = () => createHash('sha256');
const digest = doc => hash().update(BSON.serialize(doc)).digest('hex');
class Stop extends Error {}
function check(ok, code) { if (!ok) throw new Stop(code); }

export function options(args) {
  const string = { type: 'string' }, flag = { type: 'boolean' };
  const { values: v, tokens } = parseArgs({ args, tokens: true, options: {
    db: string, scope: string, before: string, 'dry-run': flag, apply: flag, plan: string,
    drained: flag, 'snapshot-dir': string, restore: flag, 'pre-cutover': flag, 'history-only': flag, 'hold-max': flag
  } });
  check(tokens.length === Object.keys(v).length, 'DUPLICATE_ARGUMENT');
  check(/^[A-Za-z0-9_-]{1,63}$/.test(v.db ?? '') && !['admin', 'config', 'local'].includes(v.db)
    && Object.hasOwn(routes, v.scope) && iso(v.before) && Date.parse(v.before) <= Date.now(), 'TARGET_OR_CUTOFF');
  if (v.plan || v.apply || v.restore || v['snapshot-dir']) {
    check(/^[a-f0-9]{64}$/.test(v.plan ?? '') && isAbsolute(v['snapshot-dir'] ?? ''), 'SNAPSHOT_REQUIRED');
  }
  if (v.apply || v.restore) {
    check(!v['dry-run'] && !!v.apply !== !!v.restore && v.drained && !!v.restore === !!v['pre-cutover']
      && !!v['history-only'] === (v.scope === 'web') && !!v['hold-max'] === (v.scope === 'max'), 'APPLY_GUARDS');
  } else check(!v.drained && !v['pre-cutover'] && !v['history-only'] && !v['hold-max'], 'DRY_RUN_FLAGS');
  return v;
}

function classify(row, scope, before) {
  if (!routes[scope].includes(row.connector) || !['PENDING', 'LEASED'].includes(row.status)) return 'blocked';
  if (!iso(row.createdAt)) return 'blocked';
  if (key(row.supportMessageId)) {
    if (scope === 'web' && (row.id !== 'lk-' + row.supportMessageId ||
        !Number.isSafeInteger(row.messageRevision) || row.messageRevision < 0)) return 'blocked';
    return 'linked';
  }
  if (row.createdAt >= before) return 'recentUnbound';
  if (!key(row.id) || !key(row.dialogId) || !key(row.clientId) || row.id.startsWith('lk-')
    || ['supportMessageId', 'messageRevision', 'leaseToken', 'lastReceipt', 'providerMessageId',
      'terminalReason', 'outboxMigration'].some(k => Object.hasOwn(row, k))
    || (row.meta !== undefined && (!row.meta || typeof row.meta !== 'object' || Array.isArray(row.meta)))
    || ['legacyMaxRestartCustody', 'maxOutboxProtocol'].some(k => Object.hasOwn(row.meta ?? {}, k))) return 'blocked';
  if (row.status === 'PENDING' && row.attempts === 0 && row.leasedUntil == null &&
      row.lastError == null && !Object.hasOwn(row.meta ?? {}, 'legacyMaxLeaseId')) return 'pending';
  if (scope === 'max' && row.status === 'LEASED' && Number.isSafeInteger(row.attempts) && row.attempts > 0
      && iso(row.leasedUntil) && row.leasedUntil < before) return 'expired';
  return 'blocked';
}


function migrated(row, scope, plan) {
  const next = { ...row, status: 'FAILED', outboxMigration: { version: 1, plan, preimage: digest(row) } };
  delete next.leasedUntil;
  if (scope === 'web') {
    for (const field of ['attachments', 'format', 'meta', 'lastError']) delete next[field];
    next.text = '';
    next.terminalReason = 'LEGACY_LK_HISTORY_ONLY';
  } else {
    // Legacy startup rejects receipt-v1 fields, including terminalReason.
    next.lastError = row.status === 'LEASED' ? 'DELIVERY_UNKNOWN' : 'LEGACY_PENDING_HELD';
    next.meta = { ...row.meta, legacyMaxRestartCustody: { version: 1, reason: next.lastError } };
  }
  return next;
}

// Exact BSON frames, readable only by the operator. Never overwrite an existing backup.
const maxBytes = 96 * 1024 * 1024;
function snapshot(v, target, originals) {
  const dir = v['snapshot-dir'];
  const stat = lstatSync(dir);
  check(stat.isDirectory() && stat.uid === process.getuid() && !(stat.mode & 0o077), 'PRIVATE_DIRECTORY_REQUIRED');
  const path = join(dir, v.plan + '.bson');
  const header = BSON.serialize({ target, plan: v.plan });
  if (!existsSync(path)) {
    check(v.apply && originals, 'SNAPSHOT_MISSING');
    const fd = openSync(path, 'wx', 0o600);
    try {
      writeFileSync(fd, header);
      for (const bytes of originals) writeFileSync(fd, bytes);
      fsyncSync(fd);
    } finally { closeSync(fd); }
    const parent = openSync(dir, 'r');
    try { fsyncSync(parent); } finally { closeSync(parent); }
  }
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = fstatSync(fd);
    check(info.isFile() && info.nlink === 1 && info.uid === process.getuid() &&
      !(info.mode & 0o077) && info.size <= maxBytes + header.length, 'UNSAFE_SNAPSHOT');
    const bytes = readFileSync(fd);
    check(bytes.subarray(0, header.length).equals(header), 'SNAPSHOT_TARGET_MISMATCH');
    const frames = [];
    for (let i = header.length; i < bytes.length;) {
      const n = bytes.readInt32LE(i);
      check(n >= 5 && i + n <= bytes.length, 'TRUNCATED_SNAPSHOT');
      frames.push(bytes.subarray(i, i + n));
      i += n;
    }
    return frames;
  } finally { closeSync(fd); }
}

// This can disprove completeness. It cannot prove delivery or associate a command by similarity.
async function history(db, groups, h) {
  const ids = [...new Set([...groups.values()].map(g => g.dialogId))].sort();
  for (let i = 0; i < ids.length; i += 250) {
    const part = ids.slice(i, i + 250);
    const dialogs = db.collection('support_dialogs').find({ id: { $in: part } },
      { ...read, projection: { id: 1, clientId: 1, connectors: 1 }, sort: { _id: 1 } });
    for await (const d of dialogs) {
      for (const route of routes.web) {
        const group = groups.get(JSON.stringify([route, d.id, d.clientId]));
        if (group && Array.isArray(d.connectors) && d.connectors.includes(route)) {
          group.dialogs++;
          h.update(digest(d));
        }
      }
    }
    const messages = db.collection('support_messages').find({ dialogId: { $in: part },
      connector: { $in: routes.web }, direction: 'OUTBOUND' }, { ...read, sort: { _id: 1 } });
    for await (const m of messages) {
      const group = groups.get(JSON.stringify([m.connector, m.dialogId, m.clientId]));
      if (group) {
        if (!m.webOutboxBound && !m.deleted) group.found++;
        h.update(digest(m));
      }
    }
  }
  return [...groups.values()].filter(g => g.dialogs !== 1 || g.found < g.required).length;
}

async function identity(db, q, v) {
  const [info] = await db.listCollections({ name: q.collectionName }, { maxTimeMS: 5000 }).toArray();
  check(info?.info?.uuid && info.type === 'collection' && !info.options?.collation, 'COLLECTION_REQUIRED');
  check((await q.indexes({ maxTimeMS: 5000 })).some(i => i.unique && !i.sparse && !i.partialFilterExpression
    && i.key.id === 1 && Object.keys(i.key).length === 1), 'UNIQUE_ID_REQUIRED');
  return JSON.stringify([1, q.namespace, info.info.uuid.toString('hex'), v.scope, v.before]);
}

async function inventory(db, q, v, target, saved) {
  const h = hash().update(target);
  const counts = { pending: 0, expired: 0, blocked: 0, linked: 0, recentUnbound: 0 };
  const originals = [], changed = [], groups = new Map();
  let size = 0, alreadyModified = 0;
  const active = { connector: { $in: routes[v.scope] }, status: { $in: ['PENDING', 'LEASED'] } };
  const filter = v.plan ? { $or: [active, { 'outboxMigration.plan': v.plan }] } : active;
  const cursor = q.find(filter, { ...read, raw: true, sort: { _id: 1 }, hint: '_id_', batchSize: 250 });
  for await (const raw of cursor) {
    const current = BSON.deserialize(raw);
    const done = !!v.plan && current.outboxMigration?.plan === v.plan;
    const bytes = done ? saved?.[originals.length] : raw;
    check(bytes, 'SNAPSHOT_MISSING');
    const row = done ? BSON.deserialize(bytes) : current;
    const kind = classify(row, v.scope, v.before);
    counts[kind]++;
    h.update(kind).update(bytes);
    if (kind === 'pending' || kind === 'expired') {
      size += bytes.length;
      check(size <= maxBytes && originals.length < 100000 && BSON.serialize(row).equals(bytes), 'LIMIT_OR_BSON_TYPE');
      if (saved) check(bytes.equals(saved[originals.length] ?? Buffer.alloc(0)), 'SNAPSHOT_CHANGED');
      if (done) {
        check(BSON.serialize(migrated(row, v.scope, v.plan)).equals(raw), 'POSTIMAGE_CHANGED');
        alreadyModified++;
      }
      changed.push(done);
      originals.push(bytes);
      if (v.scope === 'web') {
        const k = JSON.stringify([row.connector, row.dialogId, row.clientId]);
        if (!groups.has(k)) groups.set(k, { dialogId: row.dialogId, required: 0, found: 0, dialogs: 0 });
        groups.get(k).required++;
      }
    } else check(!done, 'INVALID_POSTIMAGE');
  }
  if (saved) check(saved.length === originals.length, 'SNAPSHOT_COUNT_MISMATCH');
  const missingHistory = await history(db, groups, h);
  const plan = h.digest('hex');
  if (v.plan) check(plan === v.plan, 'PLAN_CHANGED');
  return { originals, changed, report: { scope: v.scope, before: v.before, counts, dialogs: groups.size,
    missingHistory, planned: originals.length, alreadyModified, remaining: originals.length - alreadyModified, plan } };
}

export async function migrate(db, args) {
  const v = options(args);
  check(db.databaseName === v.db, 'DB_MISMATCH');
  const q = db.collection('support_outbox');
  const target = await identity(db, q, v);
  const first = await inventory(db, q, v, target, null).catch(async error => {
    if (error.message !== 'SNAPSHOT_MISSING' || !v.plan) throw error;
    return inventory(db, q, v, target, snapshot(v, target));
  });
  const mode = v.apply ? 'apply' : v.restore ? 'restore' : 'dry-run';
  const { counts, missingHistory } = first.report;
  if (mode === 'dry-run' && !v.plan) return { mode, ...first.report, modified: 0 };
  check(!counts.blocked && !counts.recentUnbound && !missingHistory, 'AMBIGUOUS_COMMANDS');
  const saved = snapshot(v, target, first.originals);
  const verified = await inventory(db, q, v, target, saved);
  if (mode === 'dry-run') return { mode, ...verified.report, modified: 0 };
  let modified = 0;
  for (let i = 0; i < saved.length; i += 100) {
    const operations = [];
    for (let j = i; j < Math.min(saved.length, i + 100); j++) {
      if (verified.changed[j] === !!v.apply) continue;
      const row = BSON.deserialize(saved[j]);
      const next = migrated(row, v.scope, v.plan);
      const [expected, replacement] = v.restore ? [next, row] : [row, next];
      operations.push({ replaceOne: { filter: { _id: row._id,
        $expr: { $eq: ['$$ROOT', { $literal: expected }] } }, replacement } });
    }
    if (!operations.length) continue;
    const result = await q.bulkWrite(operations, { ordered: true, timeoutMS: 30000, writeConcern: { w: 'majority', j: true } });
    check(result.modifiedCount === operations.length, 'PARTIAL_BATCH');
    modified += result.modifiedCount;
  }
  check(await identity(db, q, v) === target, 'TARGET_CHANGED');
  const after = await inventory(db, q, v, target, saved);
  check(after.report.alreadyModified === (v.apply ? saved.length : 0), 'VERIFY_FAILED');
  return { mode, ...after.report, modified };
}

async function main() {
  const args = process.argv.slice(2);
  const v = options(args);
  check(process.env.SUPPORT_MIGRATION_URI, 'MIGRATION_URI_REQUIRED');
  const client = new MongoClient(process.env.SUPPORT_MIGRATION_URI, {
    appName: 'support-outbox-migrate', maxPoolSize: 2, serverSelectionTimeoutMS: 5000,
    retryWrites: false, retryReads: false
  });
  try {
    await client.connect();
    console.log(JSON.stringify(await migrate(client.db(v.db), args)));
  } finally { await client.close(); }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(error => {
    console.error(JSON.stringify({ error: error instanceof Stop ? error.message : 'INVALID_ARGS_OR_DB_ERROR',
      recovery: 'Keep workers stopped. Check state and run dry-run again before any retry.' }));
    process.exitCode = 1;
  });
}
