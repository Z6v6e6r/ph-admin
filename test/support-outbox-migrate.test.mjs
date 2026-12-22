import { mkdtempSync, rmSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { MongoClient } from 'mongodb';
import { migrate, options } from '../scripts/support-outbox-migrate.mjs';

let dir = '/unused';
const dbName = 'migration_' + randomUUID().replaceAll('-', '');
const before = '2026-01-01T00:00:00.000Z';
const args = (scope, plan) => ['--scope', scope, '--db', dbName, '--before', before,
  ...(plan ? ['--apply', '--drained', '--snapshot-dir', dir, scope === 'web' ? '--history-only' : '--hold-max', '--plan', plan] : [])];
const web = 'LK_WEB_MESSENGER', max = 'MAX_BOT';
const legacy = (connector, patch = {}) => ({ id: randomUUID(), clientId: randomUUID(), dialogId: randomUUID(),
  createdAt: '2025-11-01T00:00:00.000Z', status: 'PENDING', connector, attempts: 0,
  text: 'synthetic original', meta: { formattedText: 'synthetic original' }, ...patch });

test('offline guards and explicit target', () => {
  const valid = args('web', 'a'.repeat(64));
  for (const arg of ['--apply', '--drained', '--snapshot-dir', '--history-only']) {
    assert.throws(() => options(valid.filter(v => v !== arg)));
  }
  for (const extra of ['--hold-max', '--dry-run', '--apply', '--force']) assert.throws(() => options([...valid, extra]));
  for (const scope of ['all', 'constructor', '']) assert.throws(() => options(args(scope)));
  assert.throws(() => options([...args('web').slice(0, -1), '2100-01-01T00:00:00.000Z']));
});

test('standalone Mongo: inventory, CAS, recovery and legacy quarantine', async () => {
  const uri = process.env.TEST_OUTBOX_URI;
  assert.match(uri ?? '', /^mongodb:\/\/127\.0\.0\.1:\d+$/);
  const c = await MongoClient.connect(uri, { serverSelectionTimeoutMS: 3000 });
  dir = mkdtempSync(join(tmpdir(), 'support-migration-'));
  const db = c.db(dbName), q = db.collection('support_outbox');
  const run = (scope, plan) => migrate(db, args(scope, plan));
  try {
    await assert.rejects(run('web'), /COLLECTION_REQUIRED/);
    const item = legacy(web, { attachments: [{ name: 'synthetic original' }] });
    const retained = [legacy(web, { status: 'SENT' }), legacy(max, { status: 'FAILED' }),
      legacy(web, { supportMessageId: 'message', messageRevision: 0, id: 'lk-message' }),
      legacy('TG_BOT')];
    const held = [legacy(max), legacy('MAX_ACADEMY_BOT', { status: 'LEASED', attempts: 1,
      leasedUntil: '2025-12-01T00:00:00.000Z', meta: { legacyMaxLeaseId: randomUUID() } })];
    const second = legacy('LK_ACADEMY_WEB_MESSENGER');
    await q.insertMany([item, second, ...retained, ...held]);
    await assert.rejects(run('web'), /UNIQUE_ID_REQUIRED/);
    await q.createIndex({ id: 1 }, { unique: true });
    const snapshot = () => q.find().sort({ _id: 1 }).toArray();
    const incomplete = await run('web');
    assert.equal(incomplete.missingHistory, 2);
    await assert.rejects(run('web', incomplete.plan), /AMBIGUOUS_COMMANDS/);
    for (const { dialogId, clientId, connector } of [item, second]) {
      await db.collection('support_dialogs').insertOne({ id: dialogId, clientId, connectors: [connector] });
      await db.collection('support_messages').insertOne({ id: randomUUID(), dialogId, clientId, connector, direction: 'OUTBOUND' });
    }
    const future = legacy(web, { createdAt: before });
    await q.insertOne(future);
    const cutoff = await run('web');
    assert.equal(cutoff.counts.recentUnbound, 1);
    await assert.rejects(run('web', cutoff.plan), /AMBIGUOUS_COMMANDS/);
    await q.deleteOne({ id: future.id });
    const raw = await snapshot();
    const dry = await run('web');
    assert.deepEqual(dry.counts, { pending: 2, expired: 0, blocked: 0, linked: 1, recentUnbound: 0 });
    assert.equal(dry.modified, 0);
    assert.deepEqual(await snapshot(), raw);
    assert(!JSON.stringify(dry).includes(item.id) && !JSON.stringify(dry).includes(item.text));
    await assert.rejects(run('max', dry.plan), /PLAN_CHANGED/);
    const ambiguous = [{ attempts: 1 }, { messageRevision: 0 }, { status: 'LEASED' }, { supportMessageId: null },
      { id: 'lk-unbound' }, { leaseToken: null }, { createdAt: null }, { meta: { legacyMaxRestartCustody: {} } }];
    const bad = await q.insertMany(ambiguous.map(patch => legacy(web, patch)));
    const blocked = await run('web');
    assert.equal(blocked.counts.blocked, ambiguous.length);
    await assert.rejects(run('web', blocked.plan), /AMBIGUOUS_COMMANDS/);
    await q.deleteMany({ _id: { $in: Object.values(bad.insertedIds) } });
    await q.updateOne({ id: item.id }, { $set: { text: 'changed' } });
    await assert.rejects(run('web', dry.plan), /PLAN_CHANGED/);
    assert.equal((await q.findOne({ id: item.id })).status, 'PENDING');
    const pending = await run('web');
    // Simulate a competing lease between reread and write. The unrelated write can commit.
    const realWrite = q.bulkWrite.bind(q);
    const originalItem = await q.findOne({ id: item.id });
    q.bulkWrite = async (...params) => {
      await q.updateOne({ id: item.id }, { $set: { status: 'LEASED', attempts: 1 } });
      return realWrite(...params);
    };
    const concurrent = { databaseName: dbName, listCollections: db.listCollections.bind(db),
      collection: n => n === 'support_outbox' ? q : db.collection(n) };
    try {
      await assert.rejects(migrate(concurrent, args('web', pending.plan)), /PARTIAL_BATCH/);
    } finally { q.bulkWrite = realWrite; }
    assert.equal((await q.findOne({ id: item.id })).status, 'LEASED');
    assert.equal((await run('web')).counts.blocked, 1);
    // Fixture reconciliation from the known preimage, never part of the migration.
    await q.replaceOne({ id: item.id }, originalItem);
    const retry = await migrate(db, [...args('web'), '--dry-run', '--plan', pending.plan, '--snapshot-dir', dir]);
    assert.equal(retry.remaining, 1);
    assert.equal(retry.alreadyModified, 1);
    assert.equal((await run('web', pending.plan)).modified, 1);
    assert.equal((await run('web', pending.plan)).modified, 0);
    const restore = [...args('web', pending.plan).filter(a => a !== '--apply'), '--restore', '--pre-cutover'];
    await assert.rejects(migrate(db, restore.slice(0, -1)), /APPLY_GUARDS/);
    const backup = join(dir, pending.plan + '.bson');
    const data = readFileSync(backup);
    writeFileSync(backup, data.subarray(0, -3));
    await assert.rejects(migrate(db, restore), /TRUNCATED_SNAPSHOT/);
    writeFileSync(backup, data);
    assert.equal((await migrate(db, restore)).modified, 2);
    assert.deepEqual(await q.findOne({ id: item.id }), originalItem);
    assert.deepEqual(await q.findOne({ id: second.id }), second);
    assert.equal((await run('web', pending.plan)).modified, 2);
    await db.collection('support_messages').updateOne({ dialogId: item.dialogId }, { $set: { revision: 1 } });
    await assert.rejects(migrate(db, restore), /PLAN_CHANGED/);
    const archived = await q.findOne({ id: item.id });
    assert.equal(archived.status, 'FAILED');
    assert.equal(archived.terminalReason, 'LEGACY_LK_HISTORY_ONLY');
    assert(!JSON.stringify(archived).includes('synthetic original'));
    assert.equal(archived.outboxMigration.plan, retry.plan);
    assert.deepEqual(await q.find({ connector: { $in: [max, 'MAX_ACADEMY_BOT'] }, status: { $ne: 'FAILED' } }).sort({ _id: 1 }).toArray(), held);
    const lease = legacy(max, { status: 'LEASED', attempts: 1, leasedUntil: before });
    await q.insertOne(lease);
    const unsafe = await run('max');
    await assert.rejects(run('max', unsafe.plan), /AMBIGUOUS_COMMANDS/);
    await q.deleteOne({ id: lease.id });
    const plan = await run('max');
    assert.equal(plan.counts.expired, 1);
    assert.equal((await run('max', plan.plan)).modified, 2);
    for (const row of held) {
      const after = await q.findOne({ id: row.id });
      assert.equal(after.status, 'FAILED');
      assert.equal(after.meta.legacyMaxRestartCustody.reason, row.attempts ? 'DELIVERY_UNKNOWN' : 'LEGACY_PENDING_HELD');
      assert(!('terminalReason' in after || 'leasedUntil' in after));
    }
    const final = await snapshot();
    for (const scope of ['web', 'max']) {
      const empty = await run(scope);
      assert.equal(empty.planned, 0);
      assert.equal((await run(scope, empty.plan)).modified, 0);
    }
    assert.deepEqual(await snapshot(), final);
    for (const row of retained) assert.deepEqual(await q.findOne({ id: row.id }), row);
  } finally { await db.dropDatabase(); await c.close(); rmSync(dir, { recursive: true }); }
});
