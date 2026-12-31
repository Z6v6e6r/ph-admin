import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import {
  ForbiddenException,
  Injectable,
  Logger,
  ServiceUnavailableException,
} from '@nestjs/common';

export type BotAuthProvider = 'MAX' | 'TELEGRAM';

export interface BotAuthReply {
  text: string;
  requestContact?: boolean;
  removeKeyboard?: boolean;
  returnUrl?: string;
  privateProof?: boolean;
  copyCode?: string;
  onDeliveryFailure?: () => void;
}

export interface BotAuthOutcome {
  handled: boolean;
  replies: BotAuthReply[];
}

type PendingStage = 'presence' | 'contact' | 'completed';
const COMPLETED_RETENTION_MS = 60 * 60 * 1000;

interface PendingAuth {
  attemptId: string;
  provider: BotAuthProvider;
  chatId: string;
  userId: string;
  displayName?: string;
  stage: PendingStage;
  deliveryAttempts?: number;
  expiresAt: number;
}

type Lk2CallResult =
  | { ok: true; state?: string; completionCode?: string; returnToken?: string }
  | { ok: false; status: number; code: string };

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const AUTH_START_PATTERN = /^\/start(?:@[A-Za-z0-9_]+)?$/;
const CODE_PATTERN = /^\d{6}$/;
// A pasted return link or forwarded login message must not become a support ticket.
const PRIVATE_REPLY = /#bot-return=|Код входа\s+\d{6}\b/iu;
const MISPLACED_CODE = 'Код входа вводите только в личном кабинете. Если это номер для поддержки, добавьте к нему пояснение.';
const PROMPT_CODE = 'Введите 6-значный код из окна входа в ЛК.';
const PROMPT_CONTACT =
  'Нажмите «Поделиться номером», чтобы подтвердить свой телефон и получить код входа.';
const PENDING_EXPIRED = 'Вход через бота истёк. Вернитесь в личный кабинет и начните вход заново.';
const INVALID_LINK =
  'Ссылка для входа недействительна. Вернитесь в личный кабинет и начните вход заново.';
const CONTACT_INVALID = 'Не удалось подтвердить ваш номер. Нажмите «Поделиться номером» ещё раз.';
const SERVICE_UNAVAILABLE = 'Вход через бота временно недоступен. Попробуйте позже.';

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function stringValue(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

function idValue(value: unknown): string | undefined {
  if (typeof value === 'number')
    return Number.isSafeInteger(value) && value > 0 ? String(value) : undefined;
  if (typeof value === 'string' && /^[1-9][0-9]{0,18}$/.test(value)) return value;
  return undefined;
}

function displayNameFromSender(sender: Record<string, unknown> | undefined): string | undefined {
  if (!sender) return undefined;
  const first = stringValue(sender.first_name) ?? stringValue(sender.firstName) ?? '';
  const last = stringValue(sender.last_name) ?? stringValue(sender.lastName) ?? '';
  const full = [first, last].filter(Boolean).join(' ').trim();
  const source = full || stringValue(sender.name) || stringValue(sender.username) || '';
  const value = Array.from(source.trim()).slice(0, 200).join('');
  return value || undefined;
}

function normalizePhone(value: string | undefined): string | undefined {
  const digits = String(value ?? '').replace(/\D/g, '');
  const normalized =
    digits.length === 10
      ? '7' + digits
      : digits.length === 11 && digits.startsWith('8')
        ? '7' + digits.slice(1)
        : digits;
  return normalized.length === 11 && normalized.startsWith('7') ? '+' + normalized : undefined;
}

@Injectable()
export class BotAuthService {
  private readonly logger = new Logger(BotAuthService.name);
  private readonly pending = new Map<string, PendingAuth>();

  private webOrigin(): string | undefined {
    const value = (process.env.BOT_AUTH_LK2_WEB_ORIGIN ?? '').trim();
    try {
      const url = new URL(value);
      if (url.protocol === 'https:' && url.origin === value) return value;
    } catch {
      return undefined;
    }
  }

  onModuleInit(): void {
    if (!this.isEnabled()) return;
    if (!this.webOrigin()) {
      // Preserve the unrelated CUP services and the existing manual code path on upgrade.
      this.logger.error('BOT_AUTH_LK2_WEB_ORIGIN must be an exact HTTPS origin. Bot login is code-only.');
    }
    if ((process.env.TELEGRAM_DELIVERY_MODE ?? 'outbox').toLowerCase() === 'outbox' &&
        !process.env.TELEGRAM_INTEGRATION_TOKEN?.trim()) {
      this.logger.error('Telegram bot login unavailable: configure authenticated outbox delivery');
    }
  }

  public isEnabled(): boolean {
    return (
      String(process.env.BOT_AUTH_ENABLED ?? '')
        .trim()
        .toLowerCase() === 'true'
    );
  }

  public assertIngressToken(provided: string | undefined): void {
    if (!this.isEnabled()) return;
    const expected = String(process.env.BOT_AUTH_INTEGRATION_TOKEN ?? '').trim();
    if (expected.length < 32) {
      throw new ServiceUnavailableException('BOT_AUTH_INTEGRATION_TOKEN_UNAVAILABLE');
    }
    const left = Buffer.from(typeof provided === 'string' ? provided : '');
    const right = Buffer.from(expected);
    if (left.length !== right.length || !timingSafeEqual(left, right)) {
      throw new ForbiddenException('BOT_AUTH_INGRESS_FORBIDDEN');
    }
  }

  private pendingKey(provider: BotAuthProvider, chatId: string): string {
    return provider + ':' + chatId;
  }

  private pendingTtlMs(): number {
    const configured = Number(process.env.BOT_AUTH_PENDING_TTL_SECONDS ?? 300);
    const seconds =
      Number.isFinite(configured) && configured > 0 ? Math.min(configured, 1800) : 300;
    return seconds * 1000;
  }

  private lk2TimeoutMs(): number {
    const configured = Number(process.env.BOT_AUTH_TIMEOUT_MS ?? 3000);
    return Number.isFinite(configured) && configured > 0 ? Math.min(configured, 30_000) : 3000;
  }

  private tenantKey(): string {
    return String(process.env.BOT_AUTH_TENANT_KEY ?? 'local-padel').trim() || 'local-padel';
  }

  private readAuthStart(text: string | undefined): {
    kind: 'none' | 'valid' | 'invalid';
    attemptId?: string;
    presenceCode?: string;
  } {
    const parts = String(text ?? '')
      .trim()
      .split(/\s+/)
      .filter(Boolean);
    if (!AUTH_START_PATTERN.test(parts[0] ?? '')) return { kind: 'none' };
    const payload = parts[1] ?? '';
    if (!payload.startsWith('auth_')) return { kind: 'none' };
    const fields = payload.slice(5).toLowerCase().split('_');
    const attemptId = fields[0] ?? '';
    const presenceCode = fields[1];
    if (
      parts.length !== 2 ||
      fields.length > 2 ||
      !UUID_PATTERN.test(attemptId) ||
      (presenceCode !== undefined && !CODE_PATTERN.test(presenceCode))
    ) {
      return { kind: 'invalid' };
    }
    return {
      kind: 'valid',
      attemptId,
      ...(presenceCode ? { presenceCode } : {}),
    };
  }

  private startPending(
    provider: BotAuthProvider,
    attemptId: string,
    chatId: string,
    userId: string,
    displayName?: string,
  ): BotAuthOutcome {
    this.prunePending();
    this.pending.set(this.pendingKey(provider, chatId), {
      attemptId,
      provider,
      chatId,
      userId,
      ...(displayName ? { displayName } : {}),
      stage: 'presence',
      expiresAt: Date.now() + this.pendingTtlMs(),
    });
    return { handled: true, replies: [{ text: PROMPT_CODE }] };
  }

  /** The browser-facing bot link carries the one-time presence code; verify it without asking the user to type it. */
  private async verifyLinkedPresence(
    provider: BotAuthProvider,
    chatId: string,
    presenceCode: string,
    displayName?: string,
  ): Promise<BotAuthOutcome> {
    const pending = this.pendingFor(provider, chatId);
    if (!pending) return { handled: false, replies: [] };
    const result = await this.callLk2Presence(pending, presenceCode, displayName);
    if (!result.ok) return this.failureReplies(pending, result);
    pending.stage = 'contact';
    if (displayName) pending.displayName = displayName;
    return { handled: true, replies: [{ text: PROMPT_CONTACT, requestContact: true }] };
  }

  private pendingFor(provider: BotAuthProvider, chatId: string): PendingAuth | undefined {
    const pending = this.pending.get(this.pendingKey(provider, chatId));
    if (!pending) return undefined;
    if (pending.expiresAt <= Date.now()) return pending;
    return pending;
  }

  private expiredPending(pending: PendingAuth): boolean {
    return pending.expiresAt <= Date.now();
  }

  private cancelPending(pending: PendingAuth): void {
    this.pending.delete(this.pendingKey(pending.provider, pending.chatId));
  }

  private markCompleted(pending: PendingAuth): void {
    pending.stage = 'completed';
    pending.expiresAt = Date.now() + Math.max(this.pendingTtlMs(), COMPLETED_RETENTION_MS);
  }

  private prunePending(): void {
    const now = Date.now();
    for (const [key, pending] of this.pending) {
      if (pending.expiresAt <= now) this.pending.delete(key);
    }
  }

  private async callLk2(
    kind: 'presence' | 'phone',
    attemptId: string,
    body: Record<string, unknown>,
  ): Promise<Lk2CallResult> {
    const base = String(process.env.BOT_AUTH_LK2_BASE_URL ?? '')
      .trim()
      .replace(/\/+$/, '');
    const token = String(process.env.BOT_AUTH_CUP_INTEGRATION_TOKEN ?? '').trim();
    if (!base || !token) return { ok: false, status: 503, code: 'BOT_AUTH_CONFIGURATION' };
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.lk2TimeoutMs());
    try {
      const response = await fetch(
        base +
          '/lk/integrations/v1/auth/bot-attempts/' +
          encodeURIComponent(attemptId) +
          '/' +
          kind,
        {
          method: 'POST',
          redirect: 'error',
          headers: {
            Accept: 'application/json',
            'Content-Type': 'application/json',
            'X-Correlation-ID': randomUUID(),
            'x-cup-bot-auth-token': token,
          },
          body: JSON.stringify(body),
          signal: controller.signal,
        },
      );
      const payload = (await response.json().catch(() => undefined)) as
        { code?: unknown; state?: unknown; completionCode?: unknown; returnToken?: unknown } | undefined;
      if (!response.ok) {
        return {
          ok: false,
          status: response.status,
          code: typeof payload?.code === 'string' ? payload.code : 'AUTH_PROVIDER_UNAVAILABLE',
        };
      }
      return {
        ok: true,
        ...(typeof payload?.state === 'string' ? { state: payload.state } : {}),
        ...(typeof payload?.returnToken === 'string' ? { returnToken: payload.returnToken } : {}),
        ...(typeof payload?.completionCode === 'string'
          ? { completionCode: payload.completionCode }
          : {}),
      };
    } catch {
      return { ok: false, status: 503, code: 'AUTH_PROVIDER_UNAVAILABLE' };
    } finally {
      clearTimeout(timer);
    }
  }

  private async callLk2Presence(
    pending: PendingAuth,
    presenceCode: string,
    displayName?: string,
  ): Promise<Lk2CallResult> {
    const name = displayName ?? pending.displayName;
    return this.callLk2('presence', pending.attemptId, {
      tenantKey: this.tenantKey(),
      provider: pending.provider,
      providerSubject: pending.userId,
      providerChatId: pending.chatId,
      ...(name ? { providerDisplayName: name } : {}),
      presenceCode,
    });
  }

  private async callLk2Phone(
    pending: PendingAuth,
    phoneE164: string,
    displayName?: string,
  ): Promise<Lk2CallResult> {
    const name = displayName ?? pending.displayName;
    return this.callLk2('phone', pending.attemptId, {
      tenantKey: this.tenantKey(),
      provider: pending.provider,
      providerSubject: pending.userId,
      phoneE164,
      ...(name ? { providerDisplayName: name } : {}),
    });
  }

  private failureReplies(pending: PendingAuth, result: Lk2CallResult): BotAuthOutcome {
    if (result.ok) return { handled: true, replies: [] };
    const code = result.code;
    if (
      code === 'AUTH_CODE_EXPIRED' ||
      code === 'AUTH_RATE_LIMITED' ||
      code === 'AUTH_IDENTITY_CONFLICT' ||
      code === 'AUTH_PHONE_ALREADY_BOUND' ||
      code === 'AUTH_PHONE_INVALID'
    ) {
      this.markCompleted(pending);
    }
    if (code === 'AUTH_CODE_EXPIRED') {
      return { handled: true, replies: [{ text: PENDING_EXPIRED }] };
    }
    if (code === 'AUTH_RATE_LIMITED') {
      return {
        handled: true,
        replies: [
          { text: 'Слишком много неверных попыток. Вернитесь в ЛК и начните вход заново.' },
        ],
      };
    }
    if (code === 'AUTH_CODE_INVALID') {
      return {
        handled: true,
        replies: [{ text: 'Код не подошёл. Проверьте код из окна входа и попробуйте ещё раз.' }],
      };
    }
    if (
      code === 'AUTH_IDENTITY_CONFLICT' ||
      code === 'AUTH_PHONE_ALREADY_BOUND' ||
      code === 'AUTH_PHONE_INVALID'
    ) {
      return {
        handled: true,
        replies: [
          { text: 'Не удалось подтвердить этот номер. Попробуйте другой способ входа в ЛК.' },
        ],
      };
    }
    if (code === 'BOT_AUTH_CONFIGURATION' || code === 'AUTH_PROVIDER_UNAVAILABLE') {
      return { handled: true, replies: [{ text: SERVICE_UNAVAILABLE }] };
    }
    return { handled: true, replies: [{ text: 'Вход пока не завершён. Попробуйте ещё раз.' }] };
  }

  public async handleTelegramText(input: {
    chatId: string;
    userId: string;
    text: string;
    displayName?: string;
  }): Promise<BotAuthOutcome> {
    if (!this.isEnabled()) return { handled: false, replies: [] };
    const chatId = String(input.chatId);
    const userId = String(input.userId);
    if (PRIVATE_REPLY.test(input.text)) return { handled: true, replies: [] };
    const start = this.readAuthStart(input.text);
    if (start.kind === 'valid' && start.attemptId) {
      const outcome = this.startPending(
        'TELEGRAM',
        start.attemptId,
        chatId,
        userId,
        input.displayName,
      );
      if (!start.presenceCode) return outcome;
      return this.verifyLinkedPresence('TELEGRAM', chatId, start.presenceCode, input.displayName);
    }
    if (start.kind === 'invalid') return { handled: true, replies: [{ text: INVALID_LINK }] };
    const pending = this.pendingFor('TELEGRAM', chatId);
    if (!pending) {
      return CODE_PATTERN.test(input.text.trim())
        ? { handled: true, replies: [{ text: MISPLACED_CODE }] }
        : { handled: false, replies: [] };
    }
    if (this.expiredPending(pending)) {
      this.markCompleted(pending);
      return { handled: true, replies: [{ text: PENDING_EXPIRED }] };
    }
    if (pending.userId !== userId) return { handled: true, replies: [{ text: PROMPT_CODE }] };
    if (pending.stage === 'completed') {
      return { handled: CODE_PATTERN.test(String(input.text ?? '').trim()), replies: [] };
    }
    if (pending.stage === 'contact') {
      return { handled: true, replies: [{ text: PROMPT_CONTACT, requestContact: true }] };
    }
    const presenceCode = String(input.text ?? '').trim();
    if (!CODE_PATTERN.test(presenceCode)) {
      return { handled: true, replies: [{ text: PROMPT_CODE }] };
    }
    const result = await this.callLk2Presence(pending, presenceCode, input.displayName);
    if (!result.ok) return this.failureReplies(pending, result);
    pending.stage = 'contact';
    if (input.displayName) pending.displayName = input.displayName;
    return { handled: true, replies: [{ text: PROMPT_CONTACT, requestContact: true }] };
  }

  public async handleTelegramContact(input: {
    chatId: string;
    userId: string;
    contactUserId?: string;
    phoneNumber?: string;
    displayName?: string;
  }): Promise<BotAuthOutcome> {
    if (!this.isEnabled()) return { handled: false, replies: [] };
    const chatId = String(input.chatId);
    const userId = String(input.userId);
    const pending = this.pendingFor('TELEGRAM', chatId);
    if (!pending) return { handled: false, replies: [] };
    if (this.expiredPending(pending)) {
      this.markCompleted(pending);
      return { handled: true, replies: [{ text: PENDING_EXPIRED }] };
    }
    if (pending.userId !== userId) return { handled: true, replies: [{ text: PROMPT_CODE }] };
    if (pending.stage === 'completed') return { handled: true, replies: [] };
    if (pending.stage !== 'contact') {
      return { handled: true, replies: [{ text: PROMPT_CODE }] };
    }
    if (!input.contactUserId || input.contactUserId !== userId) {
      return { handled: true, replies: [{ text: CONTACT_INVALID, requestContact: true }] };
    }
    const phone = normalizePhone(input.phoneNumber);
    if (!phone) {
      return { handled: true, replies: [{ text: CONTACT_INVALID, requestContact: true }] };
    }
    const result = await this.callLk2Phone(pending, phone, input.displayName);
    if (!result.ok) return this.failureReplies(pending, result);
    return {
      handled: true,
      replies: [this.successReply(pending, result)],
    };
  }

  private successReply(pending: PendingAuth, result: Extract<Lk2CallResult, { ok: true }>): BotAuthReply {
    const originalDeadline = pending.expiresAt;
    const delivery = (pending.deliveryAttempts ?? 0) + 1;
    pending.deliveryAttempts = delivery;
    this.markCompleted(pending);
    const { completionCode, returnToken } = result;
    if (result.state !== 'APPROVED' || !completionCode || !CODE_PATTERN.test(completionCode)) {
      return { text: PENDING_EXPIRED, removeKeyboard: true };
    }
    // Never use the API host, request headers, bot payload or a user-supplied redirect.
    const origin = this.webOrigin();
    const returnUrl = origin && returnToken && /^[A-Za-z0-9_-]{43}$/.test(returnToken)
      && UUID_PATTERN.test(pending.attemptId)
      ? origin + '/#bot-return=' + pending.attemptId + '.' + returnToken
      : undefined;
    const telegram = pending.provider === 'TELEGRAM';
    const button = telegram ? 'Вернуться в ЛК' : 'Войти в ПадлХАБ';
    const lead = returnUrl
      ? 'Телефон подтверждён. Нажмите «' + button + '» в течение двух минут или введите код в окне, где начали вход.'
      : 'Телефон подтверждён. Введите код в окне, где начали вход.';
    return {
      text: lead + '\n\nКод входа ' + completionCode +
        '\n\nНикому не передавайте код и ссылку. Если вы не начинали вход, закройте сообщение.',
      privateProof: true,
      ...(telegram ? { copyCode: completionCode } : {}),
      // Never automatically replay a provider write with an unknown outcome. Accept
      // another verified contact only for this pending attempt and its original TTL.
      onDeliveryFailure: () => {
        if (delivery >= 3 || pending.deliveryAttempts !== delivery || originalDeadline <= Date.now()) return;
        pending.expiresAt = originalDeadline;
        pending.stage = 'contact';
      },
      ...(returnUrl ? { returnUrl } : { removeKeyboard: true }),
    };
  }

  private async sendMaxReplies(chatId: string, replies: BotAuthReply[]): Promise<void> {
    for (const reply of replies) await this.sendMaxMessage(chatId, reply);
  }

  private async sendMaxMessage(chatId: string, reply: BotAuthReply): Promise<void> {
    const token = String(process.env.MAX_BOT_ACCESS_TOKEN ?? '').trim();
    if (!token) {
      reply.onDeliveryFailure?.();
      this.logger.warn('MAX bot auth reply skipped: MAX_BOT_ACCESS_TOKEN is empty');
      return;
    }
    const base = String(process.env.BOT_AUTH_MAX_API_BASE_URL ?? 'https://platform-api2.max.ru')
      .trim()
      .replace(/\/+$/, '');
    const body: Record<string, unknown> = { text: reply.text };
    if (reply.returnUrl) {
      body.attachments = [{
        type: 'inline_keyboard',
        payload: { buttons: [[{ type: 'link', text: 'Войти в ПадлХАБ', url: reply.returnUrl }]] },
      }];
    } else if (reply.requestContact) {
      body.attachments = [
        {
          type: 'inline_keyboard',
          payload: {
            buttons: [
              [{ type: 'request_contact', text: 'Поделиться номером', payload: 'share_contact' }],
            ],
          },
        },
      ];
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.lk2TimeoutMs());
    try {
      const response = await fetch(base + '/messages?chat_id=' + encodeURIComponent(chatId), {
        method: 'POST',
        redirect: 'error',
        headers: {
          Accept: 'application/json',
          'Content-Type': 'application/json',
          Authorization: token,
        },
        body: JSON.stringify(body),
        signal: controller.signal,
      });
      if (!response.ok) {
        reply.onDeliveryFailure?.();
        this.logger.warn('MAX bot auth reply failed with HTTP ' + response.status);
      }
    } catch {
      reply.onDeliveryFailure?.();
      this.logger.warn('MAX bot auth reply failed');
    } finally {
      clearTimeout(timer);
    }
  }

  // Match the support bridge's fallback fields for suppression only. These shapes
  // are not proof of identity and must never be used to approve a login.
  private isMaxAuthReplay(update: Record<string, unknown>, message: Record<string, unknown>): boolean {
    const data = record(update.data);
    // Support stores the raw update, so check even fields shadowed by another body.
    const sources = [message, record(message.body), data, record(data?.body), update, record(update.body)];
    for (const source of sources) {
      if (!source) continue;
      if (record(source.contact)) return true;
      for (const value of [source.text, source.content]) {
        const text = String(value ?? '').trim();
        if (PRIVATE_REPLY.test(text) || CODE_PATTERN.test(text) || this.readAuthStart(text).kind !== 'none') return true;
      }
      if (!Array.isArray(source.attachments)) continue;
      for (const item of source.attachments) {
        const attachment = record(item);
        if (record(attachment?.contact) || stringValue(attachment?.type)?.toLowerCase() === 'contact') {
          return true;
        }
      }
    }
    return false;
  }

  private verifyMaxContact(
    message: Record<string, unknown>,
    attachments: unknown[],
    senderId: string,
  ): string | undefined {
    const token = String(process.env.MAX_BOT_ACCESS_TOKEN ?? '').trim();
    if (!token || attachments.length !== 1 || message.link != null) return undefined;
    const attachment = record(attachments[0]);
    if (!attachment || attachment.type !== 'contact') return undefined;
    const payload = record(attachment.payload);
    const vcf = stringValue(payload?.vcf_info);
    const hash = stringValue(payload?.hash);
    if (!vcf || vcf.length > 4096 || !hash || !/^[a-f0-9]{64}$/i.test(hash)) return undefined;
    const maxInfo = record(payload?.max_info);
    if (!maxInfo || maxInfo.is_bot !== false || idValue(maxInfo.user_id) !== senderId) {
      return undefined;
    }
    const card = vcf.replace(/\\r\\n/g, '\r\n');
    const lines = card.trimEnd().split(/\r?\n/);
    if (lines[0] !== 'BEGIN:VCARD' || lines[lines.length - 1] !== 'END:VCARD') return undefined;
    if (lines.some((line) => /^[ \t]/.test(line))) return undefined;
    const telephone = lines.filter((line) => /^TEL[;:]/i.test(line));
    if (telephone.length !== 1) return undefined;
    const match = /^TEL(?:;[^:\r\n]*)?:(\+?[0-9][0-9 ()-]*)$/i.exec(telephone[0] ?? '');
    if (!match) return undefined;
    const expected = createHmac('sha256', token).update(card).digest();
    const supplied = Buffer.from(hash, 'hex');
    if (supplied.length !== expected.length || !timingSafeEqual(supplied, expected))
      return undefined;
    return normalizePhone(match[1]);
  }

  public async handleMaxUpdate(rawUpdate: unknown): Promise<{ handled: boolean }> {
    if (!this.isEnabled()) return { handled: false };
    const outer = record(rawUpdate);
    if (!outer) return { handled: false };
    const update = outer.update_type ? outer : record(outer.update);
    if (!update) return { handled: false };
    const updateType = stringValue(update.update_type);
    if (updateType === 'bot_started') {
      const payload = stringValue(update.payload);
      if (!payload || !payload.startsWith('auth_')) return { handled: false };
      const user = record(update.user);
      const chatId = idValue(update.chat_id);
      const userId = idValue(user?.user_id);
      if (!chatId || !userId || user?.is_bot !== false) return { handled: true };
      const start = this.readAuthStart('/start ' + payload);
      if (start.kind !== 'valid' || !start.attemptId) {
        await this.sendMaxReplies(chatId, [{ text: INVALID_LINK }]);
        return { handled: true };
      }
      const displayName = displayNameFromSender(user);
      const outcome = this.startPending(
        'MAX',
        start.attemptId,
        chatId,
        userId,
        displayName,
      );
      if (start.presenceCode) {
        const linked = await this.verifyLinkedPresence(
          'MAX',
          chatId,
          start.presenceCode,
          displayName,
        );
        await this.sendMaxReplies(chatId, linked.replies);
        return { handled: linked.handled };
      }
      await this.sendMaxReplies(chatId, outcome.replies);
      return { handled: true };
    }
    if (updateType !== 'message_created') return { handled: false };
    const message = record(update.message);
    if (!message) return { handled: false };
    const sender = record(message.sender);
    const recipient = record(message.recipient);
    const body = record(message.body);
    const chatId = idValue(recipient?.chat_id);
    const userId = idValue(sender?.user_id);
    if (!chatId || !userId || sender?.is_bot === true) return { handled: false };
    if (recipient?.chat_type !== 'dialog') return { handled: false };
    // MAX MessageRecipient.user_id, when present, identifies the receiving bot, not the sender.
    // The authenticated webhook already binds this update to this bot; sender.user_id is checked above.
    const text = stringValue(body?.text) ?? stringValue(message.text);
    const attachments = Array.isArray(body?.attachments) ? body.attachments : [];
    if (PRIVATE_REPLY.test(text ?? '')) return { handled: true };
    const start = this.readAuthStart(text);
    if (start.kind === 'valid' && start.attemptId) {
      const displayName = displayNameFromSender(sender);
      const outcome = this.startPending(
        'MAX',
        start.attemptId,
        chatId,
        userId,
        displayName,
      );
      if (start.presenceCode) {
        const linked = await this.verifyLinkedPresence(
          'MAX',
          chatId,
          start.presenceCode,
          displayName,
        );
        await this.sendMaxReplies(chatId, linked.replies);
        return { handled: linked.handled };
      }
      await this.sendMaxReplies(chatId, outcome.replies);
      return { handled: true };
    }
    if (start.kind === 'invalid') {
      await this.sendMaxReplies(chatId, [{ text: INVALID_LINK }]);
      return { handled: true };
    }
    const pending = this.pendingFor('MAX', chatId);
    if (!pending) {
      if (!CODE_PATTERN.test((text ?? '').trim())) return { handled: false };
      await this.sendMaxReplies(chatId, [{ text: MISPLACED_CODE }]);
      return { handled: true };
    }
    if (pending.userId !== userId) return { handled: true };
    const expired = this.expiredPending(pending);
    if (expired || pending.stage === 'completed') {
      // Keep late credentials out of support without consuming the first chat reply.
      const authInput = this.isMaxAuthReplay(update, message);
      if (expired) {
        this.markCompleted(pending);
        if (authInput) await this.sendMaxReplies(chatId, [{ text: PENDING_EXPIRED }]);
      }
      return { handled: authInput };
    }
    const contactPresent = attachments.some((item) => record(item)?.type === 'contact');
    const presenceCode = String(text ?? '').trim();
    const displayName = displayNameFromSender(sender) ?? pending.displayName;
    if (contactPresent) {
      if (pending.stage !== 'contact') {
        await this.sendMaxReplies(chatId, [{ text: PROMPT_CODE }]);
        return { handled: true };
      }
      const phone = this.verifyMaxContact(message, attachments, userId);
      if (!phone) {
        await this.sendMaxReplies(chatId, [{ text: CONTACT_INVALID, requestContact: true }]);
        return { handled: true };
      }
      const result = await this.callLk2Phone(pending, phone, displayName);
      if (!result.ok) {
        const outcome = this.failureReplies(pending, result);
        await this.sendMaxReplies(chatId, outcome.replies);
        return { handled: outcome.handled };
      }
      await this.sendMaxReplies(chatId, [this.successReply(pending, result)]);
      return { handled: true };
    }
    if (pending.stage === 'contact') {
      await this.sendMaxReplies(chatId, [{ text: PROMPT_CONTACT, requestContact: true }]);
      return { handled: true };
    }
    if (!CODE_PATTERN.test(presenceCode)) {
      await this.sendMaxReplies(chatId, [{ text: PROMPT_CODE }]);
      return { handled: true };
    }
    const result = await this.callLk2Presence(pending, presenceCode, displayName);
    if (!result.ok) {
      const outcome = this.failureReplies(pending, result);
      await this.sendMaxReplies(chatId, outcome.replies);
      return { handled: outcome.handled };
    }
    pending.stage = 'contact';
    if (displayName) pending.displayName = displayName;
    await this.sendMaxReplies(chatId, [{ text: PROMPT_CONTACT, requestContact: true }]);
    return { handled: true };
  }
}
