import { StationEventDto } from './dto/station-event.dto';
import { academyStationName, hasStationConnector, ownsStationDialog, stationConnector, stationDialogId, stationPrefix } from './lk2-station';
import {
  SupportDialogResolutionChange,
  supportClientReplyBinding,
  supportDialogHistoryBinding,
  supportDialogResolutionSnapshot
} from './support-persistence.service';
import { performance } from 'node:perf_hooks';
import { isDeepStrictEqual } from 'node:util';
import { maxOutboxMode, containsMaxReceiptFields } from '../common/release-capabilities';
import { MaxReceipt, isMaxConnector } from './max-outbox-store';
import { legacyMaxHeld } from './legacy-max-custody';
import { supportDiagnostics } from './support-diagnostics';
import { SupportMediaService } from './support-media.service';
import { authorizeSupportMedia } from './support-media-auth';
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
  OnApplicationBootstrap,
  OnModuleDestroy,
  OnModuleInit,
  ServiceUnavailableException
} from '@nestjs/common';
import { createHash, randomUUID } from 'crypto';
import { isProductionRuntime } from '../common/mongo-index.guard';
import { RequestUser } from '../common/rbac/request-user.interface';
import { Role, STAFF_ROLES } from '../common/rbac/role.enum';
import { getStationScopeForPermission, hasAdminPermission } from '../common/rbac/permissions';
import { QuickRepliesService } from '../quick-replies/quick-replies.service';
import {
  QuickReplyMode,
  QuickReplySourceType,
  QuickReplyTriggerType
} from '../quick-replies/quick-replies.types';
import {
  SupportConnectorNormalizationHelpers,
  SupportStationMappingMatch
} from './connectors/support-connector-adapter';
import { SupportConnectorRegistry } from './connectors/support-connector.registry';
import { IngestSupportEventDto } from './dto/ingest-support-event.dto';
import { ConfirmMaxStationContactDto } from './dto/confirm-max-station-contact.dto';
import { ReplySupportDialogDto } from './dto/reply-support-dialog.dto';
import {
  SupportStationMapping,
  parseSupportStationMappings
} from './support-station-mappings';
import {
  SupportClientLookupQuery,
  SupportDialogSummaryClient,
  SupportDialogsExportWindow,
  SupportPersistenceRuntimeDiagnostics,
  SupportPersistenceService
} from './support-persistence.service';
import {
  MessageAttachment,
  MessageAttachmentType
} from '../common/messages/message-attachment.types';
import type { VivaClientCabinetLookup } from '../integrations/viva/viva-admin.service';
import {
  SUPPORT_UNASSIGNED_STATION_ID,
  SUPPORT_UNASSIGNED_STATION_NAME,
  SupportAiInsight,
  SupportClientAuthStatus,
  SupportClientIdentity,
  SupportClientProfile,
  SupportConnectorAnalytics,
  SupportConnectorRoute,
  SupportConnectorSummary,
  SupportDailyAnalytics,
  SupportDialog,
  SupportDialogsExportDialog,
  SupportDialogsExportMessage,
  SupportDialogsExportResult,
  SupportDialogSettings,
  SupportDialogReactionAnalytics,
  SupportDialogScope,
  SupportDialogStatus,
  SupportDialogSummary,
  SupportDialogVivaStatus,
  SupportMessage,
  SupportMessageDirection,
  SupportMessageKind,
  SupportIngestEventResult,
  SupportOutboxCommand,
  SupportOutboxStatus,
  SupportPriority,
  SupportResponseMetric,
  SupportSenderRole,
  SupportSentiment,
  SupportStationAnalytics,
  SupportStationSummary,
  SupportTopic,
  SupportTopicAnalytics,
  SupportPriorityAnalytics
} from './support.types';

interface ResolveClientQuery extends SupportClientLookupQuery {
  phone?: string;
  email?: string;
  connector?: SupportConnectorRoute;
  externalUserId?: string;
  externalChatId?: string;
  username?: string;
}

interface NormalizedIngestSupportEventDto extends IngestSupportEventDto {
  connector: SupportConnectorRoute;
  externalUserId?: string;
  externalChatId?: string;
  displayName?: string;
  username?: string;
  selectedStationId?: string;
  selectedStationName?: string;
  deliverToClient?: boolean;
}

interface SupportDialogFilters {
  connector?: SupportConnectorRoute;
  stationId?: string;
}

interface SupportMessagesListOptions {
  limit?: number;
  before?: string;
  includeService?: boolean;
}

type SupportMessageObserver = (
  dialog: SupportDialog,
  message: SupportMessage
) => void | Promise<void>;

@Injectable()
export class SupportService implements OnModuleInit, OnApplicationBootstrap, OnModuleDestroy {
  private static readonly DAY_MS = 24 * 60 * 60 * 1000;
  private readonly logger = new Logger(SupportService.name);
  private readonly noReplyQuickReplySweepEnabled = this.readBooleanEnv(
    'QUICK_REPLIES_NO_REPLY_SWEEP_ENABLED',
    !isProductionRuntime()
  );
  private readonly clients = new Map<string, SupportClientProfile>();
  private readonly dialogs = new Map<string, SupportDialog>();
  private readonly messages = new Map<string, SupportMessage[]>();
  private readonly responseMetrics = new Map<string, SupportResponseMetric[]>();
  private readonly outbox = new Map<string, SupportOutboxCommand>();
  private readonly coldReplyContext = new Map<string, { latestInbound: SupportMessage | null; firstInboundId?: string }>();
  private readonly dialogsNeedingUnreadRebuild = new Set<string>();
  private readonly messageObservers: SupportMessageObserver[] = [];
  private readonly noReplyQuickReplySignatures = new Set<string>();
  private readonly stationMappings = parseSupportStationMappings(
    process.env.TELEGRAM_STATION_MAPPINGS
  );
  private readonly persistenceSyncIntervalMs = this.resolvePersistenceSyncIntervalMs();
  private readonly outboxMaxAttempts = this.resolveOutboxMaxAttempts();
  private readonly dialogsExportMaxRangeDays = this.resolveDialogsExportMaxRangeDays();
  private readonly dialogsExportMaxDialogs = this.resolveDialogsExportMaxDialogs();
  private readonly dialogsExportMaxMessages = this.resolveDialogsExportMaxMessages();
  private nextDialogsExportAt = 0;
  private persistenceSyncTimer?: ReturnType<typeof setInterval>;
  private noReplyQuickReplyTimer?: ReturnType<typeof setInterval>;
  private isPersistenceSyncInProgress = false;
  private storedResolutionWrites = 0;
  private initialPersistenceSyncCompleted = false;
  private lastPersistenceSyncStartedAt?: string;
  private lastPersistenceSyncCompletedAt?: string;
  private lastPersistenceSyncDurationMs?: number;
  private lastPersistenceSyncError?: string;

  constructor(
    private readonly persistence: SupportPersistenceService,
    private readonly connectorRegistry: SupportConnectorRegistry,
    private readonly quickReplies: QuickRepliesService,
    private readonly media: SupportMediaService = new SupportMediaService()
  ) {}

  async onModuleInit(): Promise<void> {
    this.ensurePersistenceSyncTimer();
    this.ensureNoReplyQuickReplyTimer();
  }

  async onApplicationBootstrap(): Promise<void> {
    this.ensurePersistenceSyncTimer();
    this.ensureNoReplyQuickReplyTimer();
  }

  onModuleDestroy(): void {
    if (this.persistenceSyncTimer) {
      clearInterval(this.persistenceSyncTimer);
      this.persistenceSyncTimer = undefined;
    }
    if (this.noReplyQuickReplyTimer) {
      clearInterval(this.noReplyQuickReplyTimer);
      this.noReplyQuickReplyTimer = undefined;
    }
  }

  registerMessageObserver(observer: SupportMessageObserver): void {
    this.messageObservers.push(observer);
  }

  async hydrateFromPersistence(): Promise<void> {
    if (!this.persistence.isEnabled()) {
      return;
    }

    const startedAt = process.hrtime.bigint();
    const memoryBefore = this.captureMemoryUsageSnapshot();
    const state = await this.persistence.loadState();
    const persistedClientIds = new Set(state.clients.map(client => client.id));
    this.clients.clear();
    this.dialogs.clear();
    this.messages.clear();
    this.responseMetrics.clear();
    this.outbox.clear();
    this.coldReplyContext.clear();
    this.dialogsNeedingUnreadRebuild.clear();

    for (const client of state.clients) {
      this.clients.set(client.id, this.normalizeLoadedClient(client));
    }

    for (const dialog of state.dialogs) {
      const normalizedDialog = this.normalizeLoadedDialog(dialog);
      this.dialogs.set(normalizedDialog.id, normalizedDialog);
      this.messages.set(normalizedDialog.id, []);
      this.responseMetrics.set(normalizedDialog.id, []);
    }

    for (const message of state.messages) {
      const normalizedMessage = this.normalizeLoadedMessage(
        message as unknown as Record<string, unknown>
      );
      if (!normalizedMessage) {
        continue;
      }

      this.ensureClientAndDialogFromMessage(
        normalizedMessage,
        message as unknown as Record<string, unknown>,
        persistedClientIds.has(normalizedMessage.clientId)
      );

      const existing = this.messages.get(normalizedMessage.dialogId) ?? [];
      existing.push(normalizedMessage);
      this.messages.set(normalizedMessage.dialogId, existing);
    }

    for (const metric of state.responseMetrics) {
      const existing = this.responseMetrics.get(metric.dialogId) ?? [];
      existing.push(metric);
      this.responseMetrics.set(metric.dialogId, existing);
    }

    for (const command of state.outbox) {
      this.outbox.set(command.id, command);
    }

    for (const [dialogId, dialogMessages] of this.messages.entries()) {
      dialogMessages.sort(
        (left, right) => this.toTimestamp(left.createdAt) - this.toTimestamp(right.createdAt)
      );
      this.messages.set(dialogId, dialogMessages);
    }

    for (const [dialogId, metrics] of this.responseMetrics.entries()) {
      metrics.sort(
        (left, right) => this.toTimestamp(left.startedAt) - this.toTimestamp(right.startedAt)
      );
      this.responseMetrics.set(dialogId, metrics);
    }

    this.rebuildDialogsFromLoadedMessages();

    const durationMs = Number(process.hrtime.bigint() - startedAt) / 1_000_000;
    const memoryAfter = this.captureMemoryUsageSnapshot();
    this.logger.log(
      JSON.stringify({
        type: 'support_persistence_hydrate',
        clientsCount: state.clients.length,
        dialogsCount: state.dialogs.length,
        messagesCount: state.messages.length,
        responseMetricsCount: state.responseMetrics.length,
        outboxCount: state.outbox.length,
        durationMs: Number(durationMs.toFixed(2)),
        memoryBefore,
        memoryAfter
      })
    );
  }

  async resolveClient(query: ResolveClientQuery): Promise<{
    client: SupportClientProfile | null;
    dialogs: SupportDialogSummary[];
  }> {
    let client = this.findClientByQuery(query);
    if (!client) {
      client = await this.findAndCacheClientFromPersistence(query);
    }
    if (!client) {
      return { client: null, dialogs: [] };
    }

    const dialogs = this.listDialogsForClient(client.id)
      .filter(dialog => dialog.dialogScope !== SupportDialogScope.STATION)
      .map(dialog => this.toDialogSummary(dialog, dialog.lastInboundConnector ?? dialog.connectors[0]));
    return { client, dialogs };
  }

  async getRuntimeDiagnostics(user: RequestUser): Promise<{
    timestamp: string;
    inMemory: {
      clients: number;
      dialogs: number;
      messages: number;
      responseMetrics: number;
      outbox: number;
    };
    sync: {
      fullSyncEnabled: boolean;
      initialSyncCompleted: boolean;
      periodicSyncEnabled: boolean;
      intervalMs: number;
      inProgress: boolean;
      lastStartedAt?: string;
      lastCompletedAt?: string;
      lastDurationMs?: number;
      lastError?: string;
    };
    persistence: SupportPersistenceRuntimeDiagnostics;
    connectors: ReturnType<SupportConnectorRegistry['listEntries']>;
    legacyMaxCustody: { states: Record<string, number>; held: number; pendingWrites: number; writeFailures: number };
  }> {
    this.ensureStaff(user);
    const dialogs = Array.from(this.dialogs.values());
    const messagesCount = Array.from(this.messages.values()).reduce(
      (total, items) => total + items.length,
      0
    );
    const responseMetricsCount = Array.from(this.responseMetrics.values()).reduce(
      (total, items) => total + items.length,
      0
    );
    const persistence = await this.persistence.getRuntimeDiagnostics();
    const legacyMaxStates: Record<string, number> = { PENDING: 0, LEASED: 0, SENT: 0, FAILED: 0 };
    let held = 0;
    for (const command of this.outbox.values()) if (isMaxConnector(command.connector)) {
      const state = Object.prototype.hasOwnProperty.call(legacyMaxStates, command.status) ? command.status : 'OTHER';
      legacyMaxStates[state] = (legacyMaxStates[state] ?? 0) + 1;
      if (legacyMaxHeld(command)) held++;
    }
    return {
      timestamp: new Date().toISOString(),
      inMemory: {
        clients: this.clients.size,
        dialogs: dialogs.length,
        messages: messagesCount,
        responseMetrics: responseMetricsCount,
        outbox: this.outbox.size
      },
      sync: {
        fullSyncEnabled: this.persistenceSyncIntervalMs > 0,
        initialSyncCompleted: this.initialPersistenceSyncCompleted,
        periodicSyncEnabled: this.persistenceSyncIntervalMs > 0,
        intervalMs: this.persistenceSyncIntervalMs,
        inProgress: this.isPersistenceSyncInProgress,
        lastStartedAt: this.lastPersistenceSyncStartedAt,
        lastCompletedAt: this.lastPersistenceSyncCompletedAt,
        lastDurationMs: this.lastPersistenceSyncDurationMs,
        lastError: this.lastPersistenceSyncError
      },
      persistence,
      connectors: this.connectorRegistry.listEntries(),
      legacyMaxCustody: { states: legacyMaxStates, held, ...this.persistence.legacyMaxCustodyDiagnostics() }
    };
  }

  private reconcileState(): void {
    this.reconcileDuplicateClients();
    this.reconcileDuplicateDialogs();
  }

  private async syncFromPersistence(): Promise<boolean> {
    if (!this.persistence.isEnabled() || this.isPersistenceSyncInProgress || this.storedResolutionWrites > 0) {
      return false;
    }

    const startedAt = Date.now();
    this.lastPersistenceSyncStartedAt = new Date(startedAt).toISOString();
    this.isPersistenceSyncInProgress = true;
    try {
      await this.hydrateFromPersistence();
      this.reconcileState();
      const completedAt = Date.now();
      this.lastPersistenceSyncCompletedAt = new Date(completedAt).toISOString();
      this.lastPersistenceSyncDurationMs = Math.max(0, completedAt - startedAt);
      this.lastPersistenceSyncError = undefined;
      return true;
    } catch (error) {
      this.lastPersistenceSyncError = String(error);
      this.logger.error(`Support persistence sync failed: ${String(error)}`);
      return false;
    } finally {
      this.isPersistenceSyncInProgress = false;
    }
  }

  private async ensureInitialPersistenceSync(): Promise<void> {
    if (this.initialPersistenceSyncCompleted) {
      return;
    }
    if (!this.persistence.isEnabled() || this.persistenceSyncIntervalMs <= 0) {
      return;
    }
    this.initialPersistenceSyncCompleted = await this.syncFromPersistence();
  }

  private ensurePersistenceSyncTimer(): void {
    if (
      this.persistenceSyncTimer ||
      !this.persistence.isEnabled() ||
      this.persistenceSyncIntervalMs <= 0
    ) {
      return;
    }

    this.logger.log(
      `Support persistence periodic sync enabled (intervalMs=${this.persistenceSyncIntervalMs}).`
    );
    this.persistenceSyncTimer = setInterval(() => {
      void this.syncFromPersistence();
    }, this.persistenceSyncIntervalMs);
  }

  private ensureNoReplyQuickReplyTimer(): void {
    if (!this.noReplyQuickReplySweepEnabled || this.noReplyQuickReplyTimer) {
      return;
    }
    this.noReplyQuickReplyTimer = setInterval(() => {
      void this.sweepNoReplyQuickReplies().catch(() => this.logger.error('SUPPORT_QUICK_REPLY_WRITE_UNKNOWN'));
    }, 30000);
  }

  private async sweepNoReplyQuickReplies(): Promise<void> {
    for (const dialog of this.dialogs.values()) {
      if (dialog.status !== SupportDialogStatus.OPEN || !this.canReplyToDialog(dialog)) {
        continue;
      }

      const staffMessage = this.getLatestAwaitingClientStaffMessage(dialog.id);
      if (!staffMessage) {
        continue;
      }

      const connector =
        dialog.lastReplyConnector ||
        dialog.lastInboundConnector ||
        dialog.connectors[0];
      if (!connector) {
        continue;
      }

      const context = this.buildQuickReplyMatchContext(
        dialog,
        connector,
        this.getLatestClientMessage(dialog.id),
        staffMessage.createdAt
      );
      const rule = this.quickReplies.findMatchingRules(
        context,
        QuickReplyMode.AUTO_REPLY
      ).find(
        (candidate) =>
          candidate.triggerType === QuickReplyTriggerType.CLIENT_NO_REPLY_FOR
      );
      if (!rule) {
        continue;
      }

      const signature = `${dialog.id}:${staffMessage.id}:${rule.id}`;
      if (this.noReplyQuickReplySignatures.has(signature)) {
        continue;
      }
      this.noReplyQuickReplySignatures.add(signature);
      if (this.noReplyQuickReplySignatures.size > 5000) {
        this.noReplyQuickReplySignatures.clear();
        this.noReplyQuickReplySignatures.add(signature);
      }

      await this.sendQuickReplyAutoResponse(
        dialog,
        this.getLatestClientMessage(dialog.id) ?? staffMessage,
        connector,
        rule,
        context
      );
      this.persistDialog(dialog);
    }
  }

  private resolvePersistenceSyncIntervalMs(): number {
    const rawValue = Number(process.env.SUPPORT_PERSISTENCE_SYNC_INTERVAL_MS ?? 0);
    if (!Number.isFinite(rawValue) || rawValue < 0) {
      return 0;
    }
    if (rawValue === 0) {
      return 0;
    }
    return Math.max(1000, Math.floor(rawValue));
  }

  private readBooleanEnv(name: string, fallback: boolean): boolean {
    const raw = String(process.env[name] ?? '').trim().toLowerCase();
    if (!raw) return fallback;
    if (['1', 'true', 'yes', 'on'].includes(raw)) return true;
    if (['0', 'false', 'no', 'off'].includes(raw)) return false;
    return fallback;
  }

  private resolveOutboxMaxAttempts(): number {
    const rawValue = Number(process.env.SUPPORT_OUTBOX_MAX_ATTEMPTS ?? 100);
    if (!Number.isFinite(rawValue) || rawValue <= 0) {
      return 0;
    }
    return Math.max(1, Math.floor(rawValue));
  }

  private resolveDialogsExportMaxRangeDays(): number {
    const rawValue = Number(process.env.SUPPORT_DIALOGS_EXPORT_MAX_RANGE_DAYS ?? 31);
    if (!Number.isFinite(rawValue) || rawValue <= 0) {
      return 0;
    }
    return Math.min(Math.max(1, Math.floor(rawValue)), 366);
  }

  private resolveDialogsExportMaxDialogs(): number {
    const rawValue = Number(process.env.SUPPORT_DIALOGS_EXPORT_MAX_DIALOGS ?? 5000);
    if (!Number.isFinite(rawValue) || rawValue <= 0) {
      return 0;
    }
    return Math.min(Math.max(1, Math.floor(rawValue)), 100000);
  }

  private resolveDialogsExportMaxMessages(): number {
    const rawValue = Number(process.env.SUPPORT_DIALOGS_EXPORT_MAX_MESSAGES ?? 25000);
    if (!Number.isFinite(rawValue) || rawValue <= 0) {
      return 0;
    }
    return Math.min(Math.max(1, Math.floor(rawValue)), 500000);
  }

  authorizeMediaIngest(dto: IngestSupportEventDto, token?: string): void {
    if (!this.media.managedIngestEnabled) return;
    const connector = this.resolveIncomingConnector(dto);
    if (this.isMaxConnector(connector) || this.isLkConnector(connector)) authorizeSupportMedia(token);
  }

  async confirmMaxStationContact(dto: ConfirmMaxStationContactDto): Promise<SupportIngestEventResult> {
    if (!this.persistence.isEnabled()) {
      throw new ServiceUnavailableException('Support persistence is unavailable');
    }
    return this.ingestEventInternal({
      connector: SupportConnectorRoute.MAX_BOT,
      externalUserId: dto.externalUserId,
      externalChatId: dto.externalChatId,
      externalMessageId: dto.externalMessageId,
      phone: dto.phone,
      direction: SupportMessageDirection.INBOUND,
      senderIsBot: false,
      deliverToClient: false,
      kind: SupportMessageKind.CONTACT,
      eventType: 'CONTACT_SHARED',
      text: 'Номер MAX подтверждён для поддержки.'
    }, true);
  }

  async stationDialogs(viewer: string) {
    const dialogs = await this.persistence.listStationDialogs(stationPrefix(viewer));
    return { dialogs: dialogs.filter(dialog => ownsStationDialog(viewer, dialog))
      .sort((a, b) => this.toTimestamp(b.updatedAt) - this.toTimestamp(a.updatedAt))
      .slice(0, 200).map(dialog => ({
        id: dialog.id, dialogScope: dialog.dialogScope, stationId: dialog.stationId,
        stationName: dialog.stationName, status: dialog.status, updatedAt: dialog.updatedAt,
        updatedTs: this.toTimestamp(dialog.updatedAt),
        lastMessage: dialog.lastMessageAt ? {
          preview: dialog.lastMessageText, createdAt: dialog.lastMessageAt,
          createdTs: this.toTimestamp(dialog.lastMessageAt),
          direction: dialog.lastMessageSenderRole === Role.CLIENT ? 'INBOUND' : 'OUTBOUND',
          authorType: dialog.lastMessageSenderRole
        } : null
      })) };
  }

  async stationMessages(viewer: string, id: string, limit: number, before: number) {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 50 ||
        !Number.isFinite(new Date(before).getTime())) throw new BadRequestException();
    if (!id.startsWith(stationPrefix(viewer))) throw new NotFoundException();
    const deadline = performance.now() + 5000;
    const load = () => this.persistence.loadHistoryDialog(id, deadline);
    const dialog = await load();
    if (!dialog || !ownsStationDialog(viewer, dialog)) throw new NotFoundException();
    const connector = stationConnector(dialog.stationId);
    const messages = await this.persistence.findHistoryMessages(dialog, {
      connectors: [connector], limit,
      before: new Date(before).toISOString(), includeService: false
    }, deadline);
    const latest = await load();
    if (!latest || !ownsStationDialog(viewer, latest) || latest.clientId !== dialog.clientId) {
      throw new ServiceUnavailableException({ code: 'SUPPORT_HISTORY_CONTEXT_CHANGED' });
    }
    return { messages: messages.filter(message => message.dialogId === id && message.clientId === dialog.clientId &&
        message.connector === connector &&
        message.direction !== SupportMessageDirection.SYSTEM && this.toTimestamp(message.createdAt) < before)
      .sort((a, b) => this.toTimestamp(a.createdAt) - this.toTimestamp(b.createdAt)).slice(-limit)
      .map(({ id, dialogId, direction, senderRole, senderName, text, createdAt, externalMessageId, attachments, meta }) => {
        const hashes = meta?.stationSourceHashes;
        return { id, dialogId, direction, authorType: senderRole, senderName, text, createdAt, externalMessageId,
          attachments: attachments?.map((attachment, index) => ({
            ...attachment, ...(Array.isArray(hashes) ? { sourceSha256: hashes[index] } : {})
          })) };
      }) };
  }

  async stationEvent(viewer: string, dto: StationEventDto) {
    if (!this.persistence.isEnabled()) throw new ServiceUnavailableException();
    if (dto.stationId !== this.normalizeStationId(dto.stationId) ||
        (academyStationName(dto.stationId.toLowerCase()) && !academyStationName(dto.stationId))) {
      throw new BadRequestException('Canonical station key required');
    }
    if (!dto.text.trim() || dto.attachments?.some(a => !a || a.type !== 'IMAGE' ||
        !/^data:image\/webp;base64,[a-zA-Z0-9+/]+=*$/.test(a.url))) throw new BadRequestException();
    const { dialog } = await this.ingestEventInternal({
      connector: stationConnector(dto.stationId), dialogScope: SupportDialogScope.STATION,
      direction: SupportMessageDirection.INBOUND, kind: SupportMessageKind.TEXT, authorType: 'CLIENT',
      phone: dto.phone, stationId: dto.stationId,
      stationName: academyStationName(dto.stationId) ?? dto.stationName, text: dto.text,
      externalMessageId: dto.externalMessageId, attachments: dto.attachments,
      meta: { stationSourceHashes: (dto.attachments ?? []).map(a => createHash('sha256')
        .update(Buffer.from(a.url.split(',')[1], 'base64')).digest('hex')),
        stationCommand: createHash('sha256').update(JSON.stringify([
        dto.stationId, dto.text.trim(), (dto.attachments ?? []).map(a => [a.url, a.name, a.mimeType, a.size])
      ])).digest('hex') }
    }, false, viewer);
    return { dialog: { id: dialog.id, stationId: dialog.stationId, dialogScope: dialog.dialogScope } };
  }

  async ingestEvent(dto: IngestSupportEventDto): Promise<SupportIngestEventResult> {
    return this.ingestEventInternal(dto, false);
  }

  private async ingestEventInternal(
    dto: IngestSupportEventDto,
    verifiedMaxContact: boolean,
    stationViewer?: string
  ): Promise<SupportIngestEventResult> {
    // References belong to storage/read paths only. A raw ingress must never persist a forged
    // reference that later prevents reading the whole history page, even with media disabled.
    if (Array.isArray(dto.attachments) && dto.attachments.some(a => a &&
        (/^cup-media:/i.test(String(a.url ?? '').trim()) ||
          Object.prototype.hasOwnProperty.call(a, 'mediaRef') || Object.prototype.hasOwnProperty.call(a, 'mediaScope')))) {
      throw new BadRequestException({ code: 'SUPPORT_MEDIA_INPUT_INVALID', message: 'Прикрепите фото заново с устройства.' });
    }
    const normalizedDto = this.normalizeIncomingEvent(dto);
    const scoped = normalizedDto.dialogScope === SupportDialogScope.STATION;
    if (scoped) {
      const station = this.normalizeStationId(normalizedDto.stationId);
      if (!station || station === SUPPORT_UNASSIGNED_STATION_ID ||
          normalizedDto.connector !== (stationViewer ? stationConnector(station) : SupportConnectorRoute.LK_WEB_MESSENGER) ||
          (normalizedDto.selectedStationId && station !== normalizedDto.selectedStationId)) {
        throw new BadRequestException('Explicit station required');
      }
      normalizedDto.selectedStationId = station;
      normalizedDto.selectedStationName = normalizedDto.stationName;
      if (stationViewer) {
        const id = stationDialogId(stationViewer, station);
        const stored = await this.persistence.loadHistoryDialog(id);
        if (stored) {
          if (!ownsStationDialog(stationViewer, stored) || stored.status !== SupportDialogStatus.OPEN) {
            throw new BadRequestException('Station dialog unavailable');
          }
          if (!this.dialogs.has(id)) this.dialogs.set(id, this.normalizeLoadedDialog(stored));
        }
      }
    }
    const inboundId = stationViewer ? 'lk2-msg-' + createHash('sha256')
      .update(stationViewer + ':' + normalizedDto.externalMessageId).digest('hex') : undefined;
    if (dto.attachments?.length && this.media.managedIngestEnabled &&
        (this.isMaxConnector(normalizedDto.connector) || this.isLkConnector(normalizedDto.connector))) {
      const owner = stationViewer ? stationDialogId(stationViewer, normalizedDto.selectedStationId!) :
        JSON.stringify([normalizedDto.connector, normalizedDto.externalUserId, normalizedDto.externalChatId]);
      const prior = inboundId ? await this.persistence.stationMediaReceipt(inboundId, owner,
        String(dto.meta?.stationCommand), normalizedDto.connector) : null;
      normalizedDto.attachments = prior?.attachments ?? await this.media.prepare(dto.attachments,
        owner, this.isMaxConnector(normalizedDto.connector), undefined, inboundId);
    }
    supportDiagnostics.observe(dto, 'max_ingress', { connector: normalizedDto.connector,
      targetSource: 'inbound', targetPresent: Boolean(normalizedDto.externalChatId || normalizedDto.externalUserId),
      targetType: normalizedDto.externalChatId ? 'chat' : normalizedDto.externalUserId ? 'user' : 'UNKNOWN',
      bindingRef: supportDiagnostics.ref('binding', normalizedDto.externalChatId || normalizedDto.externalUserId) });
    const createdAt = this.resolveEventTimestamp(normalizedDto.timestamp);
    let normalizedPhone = this.normalizePhone(normalizedDto.phone);
    let normalizedEmail = this.normalizeEmail(normalizedDto.email);
    let phoneOwners: SupportClientProfile[] = [];
    if (verifiedMaxContact) {
      try {
        phoneOwners = await this.persistence.findClients({ phone: normalizedPhone, requireAllBackends: true });
      } catch {
        throw new ServiceUnavailableException('Support phone ownership lookup is unavailable');
      }
    }
    const identityOwner = await this.loadIngestIdentityOwner(normalizedDto);
    if (verifiedMaxContact && normalizedPhone) {
      const phone = normalizedPhone;
      if (phoneOwners.some(owner => owner.id !== identityOwner?.id) ||
          [...this.clients.values()].some(owner => owner.id !== identityOwner?.id && owner.phones.includes(phone)) ||
          (identityOwner?.authStatus === SupportClientAuthStatus.VERIFIED &&
            this.normalizePhone(identityOwner.primaryPhone) !== phone)) {
        throw new ConflictException({ code: 'MAX_STATION_CONTACT_CONFLICT' });
      }
    } else if (!identityOwner) {
      await this.ensureClientLoadedForIngestEvent(normalizedDto, normalizedPhone, normalizedEmail);
    }
    supportDiagnostics.observe(dto, 'max_binding', { connector: normalizedDto.connector,
      bindingPresent: Boolean(identityOwner), clientVerified: identityOwner?.authStatus === SupportClientAuthStatus.VERIFIED,
      bindingEqual: Boolean(identityOwner?.identities.some(identity => identity.connector === normalizedDto.connector
        && (!normalizedDto.externalUserId || identity.externalUserId === normalizedDto.externalUserId)
        && (!normalizedDto.externalChatId || identity.externalChatId === normalizedDto.externalChatId))) });
    const incomingKind = this.resolveMessageKind(normalizedDto, normalizedPhone, normalizedEmail);
    const ownedContact =
      !verifiedMaxContact && incomingKind === SupportMessageKind.CONTACT &&
      this.resolveIncomingDirection(normalizedDto, incomingKind) === SupportMessageDirection.INBOUND &&
      identityOwner?.authStatus === SupportClientAuthStatus.VERIFIED;

    if (ownedContact) {
      // A contact's phone describes its contents, not the verified sender's identity.
      normalizedDto.meta = {
        ...normalizedDto.meta,
        sharedContact: { phone: normalizedPhone, email: normalizedEmail }
      };
      normalizedDto.kind = incomingKind;
      normalizedDto.displayName = identityOwner.displayName;
      const ownerIdentity = identityOwner.identities.find((identity) =>
        identity.connector === normalizedDto.connector &&
        (!normalizedDto.externalUserId || identity.externalUserId === normalizedDto.externalUserId) &&
        (!normalizedDto.externalChatId || identity.externalChatId === normalizedDto.externalChatId)
      );
      normalizedDto.externalUserId = ownerIdentity?.externalUserId;
      normalizedDto.externalChatId = ownerIdentity?.externalChatId;
      normalizedDto.username = ownerIdentity?.username;
      normalizedPhone = this.normalizePhone(identityOwner.primaryPhone);
      normalizedEmail = undefined;
    } else if (
      (this.isLkConnector(normalizedDto.connector) || this.isMaxConnector(normalizedDto.connector)) &&
      identityOwner?.authStatus === SupportClientAuthStatus.VERIFIED &&
      normalizedPhone &&
      !identityOwner.phones.includes(normalizedPhone)
    ) {
      supportDiagnostics.observe(dto, 'max_binding', { code: 'UPSTREAM_REFUSED', bindingEqual: false, connector: normalizedDto.connector });
      throw new BadRequestException('Support identity conflicts with the verified client phone');
    }
    const client = this.resolveOrCreateClient(
      normalizedDto,
      normalizedPhone,
      normalizedEmail,
      createdAt,
      // A validated channel owner outranks incidental phone/email matches for
      // every event, including text. Never merge historical profiles on send.
      identityOwner?.id ?? (verifiedMaxContact ? null : undefined)
    );

    const selectedStationId = this.normalizeStationId(normalizedDto.selectedStationId);
    const connectorFallbackStationId =
      (this.isLkConnector(normalizedDto.connector) ||
        this.isMaxConnector(normalizedDto.connector))
        ? this.normalizeStationId(client.currentStationId)
        : undefined;
    const stationId =
      selectedStationId ??
      connectorFallbackStationId ??
      SUPPORT_UNASSIGNED_STATION_ID;
    const resolvedStationNameSource = selectedStationId
      ? normalizedDto.selectedStationName ?? normalizedDto.stationName
      : undefined;
    const stationName =
      this.resolveStationName(
        resolvedStationNameSource,
        connectorFallbackStationId ? client.currentStationName : undefined,
        stationId
      ) ?? SUPPORT_UNASSIGNED_STATION_NAME;

    if (selectedStationId && !scoped) {
      client.currentStationId = stationId;
      client.currentStationName = stationName;
      client.updatedAt = createdAt;
    }
    // Queue one profile snapshot after applying the station to avoid an older
    // asynchronous write restoring the previous station.
    if (!stationViewer) this.persistClient(client);

    const dialog = this.resolveDialog(
      client,
      stationId,
      stationName,
      normalizedDto.subject,
      normalizedDto.connector,
      selectedStationId,
      this.resolveDialogScope(normalizedDto.dialogScope),
      createdAt,
      stationViewer
    );
    const kind = this.resolveMessageKind(normalizedDto, normalizedPhone, normalizedEmail);
    const direction = this.resolveIncomingDirection(normalizedDto, kind);
    const senderRole = this.resolveIncomingSenderRole(direction, kind);

    const message = this.shouldCreateMessage(normalizedDto, kind, normalizedPhone, normalizedEmail)
      ? this.buildMessage(normalizedDto, {
          dialog,
          client,
          createdAt,
          direction,
          kind,
          senderRole,
          normalizedPhone,
          normalizedEmail
        })
      : undefined;

    if (message && this.isMaxConnector(normalizedDto.connector)) supportDiagnostics.link(dto, message);

    const contactReminderStage = this.updateContactReminderStage(
      client,
      direction,
      kind,
      createdAt
    );

    dialog.authStatus = client.authStatus;
    dialog.currentPhone = client.primaryPhone;
    dialog.phones = [...client.phones];
    dialog.emails = [...client.emails];
    dialog.connectors = this.mergeConnectors(dialog.connectors, [normalizedDto.connector]);
    dialog.lastInboundConnector =
      direction === SupportMessageDirection.INBOUND
        ? normalizedDto.connector
        : dialog.lastInboundConnector;
    dialog.subject =
      this.normalizeDialogSubject(dialog.subject) ?? this.buildDialogSubject(client, stationName);
    dialog.updatedAt = createdAt;

    let outbox: SupportOutboxCommand | undefined;
    let emittedMessage = message;
    if (stationViewer) {
      if (!message) throw new BadRequestException('Station message required');
      message.id = inboundId!;
      const result = await this.persistence.acceptStationMessage(client, message, stored => {
        const next = structuredClone(stored ?? dialog);
        if (!ownsStationDialog(stationViewer, next) || next.clientId !== client.id ||
            next.status !== SupportDialogStatus.OPEN) throw new ServiceUnavailableException();
        next.unreadCount += 1;
        next.isResolved = false;
        next.resolvedAt = undefined;
        next.resolvedByUserId = undefined;
        next.waitingForStaffSince ??= createdAt;
        next.pendingClientMessageIds = this.mergeIds(next.pendingClientMessageIds, [message.id]);
        next.lastInboundConnector = message.connector;
        next.lastClientMessageAt = this.maxDate([next.lastClientMessageAt, createdAt]);
        if (this.toTimestamp(createdAt) >= this.toTimestamp(next.lastMessageAt)) {
          next.lastMessageAt = next.lastRankingMessageAt = next.updatedAt = createdAt;
          next.lastMessageText = this.formatDialogPreview(message);
          next.lastMessageSenderRole = message.senderRole;
          next.ai = message.ai;
        }
        this.syncDialogMarkers(next);
        return next;
      });
      if (!ownsStationDialog(stationViewer, result.dialog) || result.message.connector !== normalizedDto.connector ||
          result.dialog.id !== dialog.id) throw new ServiceUnavailableException();
      this.cacheStationReceipt(result.dialog, result.message);
      return { client, dialog: result.dialog, message: result.message, canReplyToClient: this.canReplyToDialog(result.dialog) };
    }
    const duplicateInboundMessage =
      message && direction === SupportMessageDirection.INBOUND
        ? this.findDuplicateInboundMessage(dialog.id, message)
        : undefined;
    if (duplicateInboundMessage) {
      emittedMessage = duplicateInboundMessage;
    }

    if (message && !duplicateInboundMessage) {
      this.appendMessage(dialog, message);
      if (direction === SupportMessageDirection.INBOUND) {
        dialog.unreadCount += 1;
        if (!this.isSystemDialogMessage(message)) {
          dialog.isResolved = false;
          dialog.resolvedAt = undefined;
          dialog.resolvedByUserId = undefined;
        }
        if (this.isActionableClientMessage(message)) {
          dialog.waitingForStaffSince = dialog.waitingForStaffSince ?? createdAt;
          dialog.pendingClientMessageIds = this.mergeIds(dialog.pendingClientMessageIds, [message.id]);
        }
        dialog.lastClientMessageAt = createdAt;
      } else if (direction === SupportMessageDirection.OUTBOUND) {
        dialog.lastStaffMessageAt = createdAt;
      }

      if (message.ai) {
        dialog.ai = message.ai;
      }

      if (
        this.shouldDeliverIncomingEventToClient(normalizedDto, direction) &&
        this.canReplyToDialog(dialog)
      ) {
        outbox = this.createOutboxCommand(dialog, message, normalizedDto.connector);
        if (outbox) {
          outbox = await this.acceptOutbox(outbox);
          dialog.lastReplyConnector = normalizedDto.connector;
        }
      }

      if (
        direction === SupportMessageDirection.INBOUND &&
        this.canReplyToDialog(dialog) &&
        this.isActionableClientMessage(message)
      ) {
        const autoReplyOutbox = await this.trySendQuickReplyAutoResponse(
          dialog,
          message,
          normalizedDto.connector
        );
        if (autoReplyOutbox) {
          outbox = autoReplyOutbox;
        }
      }
    }

    this.persistDialog(dialog);

    return {
      client,
      dialog,
      message: emittedMessage,
      outbox,
      requiredAction:
        client.authStatus !== SupportClientAuthStatus.VERIFIED
          ? 'REQUEST_CONTACT'
          : dialog.stationId === SUPPORT_UNASSIGNED_STATION_ID
            ? 'REQUEST_STATION'
            : undefined,
      contactReminderStage,
      canReplyToClient: this.canReplyToDialog(dialog)
    };
  }

  listConnectors(user: RequestUser): SupportConnectorSummary[] {
    const dialogs = this.listAccessibleDialogs(user);
    const byConnector = new Map<SupportConnectorRoute, SupportDialog[]>();

    for (const dialog of dialogs) {
      for (const connector of this.getAccessibleDialogConnectors(dialog, user)) {
        const existing = byConnector.get(connector) ?? [];
        existing.push(dialog);
        byConnector.set(connector, existing);
      }
    }

    return Array.from(byConnector.entries())
      .map(([connector, connectorDialogs]) => {
        const stations = new Set(connectorDialogs.map((dialog) => dialog.stationId));
        return {
          connector,
          stationsCount: stations.size,
          dialogsCount: connectorDialogs.length,
          unreadMessagesCount: connectorDialogs.reduce(
            (sum, dialog) => sum + dialog.unreadCount,
            0
          ),
          unverifiedDialogsCount: connectorDialogs.filter(
            (dialog) => dialog.authStatus !== SupportClientAuthStatus.VERIFIED
          ).length
        };
      })
      .sort((left, right) => left.connector.localeCompare(right.connector));
  }

  listStationsByConnector(
    connector: SupportConnectorRoute,
    user: RequestUser
  ): SupportStationSummary[] {
    if (!this.isConnectorAllowedForUser(user, connector)) {
      return [];
    }

    const dialogs = this.listAccessibleDialogs(user).filter((dialog) =>
      dialog.connectors.includes(connector)
    );
    const byStation = new Map<string, SupportDialog[]>();

    for (const dialog of dialogs) {
      const existing = byStation.get(dialog.stationId) ?? [];
      existing.push(dialog);
      byStation.set(dialog.stationId, existing);
    }

    return Array.from(byStation.entries())
      .map(([stationId, stationDialogs]) => ({
        connector,
        stationId,
        stationName: stationDialogs[0]?.stationName ?? this.resolveStationName(undefined, undefined, stationId),
        dialogsCount: stationDialogs.length,
        unreadDialogsCount: stationDialogs.filter((dialog) => dialog.unreadCount > 0).length,
        unreadMessagesCount: stationDialogs.reduce((sum, dialog) => sum + dialog.unreadCount, 0),
        unverifiedDialogsCount: stationDialogs.filter(
          (dialog) => dialog.authStatus !== SupportClientAuthStatus.VERIFIED
        ).length,
        lastMessageAt: this.maxDate(stationDialogs.map((dialog) => dialog.lastMessageAt))
      }))
      .sort((left, right) => left.stationId.localeCompare(right.stationId));
  }

  listDialogsByStation(
    connector: SupportConnectorRoute,
    stationId: string,
    user: RequestUser
  ): SupportDialogSummary[] {
    return this.collectDialogSummaries(user, { connector, stationId }).sort((left, right) =>
      this.compareDialogSummaryRank(left, right)
    );
  }

  listDialogs(user: RequestUser, filters: SupportDialogFilters = {}): SupportDialogSummary[] {
    return this.collectDialogSummaries(user, filters).sort((left, right) =>
      this.compareDialogSummaryRank(left, right)
    );
  }

  listDialogsWindow(
    user: RequestUser,
    filters: SupportDialogFilters = {},
    targetCount = 0
  ): SupportDialogSummary[] {
    const normalizedTargetCount = this.resolveDialogWindowTargetCount(targetCount);
    if (normalizedTargetCount <= 0) {
      return [];
    }

    return this.collectDialogSummaries(user, filters, normalizedTargetCount);
  }

  async listDialogsWindowWithReadThrough(
    user: RequestUser, filters: SupportDialogFilters = {}, targetCount = 0, phone?: string
  ): Promise<SupportDialogSummary[]> {
    this.ensureStaff(user);
    if (!this.hasDialogPermission(user, 'dialogs:read')) throw new ForbiddenException('Dialog read permission required');
    if (filters.connector && !this.isConnectorAllowedForUser(user, filters.connector)) return [];
    const limit = this.resolveDialogWindowTargetCount(targetCount);
    if (!limit) return [];
    if (limit > 5000) throw new ServiceUnavailableException({ code: 'SUPPORT_DIALOG_LIST_BUDGET_EXCEEDED' });
    if (!this.persistence.isEnabled()) {
      const rows = phone ? this.listAccessibleDialogs(user, filters).filter(dialog => this.dialogMatchesPhone(dialog, phone)) : [];
      return phone ? rows.map(dialog => this.toDialogSummary(dialog, filters.connector, user)) : this.listDialogsWindow(user, filters, limit);
    }
    const deadline = performance.now() + 5000;
    const routes = Object.values(SupportConnectorRoute).map(route => ({ route, aliases: [route,
      ...(this.connectorRegistry.listEntries().find(entry => entry.route === route)?.aliases ?? [])]
      .map(alias => alias.trim().toUpperCase()) }));
    const allowedRoutes = routes.map(entry => entry.route).filter(route => this.isConnectorAllowedForUser(user, route));
    if (!allowedRoutes.length) return [];
    const stationScope = getStationScopeForPermission(user, 'dialogs:read');
    if (stationScope !== null && !stationScope.length) return [];
    const predicates: Record<string, unknown>[] = [];
    if (filters.stationId) predicates.push({ stationId: filters.stationId });
    if (stationScope !== null) {
      const tokens = new Set(stationScope.flatMap(id => [id, this.normalizeStationId(id) ?? id,
        ...this.resolveStationAccessAliases(id, id)]).map(id => id.toLowerCase()));
      const names = this.stationMappings.filter(mapping => [mapping.key, mapping.stationId, mapping.stationName]
        .some(value => tokens.has(value.toLowerCase()))).map(mapping => mapping.stationName.toLowerCase());
      this.stationMappings.filter(mapping => names.includes(mapping.stationName.toLowerCase()))
        .forEach(mapping => [mapping.key, mapping.stationId, mapping.stationName].forEach(value => tokens.add(value.toLowerCase())));
      const lower = (value: unknown) => ({ $toLower: { $trim: { input: { $convert: { input: value, to: 'string', onError: '', onNull: '' } } } } });
      predicates.push({ stationId: { $ne: SUPPORT_UNASSIGNED_STATION_ID }, $expr: { $or: [
        { $in: [lower('$stationId'), [...tokens]] }, { $in: [lower('$stationName'), names] },
        { $gt: [{ $size: { $setIntersection: [{ $map: {
          input: { $cond: [{ $isArray: '$accessStationIds' }, '$accessStationIds', []] }, as: 'id', in: lower('$$id')
        } }, [...tokens]] } }, 0] }
      ] } });
    }
    const cachedPrefix: SupportDialogSummary[] = [];
    for (const raw of this.dialogs.values()) {
      const dialog = this.normalizeDialogForList(raw), client = this.clients.get(dialog.clientId);
      if (!this.matchesDialogListFilters(dialog, user, filters)) continue;
      if (phone && !this.dialogMatchesPhone(dialog, phone) &&
        ![client?.primaryPhone, ...(client?.phones ?? [])].some(value => this.normalizePhone(value) === phone)) continue;
      this.insertDialogSummaryByCompatibleRank(cachedPrefix,
        this.toDialogSummary(dialog, filters.connector, user, client ?? null, true), limit);
    }
    const initialCache = new Map(cachedPrefix.map(summary => [summary.dialogId,
      supportDialogHistoryBinding(this.normalizeDialogForList(this.dialogs.get(summary.dialogId)!))]));
    const ids = await this.persistence.findDialogListIds({ limit, scope: predicates.length ? { $and: predicates } : {},
      routes, allowedRoutes, connector: filters.connector, phone }, deadline);
    const selectedIds = [...new Set([...ids, ...initialCache.keys()])];
    const projectDialog = (raw: SupportDialog) => {
      const dialog = this.normalizeDialogForList(raw);
      return { summary: this.toDialogSummary(dialog, filters.connector, user, null, true),
        pendingClientMessageIds: [...dialog.pendingClientMessageIds].sort() };
    };
    const contexts = await this.persistence.loadDialogListContexts(selectedIds, deadline, projectDialog);
    const first = new Map(contexts.map(context => [context.dialog.id, context]));
    // A second bounded exact-ID read catches station/owner changes during client lookup.
    const latest = await this.persistence.loadDialogListContexts(selectedIds, deadline, projectDialog);
    const persisted = new Map(latest.map(context => [context.dialog.id, context]));
    for (const [id, context] of first) {
      const current = persisted.get(id);
      if (!current || supportDialogHistoryBinding(current.dialog) !== supportDialogHistoryBinding(context.dialog)
        || !isDeepStrictEqual(projectDialog(current.dialog), projectDialog(context.dialog))) {
        throw new ServiceUnavailableException({ code: 'SUPPORT_DIALOG_LIST_CONTEXT_CHANGED' });
      }
    }
    const selected = new Set(ids);
    const summaries = new Map<string, SupportDialogSummary>();
    const add = (raw: SupportDialog, client: SupportDialogSummaryClient | null, checkPhone: boolean) => {
      const dialog = this.normalizeDialogForList(raw);
      if (!this.matchesDialogListFilters(dialog, user, filters)) return;
      if (checkPhone && phone && !this.dialogMatchesPhone(dialog, phone) &&
        !(client?.primaryPhone && this.normalizePhone(client.primaryPhone) === phone)) return;
      const summary = this.toDialogSummary(dialog, filters.connector, user, client, true);
      if (this.shouldIncludeCompatibleDialog(summary)) summaries.set(dialog.id, summary);
    };
    for (const context of latest) {
      // Phone selection has already matched an exact persisted client phone or dialog phone.
      if (selected.has(context.dialog.id)) add(context.dialog, context.client, false);
    }
    for (const id of initialCache.keys()) {
      const raw = this.dialogs.get(id);
      if (!raw) continue;
      const dialog = this.normalizeDialogForList(raw), stored = persisted.get(id);
      if (!this.matchesDialogListFilters(dialog, user, filters)) continue;
      if (initialCache.has(id) && supportDialogHistoryBinding(dialog) !== initialCache.get(id)) {
        throw new ServiceUnavailableException({ code: 'SUPPORT_DIALOG_LIST_CONTEXT_CHANGED' });
      }
      if (stored) {
        if (stored.dialog.clientId !== dialog.clientId) throw new ServiceUnavailableException({ code: 'SUPPORT_DIALOG_LIST_CONTEXT_CHANGED' });
        if (!this.matchesDialogListFilters(this.normalizeDialogForList(stored.dialog), user, filters)) continue;
        if (this.toTimestamp(raw.updatedAt) < this.toTimestamp(stored.dialog.updatedAt)) continue;
      }
      add(raw, stored?.client ?? this.clients.get(raw.clientId) ?? null, true);
    }
    return [...summaries.values()].sort((a, b) => this.compareCompatibleSupportDialogRank(a, b)).slice(0, limit);
  }

  private normalizeDialogForList(raw: SupportDialog): SupportDialog {
    const dialog = structuredClone(raw), legacy = dialog as unknown as Record<string, unknown>;
    dialog.lastMessageText ??= this.readStringValue(legacy.lastMessagePreview);
    const author = this.readStringValue(dialog.lastMessageSenderRole ?? legacy.lastMessageAuthorType);
    if (author) dialog.lastMessageSenderRole = this.normalizeLoadedSenderRole(author,
      this.normalizeLoadedDirection(legacy.lastMessageDirection, author));
    return this.normalizeLoadedDialog(dialog, false);
  }

  getDialogSummary(dialogId: string, user: RequestUser): SupportDialogSummary {
    const dialog = this.getDialogOrThrow(dialogId);
    this.ensureDialogAccess(dialog, user);
    const connector = this.resolvePreferredDialogConnector(dialog, user);
    return this.toDialogSummary(dialog, connector, user);
  }

  cacheDialogVivaCabinetLookup(
    dialogId: string,
    user: RequestUser,
    lookup: VivaClientCabinetLookup
  ): SupportDialogSummary {
    const dialog = this.getDialogOrThrow(dialogId);
    this.ensureDialogAccess(dialog, user);
    const connector = this.resolvePreferredDialogConnector(dialog, user);
    const vivaCabinetUrl = String(lookup.vivaCabinetUrl ?? '').trim();

    if (lookup.status !== 'FOUND' || !vivaCabinetUrl) {
      return this.toDialogSummary(dialog, connector, user);
    }

    const currentSettings = this.normalizeDialogSettings(dialog.settings);
    const nextSettings = this.normalizeDialogSettings({
      ...(dialog.settings ?? {}),
      vivaStatus: 'FOUND',
      vivaClientId: String(lookup.vivaClientId ?? '').trim() || undefined,
      vivaCabinetUrl
    });
    const changed =
      currentSettings?.vivaStatus !== nextSettings?.vivaStatus ||
      currentSettings?.vivaClientId !== nextSettings?.vivaClientId ||
      currentSettings?.vivaCabinetUrl !== nextSettings?.vivaCabinetUrl;

    if (changed) {
      dialog.settings = nextSettings;
      dialog.updatedAt = new Date().toISOString();
      this.persistDialog(dialog);
    }

    return this.toDialogSummary(dialog, connector, user);
  }

  async listDialogsByPhone(
    phone: string,
    user: RequestUser,
    filters: SupportDialogFilters = {},
    targetCount = 200
  ): Promise<SupportDialogSummary[]> {
    this.ensureStaff(user);
    if (filters.connector && !this.isConnectorAllowedForUser(user, filters.connector)) {
      return [];
    }
    const normalizedPhone = this.normalizePhone(phone);
    if (!normalizedPhone) {
      return [];
    }

    if (this.persistence.isEnabled()) {
      return this.listDialogsWindowWithReadThrough(user, filters, targetCount, normalizedPhone);
    }

    const dialogs = this.listAccessibleDialogs(user, filters).filter(dialog =>
      this.dialogMatchesPhone(dialog, normalizedPhone)
    );

    const byId = new Map<string, SupportDialog>();
    for (const dialog of dialogs) {
      byId.set(dialog.id, dialog);
    }

    return Array.from(byId.values())
      .map((dialog) => this.toDialogSummary(dialog, filters.connector, user))
      .sort((left, right) => this.compareDialogSummaryRank(left, right));
  }

  async listMessages(
    dialogId: string,
    user: RequestUser,
    options: SupportMessagesListOptions = {}
  ): Promise<SupportMessage[]> {
    if (this.persistence.isEnabled()) {
      return this.listPersistedDialogMessages(dialogId, user, options);
    }
    const dialog = this.getDialogOrThrow(dialogId);
    this.ensureDialogAccess(dialog, user);
    if (this.isStaff(user)) {
      dialog.unreadCount = 0;
      this.persistDialog(dialog);
    }

    const includeService = options.includeService === true;
    const beforeTs = this.toTimestamp(options.before);
    const limit = this.resolveMessagesLimit(options.limit);
    const relatedDialogs = await this.findRelatedDialogsForHistory(dialog, user);
    const regularMessages = this.collectRegularDialogMessages(
      relatedDialogs,
      user,
      beforeTs,
      includeService
    );

    if (!includeService) {
      return regularMessages.length <= limit
        ? regularMessages
        : regularMessages.slice(regularMessages.length - limit);
    }

    const serviceMessages = await this.collectServiceDialogMessages(
      relatedDialogs,
      user,
      beforeTs,
      Math.max(limit * 2, limit),
      options.before
    );
    const merged = [...regularMessages, ...serviceMessages].sort(
      (left, right) => this.toTimestamp(left.createdAt) - this.toTimestamp(right.createdAt)
    );

    return merged.length <= limit ? merged : merged.slice(merged.length - limit);
  }

  private async listPersistedDialogMessages(
    dialogId: string, user: RequestUser, options: SupportMessagesListOptions
  ): Promise<SupportMessage[]> {
    this.ensureStaff(user);
    const deadline = performance.now() + 5000;
    const stored = await this.persistence.loadHistoryDialog(dialogId, deadline);
    const cached = this.dialogs.get(dialogId);
    if (!stored && !cached) throw new NotFoundException(`Support dialog ${dialogId} not found`);
    const dialog = this.normalizeLoadedDialog(stored ?? cached!);
    this.ensureDialogAccess(dialog, user);
    const binding = supportDialogHistoryBinding(dialog);
    const initialCacheBinding = cached ? supportDialogHistoryBinding(this.normalizeLoadedDialog(cached)) : null;
    const checkCache = () => {
      const current = this.dialogs.get(dialogId);
      if (!current) return;
      this.ensureDialogAccess(current, user);
      if (current.clientId !== dialog.clientId ||
        supportDialogHistoryBinding(this.normalizeLoadedDialog(current)) !== (initialCacheBinding ?? binding)) {
        throw new ServiceUnavailableException({ code: 'SUPPORT_HISTORY_CONTEXT_CHANGED' });
      }
    };
    checkCache();

    const includeService = options.includeService === true;
    const beforeTs = this.toTimestamp(options.before);
    const limit = this.resolveMessagesLimit(options.limit);
    // Preserve already-cached related history. Do not load any additional
    // phone-neighbour dialogs, clients or partial pages into the shared cache.
    const related = cached ? await this.findRelatedDialogsForHistory(dialog, user, false) : [dialog];
    const persisted = stored ? await this.persistence.findHistoryMessages(stored, {
      connectors: this.getAccessibleDialogConnectors(dialog, user),
      connectorAliases: this.connectorRegistry.listEntries().filter(entry =>
        this.getAccessibleDialogConnectors(dialog, user).includes(entry.route)).flatMap(entry => entry.aliases),
      limit, before: options.before, includeService
    }, deadline) : [];
    const normalized = persisted.map(message => this.normalizeLoadedMessage(
      message as unknown as Record<string, unknown>)).filter((message): message is SupportMessage => Boolean(message));
    const serviceMessages = includeService
      ? await this.collectServiceDialogMessages(related, user, beforeTs, limit, options.before, deadline) : [];

    // An awaited read may race a station reassignment, permission change or
    // cache update. Reauthorize before returning any content or marking it read.
    if (stored) {
      const latest = await this.persistence.loadHistoryDialog(dialogId, deadline);
      if (!latest) throw new ServiceUnavailableException({ code: 'SUPPORT_HISTORY_CONTEXT_CHANGED' });
      const latestDialog = this.normalizeLoadedDialog(latest);
      this.ensureDialogAccess(latestDialog, user);
      if (supportDialogHistoryBinding(latestDialog) !== binding) {
        throw new ServiceUnavailableException({ code: 'SUPPORT_HISTORY_CONTEXT_CHANGED' });
      }
    }
    checkCache();
    related.forEach(candidate => this.ensureDialogAccess(this.dialogs.get(candidate.id) ?? candidate, user));
    const regular = this.collectRegularDialogMessages(related, user, beforeTs, includeService);
    const messages = this.deduplicateMessagesById([...regular, ...normalized, ...serviceMessages])
      .filter(message => message.dialogId === dialogId || related.some(candidate => candidate.id === message.dialogId))
      .filter(message => this.isConnectorAllowedForUser(user, message.connector))
      .filter(message => includeService || !this.isSystemDialogMessage(message) || this.isQuickReplyAutoResponseMessage(message))
      .filter(message => beforeTs <= 0 || this.toTimestamp(message.createdAt) < beforeTs);
    if (stored) {
      const marked = await this.persistence.markHistoryRead(stored, deadline);
      checkCache();
      const current = this.dialogs.get(dialogId);
      if (marked && current && current.unreadCount === stored.unreadCount &&
        current.updatedAt === stored.updatedAt && current.lastMessageAt === stored.lastMessageAt &&
        JSON.stringify(current.pendingClientMessageIds ?? []) === JSON.stringify(stored.pendingClientMessageIds ?? [])) {
        current.unreadCount = 0;
        current.hasUnreadMessages = false;
      }
    }
    return messages.length <= limit ? messages : messages.slice(-limit);
  }

  async listServiceMessages(
    dialogId: string,
    user: RequestUser,
    options: SupportMessagesListOptions = {}
  ): Promise<SupportMessage[]> {
    const dialog = this.getDialogOrThrow(dialogId);
    this.ensureDialogAccess(dialog, user);

    const limit = this.resolveMessagesLimit(options.limit);
    const beforeTs = this.toTimestamp(options.before);
    return this.listServiceMessagesForDialog(dialog, user, {
      limit,
      before: options.before,
      beforeTs
    });
  }

  async replyToDialogWithReadThrough(
    dialogId: string,
    dto: ReplySupportDialogDto,
    user: RequestUser,
    commandKey?: string
  ): Promise<{ dialog: SupportDialog; message: SupportMessage; outbox?: SupportOutboxCommand }> {
    this.ensureStaff(user);
    const cached = this.dialogs.get(dialogId);
    if ((!cached || !this.clients.has(cached.clientId)) && this.persistence.isEnabled()) {
      const context = await this.persistence.loadReplyContext(dialogId);
      if (!context) throw new NotFoundException(`Support dialog ${dialogId} not found`);
      // An inbound event or another reply may have warmed the cache while Mongo was read.
      // Photo replies perform another bounded binding read after materialization; text keeps the
      // existing synchronous path between choosing the cached objects and appending the reply.
      const dialog = this.dialogs.get(dialogId) ?? this.normalizeLoadedDialog(context.dialog);
      if (dialog.clientId !== context.client.id) {
        throw new ServiceUnavailableException({ code: 'SUPPORT_REPLY_CONTEXT_CONFLICT' });
      }
      this.ensureDialogAccess(dialog, user);
      if (!this.isDialogActiveForUser(dialog, user) || dialog.status === SupportDialogStatus.CLOSED) {
        throw new ForbiddenException('Dialog is closed or inactive for your station');
      }
      const connector = this.resolveAllowedReplyConnector(dialog, user, dto.connector);
      const client = this.clients.get(dialog.clientId);
      // A concurrently changed identity must never be replaced by the older lookup.
      if (client && supportClientReplyBinding(client) !== supportClientReplyBinding(context.client)) {
        throw new ServiceUnavailableException({ code: 'SUPPORT_REPLY_CONTEXT_CONFLICT' });
      }
      this.ensureReplyRecipient(client ?? context.client, connector);
      if (!this.clients.has(dialog.clientId)) this.clients.set(dialog.clientId, this.normalizeLoadedClient(context.client));
      if (!this.dialogs.has(dialogId)) {
        this.dialogs.set(dialogId, dialog);
        this.coldReplyContext.set(dialogId, { latestInbound: context.latestInbound, firstInboundId: context.firstInboundId });
      }
    }
    return this.replyToDialog(dialogId, dto, user, commandKey);
  }

  async replyToDialog(
    dialogId: string,
    dto: ReplySupportDialogDto,
    user: RequestUser,
    commandKey?: string
  ): Promise<{ dialog: SupportDialog; message: SupportMessage; outbox?: SupportOutboxCommand }> {
    const dialog = this.getDialogOrThrow(dialogId);
    this.ensureDialogAccess(dialog, user);
    this.ensureStaff(user);
    if (!this.isDialogActiveForUser(dialog, user)) {
      throw new ForbiddenException('Dialog is inactive for your station');
    }

    if (dialog.status === SupportDialogStatus.CLOSED) {
      throw new ForbiddenException('Dialog is closed');
    }

    const connector = dto.connector
      ? this.resolveAllowedReplyConnector(dialog, user, dto.connector)
      : this.resolveAllowedReplyConnector(dialog, user);
    this.ensureReplyRecipient(this.clients.get(dialog.clientId), connector);
    const stationReply = dialog.dialogScope === SupportDialogScope.STATION;
    if (stationReply && dialog.id.startsWith('lk2-') &&
        (!hasStationConnector(dialog) || connector !== stationConnector(dialog.stationId))) {
      throw new ConflictException({ code: 'SUPPORT_REPLY_CONTEXT_CONFLICT' });
    }
    if (stationReply && (dto.attachments?.length ?? 0) > 4) {
      throw new BadRequestException({ code: 'SUPPORT_MEDIA_TOO_MANY', message: 'Можно прикрепить до четырёх фото.' });
    }
    if (stationReply && (!commandKey || !/^[a-zA-Z0-9_-]{16,128}$/.test(commandKey))) {
      throw new BadRequestException({ code: 'STATION_REPLY_KEY_REQUIRED' });
    }
    const createdAt = new Date().toISOString();
    const senderRole = this.resolveSenderRole(user.roles);
    const binding = supportClientReplyBinding(this.clients.get(dialog.clientId)!);
    const dialogBinding = supportDialogHistoryBinding(dialog);
    const text = String(dto.text ?? '').trim();
    const replyId = stationReply ? 'lk2-reply-' + createHash('sha256')
      .update(JSON.stringify([user.id, dialog.id, commandKey])).digest('hex') : undefined;
    const stationCommand = stationReply ? createHash('sha256').update(JSON.stringify([
      text, connector, dto.quickReplyRuleId, (dto.attachments ?? []).map(a => [a.type, a.url, a.name, a.mimeType, a.size])
    ])).digest('hex') : undefined;
    const prior = replyId && stationCommand && dto.attachments?.length
      ? await this.persistence.stationMediaReceipt(replyId, dialog.id, stationCommand, connector) : null;
    const attachments = dto.attachments?.length
      ? prior?.attachments ?? await this.media.prepare(dto.attachments, JSON.stringify([dialog.clientId, dialog.id]),
        false, undefined, replyId) : [];
    if (attachments.length && this.persistence.isEnabled()) {
      const fresh = await this.persistence.loadReplyContext(dialogId);
      if (!fresh || supportClientReplyBinding(fresh.client) !== binding ||
          supportDialogHistoryBinding(this.normalizeLoadedDialog(fresh.dialog)) !== dialogBinding ||
          fresh.dialog.status === SupportDialogStatus.CLOSED) {
        throw new ConflictException({ code: 'SUPPORT_REPLY_CONTEXT_CONFLICT' });
      }
    }
    // S3 and image decoding yield. Recheck the reply authority and recipient after those awaits.
    const currentDialog = this.getDialogOrThrow(dialogId);
    this.ensureDialogAccess(currentDialog, user);
    if (currentDialog !== dialog || currentDialog.status === SupportDialogStatus.CLOSED || !this.isDialogActiveForUser(currentDialog, user) ||
        supportDialogHistoryBinding(currentDialog) !== dialogBinding ||
        supportClientReplyBinding(this.clients.get(dialog.clientId)!) !== binding) {
      throw new ConflictException({ code: 'SUPPORT_REPLY_CONTEXT_CONFLICT' });
    }
    this.resolveAllowedReplyConnector(dialog, user, connector);
    this.ensureReplyRecipient(this.clients.get(dialog.clientId), connector);
    const lastClientMessage = this.getLatestClientMessage(dialog.id);
    this.ensureMessageHasBody(text, attachments);
    const message: SupportMessage = {
      id: randomUUID(),
      dialogId: dialog.id,
      clientId: dialog.clientId,
      connector,
      direction: SupportMessageDirection.OUTBOUND,
      kind: attachments.length > 0 ? SupportMessageKind.MEDIA : SupportMessageKind.TEXT,
      text: text || undefined,
      attachments: attachments.length > 0 ? attachments : undefined,
      createdAt,
      senderId: user.id,
      senderRole,
      senderName: stationReply ? (user.title?.trim() || this.buildStaffLabel(senderRole))
        : this.buildStaffSenderName(user, senderRole),
      meta: this.buildStaffMessageMeta(user)
    };

    if (stationReply) {
      message.id = replyId!;
      message.stationId = dialog.stationId;
      message.stationName = dialog.stationName;
      message.meta = { ...message.meta, stationCommand };
      let metric: SupportResponseMetric | null = null;
      const result = await this.persistence.acceptStationMessage(this.clients.get(dialog.clientId)!, message, stored => {
        if (!stored || stored.status !== SupportDialogStatus.OPEN ||
            supportDialogHistoryBinding(stored) !== dialogBinding ||
            stored.lastClientMessageAt !== dialog.lastClientMessageAt) {
          throw new ConflictException({ code: 'SUPPORT_REPLY_CONTEXT_CONFLICT' });
        }
        const next = structuredClone(stored);
        this.ensureDialogAccess(next, user);
        if (!this.isDialogActiveForUser(next, user)) throw new ConflictException();
        this.resolveAllowedReplyConnector(next, user, connector);
        next.lastMessageAt = next.lastRankingMessageAt = createdAt;
        next.lastMessageText = this.formatDialogPreview(message);
        next.lastMessageSenderRole = senderRole;
        metric = this.projectStaffReply(next, message);
        this.syncDialogMarkers(next);
        return next;
      }, () => metric);
      if (result.dialog.dialogScope !== SupportDialogScope.STATION || result.message.connector !== connector ||
          result.dialog.id !== dialog.id || (dialog.id.startsWith('lk2-') && !hasStationConnector(result.dialog)) ||
          result.dialog.stationId !== dialog.stationId || result.dialog.clientId !== dialog.clientId) {
        throw new ConflictException({ code: 'SUPPORT_REPLY_CONTEXT_CONFLICT' });
      }
      this.ensureDialogAccess(result.dialog, user);
      this.cacheStationReceipt(result.dialog, result.message);
      if (!result.replayed) {
        if (metric) this.storeResponseMetric(metric, false);
        if (dto.quickReplyRuleId) this.quickReplies.registerUsage(dto.quickReplyRuleId,
          this.buildQuickReplyMatchContext(result.dialog, connector, lastClientMessage, createdAt), user.id);
      }
      return { dialog: result.dialog, message: result.message };
    }

    this.appendMessage(dialog, message);
    const responseMetric = this.projectStaffReply(dialog, message);
    if (responseMetric) this.storeResponseMetric(responseMetric);
    this.persistDialog(dialog);
    let outbox: SupportOutboxCommand | undefined;
    outbox = this.createOutboxCommand(dialog, message, connector);
    if (outbox) {
      outbox = await this.acceptOutbox(outbox);
    }

    if (dto.quickReplyRuleId) {
      this.quickReplies.registerUsage(
        dto.quickReplyRuleId,
        this.buildQuickReplyMatchContext(dialog, connector, lastClientMessage, message.createdAt),
        user.id
      );
    }

    return { dialog, message, outbox };
  }


  private cacheStationReceipt(dialog: SupportDialog, message: SupportMessage): void {
    const current = this.dialogs.get(dialog.id);
    if (!current || this.toTimestamp(current.updatedAt) <= this.toTimestamp(dialog.updatedAt)) {
      this.dialogs.set(dialog.id, dialog);
    }
    this.messages.set(dialog.id, this.deduplicateMessagesById([...(this.messages.get(dialog.id) ?? []), message]));
  }

  private projectStaffReply(dialog: SupportDialog, message: SupportMessage): SupportResponseMetric | null {
    dialog.lastStaffMessageAt = message.createdAt;
    dialog.lastReplyConnector = message.connector;
    dialog.unreadCount = 0;
    const metric = this.createResponseMetric(dialog, message.senderId, message.connector, message.createdAt);
    if (metric) {
      dialog.lastFirstResponseMs = metric.responseTimeMs;
      dialog.responseTimeTotalMs += metric.responseTimeMs;
      dialog.responseCount += 1;
      dialog.averageFirstResponseMs = Math.round(dialog.responseTimeTotalMs / dialog.responseCount);
    }
    dialog.waitingForStaffSince = undefined;
    dialog.pendingClientMessageIds = [];
    dialog.updatedAt = message.createdAt;
    return metric;
  }

  async setDialogResolution(
    dialogId: string,
    resolved: boolean,
    user: RequestUser
  ): Promise<SupportDialogSummary> {
    const cached = this.dialogs.get(dialogId);
    if (!cached && (this.persistence.isEnabled() || this.persistence.isConfigured())) {
      return this.setStoredDialogResolution(dialogId, resolved, user);
    }

    const dialog = this.getDialogOrThrow(dialogId);
    this.ensureDialogResolutionAccess(dialog, user);
    Object.assign(dialog, this.dialogResolutionChange(resolved, user.id));
    this.persistDialog(dialog);
    return this.toDialogSummary(dialog, undefined, user);
  }

  private async setStoredDialogResolution(
    dialogId: string,
    resolved: boolean,
    user: RequestUser
  ): Promise<SupportDialogSummary> {
    this.ensureStaff(user);
    if (this.isPersistenceSyncInProgress) {
      throw new ConflictException({ code: 'SUPPORT_DIALOG_RESOLUTION_CONFLICT' });
    }
    // A full sync must not publish a Mongo snapshot taken before this write.
    this.storedResolutionWrites += 1;
    try {
      const change = this.dialogResolutionChange(resolved, user.id);
      const updated = await this.persistence.updateStoredDialogResolution(dialogId, change, (stored) => {
        this.ensureDialogResolutionAccess(this.normalizeLoadedDialog(stored, false), user);
        if (this.dialogs.has(dialogId)) {
          throw new ConflictException({ code: 'SUPPORT_DIALOG_RESOLUTION_CONFLICT' });
        }
      });
      if (!updated) throw new NotFoundException(`Support dialog ${dialogId} not found`);
      const cached = this.dialogs.get(dialogId);
      if (cached) {
        const before = this.normalizeLoadedDialog(updated.before, false);
        if (isDeepStrictEqual(supportDialogResolutionSnapshot(cached), supportDialogResolutionSnapshot(before))) {
          Object.assign(cached, change);
        }
      }
      const dialog = this.normalizeDialogForList(updated.dialog);
      return this.toDialogSummary(dialog, undefined, user, updated.client, true);
    } finally {
      this.storedResolutionWrites -= 1;
    }
  }

  private ensureDialogResolutionAccess(dialog: SupportDialog, user: RequestUser): void {
    this.ensureDialogAccess(dialog, user);
    this.ensureStaff(user);
    if (!this.isDialogActiveForUser(dialog, user)) {
      throw new ForbiddenException('Dialog is inactive for your station');
    }
  }

  private dialogResolutionChange(resolved: boolean, userId: string): SupportDialogResolutionChange {
    const updatedAt = new Date().toISOString();
    if (!resolved) {
      return { isResolved: false, resolvedAt: undefined, resolvedByUserId: undefined, updatedAt };
    }
    return {
      isResolved: true,
      resolvedAt: updatedAt,
      resolvedByUserId: userId,
      unreadCount: 0,
      hasUnreadMessages: false,
      hasNewMessages: false,
      pendingClientMessageIds: [],
      waitingForStaffSince: undefined,
      updatedAt
    };
  }

  pullOutbox(
    connector: SupportConnectorRoute,
    limit = 20,
    leaseSec = 30,
    receiptProtocol?: string
  ): SupportOutboxCommand[] | Promise<SupportOutboxCommand[]> {
    if (isMaxConnector(connector) && maxOutboxMode() === 'receipt-v1') {
      if (receiptProtocol !== 'max-lease-v1') throw new ConflictException({ code: 'OUTBOX_RECEIPT_PROTOCOL_REQUIRED' });
      return this.persistence.pullMaxOutbox(connector, limit, leaseSec).then(commands => {
        for (const command of commands) {
          supportDiagnostics.observe(command, 'max_lease', { connector: command.connector, leaseAttempt: command.attempts,
            leaseAgeMs: 0, leasePresent: true, executionObserved: false, outboxRef: supportDiagnostics.ref('outbox', command.id) });
        }
        return commands;
      });
    }
    if (isMaxConnector(connector) && receiptProtocol !== undefined) {
      throw new ConflictException({ code: 'MAX_OUTBOX_RECEIPT_MODE_DISABLED' });
    }
    if (isMaxConnector(connector)) return this.pullLegacyMax(connector, limit, leaseSec);
    const now = Date.now();
    this.sweepOutboxAttemptLimit(connector, now);
    const leasedUntil = new Date(now + Math.max(5, leaseSec) * 1000).toISOString();

    const commands = Array.from(this.outbox.values())
      .filter((command) => command.connector === connector)
      .filter((command) => {
        if (command.status === SupportOutboxStatus.PENDING) {
          return true;
        }
        if (command.status === SupportOutboxStatus.LEASED) {
          return this.toTimestamp(command.leasedUntil) <= now;
        }
        return false;
      })
      .sort((left, right) => this.toTimestamp(left.createdAt) - this.toTimestamp(right.createdAt))
      .slice(0, Math.max(1, limit));

    for (const command of commands) {
      const updated: SupportOutboxCommand = {
        ...command,
        status: SupportOutboxStatus.LEASED,
        leasedUntil,
        attempts: command.attempts + 1
      };
      this.outbox.set(updated.id, updated);
      this.persistence.persistOutboxCommand(updated);
      supportDiagnostics.observe(updated, 'max_lease', { connector: updated.connector, leaseAttempt: updated.attempts, leaseAgeMs: 0,
        leasePresent: true, executionObserved: false, outboxRef: supportDiagnostics.ref('outbox', updated.id) });
    }

    return commands.map((command) => this.outbox.get(command.id) ?? command);
  }

  private async acceptOutbox(command: SupportOutboxCommand): Promise<SupportOutboxCommand> {
    if (isMaxConnector(command.connector) && maxOutboxMode() === 'legacy') {
      const durable = await this.persistence.persistOutboxCommand(command, 'enqueue');
      this.outbox.set(durable.id, durable);
      return durable;
    }
    if (isMaxConnector(command.connector) && maxOutboxMode() === 'receipt-v1') {
      return this.persistence.enqueueMaxOutbox(command);
    }
    this.outbox.set(command.id, command);
    this.persistence.persistOutboxCommand(command);
    return command;
  }

  getMaxOutboxHealth(connector: SupportConnectorRoute) {
    if (!isMaxConnector(connector) || maxOutboxMode() !== 'receipt-v1') {
      throw new ConflictException({ code: 'MAX_OUTBOX_RECEIPT_MODE_REQUIRED' });
    }
    return this.persistence.getMaxOutboxHealth(connector);
  }

  private async pullLegacyMax(connector: SupportConnectorRoute, limit: number, leaseSec: number): Promise<SupportOutboxCommand[]> {
    const now = Date.now(), commands: SupportOutboxCommand[] = [];
    const rows = Array.from(this.outbox.values()).filter(row => row.connector === connector && !legacyMaxHeld(row)
      && (row.status === SupportOutboxStatus.PENDING || (row.status === SupportOutboxStatus.LEASED && this.toTimestamp(row.leasedUntil) <= now)))
      .sort((a, b) => this.toTimestamp(a.createdAt) - this.toTimestamp(b.createdAt));
    for (const row of rows) {
      if (commands.length >= Math.min(50, Math.max(1, limit))) break;
      const uncertain = row.status === SupportOutboxStatus.LEASED;
      const exhausted = this.outboxMaxAttempts > 0 && row.attempts >= this.outboxMaxAttempts;
      const next: SupportOutboxCommand = uncertain || exhausted
        ? { ...row, status: SupportOutboxStatus.FAILED, leasedUntil: undefined,
          lastError: uncertain ? 'DELIVERY_UNKNOWN' : 'ATTEMPTS_EXHAUSTED' }
        : { ...row, status: SupportOutboxStatus.LEASED, leasedUntil: new Date(now + Math.max(5, leaseSec) * 1000).toISOString(), attempts: row.attempts + 1,
          meta: { ...row.meta, legacyMaxLeaseId: randomUUID() } };
      try {
        const durable = await this.persistence.persistOutboxCommand(next, uncertain ? 'hold' : exhausted ? 'fail' : 'lease', row);
        this.outbox.set(durable.id, durable);
        if (!uncertain && !exhausted) commands.push(durable);
      } catch (error) {
        if (!(error instanceof ConflictException)) throw error;
        // Another request won this exact durable claim. No second dispatch and no fresh-preimage retry.
      }
    }
    return commands;
  }

  private sweepOutboxAttemptLimit(
    connector: SupportConnectorRoute,
    now: number
  ): void {
    if (this.outboxMaxAttempts <= 0) {
      return;
    }

    for (const command of this.outbox.values()) {
      if (
        command.connector !== connector ||
        command.status === SupportOutboxStatus.SENT ||
        command.status === SupportOutboxStatus.FAILED
      ) {
        continue;
      }

      const canBeRetried =
        command.status === SupportOutboxStatus.PENDING ||
        (
          command.status === SupportOutboxStatus.LEASED &&
          this.toTimestamp(command.leasedUntil) <= now
        );
      if (!canBeRetried || command.attempts < this.outboxMaxAttempts) {
        continue;
      }

      const errorText = `Exceeded max delivery attempts (${this.outboxMaxAttempts})`;
      this.logger.warn(
        `Support outbox command ${command.id} marked FAILED: ${errorText}. connector=${command.connector} dialogId=${command.dialogId}`
      );
      const updated = { ...command, status: SupportOutboxStatus.FAILED,
        leasedUntil: undefined, lastError: errorText };
      this.outbox.set(command.id, updated);
      this.persistence.persistOutboxCommand(updated);
    }
  }

  async ackOutbox(id: string, receipt: MaxReceipt = {}): Promise<SupportOutboxCommand> {
    if (maxOutboxMode() === 'legacy' && containsMaxReceiptFields(receipt)) {
      throw new ConflictException({ code: 'MAX_OUTBOX_RECEIPT_MODE_DISABLED' });
    }
    const known = this.outbox.get(id);
    if (maxOutboxMode() === 'receipt-v1' && (containsMaxReceiptFields(receipt)
      || (known ? isMaxConnector(known.connector) : await this.persistence.hasMaxOutbox(id)))) {
      const command = await this.persistence.acceptMaxReceipt(id, 'ack', receipt);
      this.observeMaxReceipt(command);
      return command;
    }
    const command = this.getOutboxOrThrow(id);
    const updated: SupportOutboxCommand = {
      ...command,
      status: SupportOutboxStatus.SENT,
      leasedUntil: undefined,
      lastError: undefined
    };
    if (isMaxConnector(command.connector)) {
      const durable = await this.persistence.persistOutboxCommand(updated, 'ack', command);
      this.outbox.set(durable.id, durable);
      return durable;
    }
    this.outbox.set(updated.id, updated);
    this.persistence.persistOutboxCommand(updated);
    supportDiagnostics.observe(updated, 'max_ack', { connector: updated.connector, code: 'OUTCOME_UNKNOWN',
      outboxRef: supportDiagnostics.ref('outbox', updated.id), outcome: 'outcome_unknown' });
    return updated;
  }

  async failOutbox(id: string, error?: string, requeue = true, receipt: MaxReceipt = {}): Promise<SupportOutboxCommand> {
    if (maxOutboxMode() === 'legacy' && containsMaxReceiptFields(receipt)) {
      throw new ConflictException({ code: 'MAX_OUTBOX_RECEIPT_MODE_DISABLED' });
    }
    const known = this.outbox.get(id);
    if (maxOutboxMode() === 'receipt-v1' && (containsMaxReceiptFields(receipt)
      || (known ? isMaxConnector(known.connector) : await this.persistence.hasMaxOutbox(id)))) {
      const command = await this.persistence.acceptMaxReceipt(id, 'fail', receipt);
      this.observeMaxReceipt(command);
      return command;
    }
    const command = this.getOutboxOrThrow(id);
    const updated: SupportOutboxCommand = {
      ...command,
      status: requeue ? SupportOutboxStatus.PENDING : SupportOutboxStatus.FAILED,
      leasedUntil: undefined,
      lastError: String(error ?? '').trim() || undefined
    };
    if (isMaxConnector(command.connector)) {
      // The legacy failure body carries no attempt token or classified provider evidence.
      // Even requeue=true cannot prove that the original provider send did not succeed.
      const durable = await this.persistence.persistOutboxCommand({ ...updated, status: SupportOutboxStatus.FAILED }, 'hold', command);
      this.outbox.set(durable.id, durable);
      return durable;
    }
    this.outbox.set(updated.id, updated);
    this.persistence.persistOutboxCommand(updated);
    return updated;
  }

  private observeMaxReceipt(command: SupportOutboxCommand): void {
    // This confirms persistence of queue state, not provider delivery or reading.
    supportDiagnostics.observe(command, 'max_ack', { eventKind: 'operation_result', connector: command.connector,
      code: 'DB_ACK', acknowledged: true, outcome: 'acknowledged', outboxRef: supportDiagnostics.ref('outbox', command.id) });
  }

  getDailyAnalytics(date?: string, user?: RequestUser): SupportDailyAnalytics {
    if (user) {
      this.ensureStaff(user);
    }

    const startedAt = process.hrtime.bigint();
    const memoryBefore = this.captureMemoryUsageSnapshot();
    const dayStart = this.resolveAnalyticsStart(date);
    const dayStartTs = dayStart.getTime();
    const dayEndTs = dayStartTs + SupportService.DAY_MS;
    const accessibleDialogs = user
      ? this.listAccessibleDialogs(user)
      : Array.from(this.dialogs.values());

    const dialogIdsByStation = new Map<string, Set<string>>();
    let unverifiedDialogsCount = 0;
    for (const dialog of accessibleDialogs) {
      if (dialog.authStatus !== SupportClientAuthStatus.VERIFIED) {
        unverifiedDialogsCount += 1;
      }
      if (!dialogIdsByStation.has(dialog.stationId)) {
        dialogIdsByStation.set(dialog.stationId, new Set<string>());
      }
      dialogIdsByStation.get(dialog.stationId)?.add(dialog.id);
    }

    const byStationMap = new Map<string, SupportStationAnalytics>();
    const topicCounts = new Map<SupportTopic, number>();
    const priorityCounts = new Map<SupportPriority, number>();
    const connectorCounts = new Map<SupportConnectorRoute, number>();
    let inboundMessagesCount = 0;
    let outboundMessagesCount = 0;
    let callsCount = 0;
    let emailsCount = 0;

    for (const dialog of accessibleDialogs) {
      const sourceMessages = this.messages.get(dialog.id) ?? [];
      for (const message of sourceMessages) {
        const createdTs = this.toTimestamp(message.createdAt);
        if (createdTs < dayStartTs || createdTs >= dayEndTs) {
          continue;
        }
        if (user && !this.isConnectorAllowedForUser(user, message.connector)) {
          continue;
        }

        if (message.direction === SupportMessageDirection.INBOUND) {
          inboundMessagesCount += 1;
          if (message.kind === SupportMessageKind.CALL) {
            callsCount += 1;
          }
          if (message.kind === SupportMessageKind.EMAIL) {
            emailsCount += 1;
          }

          const stationAnalytics = byStationMap.get(dialog.stationId) ?? {
            stationId: dialog.stationId,
            stationName: dialog.stationName,
            inboundMessagesCount: 0,
            dialogsCount: dialogIdsByStation.get(dialog.stationId)?.size ?? 0
          };
          stationAnalytics.inboundMessagesCount += 1;
          byStationMap.set(dialog.stationId, stationAnalytics);

          const topic = message.ai?.topic ?? dialog.ai?.topic;
          if (topic) {
            topicCounts.set(topic, (topicCounts.get(topic) ?? 0) + 1);
          }

          const priority = message.ai?.priority ?? dialog.ai?.priority;
          if (priority) {
            priorityCounts.set(priority, (priorityCounts.get(priority) ?? 0) + 1);
          }

          connectorCounts.set(message.connector, (connectorCounts.get(message.connector) ?? 0) + 1);
          continue;
        }

        if (message.direction === SupportMessageDirection.OUTBOUND) {
          outboundMessagesCount += 1;
        }
      }
    }

    const byDialogMap = new Map<string, SupportDialogReactionAnalytics>();
    const stationMetricSums = new Map<string, { total: number; count: number }>();
    let responseMetricsTotalMs = 0;
    let responseMetricsCount = 0;

    for (const dialog of accessibleDialogs) {
      const metrics = this.responseMetrics.get(dialog.id) ?? [];
      for (const metric of metrics) {
        const startedTs = this.toTimestamp(metric.startedAt);
        if (startedTs < dayStartTs || startedTs >= dayEndTs) {
          continue;
        }
        if (user && !this.isConnectorAllowedForUser(user, metric.connector)) {
          continue;
        }

        responseMetricsTotalMs += metric.responseTimeMs;
        responseMetricsCount += 1;

        const stationId = metric.stationId || dialog.stationId;
        const stationMetricSum = stationMetricSums.get(stationId) ?? { total: 0, count: 0 };
        stationMetricSum.total += metric.responseTimeMs;
        stationMetricSum.count += 1;
        stationMetricSums.set(stationId, stationMetricSum);

        const existing = byDialogMap.get(metric.dialogId) ?? {
          dialogId: metric.dialogId,
          stationId: dialog.stationId,
          stationName: dialog.stationName,
          clientId: dialog.clientId,
          primaryPhone: dialog.currentPhone,
          responseCount: 0
        };
        existing.responseCount += 1;
        existing.lastFirstResponseMs = metric.responseTimeMs;
        const total = (existing.averageFirstResponseMs ?? 0) * (existing.responseCount - 1);
        existing.averageFirstResponseMs = Math.round(
          (total + metric.responseTimeMs) / existing.responseCount
        );
        byDialogMap.set(metric.dialogId, existing);
      }
    }

    for (const [stationId, analytics] of byStationMap.entries()) {
      const metrics = stationMetricSums.get(stationId);
      analytics.averageFirstResponseMs =
        metrics && metrics.count > 0
          ? Math.round(metrics.total / metrics.count)
          : undefined;
      byStationMap.set(stationId, analytics);
    }

    const result: SupportDailyAnalytics = {
      date: dayStart.toISOString().slice(0, 10),
      inboundMessagesCount,
      outboundMessagesCount,
      callsCount,
      emailsCount,
      unverifiedDialogsCount,
      averageFirstResponseMs:
        responseMetricsCount > 0
          ? Math.round(responseMetricsTotalMs / responseMetricsCount)
          : undefined,
      byStation: Array.from(byStationMap.values()).sort((left, right) =>
        left.stationId.localeCompare(right.stationId)
      ),
      byTopic: this.mapCountsToOrderedItems(
        topicCounts,
        Object.values(SupportTopic),
        (topic, messagesCount) => ({ topic, messagesCount })
      ),
      byPriority: this.mapCountsToOrderedItems(
        priorityCounts,
        Object.values(SupportPriority),
        (priority, messagesCount) => ({ priority, messagesCount })
      ),
      byConnector: this.mapCountsToOrderedItems(
        connectorCounts,
        Object.values(SupportConnectorRoute),
        (connector, messagesCount) => ({ connector, messagesCount })
      ),
      byDialog: Array.from(byDialogMap.values()).sort((left, right) =>
        this.numberOrZero(right.lastFirstResponseMs) - this.numberOrZero(left.lastFirstResponseMs)
      )
    };

    this.logSupportAnalyticsDiagnostics({
      type: 'support_daily_analytics_diagnostics',
      periodFrom: dayStart.toISOString(),
      periodToExclusive: new Date(dayEndTs).toISOString(),
      accessibleDialogsCount: accessibleDialogs.length,
      inboundMessagesCount,
      outboundMessagesCount,
      responseMetricsCount,
      startedAt,
      memoryBefore
    });

    return result;
  }

  async getDialogsExport(
    params: {
      from?: string;
      to?: string;
      includeService?: boolean;
    } = {},
    user?: RequestUser
  ): Promise<SupportDialogsExportResult> {
    if (!user) {
      throw new ForbiddenException('User context is missing');
    }
    this.ensureStaff(user);
    if (!this.hasDialogPermission(user, 'dialogs:read')) {
      throw new ForbiddenException('Dialog read permission required');
    }

    const startedAt = process.hrtime.bigint();
    const memoryBefore = this.captureMemoryUsageSnapshot();
    const range = this.resolveDialogsExportDateRange(params.from, params.to);
    this.assertDialogsExportDateRangeWithinLimit(range);
    const includeServiceMessages = params.includeService === true;
    let persisted: Awaited<ReturnType<SupportService['loadPersistedDialogsExport']>> | undefined;
    if (this.persistence.isConfigured()) {
      const started = performance.now();
      if (started < this.nextDialogsExportAt) {
        throw new ServiceUnavailableException({
          code: 'SUPPORT_DIALOGS_EXPORT_BUSY',
          message: 'Дождитесь окончания предыдущей выгрузки и повторите запрос через несколько секунд.'
        });
      }
      this.nextDialogsExportAt = Infinity;
      try {
        persisted = await this.loadPersistedDialogsExport(range, includeServiceMessages, user);
      } finally {
        const finished = performance.now();
        // Leave a gap between expensive collection scans.
        this.nextDialogsExportAt = finished - started >= 2000 ? finished + 5000 : finished;
      }
    }
    const accessibleDialogs = persisted?.dialogs ?? this.listAccessibleDialogs(user);
    const connectorStats = new Map<
      SupportConnectorRoute,
      {
        dialogIds: Set<string>;
        messagesCount: number;
      }
    >();
    const stationStats = new Map<
      string,
      {
        stationId: string;
        stationName: string;
        dialogIds: Set<string>;
        messagesCount: number;
      }
    >();

    const exportedDialogs: SupportDialogsExportDialog[] = [];
    const uniqueClientIds = new Set<string>();
    let totalMessagesCount = 0;
    let inboundMessagesCount = 0;
    let outboundMessagesCount = 0;
    let unresolvedDialogsCount = 0;
    let withoutStationDialogsCount = 0;

    for (const dialog of accessibleDialogs) {
      const sourceMessages = (persisted?.messages ?? this.messages).get(dialog.id) ?? [];
      if (sourceMessages.length === 0) {
        continue;
      }

      const periodConnectors = new Set<SupportConnectorRoute>();
      const exportedMessages: SupportDialogsExportMessage[] = [];
      let previousMessageTs = 0;
      let requiresSort = false;

      for (const message of sourceMessages) {
        if (!this.isConnectorAllowedForUser(user, message.connector)) {
          continue;
        }
        if (!includeServiceMessages && this.isSystemDialogMessage(message)) {
          continue;
        }

        const messageTs = this.toTimestamp(message.createdAt);
        if (
          messageTs < range.fromInclusive.getTime() ||
          messageTs >= range.toExclusive.getTime()
        ) {
          continue;
        }

        const nextMessagesCount = totalMessagesCount + 1;
        this.assertDialogsExportMessagesWithinLimit(nextMessagesCount);
        totalMessagesCount = nextMessagesCount;

        if (messageTs < previousMessageTs) {
          requiresSort = true;
        }
        previousMessageTs = messageTs;

        periodConnectors.add(message.connector);
        if (message.direction === SupportMessageDirection.INBOUND) {
          inboundMessagesCount += 1;
        } else if (message.direction === SupportMessageDirection.OUTBOUND) {
          outboundMessagesCount += 1;
        }

        const connectorStatsItem = connectorStats.get(message.connector) ?? {
          dialogIds: new Set<string>(),
          messagesCount: 0
        };
        connectorStatsItem.dialogIds.add(dialog.id);
        connectorStatsItem.messagesCount += 1;
        connectorStats.set(message.connector, connectorStatsItem);

        exportedMessages.push({
          messageId: message.id,
          createdAt: message.createdAt,
          connector: message.connector,
          direction: message.direction,
          kind: message.kind,
          senderId: message.senderId,
          senderRole: message.senderRole,
          senderName: message.senderName,
          text: message.text,
          attachments: message.attachments?.map((attachment) => ({ ...attachment })),
          phone: message.phone,
          email: message.email,
          externalUserId: message.externalUserId,
          externalChatId: message.externalChatId,
          externalMessageId: message.externalMessageId,
          ai: message.ai,
          meta: message.meta
        });
      }

      if (exportedMessages.length === 0) {
        continue;
      }

      if (requiresSort) {
        exportedMessages.sort(
          (left, right) => this.toTimestamp(left.createdAt) - this.toTimestamp(right.createdAt)
        );
      }

      const stationKey = dialog.stationId;
      const stationName =
        dialog.stationName ||
        this.resolveStationName(undefined, undefined, dialog.stationId) ||
        SUPPORT_UNASSIGNED_STATION_NAME;
      const stationStatsItem = stationStats.get(stationKey) ?? {
        stationId: dialog.stationId,
        stationName,
        dialogIds: new Set<string>(),
        messagesCount: 0
      };
      stationStatsItem.dialogIds.add(dialog.id);
      stationStatsItem.messagesCount += exportedMessages.length;
      stationStats.set(stationKey, stationStatsItem);

      uniqueClientIds.add(dialog.clientId);
      if (!dialog.isResolved) {
        unresolvedDialogsCount += 1;
      }
      if (dialog.stationId === SUPPORT_UNASSIGNED_STATION_ID) {
        withoutStationDialogsCount += 1;
      }

      this.assertDialogsExportDialogsWithinLimit(exportedDialogs.length + 1);

      const clientDisplayName = persisted
        ? persisted.clientNames.get(dialog.id)
        : this.clients.get(dialog.clientId)?.displayName;
      exportedDialogs.push({
        dialogId: dialog.id,
        clientId: dialog.clientId,
        clientDisplayName,
        stationId: dialog.stationId,
        stationName,
        connectors: this.mergeConnectors(dialog.connectors, Array.from(periodConnectors.values())),
        lastInboundConnector: dialog.lastInboundConnector,
        lastReplyConnector: dialog.lastReplyConnector,
        authStatus: dialog.authStatus,
        status: dialog.status,
        isResolved: dialog.isResolved,
        createdAt: dialog.createdAt,
        updatedAt: dialog.updatedAt,
        lastMessageAt: dialog.lastMessageAt,
        lastClientMessageAt: dialog.lastClientMessageAt,
        lastStaffMessageAt: dialog.lastStaffMessageAt,
        waitingForStaffSince: dialog.waitingForStaffSince,
        responseCount: dialog.responseCount,
        averageFirstResponseMs: dialog.averageFirstResponseMs,
        lastFirstResponseMs: dialog.lastFirstResponseMs,
        subject: dialog.subject,
        primaryPhone: dialog.currentPhone,
        phones: [...dialog.phones],
        emails: [...dialog.emails],
        ai: dialog.ai,
        messages: exportedMessages
      });
    }

    exportedDialogs.sort(
      (left, right) =>
        this.toTimestamp(right.messages[right.messages.length - 1]?.createdAt) -
        this.toTimestamp(left.messages[left.messages.length - 1]?.createdAt)
    );

    const result: SupportDialogsExportResult = {
      generatedAt: new Date().toISOString(),
      period: {
        from: this.formatDateOnly(range.fromInclusive),
        to: this.formatDateOnly(range.toInclusive),
        fromInclusiveIso: range.fromInclusive.toISOString(),
        toExclusiveIso: range.toExclusive.toISOString(),
        timezone: 'UTC'
      },
      summary: {
        dialogsCount: exportedDialogs.length,
        clientsCount: uniqueClientIds.size,
        messagesCount: totalMessagesCount,
        inboundMessagesCount,
        outboundMessagesCount,
        unresolvedDialogsCount,
        withoutStationDialogsCount
      },
      byConnector: Array.from(connectorStats.entries())
        .map(([connector, item]) => ({
          connector,
          dialogsCount: item.dialogIds.size,
          messagesCount: item.messagesCount
        }))
        .sort((left, right) => {
          if (right.messagesCount !== left.messagesCount) {
            return right.messagesCount - left.messagesCount;
          }
          return left.connector.localeCompare(right.connector);
        }),
      byStation: Array.from(stationStats.values())
        .map((item) => ({
          stationId: item.stationId,
          stationName: item.stationName,
          dialogsCount: item.dialogIds.size,
          messagesCount: item.messagesCount
        }))
        .sort((left, right) => {
          if (right.messagesCount !== left.messagesCount) {
            return right.messagesCount - left.messagesCount;
          }
          return left.stationName.localeCompare(right.stationName, 'ru');
        }),
      dialogs: exportedDialogs
    };

    this.logSupportAnalyticsDiagnostics({
      type: 'support_dialogs_export_diagnostics',
      periodFrom: range.fromInclusive.toISOString(),
      periodToExclusive: range.toExclusive.toISOString(),
      accessibleDialogsCount: accessibleDialogs.length,
      exportedDialogsCount: exportedDialogs.length,
      exportedMessagesCount: totalMessagesCount,
      includeServiceMessages,
      startedAt,
      memoryBefore
    });

    return result;
  }

  private async loadPersistedDialogsExport(
    range: SupportDialogsExportWindow, includeService: boolean, user: RequestUser
  ): Promise<{
    dialogs: SupportDialog[];
    messages: Map<string, SupportMessage[]>;
    clientNames: Map<string, string | undefined>;
  }> {
    const deadline = performance.now() + 45_000;
    const ids = await this.persistence.findExportDialogIds(range, includeService, deadline);
    const contexts = await this.persistence.loadDialogListContexts(ids, deadline, supportDialogHistoryBinding);
    const authorized = new Map<string, SupportDialog>();
    for (const { dialog: raw } of contexts) {
      const dialog = this.normalizeLoadedDialog(raw, false);
      if (this.canAccessDialog(dialog, user)) authorized.set(dialog.id, dialog);
    }

    const messages = new Map<string, SupportMessage[]>();
    const seen = new Map<string, { binding: string; exported?: SupportMessage }>();
    let messageCount = 0;
    for await (const raw of this.persistence.readExportMessages([...authorized.keys()], range, includeService, deadline)) {
      const dialog = authorized.get(raw.dialogId);
      if (!dialog || (raw.clientId && raw.clientId !== dialog.clientId)) continue;
      if (!raw.id) continue;
      const record = raw as unknown as Record<string, unknown>;
      const connector = record.connector ?? record.channel;
      if (connector && !this.normalizeLoadedConnector(connector)) continue;
      const message = this.normalizeLoadedMessage(record);
      if (!message) continue;
      if (raw.senderRole) {
        message.senderRole = this.normalizeLoadedSenderRole(raw.senderRole, message.direction);
      }
      const isSystem = this.isSystemDialogMessage(message);
      const binding = JSON.stringify([
        message.dialogId, message.connector, message.createdAt, isSystem
      ]);
      const visible = this.isConnectorAllowedForUser(user, message.connector) && (includeService || !isSystem);
      const previous = seen.get(message.id);
      if (previous) {
        if (previous.binding !== binding || (visible && !isDeepStrictEqual(previous.exported, message))) {
          throw new ServiceUnavailableException({ code: 'SUPPORT_DIALOGS_EXPORT_CONTEXT_CHANGED' });
        }
        continue;
      }
      if (seen.size >= 100000) {
        throw new ServiceUnavailableException({ code: 'SUPPORT_DIALOGS_EXPORT_UNAVAILABLE' });
      }
      seen.set(message.id, { binding, exported: visible ? message : undefined });
      if (!visible) continue;

      this.assertDialogsExportMessagesWithinLimit(++messageCount);
      const group = messages.get(dialog.id);
      if (group) {
        group.push(message);
      } else {
        this.assertDialogsExportDialogsWithinLimit(messages.size + 1);
        messages.set(dialog.id, [message]);
      }
    }

    // Station and connector ownership may change while the Mongo cursor is open.
    const latest = await this.persistence.loadDialogListContexts(
      [...messages.keys()], deadline, supportDialogHistoryBinding
    );
    const dialogs: SupportDialog[] = [];
    const clientNames = new Map<string, string | undefined>();
    for (const { dialog: raw, client } of latest) {
      const dialog = this.normalizeLoadedDialog(raw, false);
      const initial = authorized.get(dialog.id);
      const cached = this.dialogs.get(dialog.id);
      if (
        !initial || supportDialogHistoryBinding(initial) !== supportDialogHistoryBinding(dialog) ||
        !this.canAccessDialog(dialog, user) ||
        (cached && (cached.clientId !== dialog.clientId || !this.canAccessDialog(cached, user)))
      ) {
        throw new ServiceUnavailableException({ code: 'SUPPORT_DIALOGS_EXPORT_CONTEXT_CHANGED' });
      }
      dialogs.push(dialog);
      clientNames.set(dialog.id, client?.displayName);
    }
    if (dialogs.length !== messages.size) {
      throw new ServiceUnavailableException({ code: 'SUPPORT_DIALOGS_EXPORT_CONTEXT_CHANGED' });
    }
    return { dialogs, messages, clientNames };
  }

  private listDialogsForClient(clientId: string): SupportDialog[] {
    return Array.from(this.dialogs.values())
      .filter((dialog) => dialog.clientId === clientId)
      .sort((left, right) => this.toTimestamp(right.updatedAt) - this.toTimestamp(left.updatedAt));
  }

  private findClientByQuery(query: ResolveClientQuery): SupportClientProfile | null {
    const normalizedPhone = this.normalizePhone(query.phone);
    const normalizedEmail = this.normalizeEmail(query.email);
    const normalizedExternalUserId = this.normalizeIdentityValue(query.externalUserId);
    const normalizedExternalChatId = this.normalizeIdentityValue(query.externalChatId);
    const normalizedUsername = this.normalizeIdentityValue(query.username);
    const connector = query.connector;

    const matches = Array.from(this.clients.values()).filter((client) => {
      if (normalizedPhone && client.phones.includes(normalizedPhone)) {
        return true;
      }
      if (normalizedEmail && client.emails.includes(normalizedEmail)) {
        return true;
      }
      if (connector && normalizedExternalUserId) {
        return client.identities.some(
          (identity) => this.identityMatchesQuery(identity, connector, normalizedExternalUserId)
        );
      }
      if (connector && normalizedExternalChatId) {
        return client.identities.some(
          (identity) => this.identityMatchesQuery(identity, connector, undefined, normalizedExternalChatId)
        );
      }
      if (connector && normalizedUsername) {
        return client.identities.some(
          (identity) =>
            identity.connector === connector &&
            this.normalizeIdentityValue(identity.username) === normalizedUsername
        );
      }
      return false;
    });

    if (matches.length === 0) {
      return null;
    }
    matches.sort((left, right) => this.toTimestamp(left.createdAt) - this.toTimestamp(right.createdAt));
    return matches[0];
  }

  private async findAndCacheClientFromPersistence(
    query: ResolveClientQuery
  ): Promise<SupportClientProfile | null> {
    if (!this.persistence.isEnabled()) {
      return null;
    }

    try {
      const persistedClients = await this.persistence.findClients(query);
      if (persistedClients.length === 0) {
        return null;
      }

      for (const persistedClient of persistedClients) {
        await this.cacheClientFromPersistence(persistedClient);
      }

      return this.findClientByQuery(query);
    } catch (error) {
      this.logger.error(`Support client persistence lookup failed: ${String(error)}`);
      return null;
    }
  }

  private async ensureClientLoadedForIngestEvent(
    dto: NormalizedIngestSupportEventDto,
    normalizedPhone?: string,
    normalizedEmail?: string
  ): Promise<void> {
    if (!this.persistence.isEnabled()) {
      return;
    }

    const existing = this.findExistingClientForEvent(dto, normalizedPhone, normalizedEmail);
    if (existing) {
      return;
    }

    const queries = this.buildClientLookupQueriesForEvent(dto, normalizedPhone, normalizedEmail);
    for (const query of queries) {
      const persistedClient = await this.findPreferredClientFromPersistence(
        query,
        dto.connector,
        normalizedPhone,
        normalizedEmail
      );
      if (!persistedClient) {
        continue;
      }
      await this.cacheClientFromPersistence(persistedClient);
      return;
    }
  }

  private async loadIngestIdentityOwner(
    dto: NormalizedIngestSupportEventDto
  ): Promise<SupportClientProfile | null> {
    const fields = ['externalUserId', 'externalChatId'] as const;
    const supplied = fields.filter((field) => Boolean(dto[field]));
    if (!supplied.length) return null;

    // A cached phone owner cannot prove that the sender identity is absent in Mongo.
    const persistedCandidates: SupportClientProfile[] = [];
    try {
      for (const value of new Set(supplied.map((field) => dto[field]!))) {
        const persisted = await this.persistence.findClients({
          connector: dto.connector,
          externalUserId: value,
          externalChatId: value,
          limit: 100,
          requireAllBackends: true
        });
        if (persisted.length >= 100) {
          throw new ServiceUnavailableException('Support identity lookup is ambiguous');
        }
        persistedCandidates.push(...persisted.map((client) => this.normalizeLoadedClient(client)));
      }
    } catch {
      throw new ServiceUnavailableException('Support identity lookup is unavailable');
    }

    // Event timestamps are not versions. Validate every persisted candidate before
    // replacing any cache entry; neither a newer cache nor a refresh may hide a conflict.
    const candidates = [...this.clients.values(), ...persistedCandidates];
    const owners: SupportClientProfile[] = [];
    for (const field of supplied) {
      const value = dto[field];
      const otherField = field === 'externalUserId' ? 'externalChatId' : 'externalUserId';
      const matches = candidates.filter((client) =>
        client.identities.some((identity) => identity.connector === dto.connector && identity[field] === value)
      );
      const crossed = candidates.filter((client) =>
        client.identities.some((identity) => identity.connector === dto.connector && identity[otherField] === value)
      );
      if (new Set(matches.map((client) => client.id)).size > 1 ||
        crossed.some((client) => !matches.some((match) => match.id === client.id))) {
        throw new BadRequestException('Support identity fields conflict');
      }
      owners.push(...matches);
    }
    if (!owners.length) return null;
    if (owners.some((owner) => owner.id !== owners[0].id)) {
      throw new BadRequestException('Support user and chat identities belong to different clients');
    }
    const ownerId = owners[0].id;
    const hasPair = (client: SupportClientProfile) => client.identities.some((identity) =>
      identity.connector === dto.connector && supplied.every((field) => identity[field] === dto[field]));
    const owner = persistedCandidates.find((client) => client.id === ownerId && hasPair(client)) ??
      candidates.find((client) => client.id === ownerId && hasPair(client));
    const conflictingPair = supplied.length > 1 && candidates.some((client) =>
      client.id === ownerId && client.identities.some((identity) =>
        identity.connector === dto.connector &&
        supplied.some((field) => identity[field] === dto[field]) &&
        !supplied.every((field) => identity[field] === dto[field])));
    if (!owner || conflictingPair) {
      throw new BadRequestException('Support user and chat identity pair conflicts');
    }
    const identityBinding = (client: SupportClientProfile) => JSON.stringify({
      authStatus: client.authStatus,
      primaryPhone: client.primaryPhone ?? null,
      phones: [...new Set(client.phones)].sort(),
      emails: [...new Set(client.emails)].sort()
    });
    if (candidates.some((client) => client.id === ownerId &&
      identityBinding(client) !== identityBinding(owner))) {
      // Persistence is asynchronous and event timestamps are not versions. Do not
      // downgrade, upgrade or combine conflicting identity bindings during ingest.
      throw new ServiceUnavailableException('Support identity binding is inconsistent');
    }
    if (persistedCandidates.includes(owner)) {
      try {
        // Use one complete persisted profile, not a timestamp-ranked mix of identities.
        return await this.cacheClientFromPersistence(owner);
      } catch {
        throw new ServiceUnavailableException('Support identity lookup is unavailable');
      }
    }
    return owner;
  }

  private findExistingClientForEvent(
    dto: NormalizedIngestSupportEventDto,
    normalizedPhone?: string,
    normalizedEmail?: string
  ): SupportClientProfile | null {
    const queries = this.buildClientLookupQueriesForEvent(dto, normalizedPhone, normalizedEmail);
    for (const query of queries) {
      const client = this.findClientByQuery(query);
      if (client) {
        return client;
      }
    }
    return null;
  }

  private buildClientLookupQueriesForEvent(
    dto: NormalizedIngestSupportEventDto,
    normalizedPhone?: string,
    normalizedEmail?: string
  ): ResolveClientQuery[] {
    const queries: ResolveClientQuery[] = [];
    const seen = new Set<string>();
    const pushQuery = (query: ResolveClientQuery): void => {
      const normalizedQuery: ResolveClientQuery = {
        phone: this.normalizePhone(query.phone),
        email: this.normalizeEmail(query.email),
        connector: query.connector,
        externalUserId: this.normalizeIdentityValue(query.externalUserId),
        externalChatId: this.normalizeIdentityValue(query.externalChatId),
        username: this.normalizeIdentityValue(query.username)
      };
      if (
        !normalizedQuery.phone &&
        !normalizedQuery.email &&
        !normalizedQuery.externalUserId &&
        !normalizedQuery.externalChatId &&
        !normalizedQuery.username
      ) {
        return;
      }
      const key = JSON.stringify(normalizedQuery);
      if (seen.has(key)) {
        return;
      }
      seen.add(key);
      queries.push(normalizedQuery);
    };

    pushQuery({
      connector: dto.connector,
      externalUserId: dto.externalUserId,
      externalChatId: dto.externalChatId
    });
    pushQuery({
      connector: dto.connector,
      externalUserId: dto.externalUserId
    });
    pushQuery({
      connector: dto.connector,
      externalChatId: dto.externalChatId
    });
    pushQuery({
      connector: dto.connector,
      username: dto.username
    });
    pushQuery({
      phone: normalizedPhone
    });
    pushQuery({
      email: normalizedEmail
    });

    return queries;
  }

  private async findPreferredClientFromPersistence(
    query: ResolveClientQuery,
    connector: SupportConnectorRoute,
    normalizedPhone?: string,
    normalizedEmail?: string
  ): Promise<SupportClientProfile | null> {
    try {
      const persistedClients = await this.persistence.findClients({
        ...query,
        limit: 20
      });
      if (persistedClients.length === 0) {
        return null;
      }

      const normalizedCandidates = persistedClients.map((client) =>
        this.normalizeLoadedClient(client)
      );
      normalizedCandidates.sort((left, right) => {
        const scoreDiff =
          this.scorePersistedClientCandidate(right, connector, normalizedPhone, normalizedEmail) -
          this.scorePersistedClientCandidate(left, connector, normalizedPhone, normalizedEmail);
        if (scoreDiff !== 0) {
          return scoreDiff;
        }
        const updatedDiff = this.toTimestamp(right.updatedAt) - this.toTimestamp(left.updatedAt);
        if (updatedDiff !== 0) {
          return updatedDiff;
        }
        return this.toTimestamp(left.createdAt) - this.toTimestamp(right.createdAt);
      });
      return normalizedCandidates[0] ?? null;
    } catch (error) {
      this.logger.error(`Support client event lookup failed: ${String(error)}`);
      return null;
    }
  }

  private scorePersistedClientCandidate(
    client: SupportClientProfile,
    connector: SupportConnectorRoute,
    normalizedPhone?: string,
    normalizedEmail?: string
  ): number {
    let score = 0;

    const connectorIdentity = this.pickIdentityForConnector(client, connector);
    if (connectorIdentity) {
      score += 1000;
      if (this.normalizeIdentityValue(connectorIdentity.externalUserId)) {
        score += 50;
      }
      if (this.normalizeIdentityValue(connectorIdentity.externalChatId)) {
        score += 50;
      }
    }

    if (normalizedPhone) {
      if (client.primaryPhone === normalizedPhone) {
        score += 200;
      } else if (client.phones.includes(normalizedPhone)) {
        score += 120;
      }
    }

    if (normalizedEmail && client.emails.includes(normalizedEmail)) {
      score += 80;
    }

    if (client.authStatus === SupportClientAuthStatus.VERIFIED) {
      score += 20;
    }

    score += Math.min(client.identities.length, 10);
    return score;
  }

  private async cacheClientFromPersistence(
    client: SupportClientProfile
  ): Promise<SupportClientProfile> {
    const normalizedClient = this.normalizeLoadedClient(client);
    this.clients.set(normalizedClient.id, normalizedClient);

    const persistedDialogs = await this.persistence.findDialogsByClientId(normalizedClient.id);
    for (const persistedDialog of persistedDialogs) {
      const normalizedDialog = this.normalizeLoadedDialog(persistedDialog);
      this.dialogs.set(normalizedDialog.id, normalizedDialog);
      if (!this.messages.has(normalizedDialog.id)) {
        this.messages.set(normalizedDialog.id, []);
      }
      if (!this.responseMetrics.has(normalizedDialog.id)) {
        this.responseMetrics.set(normalizedDialog.id, []);
      }
    }

    return normalizedClient;
  }

  private resolveOrCreateClient(
    dto: NormalizedIngestSupportEventDto,
    normalizedPhone: string | undefined,
    normalizedEmail: string | undefined,
    createdAt: string,
    identityOwnerClientId?: string | null
  ): SupportClientProfile {
    const resolvedDisplayName = this.resolveIncomingDisplayName(dto);
    const matchingIds = new Set<string>();

    const byPhone = normalizedPhone
      ? this.findClientByQuery({ phone: normalizedPhone })
      : null;
    const byEmail = normalizedEmail
      ? this.findClientByQuery({ email: normalizedEmail })
      : null;
    const byIdentity = this.findClientByQuery({
      connector: dto.connector,
      externalUserId: dto.externalUserId,
      externalChatId: dto.externalChatId
    });
    const byExternalUserId = dto.externalUserId
      ? this.findClientByQuery({
          connector: dto.connector,
          externalUserId: dto.externalUserId
        })
      : null;
    const byExternalChatId = dto.externalChatId
      ? this.findClientByQuery({
          connector: dto.connector,
          externalChatId: dto.externalChatId
        })
      : null;
    const byUsername = dto.username
      ? this.findClientByQuery({
          connector: dto.connector,
          username: dto.username
        })
      : null;

    [byPhone, byEmail, byIdentity, byExternalUserId, byExternalChatId, byUsername].forEach(
      (client) => {
        if (client) {
          matchingIds.add(client.id);
        }
      }
    );

    if (identityOwnerClientId !== undefined) {
      matchingIds.clear();
      if (identityOwnerClientId !== null) matchingIds.add(identityOwnerClientId);
    }

    let client: SupportClientProfile;
    if (matchingIds.size === 0) {
      client = {
        id: randomUUID(),
        displayName: resolvedDisplayName,
        authStatus: normalizedPhone
          ? SupportClientAuthStatus.VERIFIED
          : SupportClientAuthStatus.UNVERIFIED,
        unverifiedTextAttempts: 0,
        primaryPhone: normalizedPhone,
        phones: normalizedPhone ? [normalizedPhone] : [],
        emails: normalizedEmail ? [normalizedEmail] : [],
        identities: [],
        currentStationId: undefined,
        currentStationName: undefined,
        createdAt,
        updatedAt: createdAt
      };
      this.clients.set(client.id, client);
    } else {
      client = this.mergeClients(Array.from(matchingIds.values()));
      client.displayName = resolvedDisplayName ?? client.displayName;
      client.updatedAt = createdAt;
    }

    client.unverifiedTextAttempts = client.unverifiedTextAttempts ?? 0;

    if (normalizedPhone) {
      client.authStatus = SupportClientAuthStatus.VERIFIED;
      client.unverifiedTextAttempts = 0;
      client.phones = this.mergeStrings(client.phones, [normalizedPhone]);
      client.primaryPhone = client.primaryPhone ?? normalizedPhone;
    }

    if (normalizedEmail) {
      client.emails = this.mergeStrings(client.emails, [normalizedEmail]);
    }

    const nextIdentity = dto.dialogScope === SupportDialogScope.STATION ? undefined : this.buildIdentity(dto, createdAt);
    if (nextIdentity) {
      client.identities = this.upsertIdentity(client.identities, nextIdentity);
    }

    if (
      !resolvedDisplayName &&
      this.isReservedClientDisplayName(
        client.displayName,
        dto.selectedStationId ?? dto.stationId,
        dto.selectedStationName ?? dto.stationName,
        client.currentStationId,
        client.currentStationName
      )
    ) {
      client.displayName = undefined;
    }

    if (!client.displayName) {
      client.displayName = this.buildClientDisplayName(client, dto);
    }

    return client;
  }

  private mergeClients(clientIds: string[]): SupportClientProfile {
    const sortedClients = clientIds
      .map((clientId) => this.clients.get(clientId))
      .filter((client): client is SupportClientProfile => Boolean(client))
      .sort((left, right) => this.toTimestamp(left.createdAt) - this.toTimestamp(right.createdAt));

    if (sortedClients.length === 0) {
      throw new NotFoundException('Support client not found');
    }
    if (sortedClients.length === 1) {
      return sortedClients[0];
    }

    const canonical = { ...sortedClients[0] };
    for (let index = 1; index < sortedClients.length; index += 1) {
      const current = sortedClients[index];
      canonical.displayName = canonical.displayName ?? current.displayName;
      canonical.primaryPhone = canonical.primaryPhone ?? current.primaryPhone;
      canonical.phones = this.mergeStrings(canonical.phones, current.phones);
      canonical.emails = this.mergeStrings(canonical.emails, current.emails);
      canonical.identities = this.upsertIdentities(canonical.identities, current.identities);
      canonical.currentStationId = canonical.currentStationId ?? current.currentStationId;
      canonical.currentStationName = canonical.currentStationName ?? current.currentStationName;
      canonical.unverifiedTextAttempts = Math.max(
        canonical.unverifiedTextAttempts ?? 0,
        current.unverifiedTextAttempts ?? 0
      );
      if (current.authStatus === SupportClientAuthStatus.VERIFIED) {
        canonical.authStatus = SupportClientAuthStatus.VERIFIED;
      }

      for (const dialog of this.dialogs.values()) {
        if (dialog.clientId !== current.id) {
          continue;
        }
        const updated: SupportDialog = {
          ...dialog,
          clientId: canonical.id,
          authStatus:
            canonical.authStatus === SupportClientAuthStatus.VERIFIED
              ? SupportClientAuthStatus.VERIFIED
              : dialog.authStatus,
          currentPhone: canonical.primaryPhone ?? dialog.currentPhone,
          phones: this.mergeStrings(dialog.phones, canonical.phones),
          emails: this.mergeStrings(dialog.emails, canonical.emails),
          updatedAt: new Date().toISOString()
        };
        this.dialogs.set(updated.id, updated);
        this.persistDialog(updated);
      }

      for (const [dialogId, dialogMessages] of this.messages.entries()) {
        const updatedMessages = dialogMessages.map((message) =>
          message.clientId === current.id ? { ...message, clientId: canonical.id } : message
        );
        this.messages.set(dialogId, updatedMessages);
        updatedMessages.forEach((message) => this.persistence.persistMessage(message));
      }

      for (const [commandId, command] of this.outbox.entries()) {
        if (command.clientId !== current.id) {
          continue;
        }
        const updatedCommand: SupportOutboxCommand = { ...command, clientId: canonical.id };
        this.outbox.set(commandId, updatedCommand);
        this.persistence.persistOutboxCommand(updatedCommand);
      }

      this.clients.delete(current.id);
      this.persistence.deleteClient(current.id);
    }

    canonical.updatedAt = new Date().toISOString();
    canonical.unverifiedTextAttempts = canonical.unverifiedTextAttempts ?? 0;
    this.clients.set(canonical.id, canonical);
    this.persistClient(canonical);
    this.collapseOpenDialogsForClient(canonical.id);
    return canonical;
  }

  private resolveDialogScope(rawScope: unknown): SupportDialogScope {
    return rawScope === SupportDialogScope.STATION
      ? SupportDialogScope.STATION
      : SupportDialogScope.CLIENT;
  }

  private resolveDialog(
    client: SupportClientProfile,
    stationId: string,
    stationName: string,
    subject: string | undefined,
    connector: SupportConnectorRoute,
    explicitSelectedStationId: string | undefined,
    dialogScope: SupportDialogScope,
    createdAt: string,
    stationViewer?: string
  ): SupportDialog {
    const scoped = dialogScope === SupportDialogScope.STATION;
    const scopedId = stationViewer ? stationDialogId(stationViewer, stationId) : undefined;
    const existing = scopedId ? this.dialogs.get(scopedId) :
      this.collapseOpenDialogs(client.id, connector, scoped ? stationId : undefined);
    if (existing && scoped && (existing.clientId !== client.id ||
        existing.status !== SupportDialogStatus.OPEN ||
        (stationViewer && !ownsStationDialog(stationViewer, existing)))) {
      throw new BadRequestException('Station dialog binding changed');
    }
    const normalizedSubject =
      this.normalizeDialogSubject(subject) ?? this.buildDialogSubject(client, stationName);

    if (existing && stationViewer) return structuredClone(existing);
    if (existing) {
      const hasResolvedStation = stationId !== SUPPORT_UNASSIGNED_STATION_ID;
      const shouldUpdateStation =
        Boolean(explicitSelectedStationId) ||
        (existing.stationId === SUPPORT_UNASSIGNED_STATION_ID && hasResolvedStation);

      if (shouldUpdateStation && !scoped) {
        existing.stationId = stationId;
        existing.stationName = stationName;
        existing.accessStationIds = this.mergeStationAccessIds(existing.accessStationIds, [
          stationId
        ]);
      } else if (
        !scoped && existing.stationId &&
        existing.stationId !== SUPPORT_UNASSIGNED_STATION_ID
      ) {
        existing.stationName = this.resolveStationName(undefined, undefined, existing.stationId);
      }
      existing.subject =
        this.normalizeDialogSubject(subject) ??
        this.normalizeDialogSubject(existing.subject) ??
        normalizedSubject;
      existing.authStatus = client.authStatus;
      existing.currentPhone = client.primaryPhone;
      existing.phones = [...client.phones];
      existing.emails = [...client.emails];
      existing.updatedAt = createdAt;
      this.persistDialog(existing);
      return existing;
    }

    const dialog: SupportDialog = {
      id: scopedId ?? randomUUID(),
      clientId: client.id,
      stationId,
      stationName,
      accessStationIds: this.mergeStationAccessIds([], [stationId]),
      writeStationIds: [stationId],
      readOnlyStationIds: [],
      dialogScope,
      status: SupportDialogStatus.OPEN,
      authStatus: client.authStatus,
      currentPhone: client.primaryPhone,
      phones: [...client.phones],
      emails: [...client.emails],
      connectors: [connector],
      lastInboundConnector: undefined,
      lastReplyConnector: undefined,
      subject: normalizedSubject,
      unreadCount: 0,
      hasUnreadMessages: false,
      hasNewMessages: false,
      isResolved: false,
      resolvedAt: undefined,
      resolvedByUserId: undefined,
      waitingForStaffSince: undefined,
      pendingClientMessageIds: [],
      responseTimeTotalMs: 0,
      responseCount: 0,
      averageFirstResponseMs: undefined,
      lastFirstResponseMs: undefined,
      lastMessageAt: undefined,
      lastRankingMessageAt: undefined,
      lastMessageText: undefined,
      lastMessageSenderRole: undefined,
      lastClientMessageAt: undefined,
      lastStaffMessageAt: undefined,
      ai: undefined,
      settings: undefined,
      createdAt,
      updatedAt: createdAt
    };

    if (stationViewer) return dialog;
    this.dialogs.set(dialog.id, dialog);
    this.messages.set(dialog.id, []);
    this.responseMetrics.set(dialog.id, []);
    this.persistDialog(dialog);
    return dialog;
  }

  private buildMessage(
    dto: NormalizedIngestSupportEventDto,
    context: {
      dialog: SupportDialog;
      client: SupportClientProfile;
      createdAt: string;
      direction: SupportMessageDirection;
      kind: SupportMessageKind;
      senderRole: SupportSenderRole;
      normalizedPhone?: string;
      normalizedEmail?: string;
    }
  ): SupportMessage {
    const text = String(dto.text ?? '').trim() || undefined;
    const ai = this.buildAiInsight(dto, text);
    const resolvedDisplayName = this.resolveIncomingDisplayName(dto);
    const attachments = this.normalizeMessageAttachments(dto.attachments);
    return {
      id: randomUUID(),
      dialogId: context.dialog.id,
      clientId: context.client.id,
      connector: dto.connector,
      direction: context.direction,
      kind: context.kind,
      text: this.buildMessageText(
        context.kind,
        context.direction,
        text,
        context.normalizedPhone,
        context.normalizedEmail,
        dto,
        attachments
      ),
      attachments: attachments.length > 0 ? attachments : undefined,
      createdAt: context.createdAt,
      senderId: context.senderRole === 'SYSTEM' ? 'system' : dto.externalUserId?.trim() || context.client.id,
      senderRole: context.senderRole,
      senderName:
        context.senderRole === 'SYSTEM'
          ? 'Система'
          : resolvedDisplayName ?? context.client.displayName,
      externalUserId: this.normalizeIdentityValue(dto.externalUserId),
      externalChatId: this.normalizeIdentityValue(dto.externalChatId),
      externalMessageId: this.normalizeIdentityValue(dto.externalMessageId),
      phone: context.normalizedPhone,
      email: context.normalizedEmail,
      stationId: context.dialog.stationId,
      stationName: context.dialog.stationName,
      ai,
      meta: dto.meta
    };
  }

  private async trySendQuickReplyAutoResponse(
    dialog: SupportDialog,
    clientMessage: SupportMessage,
    connector: SupportConnectorRoute
  ): Promise<SupportOutboxCommand | undefined> {
    const context = this.buildQuickReplyMatchContext(
      dialog,
      connector,
      clientMessage,
      clientMessage.createdAt
    );
    const [rule] = this.quickReplies.findMatchingRules(
      context,
      QuickReplyMode.AUTO_REPLY
    );
    if (!rule) {
      return undefined;
    }

    return this.sendQuickReplyAutoResponse(
      dialog,
      clientMessage,
      connector,
      rule,
      context
    );
  }

  private async sendQuickReplyAutoResponse(
    dialog: SupportDialog,
    clientMessage: SupportMessage,
    connector: SupportConnectorRoute,
    rule: {
      id: string;
      title: string;
      responseText: string;
      responseAttachments?: MessageAttachment[];
      mode: QuickReplyMode;
    },
    context: {
      sourceType: QuickReplySourceType;
      dialogId: string;
      connector?: SupportConnectorRoute;
      stationId?: string;
      messageText?: string;
      messageCreatedAt?: string;
      hasAttachment?: boolean;
      isFirstClientMessage?: boolean;
      noClientReplyMinutes?: number;
    }
  ): Promise<SupportOutboxCommand | undefined> {

    const createdAt = new Date().toISOString();
    let attachments = this.normalizeMessageAttachments(rule.responseAttachments);
    if (attachments.length && this.isMaxConnector(connector) && this.media.managedIngestEnabled) {
      const binding = supportClientReplyBinding(this.clients.get(dialog.clientId)!);
      const dialogBinding = supportDialogHistoryBinding(dialog);
      try {
        attachments = await this.media.prepareTemplate(rule.responseAttachments, JSON.stringify([dialog.clientId, dialog.id]));
        if (this.persistence.isEnabled()) {
          const fresh = await this.persistence.loadReplyContext(dialog.id);
          if (!fresh || fresh.dialog.status === SupportDialogStatus.CLOSED ||
              supportClientReplyBinding(fresh.client) !== binding ||
              supportDialogHistoryBinding(this.normalizeLoadedDialog(fresh.dialog)) !== dialogBinding) throw new Error('context changed');
        }
        if (this.dialogs.get(dialog.id) !== dialog || dialog.status === SupportDialogStatus.CLOSED ||
            supportDialogHistoryBinding(dialog) !== dialogBinding ||
            supportClientReplyBinding(this.clients.get(dialog.clientId)!) !== binding) throw new Error('context changed');
        this.ensureReplyRecipient(this.clients.get(dialog.clientId), connector);
      } catch {
        // The incoming message is already accepted. Preserve its receipt and history; do not
        // send a caption without its image or retry an uncertain outgoing operation.
        this.logger.warn('SUPPORT_AUTO_REPLY_MEDIA_UNAVAILABLE');
        return undefined;
      }
    }
    const serviceMessage: SupportMessage = {
      id: randomUUID(),
      dialogId: dialog.id,
      clientId: dialog.clientId,
      connector,
      direction: SupportMessageDirection.SYSTEM,
      kind: attachments.length > 0 ? SupportMessageKind.MEDIA : SupportMessageKind.SYSTEM,
      text: rule.responseText,
      attachments: attachments.length > 0 ? attachments : undefined,
      createdAt,
      senderId: 'system',
      senderRole: 'SYSTEM',
      senderName: this.buildQuickReplyAutoResponseSenderName(rule.title),
      stationId: dialog.stationId,
      stationName: dialog.stationName,
      meta: {
        quickReplyRuleId: rule.id,
        quickReplyRuleTitle: rule.title,
        quickReplyMode: rule.mode
      }
    };

    this.appendMessage(dialog, serviceMessage);
    dialog.lastReplyConnector = connector;
    dialog.updatedAt = createdAt;
    let outbox = this.createOutboxCommand(dialog, serviceMessage, connector);
    if (outbox) {
      outbox = await this.acceptOutbox(outbox);
    }

    this.quickReplies.registerUsage(
      rule.id,
      this.buildQuickReplyMatchContext(dialog, connector, clientMessage, clientMessage.createdAt)
    );

    return outbox;
  }

  private buildQuickReplyMatchContext(
    dialog: SupportDialog,
    connector: SupportConnectorRoute,
    clientMessage: SupportMessage | null,
    messageCreatedAt?: string
  ) {
    return {
      sourceType: QuickReplySourceType.SUPPORT,
      dialogId: dialog.id,
      connector,
      stationId: dialog.stationId,
      messageText: clientMessage?.text,
      messageCreatedAt: messageCreatedAt ?? clientMessage?.createdAt,
      hasAttachment: this.normalizeMessageAttachments(clientMessage?.attachments).length > 0,
      isFirstClientMessage: this.isFirstClientMessage(dialog.id, clientMessage?.id),
      noClientReplyMinutes: this.resolveNoClientReplyMinutes(dialog.id)
    };
  }

  private getLatestClientMessage(dialogId: string): SupportMessage | null {
    const dialogMessages = this.messages.get(dialogId) ?? [];
    for (let index = dialogMessages.length - 1; index >= 0; index -= 1) {
      const candidate = dialogMessages[index];
      if (candidate.direction === SupportMessageDirection.INBOUND) {
        return candidate;
      }
    }
    return this.coldReplyContext.get(dialogId)?.latestInbound ?? null;
  }

  private getLatestAwaitingClientStaffMessage(dialogId: string): SupportMessage | null {
    const dialogMessages = this.messages.get(dialogId) ?? [];
    for (let index = dialogMessages.length - 1; index >= 0; index -= 1) {
      const candidate = dialogMessages[index];
      if (this.isSystemDialogMessage(candidate)) {
        continue;
      }
      return candidate.direction === SupportMessageDirection.OUTBOUND
        ? candidate
        : null;
    }
    return null;
  }

  private isFirstClientMessage(dialogId: string, messageId?: string): boolean {
    if (!messageId) {
      return false;
    }
    const coldContext = this.coldReplyContext.get(dialogId);
    if (coldContext) return coldContext.firstInboundId === messageId;
    const dialogMessages = this.messages.get(dialogId) ?? [];
    for (const message of dialogMessages) {
      if (message.direction !== SupportMessageDirection.INBOUND) {
        continue;
      }
      return message.id === messageId;
    }
    return false;
  }

  private resolveNoClientReplyMinutes(dialogId: string): number | undefined {
    const dialogMessages = (this.messages.get(dialogId) ?? []).filter(
      (message) => !this.isSystemDialogMessage(message)
    );
    const lastMessage = dialogMessages[dialogMessages.length - 1];
    if (!lastMessage || lastMessage.direction !== SupportMessageDirection.OUTBOUND) {
      return undefined;
    }

    const elapsedMs = Date.now() - this.toTimestamp(lastMessage.createdAt);
    if (!Number.isFinite(elapsedMs) || elapsedMs < 0) {
      return undefined;
    }

    return Math.floor(elapsedMs / 60000);
  }

  private appendMessage(dialog: SupportDialog, message: SupportMessage): void {
    const existing = this.messages.get(dialog.id) ?? [];
    const messageTs = this.toTimestamp(message.createdAt);
    const currentLastMessageTs = this.toTimestamp(dialog.lastMessageAt);
    const currentLastRankingTs = this.toTimestamp(dialog.lastRankingMessageAt);
    const isSystemMessage = this.isSystemDialogMessage(message);

    if (existing.length === 0) {
      existing.push(message);
    } else {
      const lastMessage = existing[existing.length - 1];
      const lastMessageTs = this.toTimestamp(lastMessage.createdAt);

      if (messageTs >= lastMessageTs) {
        existing.push(message);
      } else {
        const insertIndex = this.findMessageInsertIndex(existing, messageTs);
        existing.splice(insertIndex, 0, message);
      }
    }
    this.messages.set(dialog.id, existing);

    if (messageTs >= currentLastMessageTs) {
      dialog.lastMessageAt = message.createdAt;
      dialog.updatedAt = message.createdAt;
    }

    if (!isSystemMessage && messageTs >= currentLastRankingTs) {
      dialog.lastRankingMessageAt = message.createdAt;
      dialog.lastMessageText = this.formatDialogPreview(message);
      dialog.lastMessageSenderRole = message.senderRole;
    } else if (messageTs >= currentLastMessageTs && currentLastRankingTs <= 0) {
      dialog.lastMessageText = this.formatDialogPreview(message);
      dialog.lastMessageSenderRole = message.senderRole;
    }

    if (
      !isSystemMessage &&
      (dialog.lastMessageText === undefined || dialog.lastMessageSenderRole === undefined)
    ) {
      this.refreshDialogPreviewFromMessages(dialog, existing);
    }

    if (isSystemMessage) {
      this.persistence.persistServiceMessage(message);
      this.notifyMessageObservers(dialog, message);
      return;
    }
    this.persistence.persistMessage(message);
    this.notifyMessageObservers(dialog, message);
  }

  private notifyMessageObservers(dialog: SupportDialog, message: SupportMessage): void {
    // Legacy web push targets the shared client, not the tenant-bound LK2 viewer.
    if (dialog.dialogScope === SupportDialogScope.STATION) return;
    for (const observer of this.messageObservers) {
      Promise.resolve(observer(dialog, message)).catch((error: unknown) => {
        if (console && console.error) {
          console.error('[SupportService] message observer failed', error);
        }
      });
    }
  }

  private findDuplicateInboundMessage(
    dialogId: string,
    message: SupportMessage
  ): SupportMessage | undefined {
    const existing = this.messages.get(dialogId) ?? [];
    if (existing.length === 0) {
      return undefined;
    }

    const incomingTs = this.toTimestamp(message.createdAt);
    const incomingText = String(message.text ?? '').trim();
    const incomingAttachmentsSignature = this.buildAttachmentsSignature(message.attachments);
    const incomingExternalUserId = this.normalizeIdentityValue(message.externalUserId);
    const incomingExternalChatId = this.normalizeIdentityValue(message.externalChatId);
    const incomingPhone = this.normalizePhone(message.phone);

    const recentMessages = existing.slice(-30).reverse();
    for (const candidate of recentMessages) {
      if (candidate.direction !== SupportMessageDirection.INBOUND) {
        continue;
      }
      if (candidate.connector !== message.connector || candidate.kind !== message.kind) {
        continue;
      }

      if (message.externalMessageId && candidate.externalMessageId) {
        if (message.externalMessageId === candidate.externalMessageId) {
          return candidate;
        }
        continue;
      }

      if (message.externalMessageId || candidate.externalMessageId) {
        continue;
      }

      const candidateTs = this.toTimestamp(candidate.createdAt);
      if (Math.abs(candidateTs - incomingTs) > 5000) {
        continue;
      }

      if (String(candidate.text ?? '').trim() !== incomingText) {
        continue;
      }

      if (this.buildAttachmentsSignature(candidate.attachments) !== incomingAttachmentsSignature) {
        continue;
      }

      const candidateExternalUserId = this.normalizeIdentityValue(candidate.externalUserId);
      const candidateExternalChatId = this.normalizeIdentityValue(candidate.externalChatId);
      const candidatePhone = this.normalizePhone(candidate.phone);

      if (
        candidateExternalUserId !== incomingExternalUserId ||
        candidateExternalChatId !== incomingExternalChatId ||
        candidatePhone !== incomingPhone
      ) {
        continue;
      }

      return candidate;
    }

    return undefined;
  }

  private findMessageInsertIndex(messages: SupportMessage[], createdAtTs: number): number {
    let low = 0;
    let high = messages.length;

    while (low < high) {
      const mid = Math.floor((low + high) / 2);
      const midTs = this.toTimestamp(messages[mid].createdAt);
      if (midTs <= createdAtTs) {
        low = mid + 1;
      } else {
        high = mid;
      }
    }

    return low;
  }

  private createResponseMetric(
    dialog: SupportDialog,
    respondedByUserId: string,
    connector: SupportConnectorRoute,
    respondedAt: string
  ): SupportResponseMetric | null {
    if (!dialog.waitingForStaffSince) {
      return null;
    }
    return {
      id: randomUUID(),
      dialogId: dialog.id,
      clientId: dialog.clientId,
      stationId: dialog.stationId,
      connector,
      startedAt: dialog.waitingForStaffSince,
      respondedAt,
      respondedByUserId,
      responseTimeMs: Math.max(
        0,
        this.toTimestamp(respondedAt) - this.toTimestamp(dialog.waitingForStaffSince)
      )
    };
  }

  private storeResponseMetric(metric: SupportResponseMetric, persist = true): void {
    const existing = this.responseMetrics.get(metric.dialogId) ?? [];
    existing.push(metric);
    existing.sort(
      (left, right) => this.toTimestamp(left.startedAt) - this.toTimestamp(right.startedAt)
    );
    this.responseMetrics.set(metric.dialogId, existing);
    if (persist) this.persistence.persistResponseMetric(metric);
  }

  private ensureReplyRecipient(client: SupportClientProfile | undefined, connector: SupportConnectorRoute): void {
    if (this.isLkConnector(connector)) return;
    if (connector !== SupportConnectorRoute.EMAIL && connector !== SupportConnectorRoute.TG_BOT && !this.isMaxConnector(connector)) return;
    const identity = client && this.pickIdentityForConnector(client, connector);
    const hasTarget = connector === SupportConnectorRoute.EMAIL
      ? Boolean(String(client?.emails[0] ?? '').trim())
      : Boolean(identity && (String(identity.externalChatId ?? '').trim() || String(identity.externalUserId ?? '').trim()));
    if (!hasTarget) throw new ServiceUnavailableException({ code: 'SUPPORT_REPLY_TARGET_UNAVAILABLE' });
  }

  private createOutboxCommand(
    dialog: SupportDialog,
    message: SupportMessage,
    connector: SupportConnectorRoute
  ): SupportOutboxCommand | undefined {
    const client = this.clients.get(dialog.clientId);
    if (!client) {
      return undefined;
    }

    // LK2 reads the exact dialog history. Never forward a reply to the shared LK1 identity.
    if (dialog.dialogScope === SupportDialogScope.STATION) return undefined;
    const identity = this.pickIdentityForConnector(client, connector);
    if (
      connector !== SupportConnectorRoute.EMAIL &&
      !this.isLkConnector(connector) &&
      !identity
    ) {
      return undefined;
    }

    if (connector === SupportConnectorRoute.EMAIL && client.emails.length === 0) {
      return undefined;
    }

    const outboundPayload = this.buildOutboundClientPayload(message, connector);

    const diagnosticCommand: SupportOutboxCommand = {
      id: randomUUID(),
      dialogId: dialog.id,
      clientId: dialog.clientId,
      connector,
      text: outboundPayload.text,
      attachments: message.attachments?.map((attachment) => ({ ...attachment })),
      format: outboundPayload.format,
      createdAt: message.createdAt,
      status: SupportOutboxStatus.PENDING,
      targetExternalUserId: identity?.externalUserId,
      targetExternalChatId: identity?.externalChatId,
      targetEmail: connector === SupportConnectorRoute.EMAIL ? client.emails[0] : undefined,
      targetPhone: client.primaryPhone,
      stationId: dialog.stationId,
      stationName: dialog.stationName,
      attempts: 0,
      meta: {
        dialogId: dialog.id,
        clientDisplayName: client.displayName,
        phones: client.phones,
        attachmentsCount: Array.isArray(message.attachments) ? message.attachments.length : 0,
        formattedText: outboundPayload.formattedText
      }
    };
    if (this.isMaxConnector(connector)) supportDiagnostics.link(message, diagnosticCommand);
    supportDiagnostics.observe(message, 'max_outbox', { connector, targetSource: 'identity', bindingPresent: Boolean(identity),
      targetType: identity?.externalChatId ? 'chat' : identity?.externalUserId ? 'user' : 'UNKNOWN',
      targetPresent: Boolean(identity?.externalChatId || identity?.externalUserId),
      outboxRef: supportDiagnostics.ref('outbox', diagnosticCommand.id), bindingRef: supportDiagnostics.ref('binding', identity?.externalChatId || identity?.externalUserId) });
    return diagnosticCommand;
  }

  private buildOutboundClientPayload(
    message: SupportMessage,
    connector: SupportConnectorRoute
  ): { text: string; format?: 'markdown'; formattedText?: string } {
    const text = this.normalizeClientOutboundText(message, connector);
    if (!text) {
      return { text: '' };
    }

    if (
      this.isMaxConnector(connector) &&
      message.senderRole !== 'SYSTEM'
    ) {
      const sender = String(message.senderName ?? '').trim();
      const senderLinkUrl = this.readSenderLinkUrl(message);
      if (sender) {
        const escapedSender = this.escapeMarkdown(sender);
        const formattedSender = senderLinkUrl
          ? `[**${escapedSender}**](${this.escapeMarkdownUrl(senderLinkUrl)})`
          : `**${escapedSender}**`;
        return {
          text: `${sender}:\n${text}`,
          format: 'markdown',
          formattedText: `${formattedSender}:\n${text}`
        };
      }
    }

    return { text };
  }

  private normalizeClientOutboundText(
    message: SupportMessage,
    connector: SupportConnectorRoute
  ): string {
    const text = String(message.text ?? '').trim();
    if (!text) {
      return '';
    }

    if (
      this.isMaxConnector(connector) &&
      message.senderRole === 'SYSTEM'
    ) {
      const stripped = text.replace(
        /^Служебное\s+сообщение(?:\s+Viva\s*CRM)?(?:\s*\([^)]*\))?\s*[:\-—]\s*/i,
        '',
      ).trim();
      return stripped || text;
    }

    return text;
  }

  private escapeMarkdown(value: string): string {
    return String(value).replace(/([\\`*_{}\[\]()#+\-.!|>~])/g, '\\$1');
  }

  private escapeMarkdownUrl(value: string): string {
    return String(value).replace(/([()\\])/g, '\\$1');
  }

  private readSenderLinkUrl(message: SupportMessage): string | undefined {
    const rawValue =
      message.meta && typeof message.meta['senderMaxPublicUrl'] === 'string'
        ? message.meta['senderMaxPublicUrl']
        : undefined;
    const normalized = String(rawValue ?? '').trim();
    if (!normalized) {
      return undefined;
    }
    if (!/^https?:\/\//i.test(normalized)) {
      return undefined;
    }
    return normalized;
  }

  private pickIdentityForConnector(
    client: SupportClientProfile,
    connector: SupportConnectorRoute
  ): SupportClientIdentity | undefined {
    const identities = client.identities
      .filter((identity) => identity.connector === connector)
      .sort((left, right) => this.toTimestamp(right.lastSeenAt) - this.toTimestamp(left.lastSeenAt));
    return identities[0];
  }

  private identityMatchesQuery(
    identity: SupportClientIdentity,
    connector: SupportConnectorRoute,
    externalUserId?: string,
    externalChatId?: string
  ): boolean {
    if (identity.connector !== connector) {
      return false;
    }

    if (externalUserId && identity.externalUserId === externalUserId) {
      return true;
    }
    if (externalChatId && identity.externalChatId === externalChatId) {
      return true;
    }
    return false;
  }

  private getIdentityKeys(identity: SupportClientIdentity): string[] {
    return this.mergeStrings(
      [],
      [
        this.normalizeIdentityValue(identity.externalUserId),
        this.normalizeIdentityValue(identity.externalChatId)
      ].filter((value): value is string => Boolean(value))
    );
  }

  private identitiesOverlap(
    left: SupportClientIdentity,
    right: SupportClientIdentity
  ): boolean {
    if (left.connector !== right.connector) {
      return false;
    }

    const rightKeys = new Set(this.getIdentityKeys(right));
    return this.getIdentityKeys(left).some((value) => rightKeys.has(value));
  }

  private areClientsMergeable(
    left: SupportClientProfile,
    right: SupportClientProfile
  ): boolean {
    if (left.id === right.id) {
      return false;
    }

    if (left.phones.some((phone) => right.phones.includes(phone))) {
      return true;
    }
    if (left.emails.some((email) => right.emails.includes(email))) {
      return true;
    }

    return left.identities.some((leftIdentity) =>
      right.identities.some((rightIdentity) => this.identitiesOverlap(leftIdentity, rightIdentity))
    );
  }

  private reconcileDuplicateClients(): void {
    let merged = true;
    while (merged) {
      merged = false;
      const clients = Array.from(this.clients.values()).sort(
        (left, right) => this.toTimestamp(left.createdAt) - this.toTimestamp(right.createdAt)
      );
      for (let leftIndex = 0; leftIndex < clients.length; leftIndex += 1) {
        for (let rightIndex = leftIndex + 1; rightIndex < clients.length; rightIndex += 1) {
          if (!this.areClientsMergeable(clients[leftIndex], clients[rightIndex])) {
            continue;
          }
          this.mergeClients([clients[leftIndex].id, clients[rightIndex].id]);
          merged = true;
          break;
        }
        if (merged) {
          break;
        }
      }
    }
  }

  private reconcileDuplicateDialogs(): void {
    const clientIds = Array.from(this.dialogs.values())
      .filter((dialog) => dialog.status === SupportDialogStatus.OPEN)
      .map((dialog) => dialog.clientId);
    for (const clientId of Array.from(new Set(clientIds))) {
      if (!clientId) {
        continue;
      }
      this.collapseOpenDialogsForClient(clientId);
    }
  }

  private mergeDialogInto(target: SupportDialog, source: SupportDialog): void {
    if (target.id === source.id) {
      return;
    }

    const movedMessages = this.messages.get(source.id) ?? [];
    const targetMessages = this.messages.get(target.id) ?? [];
    const mergedMessages = [...targetMessages];
    for (const message of movedMessages) {
      const updatedMessage: SupportMessage = { ...message, dialogId: target.id };
      mergedMessages.push(updatedMessage);
      this.persistence.persistMessage(updatedMessage);
    }
    mergedMessages.sort(
      (left, right) => this.toTimestamp(left.createdAt) - this.toTimestamp(right.createdAt)
    );
    this.messages.set(target.id, mergedMessages);
    this.messages.delete(source.id);

    const movedMetrics = this.responseMetrics.get(source.id) ?? [];
    const targetMetrics = this.responseMetrics.get(target.id) ?? [];
    for (const metric of movedMetrics) {
      const updatedMetric: SupportResponseMetric = { ...metric, dialogId: target.id };
      targetMetrics.push(updatedMetric);
      this.persistence.persistResponseMetric(updatedMetric);
    }
    targetMetrics.sort(
      (left, right) => this.toTimestamp(left.startedAt) - this.toTimestamp(right.startedAt)
    );
    this.responseMetrics.set(target.id, targetMetrics);
    this.responseMetrics.delete(source.id);

    for (const [commandId, command] of this.outbox.entries()) {
      if (command.dialogId !== source.id) {
        continue;
      }
      const updatedCommand: SupportOutboxCommand = { ...command, dialogId: target.id };
      this.outbox.set(commandId, updatedCommand);
      this.persistence.persistOutboxCommand(updatedCommand);
    }

    target.unreadCount += source.unreadCount;
    target.pendingClientMessageIds = this.mergeIds(
      target.pendingClientMessageIds,
      source.pendingClientMessageIds
    );
    target.waitingForStaffSince =
      this.toTimestamp(target.waitingForStaffSince) > 0 &&
      this.toTimestamp(source.waitingForStaffSince) > 0
        ? new Date(
            Math.min(
              this.toTimestamp(target.waitingForStaffSince),
              this.toTimestamp(source.waitingForStaffSince)
            )
          ).toISOString()
        : target.waitingForStaffSince ?? source.waitingForStaffSince;
    target.responseTimeTotalMs += source.responseTimeTotalMs;
    target.responseCount += source.responseCount;
    target.averageFirstResponseMs =
      target.responseCount > 0
        ? Math.round(target.responseTimeTotalMs / target.responseCount)
        : undefined;
    target.lastFirstResponseMs = target.lastFirstResponseMs ?? source.lastFirstResponseMs;
    target.lastMessageAt = this.maxDate([target.lastMessageAt, source.lastMessageAt]);
    target.lastClientMessageAt = this.maxDate([
      target.lastClientMessageAt,
      source.lastClientMessageAt
    ]);
    target.lastStaffMessageAt = this.maxDate([
      target.lastStaffMessageAt,
      source.lastStaffMessageAt
    ]);
    target.connectors = this.mergeConnectors(target.connectors, source.connectors);
    target.accessStationIds = this.mergeStationAccessIds(target.accessStationIds, [
      target.stationId,
      source.stationId,
      ...(source.accessStationIds ?? [])
    ]);
    target.phones = this.mergeStrings(target.phones, source.phones);
    target.emails = this.mergeStrings(target.emails, source.emails);
    target.ai = target.ai ?? source.ai;
    target.settings = this.mergeDialogSettings(target.settings, source.settings);
    target.updatedAt = this.maxDate([target.updatedAt, source.updatedAt]) ?? target.updatedAt;
    this.refreshDialogPreviewFromMessages(target, mergedMessages);

    this.persistDialog(target);
    this.dialogs.delete(source.id);
    this.persistence.deleteDialog(source.id);
  }

  private toDialogSummary(
    dialog: SupportDialog,
    connector?: SupportConnectorRoute,
    user?: RequestUser,
    responseClient?: SupportDialogSummaryClient | null,
    persistedPreview = false
  ): SupportDialogSummary {
    this.syncDialogMarkers(dialog);
    const client = responseClient === undefined ? this.clients.get(dialog.clientId) : responseClient ?? undefined;
    const currentDialogStationId = this.normalizeStationId(dialog.stationId);
    const currentDialogStationName = this.resolveStationName(
      dialog.stationName,
      undefined,
      currentDialogStationId ?? dialog.stationId
    );
    let lastRankingMessageAt = dialog.lastRankingMessageAt;
    let lastMessageText = dialog.lastMessageText;
    let lastMessageSenderRole = dialog.lastMessageSenderRole;
    const canWriteForUser = user ? this.isDialogWritableForUser(dialog, user) : true;
    const dialogSettings = this.normalizeDialogSettings(dialog.settings);

    if (!persistedPreview && (lastMessageText === undefined || lastMessageSenderRole === undefined)) {
      const dialogMessages = this.messages.get(dialog.id) ?? [];
      const lastMessage =
        dialogMessages.length > 0 ? dialogMessages[dialogMessages.length - 1] : undefined;
      const lastRankingMessage = this.findLastRankingMessage(dialogMessages);
      const previewMessage = lastRankingMessage ?? lastMessage;
      lastRankingMessageAt = lastRankingMessage?.createdAt;
      lastMessageText = this.formatDialogPreview(previewMessage);
      lastMessageSenderRole = previewMessage?.senderRole;
    }

    return {
      dialogId: dialog.id,
      connector:
        this.resolvePreferredDialogConnector(dialog, user, connector) ??
        SupportConnectorRoute.MAX_BOT,
      stationId: dialog.stationId,
      stationName: dialog.stationName,
      accessStationIds: this.getDialogAccessStationIds(dialog),
      writeStationIds: [...dialog.writeStationIds],
      readOnlyStationIds: [...dialog.readOnlyStationIds],
      dialogScope: this.resolveDialogScope(dialog.dialogScope),
      isActiveForUser: canWriteForUser,
      isReadOnlyForUser: !canWriteForUser,
      isResolved: dialog.isResolved === true,
      resolvedAt: dialog.isResolved === true ? dialog.resolvedAt : undefined,
      resolvedByUserId: dialog.isResolved === true ? dialog.resolvedByUserId : undefined,
      currentStationId: currentDialogStationId,
      currentStationName:
        currentDialogStationId === SUPPORT_UNASSIGNED_STATION_ID
          ? SUPPORT_UNASSIGNED_STATION_NAME
          : currentDialogStationName,
      clientId: dialog.clientId,
      clientDisplayName: this.buildSummaryClientDisplayName(client, dialog),
      authStatus: dialog.authStatus,
      primaryPhone: dialog.currentPhone,
      phones: [...dialog.phones],
      emails: [...dialog.emails],
      subject: this.buildSummaryDialogSubject(client, dialog),
      status: dialog.status,
      unreadCount: dialog.unreadCount,
      hasUnreadMessages: dialog.hasUnreadMessages,
      hasNewMessages: dialog.hasNewMessages,
      waitingForStaffSince: dialog.waitingForStaffSince,
      pendingClientMessagesCount: dialog.pendingClientMessageIds.length,
      averageFirstResponseMs: dialog.averageFirstResponseMs,
      lastFirstResponseMs: dialog.lastFirstResponseMs,
      settings: dialogSettings,
      vivaStatus: dialogSettings?.vivaStatus,
      vivaClientId: dialogSettings?.vivaClientId,
      vivaCabinetUrl: dialogSettings?.vivaCabinetUrl,
      lastMessageAt: dialog.lastMessageAt,
      lastRankingMessageAt,
      lastMessageText,
      lastMessageSenderRole,
      lastInboundConnector: dialog.lastInboundConnector,
      ai: dialog.ai
    };
  }

  private compareDialogSummaryRank(
    left: SupportDialogSummary,
    right: SupportDialogSummary
  ): number {
    const leftUnread = Number(left.unreadCount ?? 0);
    const rightUnread = Number(right.unreadCount ?? 0);
    if (leftUnread !== rightUnread) {
      return rightUnread - leftUnread;
    }

    const leftPending = Number(left.pendingClientMessagesCount ?? 0);
    const rightPending = Number(right.pendingClientMessagesCount ?? 0);
    if (leftPending !== rightPending) {
      return rightPending - leftPending;
    }

    const byRankingMessage =
      this.resolveDialogSummaryRankTimestamp(right) - this.resolveDialogSummaryRankTimestamp(left);
    if (byRankingMessage !== 0) {
      return byRankingMessage;
    }

    const byLastMessage = this.toTimestamp(right.lastMessageAt) - this.toTimestamp(left.lastMessageAt);
    if (byLastMessage !== 0) {
      return byLastMessage;
    }

    return left.dialogId.localeCompare(right.dialogId);
  }

  private resolveDialogSummaryRankTimestamp(dialog: SupportDialogSummary): number {
    const rankingTs = this.toTimestamp(dialog.lastRankingMessageAt);
    if (rankingTs > 0) {
      return rankingTs;
    }

    if (this.isSystemSenderRole(dialog.lastMessageSenderRole)) {
      return 0;
    }

    return this.toTimestamp(dialog.lastMessageAt);
  }

  private isSystemSenderRole(role?: SupportSenderRole): boolean {
    return role === 'SYSTEM';
  }

  private findLastRankingMessage(messages: SupportMessage[]): SupportMessage | undefined {
    for (let index = messages.length - 1; index >= 0; index -= 1) {
      const message = messages[index];
      if (!message) {
        continue;
      }
      if (!this.isSystemDialogMessage(message)) {
        return message;
      }
    }
    return undefined;
  }

  private isSystemDialogMessage(message: SupportMessage): boolean {
    return (
      message.direction === SupportMessageDirection.SYSTEM ||
      message.senderRole === 'SYSTEM' ||
      message.kind === SupportMessageKind.SYSTEM
    );
  }

  private isQuickReplyAutoResponseMessage(message: SupportMessage): boolean {
    return String(message.senderName ?? '')
      .toLowerCase()
      .includes('автоответ');
  }

  private buildQuickReplyAutoResponseSenderName(ruleTitle?: string): string {
    const normalizedTitle = String(ruleTitle ?? '').trim();
    return normalizedTitle
      ? `Система · Автоответ · ${normalizedTitle}`
      : 'Система · Автоответ';
  }

  private formatDialogPreview(message?: SupportMessage): string | undefined {
    if (!message) {
      return undefined;
    }

    const text = String(message.text ?? '').trim();
    if (text) {
      return text;
    }

    switch (message.kind) {
      case SupportMessageKind.CONTACT:
        return message.phone ? `Контакт: ${message.phone}` : 'Передан контакт';
      case SupportMessageKind.STATION_SELECTION:
        return message.stationName || message.stationId
          ? `Станция: ${message.stationName ?? message.stationId}`
          : 'Выбрана станция';
      case SupportMessageKind.EMAIL:
        return message.email ? `Email: ${message.email}` : 'Email-сообщение';
      case SupportMessageKind.CALL:
        return 'Звонок';
      case SupportMessageKind.MEDIA:
        return this.buildAttachmentsPreview(message.attachments) ?? 'Фото';
      case SupportMessageKind.COMMAND:
        return 'Команда';
      case SupportMessageKind.SYSTEM:
        return 'Системное событие';
      default:
        return undefined;
    }
  }

  private normalizeLoadedClient(client: SupportClientProfile): SupportClientProfile {
    return {
      ...client,
      authStatus: this.normalizeLoadedAuthStatus(client.authStatus),
      unverifiedTextAttempts: client.unverifiedTextAttempts ?? 0,
      phones: Array.isArray(client.phones) ? client.phones : [],
      emails: Array.isArray(client.emails) ? client.emails : [],
      identities: Array.isArray(client.identities) ? client.identities : []
    };
  }

  private normalizeLoadedDialog(dialog: SupportDialog, trackUnreadRebuild = true): SupportDialog {
    const rawDialog = dialog as unknown as Record<string, unknown>;
    const legacyChannels = this.readStringArray(rawDialog['channels']);
    const legacyPrimaryPhone = this.normalizePhone(this.readStringValue(rawDialog['primaryPhone']));
    const legacyPhones = this.readStringArray(rawDialog['phoneNumbers']).map((phone) =>
      this.normalizePhone(phone)
    );

    const normalizedConnectors = this.mergeConnectors(
      [],
      [
        dialog.lastInboundConnector,
        dialog.lastReplyConnector,
        ...legacyChannels,
        this.readStringValue(rawDialog['lastInboundChannel']),
        this.readStringValue(rawDialog['lastOutboundChannel']),
        this.readStringValue(rawDialog['lastChannel']),
        ...(dialog.connectors ?? [])
      ]
        .map((connector) => this.normalizeLoadedConnector(connector))
        .filter((connector): connector is SupportConnectorRoute => Boolean(connector))
    );
    const fallbackConnector = normalizedConnectors[0] ?? SupportConnectorRoute.LK_WEB_MESSENGER;
    const resolvedCurrentPhone = dialog.currentPhone ?? legacyPrimaryPhone;
    const resolvedPhones = this.mergeStrings(
      Array.isArray(dialog.phones) ? dialog.phones : [],
      [resolvedCurrentPhone, ...legacyPhones]
        .filter((phone): phone is string => Boolean(phone))
    );
    const resolvedEmails = this.mergeStrings(
      Array.isArray(dialog.emails) ? dialog.emails : [],
      this.readStringArray(rawDialog['emails'])
        .map((email) => this.normalizeEmail(email))
        .filter((email): email is string => Boolean(email))
    );
    const hasStoredUnreadCount =
      Object.prototype.hasOwnProperty.call(rawDialog, 'unreadCount') ||
      Object.prototype.hasOwnProperty.call(rawDialog, 'unreadClientMessages');
    const parsedUnreadCount = Number(
      dialog.unreadCount ?? rawDialog['unreadClientMessages']
    );
    const shouldRebuildUnreadCount =
      !hasStoredUnreadCount || !Number.isFinite(parsedUnreadCount);
    if (trackUnreadRebuild && shouldRebuildUnreadCount) {
      this.dialogsNeedingUnreadRebuild.add(dialog.id);
    } else if (trackUnreadRebuild) {
      this.dialogsNeedingUnreadRebuild.delete(dialog.id);
    }
    const resolvedUnreadCount = shouldRebuildUnreadCount
      ? 0
      : Math.max(0, parsedUnreadCount);
    const resolvedSubject =
      this.normalizeDialogSubject(dialog.subject) ??
      this.normalizeDialogSubject(this.readStringValue(rawDialog['displayName']));
    const resolvedLastRankingMessageAt =
      this.readStringValue(rawDialog['lastRankingMessageAt']) ?? dialog.lastRankingMessageAt;
    const resolvedLastMessageText =
      this.readStringValue(rawDialog['lastMessageText']) ?? dialog.lastMessageText;
    const resolvedLastMessageSenderRole =
      this.readStringValue(rawDialog['lastMessageSenderRole']) ?? dialog.lastMessageSenderRole;
    const resolvedPendingClientMessageIds = Array.isArray(dialog.pendingClientMessageIds)
      ? dialog.pendingClientMessageIds
      : [];
    const resolvedIsResolved = dialog.isResolved === true;
    const resolvedAt = this.readStringValue(rawDialog['resolvedAt']) ?? dialog.resolvedAt;
    const resolvedByUserId =
      this.readStringValue(rawDialog['resolvedByUserId']) ?? dialog.resolvedByUserId;
    const resolvedSettings = this.normalizeDialogSettings(
      dialog.settings ?? {
        vivaStatus: this.normalizeDialogVivaStatus(this.readStringValue(rawDialog['vivaStatus'])),
        vivaClientId: this.readStringValue(rawDialog['vivaClientId']),
        vivaCabinetUrl: this.readStringValue(rawDialog['vivaCabinetUrl'])
      }
    );
    const normalizedAccessStationIds = this.getDialogAccessStationIds(dialog);
    const writeStationIds = this.resolveDialogWriteStationIds(dialog);
    const readOnlyStationIds = this.resolveDialogReadOnlyStationIds(
      normalizedAccessStationIds,
      writeStationIds
    );

    return {
      ...dialog,
      dialogScope: this.resolveDialogScope(dialog.dialogScope),
      status:
        dialog.status === SupportDialogStatus.CLOSED
          ? SupportDialogStatus.CLOSED
          : SupportDialogStatus.OPEN,
      authStatus: this.normalizeLoadedAuthStatus(dialog.authStatus),
      connectors: normalizedConnectors.length > 0 ? normalizedConnectors : [fallbackConnector],
      lastInboundConnector:
        this.normalizeLoadedConnector(dialog.lastInboundConnector) ?? fallbackConnector,
      lastReplyConnector:
        this.normalizeLoadedConnector(dialog.lastReplyConnector) ?? dialog.lastReplyConnector,
      currentPhone: resolvedCurrentPhone,
      phones: resolvedPhones,
      emails: resolvedEmails,
      subject: resolvedSubject,
      pendingClientMessageIds: resolvedPendingClientMessageIds,
      unreadCount: resolvedUnreadCount,
      hasUnreadMessages: resolvedUnreadCount > 0,
      hasNewMessages: resolvedPendingClientMessageIds.length > 0,
      isResolved: resolvedPendingClientMessageIds.length > 0 ? false : resolvedIsResolved,
      resolvedAt:
        resolvedPendingClientMessageIds.length > 0 || !resolvedIsResolved
          ? undefined
          : resolvedAt,
      resolvedByUserId:
        resolvedPendingClientMessageIds.length > 0 || !resolvedIsResolved
          ? undefined
          : resolvedByUserId,
      lastRankingMessageAt: resolvedLastRankingMessageAt,
      lastMessageText: resolvedLastMessageText,
      lastMessageSenderRole:
        resolvedLastMessageSenderRole === 'SYSTEM' ||
        Object.values(Role).includes(resolvedLastMessageSenderRole as Role)
          ? (resolvedLastMessageSenderRole as SupportSenderRole)
          : undefined,
      settings: resolvedSettings,
      accessStationIds: normalizedAccessStationIds,
      writeStationIds,
      readOnlyStationIds
    };
  }

  private mergeDialogSettings(
    left?: SupportDialogSettings,
    right?: SupportDialogSettings
  ): SupportDialogSettings | undefined {
    const normalizedLeft = this.normalizeDialogSettings(left);
    const normalizedRight = this.normalizeDialogSettings(right);
    if (!normalizedLeft) {
      return normalizedRight;
    }
    if (!normalizedRight) {
      return normalizedLeft;
    }

    if (!normalizedLeft.vivaCabinetUrl && normalizedRight.vivaCabinetUrl) {
      return normalizedRight;
    }
    if (normalizedLeft.vivaCabinetUrl && !normalizedRight.vivaCabinetUrl) {
      return normalizedLeft;
    }

    return this.normalizeDialogSettings({
      vivaStatus: normalizedLeft.vivaStatus ?? normalizedRight.vivaStatus,
      vivaClientId: normalizedLeft.vivaClientId ?? normalizedRight.vivaClientId,
      vivaCabinetUrl: normalizedLeft.vivaCabinetUrl ?? normalizedRight.vivaCabinetUrl
    });
  }

  private normalizeDialogSettings(
    settings?: SupportDialogSettings
  ): SupportDialogSettings | undefined {
    if (!settings) {
      return undefined;
    }

    const vivaStatus = this.normalizeDialogVivaStatus(settings.vivaStatus);
    const vivaClientId = this.readStringValue(settings.vivaClientId);
    const vivaCabinetUrl = this.readStringValue(settings.vivaCabinetUrl);

    if (!vivaStatus && !vivaClientId && !vivaCabinetUrl) {
      return undefined;
    }

    return {
      vivaStatus,
      vivaClientId,
      vivaCabinetUrl
    };
  }

  private normalizeDialogVivaStatus(
    value: unknown
  ): SupportDialogVivaStatus | undefined {
    const normalized = this.readStringValue(value)?.toUpperCase();
    if (!normalized) {
      return undefined;
    }

    if (normalized === 'FOUND' || normalized === 'NOT_FOUND' || normalized === 'DISABLED') {
      return normalized as SupportDialogVivaStatus;
    }

    return undefined;
  }

  private rebuildDialogsFromLoadedMessages(): void {
    for (const dialog of this.dialogs.values()) {
      const dialogMessages = this.messages.get(dialog.id) ?? [];
      if (dialogMessages.length === 0) {
        continue;
      }

      dialogMessages.sort(
        (left, right) => this.toTimestamp(left.createdAt) - this.toTimestamp(right.createdAt)
      );
      this.messages.set(dialog.id, dialogMessages);

      const lastMessage = dialogMessages[dialogMessages.length - 1];
      const lastInbound = [...dialogMessages]
        .reverse()
        .find((message) => message.direction === SupportMessageDirection.INBOUND);
      const lastOutbound = [...dialogMessages]
        .reverse()
        .find((message) => message.direction === SupportMessageDirection.OUTBOUND);
      const latestResolvedStationMessage = [...dialogMessages]
        .reverse()
        .find((message) => {
          const stationId = this.normalizeStationId(message.stationId);
          return Boolean(
            stationId &&
              stationId !== SUPPORT_UNASSIGNED_STATION_ID
          );
        });

      dialog.connectors = this.mergeConnectors(
        dialog.connectors,
        dialogMessages.map((message) => message.connector)
      );
      dialog.lastInboundConnector =
        lastInbound?.connector ??
        dialog.lastInboundConnector ??
        dialog.connectors[0] ??
        SupportConnectorRoute.LK_WEB_MESSENGER;
      dialog.lastReplyConnector =
        dialog.lastReplyConnector ??
        lastOutbound?.connector ??
        dialog.connectors[0];
      dialog.lastMessageAt = lastMessage.createdAt;
      dialog.lastClientMessageAt = lastInbound?.createdAt ?? dialog.lastClientMessageAt;
      dialog.lastStaffMessageAt = lastOutbound?.createdAt ?? dialog.lastStaffMessageAt;
      dialog.updatedAt = this.maxDate([dialog.updatedAt, lastMessage.createdAt]) ?? dialog.updatedAt;
      this.refreshDialogPreviewFromMessages(dialog, dialogMessages);
      if (this.dialogsNeedingUnreadRebuild.has(dialog.id)) {
        dialog.unreadCount = dialogMessages.filter(
          (message) =>
            message.direction === SupportMessageDirection.INBOUND &&
            this.isActionableClientMessage(message)
        ).length;
        this.dialogsNeedingUnreadRebuild.delete(dialog.id);
        this.persistDialog(dialog);
      }

      const stationIdsFromMessages = dialogMessages.map((message) => message.stationId);
      if (latestResolvedStationMessage && dialog.dialogScope !== SupportDialogScope.STATION) {
        dialog.stationId =
          this.normalizeStationId(latestResolvedStationMessage.stationId) ??
          dialog.stationId;
        dialog.stationName = this.resolveStationName(
          latestResolvedStationMessage.stationName,
          dialog.stationName,
          dialog.stationId
        );
      }
      dialog.accessStationIds = this.mergeStationAccessIds(dialog.accessStationIds, [
        dialog.stationId,
        ...(dialog.dialogScope === SupportDialogScope.STATION ? [] : stationIdsFromMessages)
      ]);
      const client = this.clients.get(dialog.clientId);
      if (client) {
        dialog.authStatus = client.authStatus;
        dialog.currentPhone = client.primaryPhone ?? dialog.currentPhone;
        dialog.phones = this.mergeStrings(dialog.phones, client.phones);
        dialog.emails = this.mergeStrings(dialog.emails, client.emails);
        dialog.subject =
          this.normalizeDialogSubject(dialog.subject) ??
          this.selectDialogTitleCandidate(
            undefined,
            client.displayName,
            client.primaryPhone,
              client.emails[0]
          );
      }

      this.syncDialogMarkers(dialog);
      this.dialogs.set(dialog.id, dialog);
    }
  }

  private ensureClientAndDialogFromMessage(
    message: SupportMessage,
    rawMessage: Record<string, unknown>,
    hasPersistedProfile: boolean
  ): void {
    const rawClientSnapshot = this.readRecord(rawMessage['clientSnapshot']);
    const snapshotDisplayName = this.readStringValue(rawClientSnapshot?.['displayName']);
    const snapshotPhone = this.normalizePhone(this.readStringValue(rawClientSnapshot?.['primaryPhone']));
    const snapshotEmail = this.normalizeEmail(this.readStringValue(rawClientSnapshot?.['primaryEmail']));
    const rawAuthStatus = rawMessage['authStatus'] ?? rawClientSnapshot?.['authStatus'];
    const authStatus = this.normalizeLoadedAuthStatus(rawAuthStatus);

    const current = this.clients.get(message.clientId);
    const identity: SupportClientIdentity | undefined =
      message.externalUserId || message.externalChatId
        ? {
            connector: message.connector,
            externalUserId: message.externalUserId,
            externalChatId: message.externalChatId,
            externalThreadId: this.readStringValue(rawMessage['externalThreadId']),
            username: this.readStringValue(rawMessage['username']),
            displayName: message.senderName ?? snapshotDisplayName,
            linkedAt: message.createdAt,
            lastSeenAt: message.createdAt
          }
        : undefined;

    if (!current) {
      const client: SupportClientProfile = {
        id: message.clientId,
        displayName:
          snapshotDisplayName ??
          message.senderName ??
          message.externalUserId ??
          message.externalChatId ??
          `Клиент ${message.clientId.slice(0, 8)}`,
        authStatus,
        unverifiedTextAttempts: 0,
        primaryPhone: snapshotPhone ?? message.phone,
        phones: this.mergeStrings([], [snapshotPhone, message.phone].filter(Boolean) as string[]),
        emails: this.mergeStrings([], [snapshotEmail, message.email].filter(Boolean) as string[]),
        identities: identity ? [identity] : [],
        currentStationId: message.stationId,
        currentStationName: message.stationName,
        createdAt: message.createdAt,
        updatedAt: message.createdAt
      };
      this.clients.set(client.id, client);
    } else {
      // Stored profiles own their current authentication and channel bindings.
      // Message snapshots describe history, including bindings later removed by
      // a repair. Hydration must not re-grant them or expand contact ownership.
      current.displayName = current.displayName ?? snapshotDisplayName ?? message.senderName;
      if (!hasPersistedProfile) {
        // Preserve the legacy reconstruction path for orphaned history only.
        current.authStatus =
          current.authStatus === SupportClientAuthStatus.VERIFIED || authStatus === SupportClientAuthStatus.VERIFIED
            ? SupportClientAuthStatus.VERIFIED
            : SupportClientAuthStatus.UNVERIFIED;
        current.primaryPhone = current.primaryPhone ?? snapshotPhone ?? message.phone;
        current.phones = this.mergeStrings(current.phones, [snapshotPhone, message.phone].filter(Boolean) as string[]);
        current.emails = this.mergeStrings(current.emails, [snapshotEmail, message.email].filter(Boolean) as string[]);
        if (identity) current.identities = this.upsertIdentity(current.identities, identity);
      }
      current.currentStationId = current.currentStationId ?? message.stationId;
      current.currentStationName = current.currentStationName ?? message.stationName;
      current.updatedAt = this.maxDate([current.updatedAt, message.createdAt]) ?? current.updatedAt;
      this.clients.set(current.id, current);
    }

    const existingDialog = this.dialogs.get(message.dialogId);
    if (!existingDialog) {
      const stationId = this.normalizeStationId(message.stationId) ?? SUPPORT_UNASSIGNED_STATION_ID;
      const stationName = this.resolveStationName(
        message.stationName,
        undefined,
        stationId
      );
      const createdDialog: SupportDialog = {
        id: message.dialogId,
        ...(message.dialogId.startsWith('lk2-') ? { dialogScope: SupportDialogScope.STATION } : {}),
        clientId: message.clientId,
        stationId,
        stationName,
        accessStationIds: this.mergeStationAccessIds([], [stationId]),
        writeStationIds: [stationId],
        readOnlyStationIds: [],
        status: SupportDialogStatus.OPEN,
        authStatus,
        currentPhone: message.phone,
        phones: this.mergeStrings([], [message.phone].filter(Boolean) as string[]),
        emails: this.mergeStrings([], [message.email].filter(Boolean) as string[]),
        connectors: [message.connector],
        lastInboundConnector:
          message.direction === SupportMessageDirection.INBOUND ? message.connector : undefined,
        lastReplyConnector:
          message.direction === SupportMessageDirection.OUTBOUND ? message.connector : undefined,
        subject: this.selectDialogTitleCandidate(undefined, snapshotDisplayName, message.phone),
        unreadCount:
          message.direction === SupportMessageDirection.INBOUND &&
          this.isActionableClientMessage(message)
            ? 1
            : 0,
        hasUnreadMessages:
          message.direction === SupportMessageDirection.INBOUND &&
          this.isActionableClientMessage(message),
        hasNewMessages:
          message.direction === SupportMessageDirection.INBOUND &&
          this.isActionableClientMessage(message),
        isResolved: false,
        resolvedAt: undefined,
        resolvedByUserId: undefined,
        waitingForStaffSince:
          message.direction === SupportMessageDirection.INBOUND &&
          this.isActionableClientMessage(message)
            ? message.createdAt
            : undefined,
        pendingClientMessageIds:
          message.direction === SupportMessageDirection.INBOUND &&
          this.isActionableClientMessage(message)
            ? [message.id]
            : [],
        responseTimeTotalMs: 0,
        responseCount: 0,
        averageFirstResponseMs: undefined,
        lastFirstResponseMs: undefined,
        lastMessageAt: message.createdAt,
        lastRankingMessageAt: this.isSystemDialogMessage(message) ? undefined : message.createdAt,
        lastMessageText: this.formatDialogPreview(message),
        lastMessageSenderRole: message.senderRole,
        lastClientMessageAt:
          message.direction === SupportMessageDirection.INBOUND ? message.createdAt : undefined,
        lastStaffMessageAt:
          message.direction === SupportMessageDirection.OUTBOUND ? message.createdAt : undefined,
        ai: message.ai,
        createdAt: message.createdAt,
        updatedAt: message.createdAt
      };
      this.dialogs.set(createdDialog.id, createdDialog);
      this.messages.set(createdDialog.id, this.messages.get(createdDialog.id) ?? []);
      this.responseMetrics.set(createdDialog.id, this.responseMetrics.get(createdDialog.id) ?? []);
      return;
    }

    existingDialog.connectors = this.mergeConnectors(existingDialog.connectors, [message.connector]);
    if (
      message.direction === SupportMessageDirection.INBOUND &&
      !existingDialog.lastInboundConnector
    ) {
      existingDialog.lastInboundConnector = message.connector;
    }
    if (
      message.direction === SupportMessageDirection.OUTBOUND &&
      !existingDialog.lastReplyConnector
    ) {
      existingDialog.lastReplyConnector = message.connector;
    }
    if (existingDialog.dialogScope !== SupportDialogScope.STATION) {
      const normalizedExistingStationId = this.normalizeStationId(existingDialog.stationId);
      const normalizedMessageStationId = this.normalizeStationId(message.stationId);
      existingDialog.stationId =
        normalizedMessageStationId ??
        normalizedExistingStationId ??
        SUPPORT_UNASSIGNED_STATION_ID;
      existingDialog.stationName = this.resolveStationName(
        message.stationName,
        existingDialog.stationName,
        existingDialog.stationId
      );
      existingDialog.accessStationIds = this.mergeStationAccessIds(existingDialog.accessStationIds, [
        existingDialog.stationId,
        message.stationId
      ]);
    }
    existingDialog.authStatus =
      existingDialog.authStatus === SupportClientAuthStatus.VERIFIED ||
      authStatus === SupportClientAuthStatus.VERIFIED
        ? SupportClientAuthStatus.VERIFIED
        : SupportClientAuthStatus.UNVERIFIED;
    existingDialog.currentPhone = existingDialog.currentPhone ?? message.phone;
    existingDialog.phones = this.mergeStrings(
      existingDialog.phones,
      [message.phone].filter(Boolean) as string[]
    );
    existingDialog.emails = this.mergeStrings(
      existingDialog.emails,
      [message.email].filter(Boolean) as string[]
    );
    existingDialog.subject =
      this.normalizeDialogSubject(existingDialog.subject) ??
      this.selectDialogTitleCandidate(undefined, snapshotDisplayName, message.phone);
    this.dialogs.set(existingDialog.id, existingDialog);
  }

  private refreshDialogPreviewFromMessages(
    dialog: SupportDialog,
    messages: SupportMessage[]
  ): void {
    const lastMessage = messages.length > 0 ? messages[messages.length - 1] : undefined;
    const lastRankingMessage = this.findLastRankingMessage(messages);
    const previewMessage = lastRankingMessage ?? lastMessage;

    dialog.lastRankingMessageAt = lastRankingMessage?.createdAt;
    dialog.lastMessageText = this.formatDialogPreview(previewMessage);
    dialog.lastMessageSenderRole = previewMessage?.senderRole;
  }

  private normalizeLoadedMessage(
    rawMessage: Record<string, unknown>
  ): SupportMessage | null {
    const rawSender = this.readRecord(rawMessage['sender']);
    const rawIdRecord = this.readRecord(rawMessage['_id']);
    const normalizedId =
      this.readStringValue(rawMessage['id']) ??
      this.readStringValue(rawIdRecord?.['$oid']) ??
      randomUUID();
    const dialogId =
      this.readStringValue(rawMessage['dialogId']) ??
      this.readStringValue(rawMessage['threadId']) ??
      this.readStringValue(rawMessage['id']);
    if (!dialogId) {
      return null;
    }

    const createdAt =
      this.readStringValue(rawMessage['createdAt']) ??
      this.parseDateFromEpoch(rawMessage['createdTs']) ??
      new Date().toISOString();
    const connector =
      this.normalizeLoadedConnector(rawMessage['connector'] ?? rawMessage['channel']) ??
      SupportConnectorRoute.LK_WEB_MESSENGER;
    const direction = this.normalizeLoadedDirection(
      rawMessage['direction'],
      rawMessage['authorType']
    );
    const text =
      this.readStringValue(rawMessage['text']) ??
      this.readStringValue(rawMessage['textPreview']);
    const attachments = this.normalizeMessageAttachments(this.readArray(rawMessage['attachments']));
    const kind = this.normalizeLoadedKind(
      rawMessage['kind'],
      rawMessage['eventType'],
      text,
      attachments
    );
    const clientId =
      this.readStringValue(rawMessage['clientId']) ??
      this.readStringValue(rawMessage['channelUserId']) ??
      this.readStringValue(rawMessage['chatId']) ??
      `client:${dialogId}`;
    const externalUserId =
      this.readStringValue(rawMessage['externalUserId']) ??
      this.readStringValue(rawMessage['channelUserId']) ??
      this.readStringValue(rawSender?.['id']);
    const externalChatId =
      this.readStringValue(rawMessage['externalChatId']) ??
      this.readStringValue(rawMessage['chatId']);
    const senderName =
      this.readStringValue(rawMessage['senderName']) ??
      this.readStringValue(rawSender?.['name']);
    const senderRole = this.normalizeLoadedSenderRole(
      rawSender?.['role'] ?? rawMessage['authorType'],
      direction
    );
    const senderId =
      this.readStringValue(rawMessage['senderId']) ??
      this.readStringValue(rawSender?.['id']) ??
      (senderRole === 'SYSTEM' ? 'system' : clientId);
    const normalizedPhone = this.normalizePhone(this.readStringValue(rawMessage['phone']));
    const normalizedEmail = this.normalizeEmail(this.readStringValue(rawMessage['email']));
    const stationId =
      this.normalizeStationId(this.readStringValue(rawMessage['stationId'])) ??
      SUPPORT_UNASSIGNED_STATION_ID;
    const stationName = this.resolveStationName(
      this.readStringValue(rawMessage['stationName']),
      undefined,
      stationId
    );
    const ai = this.normalizeLoadedAi(rawMessage['ai'], text);
    const meta =
      this.readRecord(rawMessage['meta']) ??
      this.readRecord(rawMessage['metadata']);

    return {
      id: normalizedId,
      dialogId,
      clientId,
      connector,
      direction,
      kind,
      text,
      attachments: attachments.length > 0 ? attachments : undefined,
      createdAt,
      senderId,
      senderRole,
      senderName,
      externalUserId,
      externalChatId,
      externalMessageId: this.readStringValue(rawMessage['externalMessageId']),
      phone: normalizedPhone,
      email: normalizedEmail,
      stationId,
      stationName,
      ai,
      meta
    };
  }

  private normalizeLoadedAuthStatus(rawStatus: unknown): SupportClientAuthStatus {
    const normalized = this.readStringValue(rawStatus)?.toUpperCase();
    if (!normalized) {
      return SupportClientAuthStatus.UNVERIFIED;
    }
    if (
      ['VERIFIED', 'AUTHORIZED', 'AUTHORISED', 'AUTHENTICATED', 'READY'].includes(
        normalized
      )
    ) {
      return SupportClientAuthStatus.VERIFIED;
    }
    return SupportClientAuthStatus.UNVERIFIED;
  }

  private normalizeLoadedConnector(rawConnector: unknown): SupportConnectorRoute | undefined {
    return this.connectorRegistry.resolveRoute(this.readStringValue(rawConnector));
  }

  private normalizeLoadedDirection(
    rawDirection: unknown,
    rawAuthorType: unknown
  ): SupportMessageDirection {
    const normalizedDirection = this.readStringValue(rawDirection)?.toUpperCase();
    if (
      normalizedDirection === SupportMessageDirection.INBOUND ||
      normalizedDirection === SupportMessageDirection.OUTBOUND ||
      normalizedDirection === SupportMessageDirection.SYSTEM
    ) {
      return normalizedDirection as SupportMessageDirection;
    }

    const normalizedAuthorType = this.readStringValue(rawAuthorType)?.toUpperCase();
    if (
      normalizedAuthorType &&
      ['STAFF', 'SUPPORT', 'ADMIN', 'MANAGER', 'OPERATOR', 'AGENT'].includes(normalizedAuthorType)
    ) {
      return SupportMessageDirection.OUTBOUND;
    }
    if (normalizedAuthorType && ['SYSTEM', 'BOT', 'SERVICE'].includes(normalizedAuthorType)) {
      return SupportMessageDirection.SYSTEM;
    }
    return SupportMessageDirection.INBOUND;
  }

  private normalizeLoadedKind(
    rawKind: unknown,
    rawEventType: unknown,
    text?: string,
    attachments: MessageAttachment[] = []
  ): SupportMessageKind {
    const normalizedKind = this.readStringValue(rawKind)?.toUpperCase();
    const normalizedEventType = this.readStringValue(rawEventType)?.toUpperCase();

    const directMatch = (normalizedKind ?? normalizedEventType) as SupportMessageKind | undefined;
    if (directMatch && Object.values(SupportMessageKind).includes(directMatch)) {
      return directMatch;
    }

    if (normalizedEventType && normalizedEventType.includes('CALL')) {
      return SupportMessageKind.CALL;
    }
    if (normalizedEventType && normalizedEventType.includes('EMAIL')) {
      return SupportMessageKind.EMAIL;
    }
    if (normalizedEventType && normalizedEventType.includes('MEDIA')) {
      return SupportMessageKind.MEDIA;
    }
    if (normalizedEventType && normalizedEventType.includes('SYSTEM')) {
      return SupportMessageKind.SYSTEM;
    }

    if (attachments.length > 0) {
      return SupportMessageKind.MEDIA;
    }

    const normalizedText = String(text ?? '').trim();
    if (normalizedText.startsWith('/')) {
      return SupportMessageKind.COMMAND;
    }
    if (normalizedText) {
      return SupportMessageKind.TEXT;
    }
    return SupportMessageKind.SYSTEM;
  }

  private normalizeLoadedSenderRole(
    rawRole: unknown,
    direction: SupportMessageDirection
  ): SupportSenderRole {
    const normalizedRole = this.readStringValue(rawRole)?.toUpperCase();
    if (!normalizedRole) {
      return direction === SupportMessageDirection.INBOUND ? Role.CLIENT : Role.SUPPORT;
    }
    if (normalizedRole === 'SYSTEM' || normalizedRole === 'BOT' || normalizedRole === 'SERVICE') {
      return 'SYSTEM';
    }
    if (normalizedRole === Role.CLIENT) {
      return Role.CLIENT;
    }
    if (normalizedRole === Role.SUPER_ADMIN) {
      return Role.SUPER_ADMIN;
    }
    if (normalizedRole === Role.SUPPORT) {
      return Role.SUPPORT;
    }
    if (normalizedRole === Role.STATION_ADMIN) {
      return Role.STATION_ADMIN;
    }
    if (normalizedRole === Role.MANAGER) {
      return Role.MANAGER;
    }
    if (normalizedRole === Role.TOURNAMENT_MANAGER) {
      return Role.TOURNAMENT_MANAGER;
    }
    if (normalizedRole === Role.GAME_MANAGER) {
      return Role.GAME_MANAGER;
    }
    if (normalizedRole === 'STAFF' || normalizedRole === 'ADMIN' || normalizedRole === 'OPERATOR') {
      return Role.SUPPORT;
    }
    return direction === SupportMessageDirection.INBOUND ? Role.CLIENT : Role.SUPPORT;
  }

  private normalizeLoadedAi(rawAi: unknown, text?: string): SupportAiInsight | undefined {
    const aiRecord = this.readRecord(rawAi);
    if (!aiRecord) {
      return text ? this.buildAiInsight({} as IngestSupportEventDto, text) : undefined;
    }

    const topic = this.normalizeLoadedAiTopic(aiRecord['topic'], text);
    const sentiment = this.normalizeLoadedAiSentiment(aiRecord['sentiment']);
    const priority = this.normalizeLoadedAiPriority(aiRecord['priority']);
    const confidenceRaw = this.readNumberValue(aiRecord['confidence']);
    const confidence =
      typeof confidenceRaw === 'number' && Number.isFinite(confidenceRaw)
        ? Math.max(0, Math.min(1, confidenceRaw))
        : 0.7;
    const summary =
      this.readStringValue(aiRecord['summary']) ??
      this.buildAiSummary(topic, sentiment, priority);
    const tagsRaw = Array.isArray(aiRecord['topicTags'])
      ? aiRecord['topicTags']
      : Array.isArray(aiRecord['tags'])
        ? aiRecord['tags']
        : [];
    const tags = tagsRaw
      .map((value) => this.readStringValue(value))
      .filter((value): value is string => Boolean(value));

    return {
      topic,
      sentiment,
      priority,
      summary,
      confidence,
      tags
    };
  }

  private normalizeLoadedAiTopic(rawTopic: unknown, text?: string): SupportTopic {
    const normalized = this.readStringValue(rawTopic)
      ?.toUpperCase()
      .replace(/[^A-Z0-9]+/g, '_')
      .replace(/^_+|_+$/g, '');

    if (normalized && (Object.values(SupportTopic) as string[]).includes(normalized)) {
      return normalized as SupportTopic;
    }

    if (normalized && normalized.includes('PAYMENT')) {
      return SupportTopic.PAYMENT;
    }
    if (normalized && normalized.includes('BOOK')) {
      return SupportTopic.BOOKING;
    }
    if (normalized && normalized.includes('TRAIN')) {
      return SupportTopic.TRAINING;
    }
    if (normalized && normalized.includes('TOURN')) {
      return SupportTopic.TOURNAMENT;
    }
    if (normalized && normalized.includes('GAME')) {
      return SupportTopic.GAME;
    }
    if (normalized && normalized.includes('COMPL')) {
      return SupportTopic.COMPLAINT;
    }
    if (normalized && normalized.includes('FEED')) {
      return SupportTopic.FEEDBACK;
    }
    if (normalized && (normalized.includes('TECH') || normalized.includes('ERROR'))) {
      return SupportTopic.TECHNICAL;
    }
    if (normalized && normalized.includes('CALL')) {
      return SupportTopic.CALLBACK;
    }

    if (text) {
      return this.detectTopic(text.toLowerCase());
    }
    return SupportTopic.GENERAL;
  }

  private normalizeLoadedAiSentiment(rawSentiment: unknown): SupportSentiment {
    const normalized = this.readStringValue(rawSentiment)?.toUpperCase();
    if (!normalized) {
      return SupportSentiment.NEUTRAL;
    }
    if (normalized === SupportSentiment.DISTRESSED) {
      return SupportSentiment.DISTRESSED;
    }
    if (normalized === SupportSentiment.POSITIVE) {
      return SupportSentiment.POSITIVE;
    }
    if (normalized === SupportSentiment.NEGATIVE) {
      return SupportSentiment.NEGATIVE;
    }
    return SupportSentiment.NEUTRAL;
  }

  private normalizeLoadedAiPriority(rawPriority: unknown): SupportPriority {
    const normalized = this.readStringValue(rawPriority)?.toUpperCase();
    if (!normalized) {
      return SupportPriority.MEDIUM;
    }
    if (normalized === SupportPriority.CRITICAL) {
      return SupportPriority.CRITICAL;
    }
    if (normalized === SupportPriority.IMPORTANT) {
      return SupportPriority.IMPORTANT;
    }
    if (normalized === SupportPriority.RECOMMENDATION) {
      return SupportPriority.RECOMMENDATION;
    }
    return SupportPriority.MEDIUM;
  }

  private parseDateFromEpoch(raw: unknown): string | undefined {
    const value = this.readNumberValue(raw);
    if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
      return undefined;
    }
    return new Date(value).toISOString();
  }

  private readRecord(value: unknown): Record<string, unknown> | undefined {
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
      return undefined;
    }
    return value as Record<string, unknown>;
  }

  private readArray(value: unknown): unknown[] {
    return Array.isArray(value) ? value : [];
  }

  private readStringValue(value: unknown): string | undefined {
    if (typeof value === 'number' && Number.isFinite(value)) {
      return String(value);
    }
    if (typeof value !== 'string') {
      return undefined;
    }
    const trimmed = value.trim();
    return trimmed || undefined;
  }

  private readStringArray(value: unknown): string[] {
    if (!Array.isArray(value)) {
      return [];
    }
    return value
      .map((item) => this.readStringValue(item))
      .filter((item): item is string => Boolean(item));
  }

  private readNumberValue(value: unknown): number | undefined {
    if (typeof value === 'number' && Number.isFinite(value)) {
      return value;
    }
    if (typeof value === 'string') {
      const parsed = Number(value);
      return Number.isFinite(parsed) ? parsed : undefined;
    }
    return undefined;
  }

  private getDialogAccessStationIds(
    dialog: Pick<SupportDialog, 'stationId' | 'stationName' | 'accessStationIds'>
  ): string[] {
    const aliases = this.resolveStationAccessAliases(dialog.stationId, dialog.stationName);
    return this.mergeStationAccessIds(dialog.accessStationIds ?? [], [dialog.stationId, ...aliases]);
  }

  private resolveDialogWriteStationIds(
    dialog: Pick<SupportDialog, 'stationId' | 'stationName'>
  ): string[] {
    const stationId = this.normalizeStationId(dialog.stationId);
    const aliases = this.resolveStationAccessAliases(dialog.stationId, dialog.stationName);
    return this.mergeStationAccessIds([], [stationId, ...aliases]);
  }

  private resolveDialogReadOnlyStationIds(
    accessStationIds: string[],
    writeStationIds: string[]
  ): string[] {
    const writeSet = new Set(writeStationIds.map((stationId) => stationId.toLowerCase()));
    return accessStationIds.filter((stationId) => !writeSet.has(stationId.toLowerCase()));
  }

  private syncDialogMarkers(dialog: SupportDialog): void {
    const accessStationIds = this.getDialogAccessStationIds(dialog);
    const writeStationIds = this.resolveDialogWriteStationIds(dialog);
    const readOnlyStationIds = this.resolveDialogReadOnlyStationIds(
      accessStationIds,
      writeStationIds
    );

    dialog.accessStationIds = accessStationIds;
    dialog.writeStationIds = writeStationIds;
    dialog.readOnlyStationIds = readOnlyStationIds;
    dialog.hasUnreadMessages = dialog.unreadCount > 0;
    dialog.hasNewMessages = dialog.pendingClientMessageIds.length > 0;
    if (dialog.pendingClientMessageIds.length > 0) {
      dialog.isResolved = false;
      dialog.resolvedAt = undefined;
      dialog.resolvedByUserId = undefined;
      return;
    }
    if (dialog.isResolved !== true) {
      dialog.isResolved = false;
      dialog.resolvedAt = undefined;
      dialog.resolvedByUserId = undefined;
    }
  }

  private mergeStationAccessIds(existing: string[], values: Array<string | undefined>): string[] {
    return this.mergeStrings(
      existing,
      values
        .map((value) => this.normalizeStationId(value))
        .filter(
          (value): value is string =>
            Boolean(value) && value !== SUPPORT_UNASSIGNED_STATION_ID
        )
    );
  }

  private resolveStationAccessAliases(stationId?: string, stationName?: string): string[] {
    const normalizedStationId = this.normalizeStationId(stationId)?.toLowerCase();
    const normalizedStationName = this.normalizeDisplayName(stationName)?.toLowerCase();
    if (!normalizedStationId && !normalizedStationName) {
      return [];
    }

    const aliases: string[] = [];
    for (const mapping of this.stationMappings) {
      const mappingId = this.normalizeStationId(mapping.stationId)?.toLowerCase();
      const mappingName = this.normalizeDisplayName(mapping.stationName)?.toLowerCase();
      if (
        (normalizedStationId && mappingId && normalizedStationId === mappingId) ||
        (normalizedStationName && mappingName && normalizedStationName === mappingName)
      ) {
        aliases.push(mapping.key, mapping.stationId);
      }
    }

    return this.mergeStrings([], aliases);
  }

  private isDialogActiveForUser(dialog: SupportDialog, user: RequestUser): boolean {
    return this.isDialogWritableForUser(dialog, user);
  }

  private isDialogWritableForUser(dialog: SupportDialog, user: RequestUser): boolean {
    if (this.getAccessibleDialogConnectors(dialog, user).length === 0) {
      return false;
    }
    if (!this.hasDialogPermission(user, 'dialogs:write')) {
      return false;
    }
    const stationScope = getStationScopeForPermission(user, 'dialogs:write');
    if (stationScope === null) {
      return true;
    }
    if (dialog.stationId === SUPPORT_UNASSIGNED_STATION_ID) {
      return false;
    }
    if (stationScope.includes(dialog.stationId)) {
      return true;
    }

    const writeStationIds =
      dialog.writeStationIds.length > 0
        ? this.mergeStationAccessIds([], dialog.writeStationIds)
        : this.resolveDialogWriteStationIds(dialog);
    return stationScope.some((stationId) => {
      if (writeStationIds.includes(stationId)) {
        return true;
      }

      const normalizedStationId = this.normalizeStationId(stationId);
      if (normalizedStationId && writeStationIds.includes(normalizedStationId)) {
        return true;
      }

      const aliases = this.resolveStationAccessAliases(stationId, stationId);
      return aliases.some((alias) => writeStationIds.includes(alias));
    });
  }

  private listAccessibleDialogs(
    user: RequestUser,
    filters: SupportDialogFilters = {}
  ): SupportDialog[] {
    return Array.from(this.dialogs.values())
      .filter((dialog) => this.matchesDialogListFilters(dialog, user, filters))
      .sort((left, right) => this.toTimestamp(right.updatedAt) - this.toTimestamp(left.updatedAt));
  }

  private collectDialogSummaries(
    user: RequestUser,
    filters: SupportDialogFilters,
    targetCount?: number
  ): SupportDialogSummary[] {
    const normalizedTargetCount = this.resolveDialogWindowTargetCount(targetCount);
    const useBoundedWindow = normalizedTargetCount > 0;
    const summaries: SupportDialogSummary[] = [];

    for (const dialog of this.dialogs.values()) {
      if (!this.matchesDialogListFilters(dialog, user, filters)) {
        continue;
      }

      const summary = this.toDialogSummary(dialog, filters.connector, user);
      if (useBoundedWindow) {
        this.insertDialogSummaryByCompatibleRank(summaries, summary, normalizedTargetCount);
      } else {
        summaries.push(summary);
      }
    }

    if (!useBoundedWindow) {
      summaries.sort((left, right) => this.compareDialogSummaryRank(left, right));
    }

    return summaries;
  }

  private matchesDialogListFilters(
    dialog: SupportDialog,
    user: RequestUser,
    filters: SupportDialogFilters
  ): boolean {
    if (filters.connector && !this.isConnectorAllowedForUser(user, filters.connector)) {
      return false;
    }
    if (!this.canAccessDialog(dialog, user)) {
      return false;
    }
    if (filters.stationId && dialog.stationId !== filters.stationId) {
      return false;
    }
    if (filters.connector && !dialog.connectors.includes(filters.connector)) {
      return false;
    }
    return true;
  }

  private resolveDialogWindowTargetCount(targetCount?: number): number {
    if (!Number.isFinite(targetCount) || Number(targetCount) <= 0) {
      return 0;
    }
    return Math.floor(Number(targetCount));
  }

  private insertDialogSummaryByCompatibleRank(
    target: SupportDialogSummary[],
    candidate: SupportDialogSummary,
    maxSize: number
  ): void {
    if (!this.shouldIncludeCompatibleDialog(candidate)) {
      return;
    }

    let insertAt = target.length;
    for (let index = 0; index < target.length; index += 1) {
      if (this.compareCompatibleSupportDialogRank(candidate, target[index]) < 0) {
        insertAt = index;
        break;
      }
    }

    if (target.length >= maxSize && insertAt === target.length) {
      return;
    }

    target.splice(insertAt, 0, candidate);
    if (target.length > maxSize) {
      target.pop();
    }
  }

  private shouldIncludeCompatibleDialog(dialog: SupportDialogSummary): boolean {
    if (
      dialog.isResolved === true &&
      dialog.connector === SupportConnectorRoute.PROMO_WEB_MESSENGER
    ) {
      return false;
    }

    return this.resolveCompatibleSupportDialogRankTimestamp(dialog) > 0;
  }

  private compareCompatibleSupportDialogRank(
    left: SupportDialogSummary,
    right: SupportDialogSummary
  ): number {
    const leftRankTs = this.resolveCompatibleSupportDialogRankTimestamp(left);
    const rightRankTs = this.resolveCompatibleSupportDialogRankTimestamp(right);
    if (leftRankTs !== rightRankTs) {
      return rightRankTs - leftRankTs;
    }

    return left.dialogId.localeCompare(right.dialogId);
  }

  private resolveCompatibleSupportDialogRankTimestamp(dialog: SupportDialogSummary): number {
    const explicitRankingTs = this.toTimestamp(dialog.lastRankingMessageAt);
    if (explicitRankingTs > 0) {
      return explicitRankingTs;
    }

    if (this.isSystemSenderRole(dialog.lastMessageSenderRole)) {
      return 0;
    }

    if (!dialog.lastMessageSenderRole) {
      return 0;
    }

    return this.toTimestamp(dialog.lastMessageAt);
  }

  private captureMemoryUsageSnapshot(): {
    rssMb: number;
    heapUsedMb: number;
    heapTotalMb: number;
    externalMb: number;
  } {
    const usage = process.memoryUsage();
    const toMb = (value: number): number => Number((value / 1024 / 1024).toFixed(2));

    return {
      rssMb: toMb(usage.rss),
      heapUsedMb: toMb(usage.heapUsed),
      heapTotalMb: toMb(usage.heapTotal),
      externalMb: toMb(usage.external)
    };
  }

  private logSupportAnalyticsDiagnostics(payload: {
    type: 'support_daily_analytics_diagnostics' | 'support_dialogs_export_diagnostics';
    periodFrom: string;
    periodToExclusive: string;
    accessibleDialogsCount: number;
    inboundMessagesCount?: number;
    outboundMessagesCount?: number;
    responseMetricsCount?: number;
    exportedDialogsCount?: number;
    exportedMessagesCount?: number;
    includeServiceMessages?: boolean;
    startedAt: bigint;
    memoryBefore: {
      rssMb: number;
      heapUsedMb: number;
      heapTotalMb: number;
      externalMb: number;
    };
  }): void {
    const durationMs = Number(process.hrtime.bigint() - payload.startedAt) / 1_000_000;
    const memoryAfter = this.captureMemoryUsageSnapshot();
    const heapDeltaMb = Number(
      (memoryAfter.heapUsedMb - payload.memoryBefore.heapUsedMb).toFixed(2)
    );
    const shouldWarn =
      durationMs >= 1000 ||
      payload.accessibleDialogsCount >= 1000 ||
      (payload.exportedMessagesCount ?? 0) >= 5000 ||
      (payload.inboundMessagesCount ?? 0) >= 5000 ||
      memoryAfter.heapUsedMb >= 512 ||
      heapDeltaMb >= 64;

    if (!shouldWarn) {
      return;
    }

    const { startedAt: _startedAt, ...logPayload } = payload;
    this.logger.warn(
      JSON.stringify({
        ...logPayload,
        durationMs: Number(durationMs.toFixed(2)),
        heapDeltaMb,
        memoryAfter
      })
    );
  }

  private canAccessDialog(dialog: SupportDialog, user: RequestUser): boolean {
    if (this.getAccessibleDialogConnectors(dialog, user).length === 0) {
      return false;
    }
    if (!this.isStaff(user) || !this.hasDialogPermission(user, 'dialogs:read')) {
      return false;
    }
    const stationScope = getStationScopeForPermission(user, 'dialogs:read');
    if (stationScope === null) {
      return true;
    }
    if (dialog.stationId === SUPPORT_UNASSIGNED_STATION_ID) {
      return false;
    }
    if (stationScope.includes(dialog.stationId)) {
      return true;
    }
    const accessStationIds = this.getDialogAccessStationIds(dialog);
    return stationScope.some((stationId) => {
      if (accessStationIds.includes(stationId)) {
        return true;
      }

      const normalizedStationId = this.normalizeStationId(stationId);
      if (normalizedStationId && accessStationIds.includes(normalizedStationId)) {
        return true;
      }

      const aliases = this.resolveStationAccessAliases(stationId, stationId);
      return aliases.some((alias) => accessStationIds.includes(alias));
    });
  }

  private ensureDialogAccess(dialog: SupportDialog, user: RequestUser): void {
    if (this.canAccessDialog(dialog, user)) {
      return;
    }
    throw new ForbiddenException('Access to support dialog denied');
  }

  private ensureStaff(user: RequestUser): void {
    if (this.isStaff(user)) {
      return;
    }
    throw new ForbiddenException('Only staff can access support dialogs');
  }

  private isStaff(user: RequestUser): boolean {
    return (
      user.roles.some((role) => STAFF_ROLES.includes(role)) ||
      hasAdminPermission(user.permissions, 'dialogs:read') ||
      hasAdminPermission(user.permissions, 'dialogs:write')
    );
  }

  private hasDialogPermission(user: RequestUser, permission: 'dialogs:read' | 'dialogs:write'): boolean {
    if (hasAdminPermission(user.permissions, permission)) {
      return true;
    }
    return permission === 'dialogs:read'
      ? user.roles.some((role) => STAFF_ROLES.includes(role))
      : user.roles.some((role) =>
          [Role.SUPER_ADMIN, Role.SUPPORT, Role.STATION_ADMIN, Role.MANAGER].includes(role)
        );
  }

  private getUserConnectorRoutes(user?: RequestUser): string[] {
    if (!user || !Array.isArray(user.connectorRoutes) || user.connectorRoutes.length === 0) {
      return [];
    }

    return Array.from(
      new Set(
        user.connectorRoutes
          .map((route) => String(route ?? '').trim().toUpperCase())
          .filter((route) => route.length > 0)
      )
    );
  }

  private isConnectorAllowedForUser(
    user: RequestUser | undefined,
    connector?: SupportConnectorRoute | string
  ): boolean {
    if (!connector) {
      return true;
    }

    const allowedRoutes = this.getUserConnectorRoutes(user);
    if (allowedRoutes.length === 0) {
      return true;
    }

    return allowedRoutes.includes(String(connector).trim().toUpperCase());
  }

  private getAccessibleDialogConnectors(
    dialog: SupportDialog,
    user?: RequestUser
  ): SupportConnectorRoute[] {
    return dialog.connectors.filter((connector) =>
      this.isConnectorAllowedForUser(user, connector)
    );
  }

  private resolvePreferredDialogConnector(
    dialog: SupportDialog,
    user?: RequestUser,
    preferred?: SupportConnectorRoute
  ): SupportConnectorRoute | undefined {
    const candidates: Array<SupportConnectorRoute | undefined> = [
      preferred,
      dialog.lastInboundConnector,
      dialog.lastReplyConnector,
      ...dialog.connectors
    ];

    for (const candidate of candidates) {
      if (!candidate) {
        continue;
      }
      if (!dialog.connectors.includes(candidate)) {
        continue;
      }
      if (this.isConnectorAllowedForUser(user, candidate)) {
        return candidate;
      }
    }

    return this.getAccessibleDialogConnectors(dialog, user)[0] ?? dialog.connectors[0];
  }

  private resolveAllowedReplyConnector(
    dialog: SupportDialog,
    user: RequestUser,
    preferred?: SupportConnectorRoute
  ): SupportConnectorRoute {
    const connector = this.resolvePreferredDialogConnector(dialog, user, preferred);
    if (connector && this.isConnectorAllowedForUser(user, connector)) {
      return connector;
    }

    throw new ForbiddenException('Reply connector is outside assigned connector scope');
  }

  private getDialogOrThrow(dialogId: string): SupportDialog {
    const dialog = this.dialogs.get(dialogId);
    if (!dialog) {
      throw new NotFoundException(`Support dialog ${dialogId} not found`);
    }
    return dialog;
  }

  private getOutboxOrThrow(id: string): SupportOutboxCommand {
    const command = this.outbox.get(id);
    if (!command) {
      throw new NotFoundException(`Support outbox command ${id} not found`);
    }
    return command;
  }

  private persistClient(client: SupportClientProfile): void {
    const normalized = this.normalizeLoadedClient(client);
    this.clients.set(normalized.id, normalized);
    this.persistence.persistClient(normalized);
  }

  private persistDialog(dialog: SupportDialog): void {
    this.syncDialogMarkers(dialog);
    this.dialogs.set(dialog.id, dialog);
    this.persistence.persistDialog(dialog);
  }

  private findOpenDialog(clientId: string): SupportDialog | undefined {
    return Array.from(this.dialogs.values()).find(
      (dialog) => dialog.clientId === clientId && dialog.status === SupportDialogStatus.OPEN
    );
  }

  private findOpenDialogs(clientId: string): SupportDialog[] {
    return Array.from(this.dialogs.values())
      .filter(
        (dialog) => dialog.clientId === clientId && dialog.status === SupportDialogStatus.OPEN
      )
      .sort((left, right) => this.toTimestamp(left.createdAt) - this.toTimestamp(right.createdAt));
  }

  private findOpenDialogsByConnector(
    clientId: string,
    connector: SupportConnectorRoute
  ): SupportDialog[] {
    return this.findOpenDialogs(clientId).filter(
      (dialog) => this.resolveDialogPrimaryConnector(dialog) === connector
    );
  }

  private collapseOpenDialogs(
    clientId: string,
    connector: SupportConnectorRoute,
    stationId?: string
  ): SupportDialog | undefined {
    const duplicates = this.findOpenDialogsByConnector(clientId, connector).filter(dialog =>
      stationId ? dialog.dialogScope === SupportDialogScope.STATION && dialog.stationId === stationId &&
        !dialog.id.startsWith('lk2-') : dialog.dialogScope !== SupportDialogScope.STATION);
    if (duplicates.length === 0) {
      return undefined;
    }

    const [canonical, ...rest] = duplicates;
    for (const dialog of rest) {
      this.mergeDialogInto(canonical, dialog);
    }
    return canonical;
  }

  private collapseOpenDialogsForClient(clientId: string): void {
    const groupedByConnector = new Map<string, SupportDialog[]>();
    for (const dialog of this.findOpenDialogs(clientId)) {
      if (dialog.dialogScope === SupportDialogScope.STATION) continue;
      const key = this.resolveDialogPrimaryConnector(dialog) ?? '__unknown__';
      const bucket = groupedByConnector.get(key) ?? [];
      bucket.push(dialog);
      groupedByConnector.set(key, bucket);
    }

    for (const group of groupedByConnector.values()) {
      if (group.length < 2) {
        continue;
      }
      const [canonical, ...rest] = group;
      for (const dialog of rest) {
        this.mergeDialogInto(canonical, dialog);
      }
    }
  }

  private resolveDialogPrimaryConnector(
    dialog: SupportDialog
  ): SupportConnectorRoute | undefined {
    return (
      dialog.lastInboundConnector ??
      dialog.lastReplyConnector ??
      dialog.connectors[0]
    );
  }

  private updateContactReminderStage(
    client: SupportClientProfile,
    direction: SupportMessageDirection,
    kind: SupportMessageKind,
    createdAt: string
  ): 1 | 2 | undefined {
    const currentAttempts = client.unverifiedTextAttempts ?? 0;

    if (client.authStatus === SupportClientAuthStatus.VERIFIED) {
      if (currentAttempts !== 0) {
        client.unverifiedTextAttempts = 0;
        client.updatedAt = createdAt;
        this.persistClient(client);
      }
      return undefined;
    }

    if (direction !== SupportMessageDirection.INBOUND || kind !== SupportMessageKind.TEXT) {
      return undefined;
    }

    const nextAttempts = Math.min(currentAttempts + 1, 2);
    if (nextAttempts !== currentAttempts) {
      client.unverifiedTextAttempts = nextAttempts;
      client.updatedAt = createdAt;
      this.persistClient(client);
    }

    return nextAttempts === 1 ? 1 : 2;
  }

  private buildIdentity(
    dto: NormalizedIngestSupportEventDto,
    createdAt: string
  ): SupportClientIdentity | undefined {
    const externalUserId = this.normalizeIdentityValue(dto.externalUserId);
    const externalChatId = this.normalizeIdentityValue(dto.externalChatId);
    if (!externalUserId && !externalChatId) {
      return undefined;
    }
    return {
      connector: dto.connector,
      externalUserId,
      externalChatId,
      externalThreadId: undefined,
      username: this.normalizeIdentityValue(dto.username),
      displayName: this.resolveIncomingDisplayName(dto),
      linkedAt: createdAt,
      lastSeenAt: createdAt
    };
  }

  private upsertIdentity(
    identities: SupportClientIdentity[] | undefined,
    nextIdentity: SupportClientIdentity
  ): SupportClientIdentity[] {
    const currentIdentities = Array.isArray(identities) ? identities : [];
    const existingIndex = currentIdentities.findIndex(
      (identity) => this.identitiesOverlap(identity, nextIdentity)
    );
    if (existingIndex < 0) {
      return [...currentIdentities, nextIdentity];
    }

    const updated = [...currentIdentities];
    const existing = updated[existingIndex];
    updated[existingIndex] = {
      ...existing,
      externalChatId: nextIdentity.externalChatId ?? existing.externalChatId,
      username: nextIdentity.username ?? existing.username,
      displayName: nextIdentity.displayName ?? existing.displayName,
      lastSeenAt: nextIdentity.lastSeenAt
    };
    return updated;
  }

  private upsertIdentities(
    left: SupportClientIdentity[],
    right: SupportClientIdentity[]
  ): SupportClientIdentity[] {
    let merged = [...left];
    for (const identity of right) {
      merged = this.upsertIdentity(merged, identity);
    }
    return merged;
  }

  private buildAiInsight(
    dto: IngestSupportEventDto,
    text?: string
  ): SupportAiInsight | undefined {
    if (dto.ai) {
      return {
        topic: dto.ai.topic ?? SupportTopic.GENERAL,
        sentiment: dto.ai.sentiment ?? SupportSentiment.NEUTRAL,
        priority: dto.ai.priority ?? SupportPriority.MEDIUM,
        summary: dto.ai.summary?.trim() || this.buildAiSummary(SupportTopic.GENERAL, SupportSentiment.NEUTRAL, SupportPriority.MEDIUM),
        confidence: typeof dto.ai.confidence === 'number' ? dto.ai.confidence : 0.85,
        tags: Array.isArray(dto.ai.tags) ? dto.ai.tags.map((item) => String(item)) : []
      };
    }

    if (!text) {
      return undefined;
    }

    const normalized = text.toLowerCase();
    const topic = this.detectTopic(normalized);
    const sentiment = this.detectSentiment(normalized);
    const priority = this.detectPriority(normalized, topic, sentiment);
    return {
      topic,
      sentiment,
      priority,
      summary: this.buildAiSummary(topic, sentiment, priority),
      confidence: this.detectConfidence(normalized),
      tags: this.buildAiTags(topic, sentiment, priority)
    };
  }

  private detectTopic(text: string): SupportTopic {
    if (this.includesAny(text, ['оплат', 'платеж', 'чек', 'возврат', 'списан', 'invoice', 'refund'])) {
      return SupportTopic.PAYMENT;
    }
    if (this.includesAny(text, ['брон', 'корт', 'слот', 'запис', 'reserve', 'booking'])) {
      return SupportTopic.BOOKING;
    }
    if (this.includesAny(text, ['тренир', 'тренер', 'урок', 'coach', 'lesson'])) {
      return SupportTopic.TRAINING;
    }
    if (this.includesAny(text, ['турнир', 'сетка', 'лига', 'tournament'])) {
      return SupportTopic.TOURNAMENT;
    }
    if (this.includesAny(text, ['игр', 'матч', 'спарринг', 'game', 'match'])) {
      return SupportTopic.GAME;
    }
    if (this.includesAny(text, ['жалоб', 'ужас', 'плохо', 'безобраз', 'complaint'])) {
      return SupportTopic.COMPLAINT;
    }
    if (this.includesAny(text, ['пожелан', 'идея', 'предлож', 'feedback'])) {
      return SupportTopic.FEEDBACK;
    }
    if (this.includesAny(text, ['ошиб', 'не работает', 'баг', 'crash', 'error'])) {
      return SupportTopic.TECHNICAL;
    }
    if (this.includesAny(text, ['перезвон', 'позвон', 'call me', 'callback'])) {
      return SupportTopic.CALLBACK;
    }
    return SupportTopic.GENERAL;
  }

  private detectSentiment(text: string): SupportSentiment {
    if (this.includesAny(text, ['срочно', 'ужас', 'возмущ', 'злюсь', 'неприемлем', 'кошмар'])) {
      return SupportSentiment.DISTRESSED;
    }
    if (this.includesAny(text, ['плохо', 'не работает', 'проблема', 'жалоба', 'bad', 'angry'])) {
      return SupportSentiment.NEGATIVE;
    }
    if (this.includesAny(text, ['спасибо', 'супер', 'отлично', 'люблю', 'great', 'thanks'])) {
      return SupportSentiment.POSITIVE;
    }
    return SupportSentiment.NEUTRAL;
  }

  private detectPriority(
    text: string,
    topic: SupportTopic,
    sentiment: SupportSentiment
  ): SupportPriority {
    if (
      this.includesAny(text, ['срочно', 'немедленно', 'сейчас', 'asap', 'urgent']) ||
      sentiment === SupportSentiment.DISTRESSED
    ) {
      return SupportPriority.CRITICAL;
    }
    if (
      topic === SupportTopic.PAYMENT ||
      topic === SupportTopic.COMPLAINT ||
      this.includesAny(text, ['сегодня', 'важно', 'не могу', 'ошибка оплаты'])
    ) {
      return SupportPriority.IMPORTANT;
    }
    if (topic === SupportTopic.FEEDBACK || this.includesAny(text, ['было бы здорово', 'предлагаю', 'хотелось бы'])) {
      return SupportPriority.RECOMMENDATION;
    }
    return SupportPriority.MEDIUM;
  }

  private detectConfidence(text: string): number {
    if (text.length >= 180) {
      return 0.92;
    }
    if (text.length >= 80) {
      return 0.84;
    }
    return 0.72;
  }

  private buildAiTags(
    topic: SupportTopic,
    sentiment: SupportSentiment,
    priority: SupportPriority
  ): string[] {
    return [topic, sentiment, priority];
  }

  private buildAiSummary(
    topic: SupportTopic,
    sentiment: SupportSentiment,
    priority: SupportPriority
  ): string {
    return `Тема: ${topic}; тональность: ${sentiment}; приоритет: ${priority}`;
  }

  private shouldCreateMessage(
    dto: IngestSupportEventDto,
    kind: SupportMessageKind,
    phone?: string,
    email?: string
  ): boolean {
    const text = String(dto.text ?? '').trim();
    const attachments = this.normalizeMessageAttachments(dto.attachments);
    const normalizedEventType = String(dto.eventType ?? '')
      .trim()
      .toUpperCase();
    const isExplicitContactEvent = ['CONTACT', 'PHONE', 'PHONE_SHARED', 'CONTACT_SHARED'].includes(
      normalizedEventType
    );

    if (
      this.isLkConnector(dto.connector) &&
      kind === SupportMessageKind.CONTACT &&
      !isExplicitContactEvent &&
      !text
    ) {
      return false;
    }

    return Boolean(
      text ||
        attachments.length > 0 ||
        phone ||
        email ||
        dto.selectedStationId ||
        kind === SupportMessageKind.CALL ||
        kind === SupportMessageKind.EMAIL ||
        kind === SupportMessageKind.SYSTEM
    );
  }

  private resolveMessageKind(
    dto: IngestSupportEventDto,
    normalizedPhone?: string,
    normalizedEmail?: string
  ): SupportMessageKind {
    const text = String(dto.text ?? '').trim();
    const attachments = this.normalizeMessageAttachments(dto.attachments);
    const normalizedEventType = String(dto.eventType ?? '')
      .trim()
      .toUpperCase();

    if (dto.kind) {
      return dto.kind;
    }
    if (dto.selectedStationId) {
      return SupportMessageKind.STATION_SELECTION;
    }
    if (attachments.length > 0) {
      return SupportMessageKind.MEDIA;
    }
    if (this.isLkConnector(dto.connector)) {
      if (text.startsWith('/')) {
        return SupportMessageKind.COMMAND;
      }
      if (text) {
        return SupportMessageKind.TEXT;
      }
      if (
        normalizedPhone &&
        ['CONTACT', 'PHONE', 'PHONE_SHARED', 'CONTACT_SHARED'].includes(normalizedEventType)
      ) {
        return SupportMessageKind.CONTACT;
      }
    }
    if (normalizedPhone) {
      return SupportMessageKind.CONTACT;
    }
    if (dto.connector === SupportConnectorRoute.EMAIL || normalizedEmail) {
      return SupportMessageKind.EMAIL;
    }
    if (
      dto.connector === SupportConnectorRoute.PHONE_CALL ||
      dto.connector === SupportConnectorRoute.BITRIX
    ) {
      return SupportMessageKind.CALL;
    }
    if (text.startsWith('/')) {
      return SupportMessageKind.COMMAND;
    }
    if (text) {
      return SupportMessageKind.TEXT;
    }
    return SupportMessageKind.SYSTEM;
  }

  private buildMessageText(
    kind: SupportMessageKind,
    direction: SupportMessageDirection,
    text: string | undefined,
    phone: string | undefined,
    email: string | undefined,
    dto: IngestSupportEventDto,
    attachments: MessageAttachment[] = []
  ): string | undefined {
    if (direction === SupportMessageDirection.SYSTEM && text) {
      return text;
    }
    if (kind === SupportMessageKind.CONTACT && phone) {
      const sharedContact = this.readRecord(dto.meta?.['sharedContact']);
      const contactPhone = this.normalizePhone(this.readStringValue(sharedContact?.['phone']));
      return `Клиент поделился номером: ${contactPhone ?? phone}`;
    }
    if (kind === SupportMessageKind.STATION_SELECTION && dto.selectedStationId) {
      return `Клиент выбрал станцию: ${dto.selectedStationName?.trim() || dto.selectedStationId}`;
    }
    if (kind === SupportMessageKind.CALL) {
      return text || `Зафиксирован звонок клиента${phone ? ` ${phone}` : ''}`;
    }
    if (kind === SupportMessageKind.EMAIL) {
      return text || `Получено email-обращение${email ? ` ${email}` : ''}`;
    }
    if (kind === SupportMessageKind.MEDIA) {
      return text || this.buildAttachmentsPreview(attachments) || 'Фото';
    }
    return text;
  }

  private ensureMessageHasBody(text?: string, attachments: MessageAttachment[] = []): void {
    if (String(text ?? '').trim() || attachments.length > 0) {
      return;
    }
    throw new BadRequestException('text or attachments are required');
  }

  private normalizeMessageAttachments(rawAttachments?: unknown[]): MessageAttachment[] {
    if (!Array.isArray(rawAttachments)) {
      return [];
    }

    const attachments: MessageAttachment[] = [];
    for (const rawAttachment of rawAttachments) {
      const attachment = this.normalizeMessageAttachment(rawAttachment);
      if (attachment) {
        attachments.push(attachment);
      }
      if (attachments.length >= 10) {
        break;
      }
    }

    return attachments;
  }

  private normalizeMessageAttachment(rawAttachment: unknown): MessageAttachment | undefined {
    const source = this.readRecord(rawAttachment);
    if (!source) {
      return undefined;
    }

    const typeRaw = this.readStringValue(source['type'])?.toUpperCase();
    const type =
      typeRaw === MessageAttachmentType.IMAGE ? MessageAttachmentType.IMAGE : undefined;
    const url = this.readStringValue(source['url']);

    if (!type || !url || !this.isSupportedAttachmentUrl(type, url)) {
      return undefined;
    }

    const name = this.readStringValue(source['name']);
    const mimeType = this.readStringValue(source['mimeType']);
    const rawSize = Number(source['size']);
    const size =
      Number.isFinite(rawSize) && rawSize >= 0 ? Math.floor(rawSize) : undefined;

    return {
      id: this.readStringValue(source['id']) ?? randomUUID(),
      type,
      url,
      name,
      mimeType,
      size,
      ...(typeof source['mediaRef'] === 'string' ? { mediaRef: source['mediaRef'] } : {}),
      ...(typeof source['mediaScope'] === 'string' ? { mediaScope: source['mediaScope'] } : {})
    };
  }

  private isSupportedAttachmentUrl(type: MessageAttachmentType, url: string): boolean {
    const normalizedUrl = String(url || '').trim();
    if (!normalizedUrl) {
      return false;
    }

    if (type === MessageAttachmentType.IMAGE) {
      if (/^cup-media:v1:[A-Za-z0-9_-]+\.[a-f0-9]{64}$/.test(normalizedUrl)) return true;
      if (/^data:image\/[a-z0-9.+-]+;base64,[a-z0-9+/=\r\n]+$/i.test(normalizedUrl)) {
        return true;
      }
      return /^https?:\/\/\S+$/i.test(normalizedUrl);
    }

    return false;
  }

  private buildAttachmentsPreview(attachments?: MessageAttachment[]): string | undefined {
    const normalizedAttachments = this.normalizeMessageAttachments(attachments);
    if (normalizedAttachments.length === 0) {
      return undefined;
    }

    const first = normalizedAttachments[0];
    const label = first.name ? `Фото: ${first.name}` : 'Фото';
    if (normalizedAttachments.length === 1) {
      return label;
    }
    return `${label} (+${normalizedAttachments.length - 1})`;
  }

  private buildAttachmentsSignature(attachments?: MessageAttachment[]): string {
    return this.normalizeMessageAttachments(attachments)
      .map((attachment) =>
        [
          attachment.type,
          String(attachment.url || '').trim(),
          String(attachment.name || '').trim(),
          String(attachment.size ?? '')
        ].join(':')
      )
      .join('|');
  }

  private isActionableClientMessage(message: SupportMessage): boolean {
    return [
      SupportMessageKind.TEXT,
      SupportMessageKind.MEDIA,
      SupportMessageKind.CALL,
      SupportMessageKind.EMAIL,
      SupportMessageKind.COMMAND
    ].includes(message.kind);
  }

  private canReplyToDialog(dialog: SupportDialog): boolean {
    return dialog.authStatus === SupportClientAuthStatus.VERIFIED;
  }

  private normalizePhone(raw?: string): string | undefined {
    const digits = String(raw ?? '').replace(/\D+/g, '');
    if (!digits) {
      return undefined;
    }
    if (digits.length === 11 && digits.startsWith('8')) {
      return `7${digits.slice(1)}`;
    }
    if (digits.length === 10) {
      return `7${digits}`;
    }
    if (digits.length === 11 && digits.startsWith('7')) {
      return digits;
    }
    return digits;
  }

  private resolveMessagesLimit(rawLimit?: number): number {
    if (!Number.isFinite(rawLimit) || Number(rawLimit) <= 0) {
      return 100;
    }
    return Math.min(Math.floor(Number(rawLimit)), 500);
  }

  private dialogMatchesPhone(dialog: SupportDialog, normalizedPhone: string): boolean {
    const candidates = this.mergeStrings(
      [],
      [
        dialog.currentPhone,
        ...(Array.isArray(dialog.phones) ? dialog.phones : [])
      ]
        .map((phone) => this.normalizePhone(phone))
        .filter((phone): phone is string => Boolean(phone))
    );

    if (candidates.includes(normalizedPhone)) {
      return true;
    }

    if (normalizedPhone.length >= 10) {
      return candidates.some((phone) => phone.endsWith(normalizedPhone.slice(-10)));
    }

    return false;
  }

  private async findRelatedDialogsForHistory(
    dialog: SupportDialog,
    user: RequestUser,
    includePersistence = true
  ): Promise<SupportDialog[]> {
    if (dialog.dialogScope === SupportDialogScope.STATION) return [dialog];
    const related = new Map<string, SupportDialog>();
    related.set(dialog.id, dialog);

    const phones = this.mergeStrings(
      [],
      [dialog.currentPhone, ...(Array.isArray(dialog.phones) ? dialog.phones : [])]
        .map((phone) => this.normalizePhone(phone))
        .filter((phone): phone is string => Boolean(phone))
    );

    if (phones.length === 0) {
      return [dialog];
    }

    if (includePersistence && this.persistence.isEnabled()) {
      for (const phone of phones) {
        try {
          const candidateIds = await this.persistence.findDialogIdsByPhone(phone, {
            limit: 200
          });
          for (const candidateId of candidateIds) {
            const candidate = this.dialogs.get(candidateId);
            if (candidate && candidate.dialogScope !== SupportDialogScope.STATION && this.canAccessDialog(candidate, user)) {
              related.set(candidate.id, candidate);
            }
          }
        } catch (error) {
          this.logger.error(`Support dialog history phone lookup failed: ${String(error)}`);
        }
      }
    }

    if (related.size === 1) {
      for (const candidate of this.listAccessibleDialogs(user)) {
        if (
          candidate.dialogScope !== SupportDialogScope.STATION &&
          phones.some((phone) => this.dialogMatchesPhone(candidate, phone))
        ) {
          related.set(candidate.id, candidate);
        }
      }
    }

    return Array.from(related.values()).sort(
      (left, right) => this.toTimestamp(left.createdAt) - this.toTimestamp(right.createdAt)
    );
  }

  private collectRegularDialogMessages(
    dialogs: SupportDialog[],
    user: RequestUser,
    beforeTs: number,
    includeService: boolean
  ): SupportMessage[] {
    return this.deduplicateMessagesById(
      dialogs.flatMap((dialog) =>
        (this.messages.get(dialog.id) ?? [])
          .filter((message) => this.isConnectorAllowedForUser(user, message.connector))
          .filter(
            (message) =>
              !this.isSystemDialogMessage(message) ||
              (!includeService && this.isQuickReplyAutoResponseMessage(message))
          )
          .filter((message) => (beforeTs > 0 ? this.toTimestamp(message.createdAt) < beforeTs : true))
      )
    );
  }

  private async collectServiceDialogMessages(
    dialogs: SupportDialog[],
    user: RequestUser,
    beforeTs: number,
    limit: number,
    before?: string,
    deadline?: number
  ): Promise<SupportMessage[]> {
    const perDialog = await Promise.all(
      dialogs.map((dialog) =>
        this.listServiceMessagesForDialog(dialog, user, {
          limit,
          before,
          beforeTs,
          deadline
        })
      )
    );

    return this.deduplicateMessagesById(perDialog.flat()).sort(
      (left, right) => this.toTimestamp(left.createdAt) - this.toTimestamp(right.createdAt)
    );
  }

  private async listServiceMessagesForDialog(
    dialog: SupportDialog,
    user: RequestUser,
    options: {
      limit: number;
      before?: string;
      beforeTs: number;
      deadline?: number;
    }
  ): Promise<SupportMessage[]> {
    if (this.persistence.isEnabled()) {
      try {
        const persisted = await this.persistence.findServiceMessages(dialog.id, {
          limit: options.limit,
          before: options.before,
          deadline: options.deadline
        });
        if (persisted.length > 0) {
          const filteredPersisted = persisted.filter((message) =>
            this.isConnectorAllowedForUser(user, message.connector)
          );
          return filteredPersisted.length <= options.limit
            ? filteredPersisted
            : filteredPersisted.slice(filteredPersisted.length - options.limit);
        }
      } catch (error) {
        if (options.deadline !== undefined) {
          throw new ServiceUnavailableException({ code: 'SUPPORT_HISTORY_UNAVAILABLE' });
        }
        this.logger.error(`Support service messages lookup failed: ${String(error)}`);
      }
    }

    const source = this.messages.get(dialog.id) ?? [];
    const filtered = source
      .filter((message) => this.isConnectorAllowedForUser(user, message.connector))
      .filter((message) => this.isSystemDialogMessage(message))
      .filter((message) =>
        options.beforeTs > 0 ? this.toTimestamp(message.createdAt) < options.beforeTs : true
      );

    return filtered.length <= options.limit
      ? filtered
      : filtered.slice(filtered.length - options.limit);
  }

  private deduplicateMessagesById(messages: SupportMessage[]): SupportMessage[] {
    const byId = new Map<string, SupportMessage>();
    for (const message of messages) {
      const existing = byId.get(message.id);
      if (!existing || this.toTimestamp(message.createdAt) >= this.toTimestamp(existing.createdAt)) {
        byId.set(message.id, message);
      }
    }

    return Array.from(byId.values()).sort(
      (left, right) => this.toTimestamp(left.createdAt) - this.toTimestamp(right.createdAt)
    );
  }

  private normalizeEmail(raw?: string): string | undefined {
    const value = String(raw ?? '').trim().toLowerCase();
    return value || undefined;
  }

  private normalizeDisplayName(raw?: string): string | undefined {
    const value = String(raw ?? '').trim();
    return value || undefined;
  }

  private normalizeIdentityValue(raw?: string): string | undefined {
    const value = String(raw ?? '').trim();
    return value || undefined;
  }

  private normalizeStationId(raw?: string): string | undefined {
    const value = String(raw ?? '').trim();
    if (!value) {
      return undefined;
    }

    const normalizedValue = value.toLowerCase();
    const mapping = (this.stationMappings ?? []).find((item) => {
      const mappingKey = this.normalizeIdentityValue(item.key)?.toLowerCase();
      const mappingStationId = this.normalizeIdentityValue(item.stationId)?.toLowerCase();
      const mappingStationName = this.normalizeDisplayName(item.stationName)?.toLowerCase();
      return (
        (mappingKey && mappingKey === normalizedValue) ||
        (mappingStationId && mappingStationId === normalizedValue) ||
        (mappingStationName && mappingStationName === normalizedValue)
      );
    });

    return mapping?.stationId ?? value;
  }

  private resolveStationName(
    provided?: string,
    fallback?: string,
    stationId?: string
  ): string {
    const value = String(provided ?? fallback ?? '').trim();
    if (value) {
      return value;
    }
    const normalizedStationId = this.normalizeStationId(stationId);
    if (normalizedStationId === SUPPORT_UNASSIGNED_STATION_ID || !normalizedStationId) {
      return SUPPORT_UNASSIGNED_STATION_NAME;
    }
    const mapped = (this.stationMappings ?? []).find(
      (item) =>
        this.normalizeStationId(item.stationId)?.toLowerCase() ===
        normalizedStationId.toLowerCase()
    );
    if (mapped?.stationName) {
      return mapped.stationName;
    }
    if (this.isUuidLike(normalizedStationId)) {
      return SUPPORT_UNASSIGNED_STATION_NAME;
    }
    return normalizedStationId;
  }

  private isUuidLike(value: string): boolean {
    return /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(
      String(value).trim()
    );
  }

  private resolveEventTimestamp(raw?: string): string {
    const value = String(raw ?? '').trim();
    if (!value) {
      return new Date().toISOString();
    }
    const date = new Date(value);
    if (Number.isNaN(date.getTime())) {
      return new Date().toISOString();
    }
    return date.toISOString();
  }

  private buildDialogSubject(client: SupportClientProfile, stationName: string): string {
    return (
      this.selectDialogTitleCandidate(
        undefined,
        client.displayName,
        client.primaryPhone,
        client.emails[0]
      ) ??
      stationName ??
      client.id
    );
  }

  private buildSummaryClientDisplayName(
    client: SupportDialogSummaryClient | undefined,
    dialog: SupportDialog
  ): string | undefined {
    return this.selectDialogTitleCandidate(
      undefined,
      client?.displayName,
      client?.primaryPhone,
      client?.emails[0]
    );
  }

  private buildSummaryDialogSubject(
    client: SupportDialogSummaryClient | undefined,
    dialog: SupportDialog
  ): string | undefined {
    return this.selectDialogTitleCandidate(
      dialog.subject,
      client?.displayName,
      client?.primaryPhone,
      client?.emails[0]
    );
  }

  private resolveIncomingDisplayName(dto: IngestSupportEventDto): string | undefined {
    const candidate = this.normalizeDisplayName(dto.displayName);
    if (!candidate) {
      return undefined;
    }

    if (
      this.isReservedClientDisplayName(
        candidate,
        dto.selectedStationId ?? dto.stationId,
        dto.selectedStationName ?? dto.stationName
      )
    ) {
      return undefined;
    }

    return candidate;
  }

  private buildClientDisplayName(
    client: SupportClientProfile,
    dto: IngestSupportEventDto
  ): string {
    return (
      this.resolveIncomingDisplayName(dto) ??
      client.primaryPhone ??
      client.emails[0] ??
      dto.username?.trim() ??
      `Клиент ${client.id.slice(0, 8)}`
    );
  }

  private selectDialogTitleCandidate(
    primary: string | undefined,
    fallbackName?: string,
    fallbackPhone?: string,
    fallbackEmail?: string
  ): string | undefined {
    const candidates = [primary, fallbackName, fallbackPhone, fallbackEmail];

    for (const candidate of candidates) {
      const normalized = this.normalizeDialogSubject(candidate);
      if (normalized) {
        return normalized;
      }
    }

    return undefined;
  }

  private buildStaffLabel(role: Role): string {
    switch (role) {
      case Role.SUPER_ADMIN:
        return 'Суперадмин';
      case Role.SUPPORT:
        return 'Сотрудник поддержки';
      case Role.STATION_ADMIN:
        return 'Администратор станции';
      case Role.MANAGER:
        return 'Менеджер';
      case Role.TOURNAMENT_MANAGER:
        return 'Менеджер турниров';
      case Role.GAME_MANAGER:
        return 'Менеджер игр';
      default:
        return 'Сотрудник';
    }
  }

  private buildStaffSenderName(user: RequestUser, role: Role): string {
    const title = String(user?.title ?? '').trim();
    if (title) {
      return title;
    }
    const login = String(user?.login ?? '').trim();
    return login || this.buildStaffLabel(role);
  }

  private buildStaffMessageMeta(user: RequestUser): Record<string, unknown> | undefined {
    const senderMaxPublicUrl = String(user?.maxPublicUrl ?? '').trim();
    if (!senderMaxPublicUrl) {
      return undefined;
    }
    return {
      senderMaxPublicUrl
    };
  }

  private resolveSenderRole(roles: Role[]): Role {
    const priority: Role[] = [
      Role.SUPER_ADMIN,
      Role.SUPPORT,
      Role.STATION_ADMIN,
      Role.MANAGER,
      Role.TOURNAMENT_MANAGER,
      Role.GAME_MANAGER,
      Role.CLIENT
    ];
    for (const role of priority) {
      if (roles.includes(role)) {
        return role;
      }
    }
    return Role.SUPPORT;
  }

  private resolveIncomingSenderRole(
    direction: SupportMessageDirection,
    kind: SupportMessageKind
  ): SupportSenderRole {
    if (
      direction === SupportMessageDirection.SYSTEM ||
      direction === SupportMessageDirection.OUTBOUND ||
      kind === SupportMessageKind.STATION_SELECTION
    ) {
      return 'SYSTEM';
    }
    return Role.CLIENT;
  }

  private resolveIncomingDirection(
    dto: NormalizedIngestSupportEventDto,
    kind: SupportMessageKind
  ): SupportMessageDirection {
    const explicitDirection = String(dto.direction ?? '')
      .trim()
      .toUpperCase();
    if (
      explicitDirection === SupportMessageDirection.INBOUND ||
      explicitDirection === SupportMessageDirection.OUTBOUND ||
      explicitDirection === SupportMessageDirection.SYSTEM
    ) {
      return explicitDirection as SupportMessageDirection;
    }

    const normalizedAuthorType = String(dto.authorType ?? '')
      .trim()
      .toUpperCase();
    if (
      normalizedAuthorType &&
      ['STAFF', 'SUPPORT', 'ADMIN', 'MANAGER', 'OPERATOR', 'AGENT'].includes(
        normalizedAuthorType
      )
    ) {
      return SupportMessageDirection.OUTBOUND;
    }
    if (
      normalizedAuthorType &&
      ['SYSTEM', 'BOT', 'SERVICE'].includes(normalizedAuthorType)
    ) {
      return SupportMessageDirection.SYSTEM;
    }

    const normalizedEventType = String(dto.eventType ?? '')
      .trim()
      .toUpperCase();
    if (
      normalizedEventType.includes('SYSTEM') ||
      normalizedEventType === 'OTP' ||
      normalizedEventType.startsWith('OTP_') ||
      normalizedEventType.endsWith('_OTP')
    ) {
      return SupportMessageDirection.SYSTEM;
    }

    if (
      kind === SupportMessageKind.SYSTEM ||
      Boolean(dto.deliverToClient) ||
      this.resolveSenderIsBot(dto) ||
      this.looksLikeServiceText(dto.text)
    ) {
      return SupportMessageDirection.SYSTEM;
    }

    return SupportMessageDirection.INBOUND;
  }

  private looksLikeServiceText(rawText?: string): boolean {
    const text = String(rawText ?? '')
      .trim()
      .toLowerCase();
    if (!text) {
      return false;
    }
    if (text.startsWith('служебное сообщение')) {
      return true;
    }
    return text.includes('viva crm') && text.includes('otp');
  }

  private isReservedClientDisplayName(
    value: string | undefined,
    stationId?: string,
    stationName?: string,
    currentStationId?: string,
    currentStationName?: string
  ): boolean {
    const normalizedValue = this.normalizeDisplayName(value)?.toLowerCase();
    if (!normalizedValue) {
      return false;
    }

    if (this.isTechnicalDialogTitle(normalizedValue)) {
      return true;
    }

    const reservedStationValues = [
      this.normalizeStationId(stationId),
      this.normalizeDisplayName(stationName),
      this.normalizeStationId(currentStationId),
      this.normalizeDisplayName(currentStationName),
      SUPPORT_UNASSIGNED_STATION_ID,
      SUPPORT_UNASSIGNED_STATION_NAME
    ]
      .filter((item): item is string => Boolean(item))
      .map((item) => item.toLowerCase());

    return reservedStationValues.includes(normalizedValue);
  }

  private normalizeDialogSubject(raw?: string): string | undefined {
    const value = this.normalizeDisplayName(raw);
    if (!value) {
      return undefined;
    }
    if (this.isTechnicalDialogTitle(value)) {
      return undefined;
    }
    return value;
  }

  private isTechnicalDialogTitle(value?: string): boolean {
    const normalized = this.normalizeDisplayName(value)?.toLowerCase();
    if (!normalized) {
      return false;
    }
    return normalized === 'viva crm' || normalized === 'vivacrm';
  }

  private mergeStrings(left: string[], right: string[]): string[] {
    return Array.from(new Set([...left, ...right].filter((item) => item.length > 0)));
  }

  private mergeIds(left: string[], right: string[]): string[] {
    return Array.from(new Set([...left, ...right]));
  }

  private isMaxConnector(connector?: SupportConnectorRoute | string): boolean {
    const normalized = String(connector ?? '')
      .trim()
      .toUpperCase();
    return (
      normalized === SupportConnectorRoute.MAX_BOT ||
      normalized === SupportConnectorRoute.MAX_ACADEMY_BOT
    );
  }

  private isLkConnector(connector?: SupportConnectorRoute | string): boolean {
    const normalized = String(connector ?? '')
      .trim()
      .toUpperCase();
    return (
      normalized === SupportConnectorRoute.LK_WEB_MESSENGER ||
      normalized === SupportConnectorRoute.LK_ACADEMY_WEB_MESSENGER ||
      normalized === SupportConnectorRoute.PROMO_WEB_MESSENGER
    );
  }

  private mergeConnectors(
    left: SupportConnectorRoute[],
    right: SupportConnectorRoute[]
  ): SupportConnectorRoute[] {
    return Array.from(new Set([...left, ...right]));
  }

  private normalizeIncomingEvent(dto: IngestSupportEventDto): NormalizedIngestSupportEventDto {
    const incomingMeta = dto.meta ?? dto.metadata;
    const connector = this.resolveIncomingConnector(dto);
    const selectedStation =
      this.resolveStationMappingFromAction(dto.action) ??
      this.resolveStationMappingFromAction(this.extractMetaPathString(incomingMeta, ['action'])) ??
      this.resolveStationMappingFromAction(
        this.extractMetaPathString(incomingMeta, ['data', 'action'])
      ) ??
      this.resolveStationMappingFromAction(
        this.extractMetaPathString(incomingMeta, ['data', 'payload', 'action'])
      );
    const baseNormalized: NormalizedIngestSupportEventDto = {
      ...dto,
      connector,
      meta: incomingMeta,
      externalUserId: this.normalizeIdentityValue(
        dto.externalUserId ?? dto.userId ?? dto.senderId ?? dto.channelUserId ?? dto.clientId
      ),
      externalChatId: this.normalizeIdentityValue(
        dto.externalChatId ?? dto.externalThreadId ?? dto.chatId
      ),
      displayName: this.normalizeDisplayName(dto.displayName ?? dto.clientName ?? dto.senderName),
      username: this.normalizeIdentityValue(dto.username),
      phone: this.normalizePhone(dto.phone ?? dto.primaryPhone),
      selectedStationId:
        this.normalizeStationId(dto.selectedStationId) ??
        selectedStation?.stationId,
      selectedStationName:
        this.normalizeDisplayName(dto.selectedStationName) ??
        selectedStation?.stationName,
      deliverToClient: this.resolveDeliverToClient(dto)
    };
    const connectorPatch = this.connectorRegistry.normalizeIncomingEvent(
      {
        ...dto,
        meta: incomingMeta,
        connector
      },
      this.buildConnectorNormalizationHelpers()
    );
    const resolvedDeliverToClient =
      typeof connectorPatch.deliverToClient === 'boolean'
        ? connectorPatch.deliverToClient
        : baseNormalized.deliverToClient;
    return {
      ...baseNormalized,
      externalUserId: connectorPatch.externalUserId ?? baseNormalized.externalUserId,
      externalChatId: connectorPatch.externalChatId ?? baseNormalized.externalChatId,
      displayName: connectorPatch.displayName ?? baseNormalized.displayName,
      username: connectorPatch.username ?? baseNormalized.username,
      selectedStationId: connectorPatch.selectedStationId ?? baseNormalized.selectedStationId,
      selectedStationName:
        connectorPatch.selectedStationName ?? baseNormalized.selectedStationName,
      deliverToClient: resolvedDeliverToClient
    };
  }

  private resolveIncomingConnector(dto: IngestSupportEventDto): SupportConnectorRoute {
    const incomingMeta = dto.meta ?? dto.metadata;
    const rawConnector = this.readStringValue(dto.connector);
    const rawChannel = this.readStringValue(dto.channel);
    const metaConnector = this.extractMetaPathString(incomingMeta, ['connector']);
    const metaChannel = this.extractMetaPathString(incomingMeta, ['channel']);

    const candidates = [rawConnector, rawChannel, metaConnector, metaChannel];
    for (const candidate of candidates) {
      const resolved = this.connectorRegistry.resolveRoute(candidate);
      if (resolved) {
        return resolved;
      }
    }

    throw new BadRequestException('connector is required');
  }

  private buildConnectorNormalizationHelpers(): SupportConnectorNormalizationHelpers {
    return {
      normalizeIdentityValue: (raw?: string) => this.normalizeIdentityValue(raw),
      normalizeDisplayName: (raw?: string) => this.normalizeDisplayName(raw),
      normalizeStationId: (raw?: string) => this.normalizeStationId(raw),
      extractMetaPathString: (
        meta: Record<string, unknown> | undefined,
        path: string[]
      ) => this.extractMetaPathString(meta, path),
      resolveSenderIsBot: (dto: IngestSupportEventDto) => this.resolveSenderIsBot(dto),
      resolveStationMappingFromAction: (action?: string): SupportStationMappingMatch | undefined => {
        const mapping = this.resolveStationMappingFromAction(action);
        if (!mapping) {
          return undefined;
        }
        return {
          stationId: mapping.stationId,
          stationName: mapping.stationName
        };
      },
      resolveDeliverToClient: (dto: IngestSupportEventDto) => this.resolveDeliverToClient(dto)
    };
  }

  private resolveDeliverToClient(dto: IngestSupportEventDto): boolean {
    if (typeof dto.deliverToClient === 'boolean') {
      return dto.deliverToClient;
    }

    const metaDeliverToClient = this.extractMetaPath(dto.meta, ['deliverToClient']);
    if (typeof metaDeliverToClient === 'boolean') {
      return metaDeliverToClient;
    }

    const source = this.extractMetaPathString(dto.meta, ['source'])?.toLowerCase();
    return source === 'viva_crm';
  }

  private shouldDeliverIncomingEventToClient(
    dto: NormalizedIngestSupportEventDto,
    direction: SupportMessageDirection
  ): boolean {
    return Boolean(dto.deliverToClient) && direction === SupportMessageDirection.SYSTEM;
  }

  private resolveSenderIsBot(dto: IngestSupportEventDto): boolean {
    if (typeof dto.senderIsBot === 'boolean') {
      return dto.senderIsBot;
    }
    const metaValue = this.extractMetaPath(dto.meta, ['data', 'sender', 'is_bot']);
    return metaValue === true;
  }

  private resolveStationMappingFromAction(action?: string): SupportStationMapping | undefined {
    const normalizedAction = this.normalizeIdentityValue(action)?.toLowerCase();
    if (!normalizedAction) {
      return undefined;
    }
    return this.stationMappings.find((mapping) => {
      const mappingKey = this.normalizeIdentityValue(mapping.key)?.toLowerCase();
      const mappingStationId = this.normalizeStationId(mapping.stationId)?.toLowerCase();
      const mappingStationName = this.normalizeDisplayName(mapping.stationName)?.toLowerCase();
      return (
        (mappingKey && mappingKey === normalizedAction) ||
        (mappingStationId && mappingStationId === normalizedAction) ||
        (mappingStationName && mappingStationName === normalizedAction)
      );
    });
  }

  private extractMetaPathString(
    meta: Record<string, unknown> | undefined,
    path: string[]
  ): string | undefined {
    const value = this.extractMetaPath(meta, path);
    if (typeof value === 'number') {
      return String(value);
    }
    if (typeof value === 'string') {
      const trimmed = value.trim();
      return trimmed || undefined;
    }
    return undefined;
  }

  private extractMetaPath(
    meta: Record<string, unknown> | undefined,
    path: string[]
  ): unknown {
    let current: unknown = meta;
    for (const key of path) {
      if (!current || typeof current !== 'object' || Array.isArray(current)) {
        return undefined;
      }
      current = (current as Record<string, unknown>)[key];
    }
    return current;
  }

  private includesAny(text: string, probes: string[]): boolean {
    return probes.some((probe) => text.includes(probe));
  }

  private averageOf(values: number[]): number | undefined {
    if (values.length === 0) {
      return undefined;
    }
    return Math.round(values.reduce((sum, value) => sum + value, 0) / values.length);
  }

  private maxDate(values: Array<string | undefined>): string | undefined {
    const timestamps = values
      .map((value) => this.toTimestamp(value))
      .filter((value) => value > 0);
    if (timestamps.length === 0) {
      return undefined;
    }
    return new Date(Math.max(...timestamps)).toISOString();
  }

  private numberOrZero(value?: number): number {
    return typeof value === 'number' ? value : 0;
  }

  private toTimestamp(value?: string): number {
    if (!value) {
      return 0;
    }
    const timestamp = new Date(value).getTime();
    return Number.isNaN(timestamp) ? 0 : timestamp;
  }

  private resolveDialogsExportDateRange(
    from?: string,
    to?: string
  ): {
    fromInclusive: Date;
    toInclusive: Date;
    toExclusive: Date;
  } {
    const today = this.resolveAnalyticsStart();
    const monthStart = new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), 1));
    const fromInclusive = this.parseAnalyticsDateOrThrow(from, 'from') ?? monthStart;
    const toInclusive = this.parseAnalyticsDateOrThrow(to, 'to') ?? today;

    if (toInclusive.getTime() < fromInclusive.getTime()) {
      throw new BadRequestException('`to` must be greater than or equal to `from`');
    }

    return {
      fromInclusive,
      toInclusive,
      toExclusive: new Date(toInclusive.getTime() + SupportService.DAY_MS)
    };
  }

  private assertDialogsExportDateRangeWithinLimit(range: {
    fromInclusive: Date;
    toInclusive: Date;
    toExclusive: Date;
  }): void {
    if (this.dialogsExportMaxRangeDays <= 0) {
      return;
    }

    const rangeDays = Math.max(
      1,
      Math.round((range.toExclusive.getTime() - range.fromInclusive.getTime()) / SupportService.DAY_MS)
    );
    if (rangeDays <= this.dialogsExportMaxRangeDays) {
      return;
    }

    throw new BadRequestException(
      `Dialogs export range is limited to ${this.dialogsExportMaxRangeDays} days. Narrow the \`from\`/\`to\` range or raise SUPPORT_DIALOGS_EXPORT_MAX_RANGE_DAYS.`
    );
  }

  private assertDialogsExportDialogsWithinLimit(dialogsCount: number): void {
    if (this.dialogsExportMaxDialogs <= 0 || dialogsCount <= this.dialogsExportMaxDialogs) {
      return;
    }

    throw new BadRequestException(
      `Dialogs export would return more than ${this.dialogsExportMaxDialogs} dialogs. Narrow the \`from\`/\`to\` range or raise SUPPORT_DIALOGS_EXPORT_MAX_DIALOGS.`
    );
  }

  private assertDialogsExportMessagesWithinLimit(messagesCount: number): void {
    if (this.dialogsExportMaxMessages <= 0 || messagesCount <= this.dialogsExportMaxMessages) {
      return;
    }

    throw new BadRequestException(
      `Dialogs export would return more than ${this.dialogsExportMaxMessages} messages. Narrow the \`from\`/\`to\` range or raise SUPPORT_DIALOGS_EXPORT_MAX_MESSAGES.`
    );
  }

  private parseAnalyticsDateOrThrow(value: string | undefined, fieldName: 'from' | 'to'): Date | undefined {
    const raw = String(value ?? '').trim();
    if (!raw) {
      return undefined;
    }

    if (/^\d{4}-\d{2}-\d{2}$/.test(raw)) {
      const parsedDateOnly = new Date(`${raw}T00:00:00.000Z`);
      if (Number.isNaN(parsedDateOnly.getTime())) {
        throw new BadRequestException(`Invalid \`${fieldName}\` value. Expected YYYY-MM-DD.`);
      }
      return parsedDateOnly;
    }

    const parsed = new Date(raw);
    if (Number.isNaN(parsed.getTime())) {
      throw new BadRequestException(`Invalid \`${fieldName}\` value. Expected YYYY-MM-DD.`);
    }
    return new Date(Date.UTC(parsed.getUTCFullYear(), parsed.getUTCMonth(), parsed.getUTCDate()));
  }

  private formatDateOnly(value: Date): string {
    return value.toISOString().slice(0, 10);
  }

  private resolveAnalyticsStart(date?: string): Date {
    const value = String(date ?? '').trim();
    if (!value) {
      const now = new Date();
      return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
    }
    const parsed = new Date(`${value}T00:00:00.000Z`);
    if (Number.isNaN(parsed.getTime())) {
      const now = new Date();
      return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
    }
    return parsed;
  }

  private countByEnum<TItem, TKey extends string>(
    items: SupportMessage[],
    reducer: (item: SupportMessage, counts: Map<TKey, number>) => Map<TKey, number>,
    mapper: (key: TKey, count: number) => TItem,
    order: TKey[]
  ): TItem[] {
    let counts = new Map<TKey, number>();
    for (const item of items) {
      counts = reducer(item, counts);
    }
    return order
      .filter((key) => counts.has(key))
      .map((key) => mapper(key, counts.get(key) ?? 0));
  }

  private mapCountsToOrderedItems<TItem, TKey extends string>(
    counts: Map<TKey, number>,
    order: TKey[],
    mapper: (key: TKey, count: number) => TItem
  ): TItem[] {
    return order
      .filter((key) => counts.has(key))
      .map((key) => mapper(key, counts.get(key) ?? 0));
  }
}
