import * as assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { MongoClient } from 'mongodb';
import { RA_BOOST_AMOUNT_MINOR, RA_BOOST_PRODUCT_ID } from '../src/subscriptions/ra-boost';
import { raBoostBindingKey } from '../src/subscriptions/ra-boost-runtime.service';
import type { RaBoostWriterBinding } from '../src/subscriptions/ra-boost-writer.service';
import { RA_BOOST_REPEAT_DISPATCH_INDEX, RA_BOOST_WRITER_INDEXES, SubscriptionsRepository } from '../src/subscriptions/subscriptions.repository';

const uri = process.env.RA_BOOST_TEST_MONGO_URI;
const now = '2026-12-02T09:00:00.000Z';
const tenantId = 'tenant-fixture';
const clientRefHash = 'buyer-hash-fixture';

function intent(purchaseKey: string): RaBoostWriterBinding {
  const _id = raBoostBindingKey(tenantId, clientRefHash, purchaseKey);
  return { _id, tenantId, clientRefHash, purchaseKey, payment: null, instance: null, receipt: null,
    intent: { intentId: _id, purchaseKey, purchasedAt: now, providerProductId: RA_BOOST_PRODUCT_ID,
      productAmountMinor: RA_BOOST_AMOUNT_MINOR, activity: {
        tenantId, providerClientId: 'buyer-fixture', exerciseId: 'exercise-fixture', startsAt: '2026-12-03T11:00:00.000Z',
        bookingKind: 'GROUP_TRAINING' } },
    writer: { revision: 1, createdAt: now, action: 'BOOK_GROUP_TRAINING', stationId: 'station-fixture',
      directionId: 7291, typeId: 839, sourceTransactionId: null, paymentDispatchStartedAt: now, claim: null } };
}

test('real Mongo exact indexes and majority CAS survive connection replacement', async () => {
  assert.ok(uri && /^mongodb:\/\/127\.0\.0\.1:\d+\//.test(uri), 'requires disposable loopback Mongo');
  const pool = await Promise.all([MongoClient.connect(uri), MongoClient.connect(uri)]);
  const name = 'ra_boost_fixture_' + randomUUID().replaceAll('-', '');
  const site = pool[0].db(name);
  // Wire the disposable Mongo connection directly. The writer has separate index readiness from other CUP routes.
  const repo = (client: MongoClient): SubscriptionsRepository => Object.assign(new SubscriptionsRepository(), { db: client.db(name) });
  const first = repo(pool[0]), peer = repo(pool[1]);
  const collection = 'subscription_ra_boost_intents';
  try {
    const rows = await site.createCollection<RaBoostWriterBinding>(collection);
    await assert.rejects(first.verifyRaBoostWriterIndexes());
    await rows.createIndexes(RA_BOOST_WRITER_INDEXES);
    await first.verifyRaBoostWriterIndexes();
    const row = intent('purchase-one');
    const insert = await Promise.all([first.insertRaBoostIntent(row), peer.insertRaBoostIntent(row)]);
    assert.deepEqual(insert.sort(), [false, true]);
    assert.equal(await peer.readRaBoostRuntimeBinding(row._id, tenantId, 'other-owner'), null);
    const dispatch = await Promise.all([
      first.advanceRaBoostIntent(row, { 'writer.sourceTransactionId': 'one-transaction' }),
      peer.advanceRaBoostIntent(row, { 'writer.sourceTransactionId': 'one-transaction' })
    ]);
    assert.deepEqual(dispatch.sort(), [false, true]);
    const duplicate = intent('purchase-two');
    assert.equal(await first.insertRaBoostIntent(duplicate), true);
    assert.equal(await peer.advanceRaBoostIntent(duplicate, { 'writer.sourceTransactionId': 'one-transaction' }), false);
    await pool[1].close();
    const reopened = await MongoClient.connect(uri);
    try {
      const restored = repo(reopened);
      const stored = await restored.readRaBoostRuntimeBinding(row._id, tenantId, clientRefHash);
      assert.deepEqual(stored?.intent.activity, row.intent.activity);
      assert.equal(stored?.writer?.sourceTransactionId, 'one-transaction');
      assert.equal(stored?.writer?.revision, 2);
      assert.equal(await restored.advanceRaBoostIntent(row, { 'writer.sourceTransactionId': 'replacement' }), false);
      const claim = { operationId: 'operation-fixture', targetKey: 'same-target', claimedAt: now,
        visitsConsumed: 0, priorBookingIds: [], priceEvidenceRef: 'price-fixture' };
      assert.equal(await restored.advanceRaBoostIntent({ ...row, writer: stored!.writer! }, { 'writer.claim': claim }), true);
      assert.equal(await first.advanceRaBoostIntent(duplicate, { 'writer.claim': claim }), false);
    } finally { await reopened.close(); }
  } finally { await site.dropDatabase(); await Promise.all(pool.map(client => client.close())); }
});

test('RB-05 accepts at most one buyer-wide unresolved dispatch from different intents', async () => {
  assert.ok(uri && /^mongodb:\/\/127\.0\.0\.1:\d+\//.test(uri));
  const client = await MongoClient.connect(uri);
  const db = client.db('ra_boost_rb05_fixture_' + randomUUID().replaceAll('-', ''));
  try {
    const rows = await db.createCollection<RaBoostWriterBinding>('subscription_ra_boost_intents');
    const repo: SubscriptionsRepository = Object.assign(new SubscriptionsRepository(), { db });
    await assert.rejects(repo.verifyRaBoostRepeatDispatchIndex());
    await rows.createIndexes([RA_BOOST_REPEAT_DISPATCH_INDEX]);
    await repo.verifyRaBoostRepeatDispatchIndex();
    const first = intent('purchase-one'), second = intent('purchase-two');
    first.writer.paymentDispatchStartedAt = null;
    second.writer.paymentDispatchStartedAt = null;
    await rows.insertMany([first, second]);
    const claim = (row: RaBoostWriterBinding) => repo.advanceRaBoostIntent(row, {
      'writer.repeatDispatchKey': clientRefHash, 'writer.repeatCheckExpiresAt': '2026-12-02T09:00:30.000Z'
    });
    assert.deepEqual((await Promise.all([claim(first), claim(second)])).sort(), [false, true]);
    const received = await rows.findOne({ 'writer.repeatDispatchKey': clientRefHash });
    assert.ok(received);
    assert.equal(await repo.advanceRaBoostIntent(received, { 'writer.paymentDispatchStartedAt': now }), false);
    assert.equal((await rows.findOne({ _id: received._id }))?.writer.paymentDispatchStartedAt, null);
    await repo.clearExpiredRaBoostRepeatCheck(tenantId, clientRefHash, '2026-12-02T09:00:29.000Z');
    assert.equal(await rows.countDocuments({ 'writer.repeatDispatchKey': clientRefHash }), 1);
    await repo.clearExpiredRaBoostRepeatCheck(tenantId, clientRefHash, '2026-12-02T09:00:30.000Z');
    assert.equal(await rows.countDocuments({ 'writer.repeatDispatchKey': clientRefHash }), 0);
    assert.equal(await repo.advanceRaBoostIntent(received, { 'writer.paymentDispatchStartedAt': now }), false);
    const reloaded = await rows.findOne({ _id: received._id });
    assert.ok(reloaded);
    assert.equal(await repo.advanceRaBoostIntent(reloaded, {
      'writer.repeatDispatchKey': clientRefHash, 'writer.repeatCheckExpiresAt': new Date(Date.now() + 60_000).toISOString()
    }), true);
    const locked = await rows.findOne({ _id: received._id });
    assert.ok(locked);
    assert.equal(await repo.advanceRaBoostIntent(locked, { 'writer.paymentDispatchStartedAt': now }), true);
    await repo.clearExpiredRaBoostRepeatCheck(tenantId, clientRefHash, '2026-12-02T09:01:00.000Z');
    assert.equal(await rows.countDocuments({ 'writer.repeatDispatchKey': clientRefHash }), 1);
    assert.equal((await repo.readRaBoostDispatchHistory(tenantId, clientRefHash)).length, 1);
    assert.equal((await repo.readRaBoostDispatchHistory(tenantId, 'foreign-buyer')).length, 0);
  } finally { await db.dropDatabase(); await client.close(); }
});
