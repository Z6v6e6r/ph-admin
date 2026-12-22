import assert = require('node:assert/strict');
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
    return row;
  };
  const edit = (row: StoredMessage, who = user, text = 'replacement', revision = 0) =>
    service().changeMessage(row.dialogId, row.id, 'EDIT', { revision, text }, who);
  const remove = (row: StoredMessage, revision = 0) =>
    service().changeMessage(row.dialogId, row.id, 'DELETE', { revision }, user);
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
    for (const body of [null, {}, { revision: -1 }, { revision: 1.5 }, { revision: 0, text: '  ' },
      { revision: 0, text: 'x'.repeat(2001) }, { revision: 0, text: 'a', senderId: 'other' }]) {
      assert.throws(() => parseChange('EDIT', body));
    }
    assert.throws(() => parseChange('DELETE', { revision: 0, text: 'extra' }));
    for (const connector of [Route.LK_WEB_MESSENGER, Route.LK_ACADEMY_WEB_MESSENGER]) {
      const row = await seed(connector, { kind: Kind.MEDIA, attachments: [{ id: 'photo' }], textPreview: 'original' });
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
      assert.equal((await dialogs.findOne({ id: row.dialogId }))?.lastMessageText, saved?.text);
      await assert.rejects(remove(row), /REVISION/);
      const result = await remove(row, 1);
      assert.equal((await messages.findOne({ id: row.id }))?.text, 'Сообщение удалено');
      assert.equal(result.revision, 2);
      assert.equal((await messages.findOne({ id: row.id }))?.attachments, undefined);
      await assert.rejects(edit(row, user, 'restore', 2));
      const loaded = await service().listMessages(row.dialogId, user);
      assert.equal(loaded[0].deletedAt, result.deletedAt);
      assert.doesNotMatch(JSON.stringify(loaded), /changeLog|original|competing|replacement|photo/);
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
      const row = await seed(connector);
      await assert.rejects(edit(row));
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
