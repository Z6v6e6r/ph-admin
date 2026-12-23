import { ConflictException, ServiceUnavailableException } from '@nestjs/common';
import { createHash } from 'node:crypto';
import type { Collection } from 'mongodb';
import type { StoredMessage } from './message-change-store';
import { isLocalHistory } from './message-change';
import { SupportConnectorRoute, SupportMessageDirection, SupportOutboxCommand as Command, SupportOutboxStatus as Status } from './support.types';

const read = { timeoutMS: 3000, readPreference: 'primary' as const, readConcern: { level: 'majority' as const } };
const write = { timeoutMS: 3000, writeConcern: { w: 'majority' as const, j: true } };
const after = { ...write, returnDocument: 'after' as const, projection: { _id: 0 }, includeResultMetadata: false as const };
const conflict = () => new ConflictException('WEB_OUTBOX_DELIVERY_CONFLICT');
const redact = { attachments: '', format: '', meta: '', lastError: '', leasedUntil: '' } as const;

export const webCommandId = (id: string) => 'lk-' + id;

// A single Mongo document serializes dispatch and edits even on standalone Mongo.
// Never reclaim an expired lease: the worker may already have the original body.
export class WebOutboxStore {
  constructor(private readonly queue: Collection<Command>, private readonly messages: Collection<StoredMessage>) {}

  async enqueue(command: Command) {
    if (!isLocalHistory(command.connector) || !command.supportMessageId ||
        command.id !== webCommandId(command.supportMessageId) || command.status !== Status.PENDING ||
        command.messageRevision !== 0 || command.attempts !== 0) throw conflict();
    await this.queue.insertOne({ ...command }, { ...write, ignoreUndefined: true });
    return command;
  }

  async reserve(current: StoredMessage) {
    const { id, connector, dialogId, clientId, revision = 0 } = current;
    if (!current.webOutboxBound) {
      // Old commands have no stable relationship to a message. Never guess by time/text.
      // An earlier worker may still be holding a copy, including after lease expiry.
      const legacy = await this.queue.findOne({ connector, dialogId,
        status: { $in: [Status.PENDING, Status.LEASED] },
        $or: [{ supportMessageId: { $exists: false } }, { supportMessageId: id }] },
      { ...read, projection: { _id: 1 } });
      if (legacy) throw conflict();
      return;
    }
    const identity = { id: webCommandId(id), connector, dialogId, clientId, supportMessageId: id };
    const held = await this.queue.findOneAndUpdate(
      { ...identity, messageRevision: revision, status: Status.PENDING, attempts: 0 },
      { $set: { status: Status.FAILED, terminalReason: 'LK_CHANGE_HELD', text: '' }, $unset: redact }, after);
    if (held) return held;
    // Confirmed deliveries are terminal, and never become eligible again.
    if (await this.queue.findOne({ ...identity, status: Status.SENT, attempts: 1 }, read)) return;
    throw conflict();
  }

  async publish(held: Command, changed: StoredMessage) {
    const revision = changed.revision!;
    if (revision !== held.messageRevision! + 1 || changed.id !== held.supportMessageId ||
        changed.connector !== held.connector || changed.clientId !== held.clientId || changed.dialogId !== held.dialogId) throw conflict();
    const row = await this.queue.findOneAndUpdate({
      id: held.id, connector: held.connector, dialogId: held.dialogId, clientId: held.clientId,
      supportMessageId: changed.id, messageRevision: held.messageRevision, attempts: 0,
      status: Status.FAILED, terminalReason: 'LK_CHANGE_HELD'
    }, changed.deletedAt ? {
      $set: { messageRevision: revision, terminalReason: 'LK_MESSAGE_DELETED' }
    } : {
      $set: { messageRevision: revision, status: Status.PENDING, text: changed.text ?? '',
        ...(changed.attachments?.length ? { attachments: changed.attachments } : {}) },
      $unset: { terminalReason: '' }
    }, after);
    if (!row) throw new ServiceUnavailableException('WEB_OUTBOX_CHANGE_HELD');
    return row;
  }

  // Operator-only recovery. A stopped writer and a verified committed revision are required.
  // Never synthesize a replacement from the old outbox body, including on an ambiguous timeout.
  async recoverCommittedEdit(id: string, previousRevision: number) {
    const held = await this.queue.findOne({ id: webCommandId(id), supportMessageId: id,
      messageRevision: previousRevision, status: Status.FAILED, attempts: 0, terminalReason: 'LK_CHANGE_HELD' }, read);
    if (!held || !isLocalHistory(held.connector)) throw conflict();
    const current = await this.messages.findOne({ id, dialogId: held.dialogId, clientId: held.clientId,
      connector: held.connector, revision: previousRevision + 1, webOutboxBound: true,
      direction: SupportMessageDirection.OUTBOUND, changeState: { $exists: false }, deleted: { $ne: true } }, read);
    const audit = current?.changeLog?.at(-1);
    if (!current || !audit || audit.outcome !== 'APPLIED' || audit.revision !== previousRevision ||
        audit.actor !== current.senderId || (current.deletedAt ? audit.action !== 'DELETE' :
          audit.action !== 'EDIT' || !current.text ||
          audit.digest !== createHash('sha256').update(current.text).digest('hex'))) throw conflict();
    return this.publish(held, current);
  }

  async pull(connector: SupportConnectorRoute, limit: number, leaseSec: number) {
    const result: Command[] = [];
    const size = Math.min(100, Math.max(1, limit));
    // The eligibility filter deliberately excludes all unbound historical snapshots.
    const cursor = this.queue.find({ connector, status: Status.PENDING, attempts: 0,
      supportMessageId: { $type: 'string' }, messageRevision: { $gte: 0 }, terminalReason: { $exists: false }
    }, { ...read, sort: { createdAt: 1 }, limit: size + 10 });
    for await (const candidate of cursor) {
      const { id, dialogId, clientId, supportMessageId, messageRevision } = candidate;
      const message = supportMessageId && id === webCommandId(supportMessageId) && Number.isSafeInteger(messageRevision)
        ? await this.messages.findOne({ id: supportMessageId, dialogId, clientId, connector,
          direction: { $in: [SupportMessageDirection.OUTBOUND, SupportMessageDirection.SYSTEM] },
          deleted: { $ne: true }, deletedAt: { $exists: false }, changeState: { $exists: false } }, read)
        : null;
      if (!message || (!message.webOutboxBound && message.direction !== SupportMessageDirection.SYSTEM &&
          !message.externalMessageId && !message.externalUserId && message.senderRole !== 'SYSTEM') ||
          (message.revision ?? 0) !== messageRevision || (message.text ?? '').trim() !== candidate.text) {
        // A system response can be enqueued just before its asynchronous history insert.
        if (!message && Date.parse(candidate.createdAt) > Date.now() - 60000) continue;
        await this.queue.updateOne({ id, dialogId, clientId, connector, supportMessageId, messageRevision,
          status: Status.PENDING, attempts: 0, text: candidate.text, terminalReason: { $exists: false } },
        { $set: { status: Status.FAILED, terminalReason: 'LK_BINDING_UNVERIFIED', text: '' }, $unset: redact }, write);
        continue;
      }
      const row = await this.queue.findOneAndUpdate({ id, dialogId, clientId, connector, supportMessageId,
        messageRevision, status: Status.PENDING, attempts: 0, terminalReason: { $exists: false }, text: candidate.text },
      { $set: { status: Status.LEASED, attempts: 1, leasedUntil: new Date(Date.now() + Math.max(5, leaseSec) * 1000).toISOString() } }, after);
      if (row) {
        // Only the canonical history may supply a caption or attachment to the worker.
        if (row.meta) delete row.meta.formattedText;
        row.attachments = message.attachments;
        result.push(row);
        // Never start a second fallible read after leasing a command. An
        // undelivered lease cannot be safely reclaimed or replayed.
        break;
      }
    }
    return result;
  }

  async finish(id: string, success: boolean) {
    const selector = { id, connector: { $in: [SupportConnectorRoute.LK_WEB_MESSENGER, SupportConnectorRoute.LK_ACADEMY_WEB_MESSENGER] },
      supportMessageId: id.slice(3), attempts: 1 };
    const status = success ? Status.SENT : Status.FAILED;
    const updated = await this.queue.findOneAndUpdate({ ...selector, status: Status.LEASED }, {
      $set: { status, text: '', ...(!success ? { terminalReason: 'LK_DELIVERY_UNCERTAIN' } : {}) }, $unset: redact
    }, after);
    if (updated) return updated;
    const prior = await this.queue.findOne({ ...selector, status }, { ...read, projection: { _id: 0 } });
    if (!prior) throw conflict();
    return prior;
  }
}
