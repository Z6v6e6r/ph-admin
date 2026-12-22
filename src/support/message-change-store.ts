import { ConflictException, ServiceUnavailableException } from '@nestjs/common';
import { createHash, randomUUID } from 'node:crypto';
import type { Collection, Filter, UpdateFilter } from 'mongodb';
import type { ChangeAction, ProviderOutcome } from './message-change';
import { SupportMessage, SupportMessageKind } from './support.types';

type Attempt = { id: string; actor: string; action: ChangeAction; at: string; revision: number;
  previousDigest: string; digest?: string; verifiedBy?: string; outcome?: 'APPLIED' | 'NOT_APPLIED' };
export type StoredMessage = SupportMessage & {
  webOutboxBound?: boolean;
  providerMessageId?: string;
  providerChatId?: string;
  changeAttempt?: Attempt;
  changeLog?: Attempt[];
  deleted?: boolean;
  textPreview?: string;
};

const hash = (value: string) => createHash('sha256').update(value).digest('hex');
const fingerprint = (message: StoredMessage) => hash(JSON.stringify([
  message.text ?? '', (message.attachments ?? []).map(item => item.id)
]));
const conflict = () => new ConflictException('MESSAGE_REVISION_CONFLICT');
const write = { writeConcern: { w: 'majority' as const, j: true }, timeoutMS: 3000 };
const unknown = () => new ServiceUnavailableException('MESSAGE_RESULT_UNKNOWN');

// Use the message itself as the lock. A lost provider response or final Mongo
// write must never make this operation automatically eligible for replay.
export async function commitMessageChange(
  messages: Collection<StoredMessage>, current: StoredMessage, action: ChangeAction,
  text: string | undefined, send?: () => Promise<ProviderOutcome>
): Promise<StoredMessage> {
  const { id, dialogId, clientId, connector, senderId, senderRole, createdAt, direction, kind, revision = 0 } = current;
  const attempt: Attempt = { id: randomUUID(), actor: senderId, action, at: new Date().toISOString(), revision, previousDigest: fingerprint(current) };
  if (text) attempt.digest = hash(text);
  const match: Filter<StoredMessage> = {
    id, dialogId, clientId, connector, senderId, senderRole, createdAt, direction, kind,
    stationId: current.stationId === undefined ? { $exists: false } : current.stationId,
    text: current.text === undefined ? { $exists: false } : current.text,
    deletedAt: { $exists: false }, deleted: { $ne: true }, changeState: { $exists: false },
    ...(revision ? { revision } : { $or: [{ revision: 0 }, { revision: { $exists: false } }] }),
    ...(send ? { providerMessageId: current.providerMessageId, deliveryConfirmed: true } : {})
  };
  let finalMatch = match;
  if (send) {
    const claim = await messages.updateOne(match, { $set: { changeAttempt: attempt, changeState: 'PENDING' } }, write);
    if (!claim.matchedCount) throw conflict();
    finalMatch = { ...match, 'changeAttempt.id': attempt.id, changeState: 'PENDING' };
    const outcome = await send().catch(() => 'UNKNOWN' as const);
    if (outcome !== 'CONFIRMED') {
      const result = await messages.updateOne(finalMatch, outcome === 'UNKNOWN'
        ? { $set: { changeState: 'UNKNOWN' } }
        : { $unset: { changeState: '', changeAttempt: '' } }, write).catch(() => null);
      if (!result?.matchedCount || outcome === 'UNKNOWN') throw unknown();
      throw new ConflictException('MESSAGE_CHANGE_REJECTED');
    }
  }
  return finalize(messages, finalMatch, attempt, text, !!send);
}

// Offline operator procedure only. Confirm the outcome against the provider first.
// No HTTP exposure, automatic release, or second provider mutation.
export async function resolveVerifiedAttempt(messages: Collection<StoredMessage>, id: string, attemptId: string,
  verifiedBy: string, outcome: 'APPLIED' | 'NOT_APPLIED', text?: string) {
  const match: Filter<StoredMessage> = { id, 'changeAttempt.id': attemptId, changeState: { $in: ['PENDING', 'UNKNOWN'] } };
  const row = await messages.findOne(match, { timeoutMS: 3000, readConcern: { level: 'majority' } });
  const a = row?.changeAttempt;
  if (!row || !a || !verifiedBy.trim() || !(Date.parse(a.at) < Date.now() - 60000) ||
      !['APPLIED', 'NOT_APPLIED'].includes(outcome) || (row.revision ?? 0) !== a.revision ||
      a.previousDigest !== fingerprint(row)) throw conflict();
  const attempt = { ...a, verifiedBy, outcome };
  if (outcome === 'NOT_APPLIED') {
    const released = await messages.updateOne(match, { $unset: { changeAttempt: '', changeState: '' },
      $push: { changeLog: { $each: [attempt], $slice: -50 } } }, write);
    if (!released.matchedCount) throw conflict();
    return;
  }
  if (a.action === 'EDIT' && (!text || hash(text) !== a.digest)) throw conflict();
  return finalize(messages, match, attempt, text, true);
}

async function finalize(messages: Collection<StoredMessage>, finalMatch: Filter<StoredMessage>, attempt: Attempt,
  text: string | undefined, remote: boolean) {
  const { action } = attempt;
  attempt.outcome = 'APPLIED';
  const at = new Date().toISOString();
  const update: UpdateFilter<StoredMessage> = {
    $set: action === 'EDIT' ? { text, editedAt: at } :
      { deletedAt: at, text: 'Сообщение удалено', kind: SupportMessageKind.TEXT },
    $unset: { changeAttempt: '', changeState: '', textPreview: '', ai: '',
      ...(action === 'DELETE' ? { attachments: '', meta: '' } : {}) },
    $inc: { revision: 1 },
    $push: { changeLog: { $each: [attempt], $slice: -50 } }
  };
  const result = await messages.findOneAndUpdate(finalMatch, update, {
    ...write, returnDocument: 'after', includeResultMetadata: false
  }).catch(() => { throw unknown(); });
  if (!result) throw remote ? unknown() : conflict();
  return result;
}
