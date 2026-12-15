import 'reflect-metadata';
import { vivaCallbackBinding } from '../src/support/support-viva-callback';
import * as assert from 'node:assert/strict';
import { test } from 'node:test';
import { MongoClient } from 'mongodb';
import { SupportController } from '../src/support/support.controller';
import { SupportService } from '../src/support/support.service';
import { SupportPersistenceService } from '../src/support/support-persistence.service';
import { MaxSupportConnectorAdapter } from '../src/support/connectors/max-support.connector';
import { MaxAcademySupportConnectorAdapter } from '../src/support/connectors/max-academy-support.connector';
import { WebSupportConnectorAdapter } from '../src/support/connectors/web-support.connector';
import { WebAcademySupportConnectorAdapter } from '../src/support/connectors/web-academy-support.connector';
import { WebPromoSupportConnectorAdapter } from '../src/support/connectors/web-promo-support.connector';
import { SupportConnectorRegistry } from '../src/support/connectors/support-connector.registry';
import { SupportConnectorRoute, SupportMessageDirection, SupportMessageKind } from '../src/support/support.types';

const fixture = process.env.R3_ISOLATED_MONGO;
const url = fixture && new URL(fixture);
if (url) assert.match(url.href, /^mongodb:\/\/127\.0\.0\.1:\d+\/\?replicaSet=r3isolated$/);
const connector = SupportConnectorRoute.MAX_BOT;
const dto = { connector, phone: ['7999', '0000001'].join(''), direction: SupportMessageDirection.SYSTEM, kind: SupportMessageKind.SYSTEM,
  text: 'synthetic callback', deliverToClient: true, meta: { source: 'viva_crm', receivedAt: '2026-01-01' } };
const digest = 'a'.repeat(64);
const issuer = 'fixture-original-issuer';
const token = 'fixture-integration-token';
const relayToken = 'fixture-viva-relay-token';

test('C06 durable webhook with actual Mongo transaction', { skip: !fixture }, async () => {
  const dbName = 'r3_c06_' + process.pid;
  Object.assign(process.env, {
    SUPPORT_MONGODB_URI: fixture!, SUPPORT_MONGODB_DB: dbName, SUPPORT_MAX_MONGODB_URI: '',
    SUPPORT_WEB_MONGODB_URI: '', SUPPORT_WEB_MONGODB_DB: dbName, SUPPORT_C06_VIVA_DURABLE_ACK: 'true', SUPPORT_C06_VIVA_ISSUER: issuer,
    SUPPORT_INTEGRATION_TOKEN: token, SUPPORT_C06_VIVA_RELAY_TOKEN: relayToken, SUPPORT_MAX_OUTBOX_MODE: 'legacy'
  });
  const driver = new MongoClient(fixture!, { monitorCommands: true });
  const db = driver.db(dbName);
  const persistence = new SupportPersistenceService();
  const open = async (storage: SupportPersistenceService) => {
    await storage.onModuleInit();
    const registry = new SupportConnectorRegistry(new MaxSupportConnectorAdapter(), new MaxAcademySupportConnectorAdapter(),
      new WebSupportConnectorAdapter(), new WebAcademySupportConnectorAdapter(), new WebPromoSupportConnectorAdapter());
    const service = new SupportService(storage, registry, {} as never);
    return { service, controller: new SupportController(service) };
  };
  const collections = ['support_viva_callback_receipts_v1'];
  try {
    await driver.connect();
    const { service, controller } = await open(persistence);
    for (const name of collections) {
      if (!(await db.listCollections({ name }).hasNext())) await db.createCollection(name);
    }
    const names = (await persistence.getRuntimeDiagnostics()).backends.find(backend => backend.enabled)!.collections;
    const receipts = db.collection('support_viva_callback_receipts_v1');
    const messages = db.collection(names.serviceMessages);
    const outbox = db.collection(names.outbox);
    await db.collection(names.clients).insertOne({ id: 'fixture-client', displayName: 'Client',
      authStatus: 'VERIFIED', phones: [dto.phone], primaryPhone: dto.phone,
      identities: [{ connector, externalUserId: 'original-max-recipient', lastSeenAt: '2026-01-01' }],
      createdAt: '2026-01-01', updatedAt: '2026-01-01' });
    const call = (key: string, value = dto, wire = digest) =>
      service.ingestVivaCallback(value, vivaCallbackBinding(value, issuer, key, wire, relayToken));

    await assert.rejects(controller.ingestStrictVivaEvent('wrong', dto, issuer, 'real-key', digest));
    await assert.rejects(controller.ingestStrictVivaEvent(token, dto, undefined, undefined, undefined, relayToken), /Bad Request/);
    const disabled = new SupportController(new SupportService(new SupportPersistenceService(), new SupportConnectorRegistry(new MaxSupportConnectorAdapter(), new MaxAcademySupportConnectorAdapter(),
      new WebSupportConnectorAdapter(), new WebAcademySupportConnectorAdapter(), new WebPromoSupportConnectorAdapter()), {} as never));
    await assert.rejects(disabled.ingestStrictVivaEvent(token, dto, issuer, 'disabled-key', digest, relayToken), /Service Unavailable/);

    await assert.rejects(controller.ingestStrictVivaEvent(token, dto, issuer, 'real-key', digest), /Forbidden/);
    await assert.rejects(call('no-dialog-key'), /Conflict/);
    await db.collection(names.dialogs).insertOne({ id: 'existing-dialog', clientId: 'fixture-client', stationId: 'fixture-station',
      stationName: 'Fixture', status: 'OPEN', connectors: [connector], authStatus: 'VERIFIED',
      accessStationIds: ['fixture-station'], writeStationIds: ['fixture-station'], readOnlyStationIds: [],
      phones: [dto.phone], emails: [], unreadCount: 0,
      createdAt: '2026-01-01', updatedAt: '2026-01-01' });

    const clientStore = db.collection<{ id: string; identities: {connector: string; externalUserId: string; lastSeenAt: string}[] }>(names.clients);
    const other = { connector, externalUserId: 'other-fixture', lastSeenAt: '2026-03-01' };
    await clientStore.updateOne({ id: 'fixture-client' }, { $push: { identities: other } });
    await assert.rejects(call('ambiguous'), /Conflict/);
    assert.deepEqual(persistence.legacyMaxCustodyDiagnostics(), { pendingWrites: 0, writeFailures: 0 });
    assert.equal(await receipts.countDocuments(), 0);
    assert.equal(await outbox.countDocuments(), 0);
    await clientStore.updateOne({ id: 'fixture-client' }, { $pull: { identities: other } });

    const backend = [...(persistence as any).backendStates.values()].find((item: any) => item.db);
    let release!: () => void;
    let entered!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    const seen = new Promise<void>(resolve => { entered = resolve; });
    const originalStart = backend.client.startSession.bind(backend.client);
    backend.client.startSession = () => {
      const session = originalStart();
      const commit = session.commitTransaction.bind(session);
      session.commitTransaction = async () => { entered(); await held; return commit(); };
      return session;
    };
    let acknowledged = false;
    const first = call('original-key-1').then(result => { acknowledged = true; return result; });
    await Promise.race([seen, first.then(() => assert.fail('completion before commit gate'))]);
    assert.equal(acknowledged, false);
    assert.equal(await receipts.countDocuments(), 0);
    assert.equal((service as any).messages.size, 0);
    release();
    const stored = await first;
    backend.client.startSession = originalStart;
    assert.equal(stored.durableReceipt?.delivery, 'QUEUED');
    assert.equal(await messages.countDocuments(), 1);
    assert.equal(await outbox.countDocuments(), 1);

    // Cause the last collection write to fail. The earlier receipt, dialog change and
    // service message must roll back, including when a legacy cache already contains one.
    await db.command({ collMod: names.outbox, validator: { id: { $exists: false } }, validationLevel: 'strict' });
    await assert.rejects(call('original-key-2'), /Service Unavailable/);
    assert.equal(await messages.countDocuments(), 1);
    assert.equal(await receipts.countDocuments(), 1);
    assert.equal((service as any).messages.get(stored.dialog.id).length, 1);
    await assert.rejects(call('original-key-2'), /Service Unavailable/);
    await db.command({ collMod: names.outbox, validator: {} });
    assert.equal((await call('original-key-2')).durableReceipt?.state, 'STORED');

    const outcomes = await Promise.allSettled(Array.from({ length: 5 }, () => call('original-key-3')));
    const replay = await call('original-key-3');
    assert.ok(outcomes.some(result => result.status === 'fulfilled'));
    for (const outcome of outcomes) {
      if (outcome.status === 'fulfilled') assert.equal(outcome.value.message?.id, replay.message?.id);
    }
    assert.equal(await messages.countDocuments(), 3);
    assert.equal(await outbox.countDocuments(), 3);
    assert.equal(await receipts.countDocuments(), 3);
    await assert.rejects(call('original-key-3', { ...dto, text: 'changed' }), /Conflict/);
    await assert.rejects(call('original-key-3', dto, 'b'.repeat(64)), /Conflict/);

    const restartedStorage = new SupportPersistenceService();
    try {
      const restarted = await open(restartedStorage);
      await assert.rejects(restarted.controller.readStrictVivaReceipt(token, dto, issuer, 'missing', digest, relayToken));
      await assert.rejects(restarted.controller.ingestEvent(token, dto, undefined, issuer, 'original-key-1', digest, relayToken));
      const retried = await restarted.controller.readStrictVivaReceipt(token,
        { ...dto, meta: { ...dto.meta, receivedAt: '2026-01-02' } }, issuer, 'original-key-1', digest, relayToken);
      assert.equal(retried.durableReceipt?.delivery, 'HELD');
      assert.equal(retried.messageId, stored.message?.id);
      await outbox.updateOne({ id: retried.outboxId }, { $set: { terminalReason: 'DELIVERY_UNKNOWN' } });
      const held = await restarted.controller.readStrictVivaReceipt(token, dto, issuer, 'original-key-1', digest, relayToken);
      assert.equal(held.durableReceipt?.delivery, 'UNKNOWN');
      await outbox.updateOne({ id: retried.outboxId }, { $unset: { terminalReason: '' } });
      assert.equal(retried.outboxId, stored.outbox?.id);
      assert.equal((restarted.service as any).messages.size, 0);
      assert.deepEqual(await restarted.service.pullOutbox(connector), []);
    } finally { await restartedStorage.onModuleDestroy(); }

    const noDelivery = { ...dto, direction: SupportMessageDirection.INBOUND, kind: SupportMessageKind.TEXT, deliverToClient: false };
    const ordinary = await call('original-key-4', noDelivery);
    assert.equal(ordinary.durableReceipt?.delivery, 'NOT_REQUESTED');
    assert.equal(await db.collection(names.messages).countDocuments(), 1);
    assert.equal(await outbox.countDocuments(), 3);

    await db.admin().command({ configureFailPoint: 'failCommand', mode: { times: 1 },
      data: { failCommands: ['commitTransaction'], writeConcernError: { code: 64, errmsg: 'fixture unknown commit' },
        errorLabels: ['UnknownTransactionCommitResult'] } });
    const unknown = await call('original-key-5');
    assert.equal(unknown.durableReceipt?.state, 'STORED');
    assert.equal(await receipts.countDocuments(), 5);
    const leased = await service.pullOutbox(connector);
    assert.ok(leased.some(command => command.id === stored.outbox!.id));
    const completed = await service.ackOutbox(stored.outbox!.id);
    assert.equal(completed.status, 'SENT');
    assert.equal((await outbox.findOne({ id: completed.id }))?.status, 'SENT');
    assert.equal((await call('original-key-1')).outbox?.status, 'SENT');
    assert.equal((await service.pullOutbox(connector)).some(c => c.id === completed.id), false);
    await outbox.deleteOne({ id: stored.outbox!.id });
    await assert.rejects(call('original-key-1'), /Service Unavailable/);
    assert.equal(await messages.countDocuments(), 4);
  } finally {
    await persistence.onModuleDestroy();
    await db.dropDatabase();
    await driver.close();
  }
});

test('strict route fences old Viva ingress only while enabled and rejects raw originals', async () => {
  process.env.SUPPORT_INTEGRATION_TOKEN = token;
  process.env.SUPPORT_C06_VIVA_ISSUER = issuer;
  process.env.SUPPORT_C06_VIVA_RELAY_TOKEN = relayToken;
  let calls = 0;
  const controller = new SupportController({ ingestEvent() { calls++; } } as never);
  process.env.SUPPORT_C06_VIVA_DURABLE_ACK = 'false';
  await controller.ingestEvent(token, dto);
  process.env.SUPPORT_C06_VIVA_DURABLE_ACK = 'true';
  await assert.rejects(controller.ingestEvent(token, dto), /Service Unavailable/);
  await assert.rejects(controller.ingestEvent(token, { ...dto, meta: {}, metadata: { source: ' Viva_CRM ' } }));
  await controller.ingestEvent(token, { ...dto, meta: { source: 'other' } });
  assert.equal(calls, 2);
  for (const unsafe of [{ ...dto, meta: { ...dto.meta, vivaPayload: {} } }, { ...dto, metadata: { vivaPayload: {} } }]) {
    assert.throws(() => vivaCallbackBinding(unsafe, issuer, 'key', digest, relayToken), /Bad Request/);
  }
});
