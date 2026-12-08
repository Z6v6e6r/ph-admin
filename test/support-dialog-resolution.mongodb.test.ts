import 'reflect-metadata';
import * as assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { INestApplication, Module, NotFoundException } from '@nestjs/common';
import { NestFactory, Reflector } from '@nestjs/core';
import { Db, Document, Filter, FindOneAndUpdateOptions, MongoClient, UpdateFilter } from 'mongodb';
import { AuthService } from '../src/auth/auth.service';
import { RequestUser, RequestWithUser } from '../src/common/rbac/request-user.interface';
import { Role } from '../src/common/rbac/role.enum';
import { RolesGuard } from '../src/common/rbac/roles.guard';
import { MessengerController } from '../src/messenger/messenger.controller';
import { MessengerService } from '../src/messenger/messenger.service';
import { QuickRepliesService } from '../src/quick-replies/quick-replies.service';
import { SupportConnectorRegistry } from '../src/support/connectors/support-connector.registry';
import { SupportMediaService } from '../src/support/support-media.service';
import { SupportPersistenceService } from '../src/support/support-persistence.service';
import { SupportController } from '../src/support/support.controller';
import { SupportService } from '../src/support/support.service';
import { SupportConnectorRoute as Route, SupportDialog } from '../src/support/support.types';
import { VivaAdminService } from '../src/integrations/viva/viva-admin.service';

const id = 'fixture-dialog';
const timestamp = '2026-01-15T10:00:00.000Z';
const dialog = {
  id, clientId: 'fixture-client', stationId: 'fixture-station', stationName: 'Fixture station',
  accessStationIds: ['fixture-station', 'read-only-station'], writeStationIds: ['fixture-station'],
  readOnlyStationIds: ['read-only-station'], connectors: [Route.LK_WEB_MESSENGER],
  lastInboundConnector: Route.LK_WEB_MESSENGER, status: 'OPEN', authStatus: 'VERIFIED',
  unreadCount: 2, hasUnreadMessages: true, isResolved: false, hasNewMessages: true,
  pendingClientMessageIds: ['fixture-message'], waitingForStaffSince: timestamp,
  lastMessageText: 'Synthetic message', lastMessageSenderRole: Role.CLIENT,
  lastMessageAt: timestamp, lastRankingMessageAt: timestamp, createdAt: timestamp, updatedAt: timestamp,
  phones: [], emails: []
};
const staff: RequestUser = {
  id: 'fixture-operator', roles: [Role.STATION_ADMIN], stationIds: ['fixture-station'],
  permissions: ['dialogs:read', 'dialogs:write'], connectorRoutes: [Route.LK_WEB_MESSENGER]
};
const users: Record<string, RequestUser> = {
  staff,
  station: { ...staff, stationIds: ['foreign-station'] },
  readOnly: { ...staff, stationIds: ['read-only-station'] },
  connector: { ...staff, connectorRoutes: [Route.MAX_BOT] },
  permission: { ...staff, permissions: ['dialogs:read'] }
};
const registry = {
  resolveRoute: (raw: unknown) => Object.values(Route).find(route => route === raw),
  listEntries: () => [{ route: Route.LK_WEB_MESSENGER, aliases: [Route.LK_WEB_MESSENGER] }]
} as unknown as SupportConnectorRegistry;

async function startApp(persistence: SupportPersistenceService): Promise<INestApplication> {
  const quickReplies = {} as QuickRepliesService;
  const media = { present: async (value: unknown) => value } as SupportMediaService;
  const support = new SupportService(persistence, registry, quickReplies, media);
  const legacyMissing = () => { throw new NotFoundException('Synthetic legacy thread missing'); };
  @Module({
    controllers: [MessengerController, SupportController],
    providers: [
      { provide: SupportService, useValue: support },
      { provide: SupportMediaService, useValue: media },
      { provide: MessengerService, useValue: { setThreadResolution: legacyMissing, listMessages: legacyMissing } },
      { provide: QuickRepliesService, useValue: quickReplies },
      { provide: VivaAdminService, useValue: {} }
    ]
  })
  class FixtureModule {}
  const app = await NestFactory.create(FixtureModule, { logger: false, abortOnError: false });
  app.setGlobalPrefix('api');
  app.useGlobalGuards(new RolesGuard(app.get(Reflector), {
    resolveUserFromRequest: (request: RequestWithUser) => ({
      user: users[String(request.headers['x-fixture-user'])], source: 'token'
    }),
    shouldRequireStaffToken: () => true,
    hasStaffRole: () => true
  } as unknown as AuthService));
  await app.listen(0, '127.0.0.1');
  return app;
}

async function main(): Promise<void> {
  const uri = process.argv[2];
  assert.ok(uri, 'Pass the disposable loopback Mongo fixture URI explicitly');
  assert.match(uri, /^mongodb:\/\/127\.0\.0\.1:[0-9]+$/);
  const mongo = await new MongoClient(uri, { serverSelectionTimeoutMS: 3000 }).connect();
  const prefix = 'resolution_fixture_' + randomUUID().replaceAll('-', '');
  const backends = ['primary', 'web'].map(key => ({
    config: { key, uri, dbName: prefix + '_' + key, collections: { dialogs: 'dialogs' } },
    db: mongo.db(prefix + '_' + key)
  }));
  let activeBackends = backends;
  let beforeWrite: (() => Promise<unknown>) | undefined;
  const persistence: SupportPersistenceService = Object.assign(
    Object.create(SupportPersistenceService.prototype),
    {
      backendConfigs: backends.map(backend => backend.config),
      getActiveBackends: () => activeBackends,
      collection: (backend: { db: Db }, name: string) => {
        const collection = backend.db.collection(name);
        if (name === 'dialogs' && beforeWrite) {
          const write = collection.findOneAndUpdate.bind(collection);
          Object.defineProperty(collection, 'findOneAndUpdate', {
            value: async (filter: Filter<Document>, update: UpdateFilter<Document>, options: FindOneAndUpdateOptions) => {
              const hook = beforeWrite;
              beforeWrite = undefined;
              await hook?.();
              return write(filter, update, options);
            }
          });
        }
        return collection;
      }
    }
  );

  const primary = backends[0].db.collection('dialogs');
  const web = backends[1].db.collection('dialogs');
  let app: INestApplication | undefined;
  const patch = async (path: string, resolved: unknown, user = 'staff') => {
    const response = await fetch((await app!.getUrl()) + '/api/' + path + '/resolution', {
      method: 'PATCH',
      headers: { 'content-type': 'application/json', 'x-fixture-user': user },
      body: JSON.stringify({ resolved })
    });
    return { status: response.status, body: await response.json() };
  };
  const path = 'messenger/dialogs/' + id;
  try {
    await primary.createIndex({ id: 1 }, { unique: true });
    await web.createIndex({ id: 1 }, { unique: true });
    await web.insertOne(structuredClone(dialog));
    await backends[0].db.collection('clients').insertOne({
      id: dialog.clientId, displayName: 'Fixture client', createdAt: timestamp, updatedAt: timestamp
    });
    await backends[1].db.collection('messages').insertOne({
      id: 'fixture-message', dialogId: id, clientId: dialog.clientId, connector: Route.LK_WEB_MESSENGER,
      direction: 'INBOUND', kind: 'TEXT', senderRole: Role.CLIENT, text: 'Synthetic message', createdAt: timestamp
    });
    app = await startApp(persistence);
    const before = await web.findOne({ id });
    for (const user of ['station', 'readOnly', 'connector', 'permission', 'anonymous']) {
      assert.equal((await patch(path, true, user)).status, 403, user);
    }
    assert.equal((await patch(path, 'true')).status, 400);
    assert.equal((await patch('messenger/dialogs/missing', true)).status, 404);
    assert.deepEqual(await web.findOne({ id }), before);

    activeBackends = [backends[0]];
    const outage = await patch(path, true);
    assert.equal(outage.status, 503);
    assert.equal(outage.body.code, 'SUPPORT_DIALOG_RESOLUTION_UNAVAILABLE');
    activeBackends = backends;
    await primary.insertOne({ ...dialog, stationId: 'foreign-station' });
    assert.equal((await patch(path, true)).status, 503);
    assert.deepEqual(await web.findOne({ id }), before);
    assert.equal((await primary.findOne({ id }))!.isResolved, false);
    await primary.deleteOne({ id });

    beforeWrite = () => web.updateOne({ id }, {
      $inc: { unreadCount: 1 }, $set: { pendingClientMessageIds: ['fixture-message', 'concurrent-message'] }
    });
    const raced = await patch(path, true);
    assert.equal(raced.status, 409);
    assert.equal(raced.body.code, 'SUPPORT_DIALOG_RESOLUTION_CONFLICT');
    const concurrent = await web.findOne({ id });
    assert.equal(concurrent!.isResolved, false);
    assert.equal(concurrent!.unreadCount, 3);
    assert.ok(concurrent!.pendingClientMessageIds.includes('concurrent-message'));

    const support = app.get(SupportService);
    const cache = support as unknown as {
      dialogs: Map<string, SupportDialog>;
      normalizeLoadedDialog(record: unknown, trackUnreadRebuild: boolean): SupportDialog;
    };
    beforeWrite = async () => {
      cache.dialogs.set(id, cache.normalizeLoadedDialog(await web.findOne({ id }), false));
    };
    const saved = await patch(path, true);
    assert.equal(saved.status, 200);
    assert.equal(saved.body.threadId, id);
    assert.equal(saved.body.isResolved, true);
    assert.equal(saved.body.clientDisplayName, 'Fixture client');
    assert.equal(saved.body.lastMessageText, 'Synthetic message');
    assert.equal(saved.body.pendingClientMessagesCount, 0);
    assert.equal(support.getDialogSummary(id, staff).isResolved, true, 'An identical snapshot cached during the write must reflect the commit');
    const stored = await web.findOne({ id });
    assert.equal(stored!.isResolved, true);
    assert.equal(stored!.resolvedByUserId, staff.id);
    assert.equal(stored!.resolvedAt, saved.body.resolvedAt);
    assert.equal(stored!.unreadCount, 0);
    assert.equal(stored!.hasUnreadMessages, false);
    assert.equal(stored!.hasNewMessages, false);
    assert.equal(stored!.waitingForStaffSince, undefined);
    assert.deepEqual(stored!.pendingClientMessageIds, []);
    assert.deepEqual(stored!.accessStationIds, dialog.accessStationIds);
    assert.equal(await primary.countDocuments({ id }), 0);

    const newerCacheId = 'fixture-newer-cache';
    await web.insertOne({ ...dialog, id: newerCacheId });
    beforeWrite = async () => {
      const row = await web.findOne({ id: newerCacheId });
      cache.dialogs.set(newerCacheId, cache.normalizeLoadedDialog({
        ...row, unreadCount: 3, pendingClientMessageIds: ['newer-message']
      }, false));
    };
    assert.equal((await patch('messenger/dialogs/' + newerCacheId, true)).status, 200);
    assert.equal((await web.findOne({ id: newerCacheId }))!.isResolved, true);
    assert.equal(support.getDialogSummary(newerCacheId, staff).unreadCount, 3);
    assert.deepEqual(cache.dialogs.get(newerCacheId)!.pendingClientMessageIds, ['newer-message']);

    await app.close();
    app = await startApp(persistence);
    assert.throws(() => app!.get(SupportService).getDialogSummary(id, staff), NotFoundException,
      'A fresh app must not have a hot copy of the dialog');
    assert.equal((await web.findOne({ id }))!.isResolved, true);
    const history = await fetch((await app.getUrl()) + '/api/' + path + '/messages', {
      headers: { 'x-fixture-user': 'staff' }
    });
    assert.equal(history.status, 200);
    assert.deepEqual((await history.json()).map((message: { id: string }) => message.id), ['fixture-message']);
    const reopened = await patch('support/dialogs/' + id, false);
    assert.equal(reopened.status, 200);
    assert.equal(reopened.body.isResolved, false);
    const reopenedRecord = await web.findOne({ id });
    assert.equal(reopenedRecord!.isResolved, false);
    assert.equal(reopenedRecord!.resolvedAt, undefined);
    assert.equal(reopenedRecord!.resolvedByUserId, undefined);

    await web.deleteOne({ id });
    await primary.insertOne(structuredClone(dialog));
    assert.equal((await patch('messenger/threads/' + id, true)).status, 200);
    assert.equal((await primary.findOne({ id }))!.isResolved, true);
    assert.equal(await web.countDocuments({ id }), 0, 'Updating a historical dialog must not move it');
    assert.equal(await backends[1].db.collection('messages').countDocuments({ dialogId: id }), 1);
    console.log('Support resolution over HTTP and physical Mongo: cold save, restart, reopen, authorization, conflicts and old store passed');
  } finally {
    try {
      await app?.close();
      await Promise.all(backends.map(backend => backend.db.dropDatabase()));
    } finally {
      await mongo.close();
    }
  }
}

void main().catch(error => { console.error(error); process.exitCode = 1; });
