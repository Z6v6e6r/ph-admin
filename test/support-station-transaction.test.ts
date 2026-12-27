import 'reflect-metadata';
import * as assert from 'node:assert/strict';
import { test } from 'node:test';
import { SupportPersistenceService } from '../src/support/support-persistence.service';
import { Role } from '../src/common/rbac/role.enum';
import { SupportConnectorRoute, SupportMessageDirection, SupportMessageKind } from '../src/support/support.types';
import type { SupportClientProfile, SupportDialog, SupportMessage, SupportResponseMetric } from '../src/support/support.types';

// Exercise the real persistence callback against a fault-injecting session. This checks
// participation and ordering, not Mongo replication or server-side write conflicts.
test('no separate write survives a station transaction, lost commit acknowledgement replays the receipt', async () => {
  const persistence = Object.create(SupportPersistenceService.prototype) as SupportPersistenceService;
  const client = {id: 'client'} as SupportClientProfile;
  const message: SupportMessage = {id: 'reply', dialogId: 'dialog', clientId: client.id,
    senderId: 'staff', senderRole: Role.SUPPORT, createdAt: '2026-01-15T12:00:00Z',
    connector: SupportConnectorRoute.LK_WEB_MESSENGER, direction: SupportMessageDirection.OUTBOUND,
    kind: SupportMessageKind.TEXT, text: 'answer', meta: {stationCommand: 'original'}};
  const dialog = {id: message.dialogId, clientId: client.id} as SupportDialog;
  const metric = {id: 'metric'} as SupportResponseMetric;
  let committed = new Map<string, unknown>();
  let pending = new Map<string, unknown>();
  let fail = '';
  let sessions = 0;
  let ended = 0;
  const session = {
    async withTransaction(callback: () => Promise<unknown>, options: unknown) {
      assert.deepEqual(options, { timeoutMS: 4000, writeConcern: {w:'majority'} });
      pending = new Map(committed);
      const result = await callback();
      committed = pending;
      if (fail === 'ack') throw new Error('lost acknowledgement');
      return result;
    },
    async endSession() { ended++; }
  };
  Object.assign(persistence, {
    historyBackends: () => [],
    resolveTargetBackendForConnector: () => ({client:{startSession() { sessions++; return session; }}}),
    collection: (_target: unknown, name: string) => {
      const write = (value: unknown, options: {session: unknown}) => {
        assert.equal(options.session, session);
        pending.set(name, structuredClone(value));
        if (fail === name) throw new Error('write aborted');
      };
      return {
        findOne: (_filter: unknown, options: {session: unknown}) => {
          assert.equal(options.session, session);
          return pending.get(name) ?? null;
        },
        insertOne: write,
        updateOne: (_filter: unknown, update: { $set?: unknown; $setOnInsert?: unknown }, options: {session: unknown}) =>
          write(update.$set ?? update.$setOnInsert, options)
      };
    }
  });
  const send = (body = message) => persistence.acceptStationMessage(client, body, () => dialog, () => metric);
  for (fail of ['clients','messages','dialogs','responseMetrics']) {
    await assert.rejects(send(), {status:503});
    assert.equal(committed.size, 0);
  }
  fail = 'ack';
  await assert.rejects(send(), {status:503});
  assert.equal(committed.size, 4);
  fail = '';
  const retry = await send({...message, createdAt: 'later'});
  assert.equal(retry.replayed, true);
  assert.deepEqual(retry.message, message);
  await assert.rejects(send({...message,meta:{stationCommand:'changed'}}), {status:409});
  await assert.rejects(send({...message, connector: SupportConnectorRoute.LK_ACADEMY_WEB_MESSENGER}), {status:409});
  assert.equal(ended, sessions);
});
