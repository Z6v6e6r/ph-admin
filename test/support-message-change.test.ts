import assert = require('node:assert/strict');
import { WebOutboxStore, webCommandId } from '../src/support/web-outbox-store';
import { MaxOutboxStore } from '../src/support/max-outbox-store';
import { LegacyMaxCustodyStore } from '../src/support/legacy-max-custody';
import type { SupportOutboxCommand } from '../src/support/support.types';
import { randomUUID } from 'node:crypto';
import { MongoClient } from 'mongodb';
import { Role } from '../src/common/rbac/role.enum';
import { SupportPersistenceService } from '../src/support/support-persistence.service';
import { SupportService } from '../src/support/support.service';
import { SupportConnectorRoute as Route, SupportMessageDirection as Direction, SupportMessageKind as Kind,
  SupportDialogStatus as Status, SupportOutboxStatus as Delivery } from '../src/support/support.types';
import { messageActions, parseChange } from '../src/support/message-change';
import { resolveVerifiedAttempt, StoredMessage } from '../src/support/message-change-store';

async function main() {
  const uri = process.argv[2];
  assert.match(uri, /^mongodb:\/\/127\.0\.0\.1:\d+$/);
  const client = await MongoClient.connect(uri, { serverSelectionTimeoutMS: 3000 });
  const db = client.db('message_change_' + randomUUID().replaceAll('-', ''));
  const dialogs = db.collection('dialogs'), messages = db.collection<StoredMessage>('messages');
  const owner = { config: { key: 'test' }, db };
  const persistence = Object.assign(Object.create(SupportPersistenceService.prototype), {
    isEnabled: () => true, historyBackends: () => [owner], getBackendState: () => owner,
    collection: (_: unknown, key: string) => db.collection(key), resolveBackendKeyForConnector: () => 'test'
  });
  const service = () => new SupportService(persistence, { resolveRoute: (value: string) => value,
    listEntries: () => [] } as any, {} as any);
  const user = { id: 'author', roles: [Role.STATION_ADMIN], stationIds: ['station'],
    permissions: ['dialogs:read', 'dialogs:write'], connectorRoutes: [] as string[] };
  const at = new Date().toISOString();
  const seed = async (connector: Route, patch = {}) => {
    const id = randomUUID(), dialogId = randomUUID();
    await dialogs.insertOne({ id: dialogId, clientId: 'client', stationId: 'station', stationName: 'Synthetic',
      accessStationIds: ['station'], writeStationIds: ['station'], readOnlyStationIds: [], status: Status.OPEN,
      connectors: [connector], lastInboundConnector: connector, lastMessageText: 'original', lastMessageAt: at,
      lastRankingMessageAt: at, createdAt: at, updatedAt: at, unreadCount: 0, pendingClientMessageIds: [] });
    const row: StoredMessage = { id, dialogId, clientId: 'client', senderId: user.id, stationId: 'station',
      senderRole: Role.STATION_ADMIN, connector, createdAt: at, kind: Kind.TEXT,
      direction: Direction.OUTBOUND, text: 'original', ...patch };
    await persistence.insertReply(row);
    if ([Route.LK_WEB_MESSENGER, Route.LK_ACADEMY_WEB_MESSENGER].includes(connector)) {
      await persistence.persistOutboxCommand({
        id: webCommandId(id), connector, dialogId, clientId: row.clientId, supportMessageId: id,
        messageRevision: 0, text: row.text!, attachments: row.attachments, createdAt: at,
        meta: { formattedText: 'original' }, status: Delivery.PENDING, attempts: 0
      }, 'enqueue');
    }
    return row;
  };
  const edit = (row: StoredMessage, who = user, text = 'replacement', revision = 0) =>
    service().changeMessage(row.dialogId, row.id, 'EDIT', { revision, text }, who);
  const remove = (row: StoredMessage, revision = 0) =>
    service().changeMessage(row.dialogId, row.id, 'DELETE', { revision }, user);
  const queue = db.collection<SupportOutboxCommand>('outbox');
  await queue.createIndex({ id: 1 }, { unique: true });
  const queued = (row: StoredMessage) => queue.findOne({ id: webCommandId(row.id) });
  const originalFetch = global.fetch;
  let calls = 0, mode = 'ok';
  const operations: string[] = [];
  global.fetch = async (url, init) => {
    if (!init?.method) {
      if (String(url).endsWith('/me')) return Response.json({ user_id: 501, is_bot: true });
      const mid = String(url).split('/').pop();
      return Response.json({ sender: { is_bot: true, user_id: mid === 'wrong-bot' ? 502 : 501 },
        body: { mid, text: mid === 'wrong-text' ? 'different message' : 'original',
          attachments: mid === 'wrong-photo' ? [{ type: 'image' }] : [] }, timestamp: Date.now(), recipient: { chat_id: mid === 'wrong-chat' ? 4 : 3, user_id: 7 } });
    }
    calls++;
    operations.push([String(url), init?.method, (init?.headers as any).Authorization, init?.body].join('|'));
    if (mode === 'rate') return new Response('', { status: 429, headers: { 'Retry-After': '10' } });
    if (mode === 'timeout') throw Error('synthetic timeout');
    return new Response(JSON.stringify({ success: mode === 'ok' }), { status: 200 });
  };
  process.env.SUPPORT_MAX_CHANGES_ENABLED = 'true';
  process.env.SUPPORT_MAX_CHANGE_TOKEN = 'synthetic-main';
  process.env.SUPPORT_MAX_ACADEMY_CHANGE_TOKEN = 'synthetic-academy';
  try {
    for (const connector of [Route.LK_WEB_MESSENGER, Route.LK_ACADEMY_WEB_MESSENGER]) {
      const pair = [await seed(connector), await seed(connector)];
      let reads = 0;
      const history = Object.create(messages);
      history.findOne = (query: any, options: any) => {
        if (++reads === 2) throw Error('second history read failed');
        return messages.findOne(query, options);
      };
      const store = new WebOutboxStore(queue, history);
      const first = await store.pull(connector, 20, 30);
      assert.equal(first.length, 1);
      const other = pair.find(row => row.id !== first[0].supportMessageId)!;
      await assert.rejects(store.pull(connector, 20, 30), /second history read failed/);
      assert.equal((await queued(other))?.status, Delivery.PENDING);
      assert.equal((await queued(other))?.attempts, 0);
      const next = await store.pull(connector, 20, 30);
      assert.deepEqual(next.map(row => row.supportMessageId), [other.id]);
      for (const command of [...first, ...next]) await service().ackOutbox(command.id);
      assert.deepEqual(await store.pull(connector, 20, 30), []);
    }
    for (const body of [null, {}, { revision: -1 }, { revision: 1.5 }, { revision: 0, text: '  ' },
      { revision: 0, text: 'x'.repeat(2001) }, { revision: 0, text: 'a', senderId: 'other' }]) {
      assert.throws(() => parseChange('EDIT', body));
    }
    assert.throws(() => parseChange('DELETE', { revision: 0, text: 'extra' }));
    for (const connector of [Route.LK_WEB_MESSENGER, Route.LK_ACADEMY_WEB_MESSENGER]) {
      const row = await seed(connector, { kind: Kind.MEDIA, attachments: [{ id: 'photo' }], textPreview: 'original' });
      const before = (await queued(row))!;
      const stale = service();
      (stale as any).outbox.set(before.id, before);
      const history = await service().listMessages(row.dialogId, user);
      assert.equal(history[0]?.canEdit, true);
      for (const patch of [{ id: 'other' }, { stationIds: ['another'] }, { permissions: ['dialogs:read'] },
        { storedRightsConfirmed: false }, { connectorRoutes: [Route.MAX_BOT] },
        { permissionStationScopes: { 'dialogs:write': [] } }]) await assert.rejects(edit(row, { ...user, ...patch }), /Forbidden|FORBIDDEN|access|station|connector/i);
      const edits = await Promise.allSettled([edit(row), edit(row, user, 'competing')]);
      assert.equal(edits.filter(x => x.status === 'fulfilled').length, 1, JSON.stringify(edits));
      const saved = await messages.findOne({ id: row.id });
      assert.equal(saved?.revision, 1);
      assert.equal(saved?.attachments?.length, 1);
      assert.equal(saved?.textPreview, undefined);
      const revised = (await queued(row))!;
      assert.equal(revised.text, saved?.text);
      assert.equal(revised.messageRevision, 1);
      assert.equal(revised.attachments?.length, 1);
      assert.doesNotMatch(JSON.stringify(revised), /original/);
      await assert.rejects(stale.failOutbox(before.id, 'late failure', true), /CONFLICT/);
      assert.equal((await dialogs.findOne({ id: row.dialogId }))?.lastMessageText, saved?.text);
      await assert.rejects(remove(row), /REVISION/);
      const result = await remove(row, 1);
      assert.equal((await messages.findOne({ id: row.id }))?.text, 'Сообщение удалено');
      assert.equal(result.revision, 2);
      const terminal = (await queued(row))!;
      assert.equal(terminal.status, Delivery.FAILED);
      assert.equal(terminal.terminalReason, 'LK_MESSAGE_DELETED');
      assert.equal(terminal.messageRevision, 2);
      assert.doesNotMatch(JSON.stringify(terminal), /original|replacement|competing|photo/);
      await assert.rejects(stale.ackOutbox(before.id), /CONFLICT/);
      await assert.rejects(stale.failOutbox(before.id, 'late failure', true), /CONFLICT/);
      assert.deepEqual(await stale.pullOutbox(connector), []);
      assert.deepEqual(await service().pullOutbox(connector), []);
      assert.equal((await messages.findOne({ id: row.id }))?.attachments, undefined);
      await assert.rejects(edit(row, user, 'restore', 2));
      const loaded = await service().listMessages(row.dialogId, user);
      assert.equal(loaded[0].deletedAt, result.deletedAt);
      assert.doesNotMatch(JSON.stringify(loaded), /changeLog|original|competing|replacement|photo/);
    }
    for (const connector of [Route.LK_WEB_MESSENGER, Route.LK_ACADEMY_WEB_MESSENGER]) {
      const row = await seed(connector);
      await edit(row);
      const [a, b] = await Promise.all([service().pullOutbox(connector), service().pullOutbox(connector)]);
      assert.equal(a.length + b.length, 1);
      const [lease] = [...a, ...b];
      assert.equal(lease.text, 'replacement');
      assert.equal(lease.supportMessageId, row.id);
      assert.equal(lease.messageRevision, 1);
      await assert.rejects(remove(row, 1), /DELIVERY_CONFLICT/);
      await queue.updateOne({ id: lease.id }, { $set: { leasedUntil: '2000-01-01T00:00:00Z' } });
      await assert.rejects(edit(row, user, 'second', 1), /DELIVERY_CONFLICT/);
      assert.deepEqual(await service().pullOutbox(connector), []);
      assert.equal((await service().ackOutbox(lease.id)).status, Delivery.SENT);
      await remove(row, 1);
      assert.equal((await service().ackOutbox(lease.id)).status, Delivery.SENT);
      await assert.rejects(service().failOutbox(lease.id, 'late', true), /CONFLICT/);
      assert.deepEqual(await service().pullOutbox(connector), []);

      const failed = await seed(connector);
      const [claimed] = await service().pullOutbox(connector);
      assert.equal(claimed.supportMessageId, failed.id);
      assert.equal((await service().failOutbox(claimed.id, 'timeout', true)).status, Delivery.FAILED);
      assert.equal((await service().failOutbox(claimed.id, 'again', true)).status, Delivery.FAILED);
      await assert.rejects(service().ackOutbox(claimed.id), /CONFLICT/);
      assert.deepEqual(await service().pullOutbox(connector), []);

      const held = await seed(connector);
      await persistence.webOutbox().reserve((await messages.findOne({ id: held.id }))!);
      assert.deepEqual(await service().pullOutbox(connector), [], 'crash between writes remains fenced');
      await assert.rejects(edit(held), /DELIVERY_CONFLICT/);

      await assert.rejects(persistence.webOutbox().recoverCommittedEdit(held.id, 0), /CONFLICT/);
      for (let i = 0; i < 3; i++) {
        const bad = await seed(connector);
        await queue.updateOne({ id: webCommandId(bad.id) }, {
          $set: { text: 'stale body', createdAt: '2020-01-01T00:00:00.000Z' }
        });
      }
      const good = await seed(connector);
      const [next] = await service().pullOutbox(connector, 1);
      assert.equal(next.supportMessageId, good.id);
      assert.equal(await queue.countDocuments({ connector, terminalReason: 'LK_BINDING_UNVERIFIED' }), 3);
      await service().ackOutbox(next.id);

      const legacy = await seed(connector);
      const oldId = randomUUID();
      await messages.updateOne({ id: legacy.id }, { $unset: { webOutboxBound: '' } });
      await queue.updateOne({ id: webCommandId(legacy.id) }, {
        $set: { id: oldId }, $unset: { messageRevision: '', supportMessageId: '' }
      });
      await assert.rejects(edit(legacy), /DELIVERY_CONFLICT/);
      assert.deepEqual(await service().pullOutbox(connector), [], 'unbound history is never guessed');
      await queue.updateOne({ id: oldId }, { $set: { status: Delivery.LEASED } });
      await assert.rejects(remove(legacy), /DELIVERY_CONFLICT/);
      await queue.updateOne({ id: oldId }, { $set: { status: Delivery.SENT } });
      await edit(legacy);
      await remove(legacy, 1);
      assert.equal((await queue.findOne({ id: oldId }))?.status, Delivery.SENT);

      const missing = await seed(connector);
      await queue.deleteOne({ id: webCommandId(missing.id) });
      await assert.rejects(edit(missing), /DELIVERY_CONFLICT/);
      const lost = await seed(connector);
      const store = persistence.webOutbox();
      store.publish = async () => { throw new Error('injected interruption'); };
      persistence.webOutbox = () => store;
      await assert.rejects(edit(lost), /RESULT_UNKNOWN/);
      delete persistence.webOutbox;
      assert.equal((await queued(lost))?.terminalReason, 'LK_CHANGE_HELD');
      assert.equal((await messages.findOne({ id: lost.id }))?.revision, 1);
      assert.deepEqual(await service().pullOutbox(connector), []);

      const recovery = persistence.webOutbox();
      await messages.updateOne({ id: lost.id }, { $set: { text: 'mismatch' } });
      await assert.rejects(recovery.recoverCommittedEdit(lost.id, 0), /CONFLICT/);
      await messages.updateOne({ id: lost.id }, { $set: { text: 'replacement' } });
      assert.equal((await recovery.recoverCommittedEdit(lost.id, 0)).text, 'replacement');
      await assert.rejects(recovery.recoverCommittedEdit(lost.id, 0), /CONFLICT/);
      await remove(lost, 1);

      const parallel = await seed(connector);
      const edits = await Promise.allSettled([remove(parallel), edit(parallel)]);
      assert.equal(edits.filter(r => r.status === 'fulfilled').length, 1);
      if (edits[1].status === 'fulfilled') await remove(parallel, 1);
      assert.deepEqual(await service().pullOutbox(connector), []);
      for (let i = 0; i < 6; i++) {
        const racing = await seed(connector);
        const [outcome, claim] = await Promise.allSettled([remove(racing), service().pullOutbox(connector)]);
        assert.equal(claim.status, 'fulfilled');
        if (outcome.status === 'fulfilled') assert.deepEqual(claim.value, []);
        else {
          assert.match(String(outcome.reason), /DELIVERY_CONFLICT/);
          assert.equal(claim.value.length, 1);
          assert.equal(claim.value[0].supportMessageId, racing.id);
          await service().ackOutbox(claim.value[0].id);
        }
      }
    }
    for (const patch of [{ senderRole: 'SYSTEM' }, { direction: Direction.INBOUND }, { stationId: 'other' },
      { externalMessageId: 'external' }, { kind: Kind.SYSTEM }]) await assert.rejects(edit(await seed(Route.LK_WEB_MESSENGER, patch)));
    await assert.rejects(edit(await seed(Route.TG_BOT)));
    const archived = await seed(Route.LK_WEB_MESSENGER);
    await dialogs.updateOne({ id: archived.dialogId }, { $set: { archived: true } });
    await assert.rejects(edit(archived));
    const closed = await seed(Route.LK_WEB_MESSENGER);
    await dialogs.updateOne({ id: closed.dialogId }, { $set: { status: Status.CLOSED } });
    await assert.rejects(remove(closed));
    assert.equal(calls, 0);
    for (const connector of [Route.MAX_BOT, Route.MAX_ACADEMY_BOT]) {
      const priorCalls: number = calls;
      const row = await seed(connector);
      await assert.rejects(edit(row));
      await assert.rejects(remove(row));
      assert.equal(calls, priorCalls);
      const bind = (mid: string, target = { targetExternalChatId: '3', targetExternalUserId: '7' }) =>
        persistence.confirmMessageDelivery({ ...row, ...target, supportMessageId: row.id,
        status: Delivery.SENT, providerMessageId: mid });
      await bind('wrong-chat');
      await bind('wrong-bot');
      await bind('wrong-text');
      await bind('wrong-photo');
      await bind('wrong-user', { targetExternalChatId: '', targetExternalUserId: '8' });
      assert.equal((await messages.findOne({ id: row.id }))?.providerMessageId, undefined);
      await bind('mid.test');
      await assert.rejects(bind('mid.other'));
      assert.equal(messageActions({ ...row, deliveryConfirmed: true }, Date.parse(at) + 7 * 86400000).canEdit, false);
      const before: number = calls;
      const outcomes = await Promise.allSettled([edit(row), edit(row, user, 'parallel')]);
      assert.equal(outcomes.filter(r => r.status === 'fulfilled').length, 1);
      assert.equal(calls, before + 1);
      assert.match(operations[before], /message_id=mid.test\|PUT/);
      assert.ok(operations[before].includes(connector === Route.MAX_BOT ? 'synthetic-main' : 'synthetic-academy'));
      const result = await remove(row, 1);
      assert.doesNotMatch(JSON.stringify(result), /mid\.test|changeAttempt|changeLog/);
      assert.match(operations[before + 1], /\|DELETE\|/);
    }
    const uncertain = await seed(Route.MAX_BOT, { providerMessageId: 'mid.unknown', deliveryConfirmed: true });
    mode = 'refused';
    await assert.rejects(edit(uncertain), /REJECTED/);
    assert.equal((await messages.findOne({ id: uncertain.id }))?.changeState, undefined);
    mode = 'timeout';
    await assert.rejects(edit(uncertain), /UNKNOWN/);
    const before: number = calls;
    await assert.rejects(remove(uncertain));
    assert.equal(calls, before);
    const history = await service().listMessages(uncertain.dialogId, user);
    assert.equal(history[0].changeState, 'UNKNOWN');
    assert.equal(history[0].text, 'original');
    assert.equal(history[0].canDelete, false);
    const lock = (await messages.findOne({ id: uncertain.id }))!.changeAttempt!;
    await messages.updateOne({ id: uncertain.id }, { $set: { 'changeAttempt.at': '2020-01-01T00:00:00Z' } });
    await assert.rejects(resolveVerifiedAttempt(messages, uncertain.id, lock.id, 'operator', 'APPLIED', 'wrong'));
    await resolveVerifiedAttempt(messages, uncertain.id, lock.id, 'operator', 'APPLIED', 'replacement');
    await assert.rejects(resolveVerifiedAttempt(messages, uncertain.id, lock.id, 'operator', 'NOT_APPLIED'));
    assert.equal((await messages.findOne({ id: uncertain.id }))?.text, 'replacement');
    assert.equal(calls, before);
    mode = 'rate';
    const limited = await seed(Route.MAX_BOT, { providerMessageId: 'mid.rate', deliveryConfirmed: true });
    const first = calls;
    await assert.rejects(edit(limited), /REJECTED/);
    await assert.rejects(remove(limited), /REJECTED/);
    assert.equal(calls, first + 1);
    const outbox = db.collection<SupportOutboxCommand>('outbox');
    const receipt = new MaxOutboxStore(outbox);
    const custody = new LegacyMaxCustodyStore(outbox);
    for (const withId of [false, true]) {
      const command: SupportOutboxCommand = { id: randomUUID(), connector: Route.MAX_BOT, clientId: 'client',
        dialogId: 'dialog', supportMessageId: randomUUID(), createdAt: at, attempts: 0, text: 'synthetic',
        status: Delivery.PENDING, targetExternalChatId: '3' };
      await receipt.enqueue(command);
      const [lease] = await receipt.pull(Route.MAX_BOT, 1, 120);
      const attrs = withId ? { providerMessageId: 'mid.123' } : {};
      const body = { leaseToken: lease.leaseToken, ...attrs };
      await assert.rejects(receipt.receipt(command.id, 'ack', { ...body, leaseToken: randomUUID() }));
      await assert.rejects(receipt.receipt(command.id, 'ack', body, Date.now() + 180000));
      assert.equal((await receipt.receipt(command.id, 'ack', body)).providerMessageId, attrs.providerMessageId);
      assert.equal((await receipt.receipt(command.id, 'ack', body)).status, Delivery.SENT);
      await assert.rejects(receipt.receipt(command.id, 'ack', { ...body, providerMessageId: 'mid.other' }));
      const legacy = { ...command, id: randomUUID() };
      await custody.transition(legacy, 'enqueue');
      const legacyMaxLeaseId = randomUUID();
      const leased = await custody.transition({ ...legacy, attempts: 1, status: Delivery.LEASED,
        leasedUntil: new Date(Date.now() + 60000).toISOString(), meta: { legacyMaxLeaseId } }, 'lease', legacy);
      const svc = service();
      (svc as any).outbox.set(legacy.id, leased);
      persistence.persistOutboxCommand = custody.transition.bind(custody);
      await assert.rejects(svc.ackOutbox(legacy.id, { providerMessageId: 'mid.123', legacyLeaseId: 'bad' }));
      const ack = { ...attrs, legacyLeaseId: legacyMaxLeaseId };
      assert.equal((await svc.ackOutbox(legacy.id, ack)).providerMessageId, attrs.providerMessageId);
      assert.equal((await svc.ackOutbox(legacy.id, ack)).status, Delivery.SENT);
      await assert.rejects(svc.ackOutbox(legacy.id, { ...ack, providerMessageId: 'mid.other' }));
    }
    delete persistence.persistOutboxCommand; // Remove the MAX custody stub before exercising LK again.
    const projection = await seed(Route.LK_WEB_MESSENGER);
    persistence.updateMessagePreview = async () => { throw Error('projection timeout'); };
    assert.equal((await edit(projection)).previewPending, true);
    assert.equal((await messages.findOne({ id: projection.id }))?.text, 'replacement');
    console.log('Message changes: Mongo revisions, preview, scoped authorization, both LK/MAX routes, unknown result and no replay PASS');
  } finally {
    global.fetch = originalFetch;
    await db.dropDatabase();
    await client.close();
  }
}
void main().catch(error => { console.error(error); process.exitCode = 1; });
