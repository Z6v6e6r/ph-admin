import { BadRequestException, ConflictException } from '@nestjs/common';
import { SupportConnectorRoute as Route, SupportMessage } from './support.types';

export type ChangeAction = 'EDIT' | 'DELETE';
export type ChangeRequest = { revision: number; text?: string };
export type ProviderOutcome = 'CONFIRMED' | 'REJECTED' | 'UNKNOWN';
export interface ChangeCommand {
  connector: Route;
  action: ChangeAction;
  providerMessageId: string;
  dialogId: string;
  // Telegram addresses a message by (chat_id, message_id).
  providerChatId?: string;
  text?: string;
  format?: 'markdown' | 'html';
}
export interface MessageTransport {
  configured(connector: Route): boolean;
  canEdit(message: SupportMessage, now: number): boolean;
  change(command: ChangeCommand): Promise<ProviderOutcome>;
}

export function parseChange(action: ChangeAction, body: unknown): ChangeRequest {
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new BadRequestException('MESSAGE_CHANGE_INVALID');
  const { revision, text } = body as ChangeRequest;
  if (!Number.isSafeInteger(revision) || revision < 0 ||
    Object.keys(body).some(k => k !== 'revision' && !(action === 'EDIT' && k === 'text'))) {
    throw new BadRequestException('MESSAGE_CHANGE_INVALID');
  }
  if (action === 'DELETE') return { revision };
  if (typeof text !== 'string' || !text.trim() || text.trim().length > 2000) {
    throw new BadRequestException('MESSAGE_TEXT_INVALID');
  }
  return { revision, text: text.trim() };
}

export function providerId(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || (!/^[a-zA-Z0-9._:-]{1,256}$/.test(value) || /^\.+$/.test(value))) {
    throw new BadRequestException('INVALID_PROVIDER_MESSAGE_ID');
  }
  return value;
}

const blockedUntil = new Map<Route, number>();
const activeChanges = new Set<string>();
export const maxTransport: MessageTransport = {
  configured: connector => Boolean(maxToken(connector)),
  canEdit: (message, now) => now < Date.parse(message.createdAt) + 7 * 86400000,
  async change(command) {
    const token = maxToken(command.connector);
    if (!token || !providerId(command.providerMessageId)) throw new ConflictException('MAX_CHANGE_UNAVAILABLE');
    const url = new URL('https://platform-api2.max.ru/messages');
    url.searchParams.set('message_id', command.providerMessageId);
    const edit = command.action === 'EDIT';
    const key = command.connector + '/' + command.dialogId;
    if (!command.dialogId || activeChanges.has(key) || (blockedUntil.get(command.connector) ?? 0) > Date.now() ||
        [...activeChanges].filter(value => value.startsWith(command.connector + '/')).length >= 4) return 'REJECTED';
    activeChanges.add(key);
    try {
      // Omitting attachments preserves existing photos. Never replay a lost response.
      const response = await fetch(url, {
        method: edit ? 'PUT' : 'DELETE', redirect: 'error', signal: AbortSignal.timeout(6000),
        headers: { Authorization: token, 'Content-Type': 'application/json' },
        body: edit ? JSON.stringify({ text: command.text, format: command.format, notify: false }) : undefined
      });
      if (response.status === 429) {
        const delay = Math.min(3600, Math.max(1, Number(response.headers.get('retry-after')) || 30));
        blockedUntil.set(command.connector, Date.now() + delay * 1000);
        return 'REJECTED';
      }
      if (response.status >= 400 && response.status < 500 && response.status !== 408) return 'REJECTED';
      if (response.status !== 200) return 'UNKNOWN';
      const data = await response.json() as { success?: boolean };
      return data?.success === true ? 'CONFIRMED' : data?.success === false ? 'REJECTED' : 'UNKNOWN';
    } catch { return 'UNKNOWN'; }
    finally { activeChanges.delete(key); }
  }
};

function maxToken(connector: Route): string | undefined {
  if (process.env.SUPPORT_MAX_CHANGES_ENABLED !== 'true') return undefined;
  if (connector === Route.MAX_BOT) return process.env.SUPPORT_MAX_CHANGE_TOKEN?.trim();
  if (connector === Route.MAX_ACADEMY_BOT) return process.env.SUPPORT_MAX_ACADEMY_CHANGE_TOKEN?.trim();
  return undefined;
}

// A route must opt in explicitly. A bot token alone never enables another channel.
const transports = new Map<Route, MessageTransport>([
  [Route.MAX_BOT, maxTransport], [Route.MAX_ACADEMY_BOT, maxTransport]
]);
export const transportFor = (connector: Route) => transports.get(connector);
export const isLocalHistory = (route: Route) =>
  route === Route.LK_WEB_MESSENGER || route === Route.LK_ACADEMY_WEB_MESSENGER;

export function messageActions(message: SupportMessage, now = Date.now()) {
  const local = isLocalHistory(message.connector);
  const transport = transportFor(message.connector);
  const remote = !!transport?.configured(message.connector) && message.deliveryConfirmed === true;
  const enabled = !message.deletedAt && !message.changeState && (local || remote);
  return {
    canEdit: enabled && (local || transport?.canEdit(message, now) === true),
    canDelete: enabled
  };
}

// An authenticated queue worker can acknowledge a lease, but cannot select an
// arbitrary message to modify. Verify the provider's own view before binding it.
export async function verifyMaxDelivery(command: import('./support.types').SupportOutboxCommand): Promise<boolean> {
  const token = maxToken(command.connector);
  const mid = providerId(command.providerMessageId);
  const chat = command.targetExternalChatId?.trim();
  const target = chat || command.targetExternalUserId?.trim();
  // The upload tokens for photos are owned by the sender, not by CUP.
  // Until that binding can be verified, do not grant mutations for MAX photos.
  if (!token || !mid || !target || command.attachments?.length || !command.text?.trim()) return false;
  const normalize = (text: string) => text.replace(/\r\n/g, '\n').trim().normalize('NFC');
  const options = { headers: { Authorization: token }, signal: AbortSignal.timeout(3500), redirect: 'error' as const };
  const id = (value: unknown) => Number.isSafeInteger(value) ? String(value) : undefined;
  try {
    const [self, receipt] = await Promise.all(['me', 'messages/' + encodeURIComponent(mid)].map(async path => {
      const response = await fetch('https://platform-api2.max.ru/' + path, options);
      return response.status === 200 ? response.json() : null;
    }));
    return self?.is_bot === true && !!id(self.user_id) && receipt?.sender?.is_bot === true &&
      id(receipt.sender.user_id) === id(self.user_id) && receipt?.body?.mid === mid &&
      id(chat ? receipt?.recipient?.chat_id : receipt?.recipient?.user_id) === target &&
      typeof receipt.body.text === 'string' &&
      [command.text, command.meta?.formattedText].some(expected =>
        typeof expected === 'string' && normalize(expected) === normalize(receipt.body.text)) &&
      (receipt.body.attachments == null || (Array.isArray(receipt.body.attachments) && !receipt.body.attachments.length)) &&
      Number.isSafeInteger(receipt.timestamp) && receipt.timestamp >= Date.parse(command.createdAt) &&
      receipt.timestamp <= Date.now() + 30000;
  } catch { return false; }
}
