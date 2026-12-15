import { isDeepStrictEqual } from 'node:util';
import { createHash } from 'node:crypto';
import { LegacyMaxCustodyStore, LegacyMaxImportManifest, LegacyMaxTransition, validateLegacyMaxSnapshot } from './legacy-max-custody';
import { performance } from 'node:perf_hooks';
import { maxOutboxMode } from '../common/release-capabilities';
import { ConflictException } from '@nestjs/common';
import { MAX_OUTBOX_TIMEOUT_MS, MaxOutboxStore, MaxReceipt, isMaxConnector, MAX_RECEIPT_PROTOCOL, maxOutboxEligible, missingMaxStore } from './max-outbox-store';
import type { VivaCallbackBinding } from './support-viva-callback';
import { supportDiagnostics } from './support-diagnostics';
import { Injectable, Logger, OnModuleDestroy, OnModuleInit, ServiceUnavailableException } from '@nestjs/common';
import { Collection, Db, Document, MongoClient, MongoOperationTimeoutError } from 'mongodb';
import { DEFAULT_DIALOGS_MONGODB_DB } from '../common/constants/dialogs-mongo.constants';
import { ensureMongoIndex, isMongoIndexReadinessError, isProductionRuntime } from '../common/mongo-index.guard';
import {
  SupportClientProfile,
  SupportConnectorRoute,
  SupportDialog,
  SupportDialogStatus,
  SupportIngestEventResult,
  SupportMessage,
  SupportMessageDirection,
  SupportOutboxCommand,
  SupportResponseMetric
} from './support.types';

/** Routing/auth binding: preserve recency/order used to select the actual recipient. */
export function supportClientReplyBinding(client: SupportClientProfile): string {
  return JSON.stringify({
    authStatus: client.authStatus,
    primaryPhone: client.primaryPhone ?? null,
    phones: [...new Set(client.phones)].sort(),
    emails: client.emails,
    // Array order and lastSeenAt determine pickIdentityForConnector's selected target.
    identities: client.identities.map(identity => [
      identity.connector, identity.externalUserId ?? null, identity.externalChatId ?? null,
      identity.externalThreadId ?? null, identity.lastSeenAt ?? null
    ])
  });
}

export interface SupportReplyContext {
  dialog: SupportDialog;
  client: SupportClientProfile;
  latestInbound: SupportMessage | null;
  firstInboundId?: string;
}

// Only fields that determine ownership or read authority. Unread counters and
// previews may legitimately differ while asynchronous projections catch up.
const HISTORY_BINDING_FIELDS = ['id', 'clientId', 'stationId', 'stationName', 'dialogScope', 'archived',
  'accessStationIds', 'writeStationIds', 'readOnlyStationIds', 'connectors',
  'lastInboundConnector', 'lastReplyConnector', 'lastInboundChannel', 'lastOutboundChannel',
  'channels', 'lastChannel', 'lastConnector', 'connector'] as const;

export function supportDialogHistoryBinding(dialog: SupportDialog): string {
  const raw = dialog as unknown as Record<string, unknown>;
  return JSON.stringify(HISTORY_BINDING_FIELDS.map(key => {
    const value = raw[key];
    return [key, Array.isArray(value) ? [...value].sort() : value ?? null];
  }));
}

export type SupportDialogResolutionChange = Pick<SupportDialog, 'isResolved' | 'updatedAt'> &
  Partial<Pick<SupportDialog, 'resolvedAt' | 'resolvedByUserId' | 'unreadCount' |
    'hasUnreadMessages' | 'hasNewMessages' | 'pendingClientMessageIds' | 'waitingForStaffSince'>>;

const RESOLUTION_SNAPSHOT_FIELDS = [...HISTORY_BINDING_FIELDS, 'status', 'isResolved', 'resolvedAt',
  'resolvedByUserId', 'updatedAt', 'lastMessageAt', 'lastClientMessageAt', 'unreadCount',
  'unreadClientMessages', 'hasUnreadMessages', 'hasNewMessages', 'pendingClientMessageIds',
  'waitingForStaffSince'] as const;

export function supportDialogResolutionSnapshot(dialog: SupportDialog): unknown[] {
  const raw = dialog as unknown as Record<string, unknown>;
  return RESOLUTION_SNAPSHOT_FIELDS.map(key => raw[key]);
}

export interface SupportHistoryPageOptions {
  connectors: SupportConnectorRoute[];
  connectorAliases?: string[];
  limit: number;
  before?: string;
  includeService: boolean;
}

export interface SupportDialogsExportWindow {
  fromInclusive: Date;
  toExclusive: Date;
}

export type SupportDialogSummaryClient = Pick<SupportClientProfile, 'id' | 'displayName' | 'primaryPhone' | 'emails'>;
export interface SupportDialogListContext { dialog: SupportDialog; client: SupportDialogSummaryClient | null }
export interface SupportDialogListOptions {
  limit: number;
  scope: Document;
  routes: Array<{ route: SupportConnectorRoute; aliases: string[] }>;
  allowedRoutes: SupportConnectorRoute[];
  connector?: SupportConnectorRoute;
  phone?: string;
}

export interface SupportPersistedState {
  clients: SupportClientProfile[];
  dialogs: SupportDialog[];
  messages: SupportMessage[];
  responseMetrics: SupportResponseMetric[];
  outbox: SupportOutboxCommand[];
}

export interface SupportPersistenceCollectionCounts {
  clients: number;
  dialogs: number;
  messages: number;
  serviceMessages: number;
  responseMetrics: number;
  outbox: number;
}

export interface SupportPersistenceBackendDiagnostics {
  key: string;
  enabled: boolean;
  resolvedDbName: string;
  activeDbName?: string;
  collections: {
    clients: string;
    dialogs: string;
    messages: string;
    serviceMessages: string;
    responseMetrics: string;
    outbox: string;
  };
  counts?: SupportPersistenceCollectionCounts;
  countError?: string;
}

export interface SupportPersistenceRuntimeDiagnostics {
  enabled: boolean;
  resolvedDbName: string;
  activeDbName?: string;
  collections: {
    clients: string;
    dialogs: string;
    messages: string;
    serviceMessages: string;
    responseMetrics: string;
    outbox: string;
  };
  env: {
    supportMongoUriConfigured: boolean;
    mongoUriConfigured: boolean;
    gamesMongoUriConfigured: boolean;
    supportMongoDb?: string;
    mongoDb?: string;
    gamesMongoDb?: string;
    supportWebMongoUriConfigured: boolean;
    supportWebMongoDb?: string;
    supportMaxMongoUriConfigured: boolean;
    supportMaxMongoDb?: string;
  };
  counts?: SupportPersistenceCollectionCounts;
  countError?: string;
  routing: {
    webBackendKey: string;
    maxBackendKey: string;
    webAcademyBackendKey: string;
    maxAcademyBackendKey: string;
    promoWebBackendKey: string;
  };
  backends: SupportPersistenceBackendDiagnostics[];
}

type SupportPersistenceBackendKey = 'primary' | 'web' | 'max';
type SupportPersistenceCollectionKey =
  | 'clients'
  | 'dialogs'
  | 'messages'
  | 'serviceMessages'
  | 'responseMetrics'
  | 'outbox';

interface SupportPersistenceBackendConfig {
  key: SupportPersistenceBackendKey;
  uri?: string;
  dbName: string;
  collections: {
    clients: string;
    dialogs: string;
    messages: string;
    serviceMessages: string;
    responseMetrics: string;
    outbox: string;
  };
}

interface SupportPersistenceBackendState {
  config: SupportPersistenceBackendConfig;
  client?: MongoClient;
  db?: Db;
}

interface TimestampedEntity<T> {
  entity: T;
  timestamp: number;
}

export interface SupportDialogPhoneLookupOptions {
  connector?: SupportConnectorRoute;
  stationId?: string;
  limit?: number;
}

export interface SupportClientLookupQuery {
  requireAllBackends?: boolean;
  phone?: string;
  email?: string;
  connector?: SupportConnectorRoute;
  externalUserId?: string;
  externalChatId?: string;
  username?: string;
  limit?: number;
}

export interface SupportServiceMessagesLookupOptions {
  limit?: number;
  before?: string;
  deadline?: number;
}

@Injectable()
export class SupportPersistenceService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(SupportPersistenceService.name);

  private readonly supportMongoUri = this.readEnv('SUPPORT_MONGODB_URI');
  private readonly fallbackMongoUri = this.readEnv('MONGODB_URI');
  private readonly supportMongoDb = this.readEnv('SUPPORT_MONGODB_DB');
  private readonly fallbackMongoDb = this.readEnv('MONGODB_DB');
  private readonly gamesMongoUri = this.readEnv('GAMES_MONGODB_URI');
  private readonly gamesMongoDb = this.readEnv('GAMES_MONGODB_DB');

  private readonly supportWebMongoUri = this.readEnv('SUPPORT_WEB_MONGODB_URI');
  private readonly supportWebMongoDb = this.readEnv('SUPPORT_WEB_MONGODB_DB');

  private readonly supportMaxMongoUri = this.readEnv('SUPPORT_MAX_MONGODB_URI');
  private readonly supportMaxMongoDb = this.readEnv('SUPPORT_MAX_MONGODB_DB');

  private readonly primaryCollections = {
    clients: this.readEnv('SUPPORT_CLIENTS_COLLECTION') ?? 'support_clients',
    dialogs: this.readEnv('SUPPORT_DIALOGS_COLLECTION') ?? 'support_dialogs',
    messages: this.readEnv('SUPPORT_MESSAGES_COLLECTION') ?? 'support_messages',
    serviceMessages:
      this.readEnv('SUPPORT_SERVICE_MESSAGES_COLLECTION') ?? 'support_service_messages',
    responseMetrics:
      this.readEnv('SUPPORT_RESPONSE_METRICS_COLLECTION') ?? 'support_response_metrics',
    outbox: this.readEnv('SUPPORT_OUTBOX_COLLECTION') ?? 'support_outbox'
  };

  private readonly backendConfigs = this.buildBackendConfigs();
  private readonly backendStates = new Map<SupportPersistenceBackendKey, SupportPersistenceBackendState>();
  private readonly legacyMaxWrites = new Set<Promise<unknown>>();
  private legacyMaxWriteFailures = 0;
  private legacyMaxClosing = false;

  async onModuleInit(): Promise<void> {
    for (const config of this.backendConfigs) {
      if (!config.uri) {
        if ((maxOutboxMode() === 'receipt-v1' || (maxOutboxMode() === 'legacy' && isProductionRuntime()))
          && config.key === this.resolveBackendKeyForConnector(SupportConnectorRoute.MAX_BOT)) {
          throw new Error(maxOutboxMode() === 'receipt-v1' ? 'MAX_OUTBOX_AUTHORITY_NOT_READY' : 'MAX_OUTBOX_LEGACY_AUTHORITY_NOT_READY');
        }
        this.logger.warn(
          `Support persistence backend ${config.key} has no Mongo URI and will be disabled.`
        );
        this.backendStates.set(config.key, { config });
        continue;
      }

      const state: SupportPersistenceBackendState = { config };
      this.backendStates.set(config.key, state);

      const client = new MongoClient(config.uri, {
        serverSelectionTimeoutMS: 5000,
        maxPoolSize: 20,
        retryReads: !(maxOutboxMode() === 'legacy'
          && config.key === this.resolveBackendKeyForConnector(SupportConnectorRoute.MAX_BOT))
      });

      try {
        await client.connect();
        state.client = client;
        state.db = client.db(config.dbName);
        await this.ensureIndexes(state);
        if (maxOutboxMode() === 'receipt-v1' && config.key === this.resolveBackendKeyForConnector(SupportConnectorRoute.MAX_BOT)) {
          const indexes = await this.collection<SupportOutboxCommand>(state, 'outbox').listIndexes().toArray();
          if (!indexes.some(index => index.unique === true && !index.sparse && !index.partialFilterExpression
            && Object.keys(index.key).join(',') === 'id' && index.key.id === 1)) {
            throw new Error('MAX_OUTBOX_UNIQUE_ID_REQUIRED');
          }
        }
        if (maxOutboxMode() === 'legacy') {
          const fenced = await this.collection<SupportOutboxCommand>(state, 'outbox').findOne({
            connector: { $in: [SupportConnectorRoute.MAX_BOT, SupportConnectorRoute.MAX_ACADEMY_BOT] },
            $or: [{ leaseToken: { $exists: true } }, { lastReceipt: { $exists: true } }, { terminalReason: { $exists: true } },
              { 'meta.maxOutboxProtocol': MAX_RECEIPT_PROTOCOL }]
          }, { projection: { _id: 1 }, maxTimeMS: 5000, timeoutMS: 5000,
            readPreference: 'primary', readConcern: { level: 'majority' } });
          if (fenced) throw new Error('MAX_OUTBOX_RECEIPT_STATE_REQUIRES_V1');
        }
        this.logger.log(
          `MongoDB support persistence enabled. backend=${config.key} db=${config.dbName}`
        );
      } catch (error) {
        this.logger.error(
          `MongoDB connect failed for backend=${config.key}: ${error instanceof Error ? error.name : 'UnknownError'}`
        );
        await this.safeCloseBackend(state);
        if (['legacy', 'receipt-v1'].includes(maxOutboxMode())
          && config.key === this.resolveBackendKeyForConnector(SupportConnectorRoute.MAX_BOT)) {
          throw new Error(error instanceof Error && ['MAX_OUTBOX_RECEIPT_STATE_REQUIRES_V1', 'MAX_OUTBOX_UNIQUE_ID_REQUIRED'].includes(error.message)
            ? error.message : maxOutboxMode() === 'receipt-v1' ? 'MAX_OUTBOX_AUTHORITY_NOT_READY' : 'MAX_OUTBOX_LEGACY_AUTHORITY_NOT_READY');
        }
        if (isMongoIndexReadinessError(error)) throw error;
        if (error instanceof Error && error.message === 'MAX_OUTBOX_RECEIPT_STATE_REQUIRES_V1') throw error;
      }
    }

    if (!this.isEnabled()) {
      this.logger.log(
        'Support persistence has no active backend. Running in-memory mode.'
      );
    }
  }

  async onModuleDestroy(): Promise<void> {
    this.legacyMaxClosing = true;
    await Promise.allSettled([...this.legacyMaxWrites]);
    await Promise.all(
      Array.from(this.backendStates.values()).map((state) => this.safeCloseBackend(state))
    );
  }

  isEnabled(): boolean {
    return this.getActiveBackends().length > 0;
  }

  isConfigured(): boolean {
    return this.backendConfigs.some(config => Boolean(config.uri));
  }

  async getRuntimeDiagnostics(): Promise<SupportPersistenceRuntimeDiagnostics> {
    const backendDiagnostics = await Promise.all(
      this.backendConfigs.map((config) => this.collectBackendDiagnostics(config))
    );

    const primary = backendDiagnostics.find((backend) => backend.key === 'primary');
    const fallback = backendDiagnostics.find((backend) => backend.enabled);
    const selected = primary ?? fallback ?? backendDiagnostics[0];

    return {
      enabled: this.isEnabled(),
      resolvedDbName: selected?.resolvedDbName ?? this.resolvePrimaryDbName(),
      activeDbName: selected?.activeDbName,
      collections: selected?.collections ?? this.primaryCollections,
      env: {
        supportMongoUriConfigured: Boolean(this.supportMongoUri),
        mongoUriConfigured: Boolean(this.fallbackMongoUri),
        gamesMongoUriConfigured: Boolean(this.gamesMongoUri),
        supportMongoDb: this.supportMongoDb,
        mongoDb: this.fallbackMongoDb,
        gamesMongoDb: this.gamesMongoDb,
        supportWebMongoUriConfigured: Boolean(this.supportWebMongoUri),
        supportWebMongoDb: this.supportWebMongoDb,
        supportMaxMongoUriConfigured: Boolean(this.supportMaxMongoUri),
        supportMaxMongoDb: this.supportMaxMongoDb
      },
      counts: selected?.counts,
      countError: selected?.countError,
      routing: {
        webBackendKey: this.resolveBackendKeyForConnector(SupportConnectorRoute.LK_WEB_MESSENGER),
        maxBackendKey: this.resolveBackendKeyForConnector(SupportConnectorRoute.MAX_BOT),
        webAcademyBackendKey: this.resolveBackendKeyForConnector(
          SupportConnectorRoute.LK_ACADEMY_WEB_MESSENGER
        ),
        maxAcademyBackendKey: this.resolveBackendKeyForConnector(
          SupportConnectorRoute.MAX_ACADEMY_BOT
        ),
        promoWebBackendKey: this.resolveBackendKeyForConnector(
          SupportConnectorRoute.PROMO_WEB_MESSENGER
        )
      },
      backends: backendDiagnostics
    };
  }

  async loadState(): Promise<SupportPersistedState> {
    const activeBackends = this.getActiveBackends();
    if (activeBackends.length === 0) {
      return {
        clients: [],
        dialogs: [],
        messages: [],
        responseMetrics: [],
        outbox: []
      };
    }

    const clientsById = new Map<string, TimestampedEntity<SupportClientProfile>>();
    const dialogsById = new Map<string, TimestampedEntity<SupportDialog>>();
    const messagesById = new Map<string, TimestampedEntity<SupportMessage>>();
    const metricsById = new Map<string, TimestampedEntity<SupportResponseMetric>>();
    const outboxById = new Map<string, TimestampedEntity<SupportOutboxCommand>>();

    for (const backend of activeBackends) {
      for await (const client of this.collection<SupportClientProfile>(backend, 'clients').find(
        {},
        { projection: { _id: 0 } }
      )) {
        this.upsertByTimestamp(
          clientsById,
          client.id,
          client,
          this.resolveClientTimestamp(client)
        );
      }

      for await (const dialog of this.collection<SupportDialog>(backend, 'dialogs').find(
        {},
        { projection: { _id: 0 } }
      )) {
        this.upsertByTimestamp(
          dialogsById,
          dialog.id,
          dialog,
          this.resolveDialogTimestamp(dialog)
        );
      }

      for await (const message of this.collection<SupportMessage>(backend, 'messages').find(
        {},
        { projection: { _id: 0 } }
      )) {
        this.upsertByTimestamp(
          messagesById,
          message.id,
          message,
          this.resolveMessageTimestamp(message)
        );
      }

      for await (const metric of this.collection<SupportResponseMetric>(
        backend,
        'responseMetrics'
      ).find({}, { projection: { _id: 0 } })) {
        this.upsertByTimestamp(
          metricsById,
          metric.id,
          metric,
          this.resolveResponseMetricTimestamp(metric)
        );
      }

      for await (const command of this.collection<SupportOutboxCommand>(backend, 'outbox').find(
        {},
        { projection: { _id: 0 } }
      )) {
        this.upsertByTimestamp(
          outboxById,
          command.id,
          command,
          this.resolveOutboxTimestamp(command)
        );
      }
    }

    return {
      clients: Array.from(clientsById.values()).map((item) => item.entity),
      dialogs: Array.from(dialogsById.values()).map((item) => item.entity),
      messages: Array.from(messagesById.values()).map((item) => item.entity),
      responseMetrics: Array.from(metricsById.values()).map((item) => item.entity),
      outbox: Array.from(outboxById.values()).map((item) => item.entity)
    };
  }

  /** Exact-ID cold reply lookup: no full hydration, reconciliation or outbox scan. */
  async loadReplyContext(dialogId: string): Promise<SupportReplyContext | null> {
    const deadline = performance.now() + 5000;
    const options = () => {
      const timeoutMS = Math.ceil(deadline - performance.now());
      if (timeoutMS <= 0) throw new Error('SUPPORT_REPLY_CONTEXT_TIMEOUT');
      return { projection: { _id: 0 as const }, timeoutMS };
    };
    try {
      const backends = this.getActiveBackends();
      if (this.backendConfigs.some(config => config.uri && !backends.some(b => b.config.key === config.key))) {
        throw new Error('SUPPORT_REPLY_BACKEND_UNAVAILABLE');
      }
      const copies: Array<{ backend: SupportPersistenceBackendState; dialog: SupportDialog }> = [];
      for (const backend of backends) {
        const dialog = await this.collection<SupportDialog>(backend, 'dialogs').findOne({ id: dialogId }, options());
        if (dialog) copies.push({ backend, dialog });
      }
      if (copies.length === 0) return null;
      // Divergent copies must not silently widen station/connector authority.
      if (copies.some(copy => !isDeepStrictEqual(copy.dialog, copies[0].dialog))) {
        throw new Error('SUPPORT_REPLY_DIALOG_CONFLICT');
      }
      const ownerKey = this.resolveBackendKeyForConnector(this.extractDialogPrimaryConnector(copies[0].dialog));
      const owner = copies.find(copy => copy.backend.config.key === ownerKey);
      if (!owner) throw new Error('SUPPORT_REPLY_OWNER_MISSING');
      let client: SupportClientProfile | null = null;
      let binding: string | undefined;
      for (const backend of backends) {
        const copy = await this.collection<SupportClientProfile>(backend, 'clients')
          .findOne({ id: owner.dialog.clientId }, options());
        if (!copy) continue;
        if (copy.id !== owner.dialog.clientId) throw new Error('SUPPORT_REPLY_CLIENT_MISMATCH');
        const candidateBinding = supportClientReplyBinding(copy);
        if (binding !== undefined && candidateBinding !== binding) throw new Error('SUPPORT_REPLY_CLIENT_CONFLICT');
        binding = candidateBinding;
        if (backend.config.key === ownerKey) client = copy;
      }
      if (!client) throw new Error('SUPPORT_REPLY_CLIENT_MISSING');
      const messages = this.collection<SupportMessage>(owner.backend, 'messages');
      const query = { dialogId, direction: SupportMessageDirection.INBOUND };
      const latestInbound = await messages.findOne(query, { ...options(), sort: { createdAt: -1, id: -1 } });
      const firstInbound = await messages.findOne(query, { ...options(), projection: { _id: 0, id: 1 }, sort: { createdAt: 1, id: 1 } });
      return { dialog: owner.dialog, client, latestInbound, firstInboundId: firstInbound?.id };
    } catch {
      // Never leak Mongo commands, contact fields, connection strings or provider payloads.
      throw new ServiceUnavailableException({ code: 'SUPPORT_REPLY_CONTEXT_UNAVAILABLE' });
    }
  }

  private historyBackends(): SupportPersistenceBackendState[] {
    const backends = this.getActiveBackends();
    if (!backends.length || this.backendConfigs.some(config => config.uri &&
      !backends.some(backend => backend.config.key === config.key))) {
      throw new ServiceUnavailableException({ code: 'SUPPORT_HISTORY_UNAVAILABLE' });
    }
    return backends;
  }

  private historyReadOptions(deadline: number) {
    const timeoutMS = Math.ceil(deadline - performance.now());
    if (timeoutMS <= 0) throw new ServiceUnavailableException({ code: 'SUPPORT_HISTORY_UNAVAILABLE' });
    return { timeoutMS };
  }

  /** Exact-ID read only: never hydrate, reconcile clients or consult the outbox. */
  async loadHistoryDialog(dialogId: string, deadline = performance.now() + 5000): Promise<SupportDialog | null> {
    try {
      let selected: SupportDialog | null = null;
      for (const backend of this.historyBackends()) {
        const copy = await this.collection<SupportDialog>(backend, 'dialogs').findOne(
          { id: dialogId }, { projection: { _id: 0 }, ...this.historyReadOptions(deadline) });
        if (!copy) continue;
        if (copy.id !== dialogId || (selected &&
          supportDialogHistoryBinding(copy) !== supportDialogHistoryBinding(selected))) {
          throw new Error('History dialog ownership disagrees');
        }
        if (!selected || this.resolveDialogTimestamp(copy) >= this.resolveDialogTimestamp(selected)) selected = copy;
      }
      return selected;
    } catch {
      throw new ServiceUnavailableException({ code: 'SUPPORT_HISTORY_UNAVAILABLE' });
    }
  }

  async updateStoredDialogResolution(
    dialogId: string,
    change: SupportDialogResolutionChange,
    checkAccess: (dialog: SupportDialog) => void
  ): Promise<(SupportDialogListContext & { before: SupportDialog }) | null> {
    const deadline = performance.now() + 5000;
    let selected: { backend: SupportPersistenceBackendState; dialog: SupportDialog & { _id: unknown } } | undefined;
    let backends: SupportPersistenceBackendState[];
    try {
      backends = this.historyBackends();
      for (const backend of backends) {
        // Two configurations can point to the same physical collection.
        const config = selected?.backend.config;
        if (config && config.uri === backend.config.uri && config.dbName === backend.config.dbName &&
            config.collections.dialogs === backend.config.collections.dialogs) {
          continue;
        }
        const copies = await this.collection<SupportDialog>(backend, 'dialogs').find({ id: dialogId },
          { limit: 2, ...this.historyReadOptions(deadline) }).toArray();
        if (copies.length > 1 || (copies.length > 0 && selected)) {
          throw new Error('Ambiguous persisted dialog');
        }
        if (copies.length === 1) selected = { backend, dialog: copies[0] };
      }
    } catch {
      throw new ServiceUnavailableException({ code: 'SUPPORT_DIALOG_RESOLUTION_UNAVAILABLE' });
    }

    if (!selected) return null;
    const { backend, dialog } = selected;
    checkAccess(dialog);
    let client: SupportDialogSummaryClient | null;
    try {
      const clients = await this.loadDialogSummaryClients(backends, [dialog.clientId], deadline);
      client = clients.get(dialog.clientId)?.value ?? null;
    } catch {
      throw new ServiceUnavailableException({ code: 'SUPPORT_DIALOG_RESOLUTION_UNAVAILABLE' });
    }
    checkAccess(dialog);

    const raw = dialog as unknown as Record<string, unknown>;
    const filter: Document = { _id: dialog._id };
    for (const key of RESOLUTION_SNAPSHOT_FIELDS) {
      filter[key] = raw[key] === undefined ? { $exists: false } : { $eq: raw[key], $exists: true };
    }
    const set: Document = {};
    const unset: Document = {};
    for (const [key, value] of Object.entries(change)) {
      if (value === undefined) unset[key] = '';
      else set[key] = value;
    }
    let updated: SupportDialog | null;
    try {
      // Update the observed document in place, including dialogs in a historical store.
      updated = await this.collection<SupportDialog>(backend, 'dialogs').findOneAndUpdate(filter,
        { $set: set, $unset: unset },
        { returnDocument: 'after', projection: { _id: 0 }, ...this.historyReadOptions(deadline) });
    } catch {
      throw new ServiceUnavailableException({ code: 'SUPPORT_DIALOG_RESOLUTION_UNAVAILABLE' });
    }
    if (!updated) throw new ConflictException({ code: 'SUPPORT_DIALOG_RESOLUTION_CONFLICT' });
    return { dialog: updated, client, before: dialog };
  }

  /** Bounded ranked prefix only; no history, hydration, reconciliation or writes. */
  async findDialogListIds(options: SupportDialogListOptions, deadline: number): Promise<string[]> {
    try {
      const limit = Math.floor(options.limit);
      if (limit < 1 || limit > 5000) throw new Error('Dialog list budget exceeded');
      const backends = this.historyBackends();
      const phoneClients = new Set<string>();
      if (options.phone) {
        for (const backend of backends) {
          const clients = await this.collection<SupportClientProfile>(backend, 'clients').find(
            { $or: [{ phones: options.phone }, { primaryPhone: options.phone }] },
            { projection: { _id: 0, id: 1 }, limit: 301, ...this.historyReadOptions(deadline) }).toArray();
          if (clients.length > 300) throw new Error('Phone lookup budget exceeded');
          clients.forEach(client => phoneClients.add(client.id));
        }
        if (phoneClients.size > 300) throw new Error('Phone lookup budget exceeded');
      }
      const text = (field: unknown): Document => ({ $trim: { input: { $convert: { input: field, to: 'string', onError: '', onNull: '' } } } });
      const array = (field: string): Document => ({ $cond: [{ $isArray: field }, field, []] });
      const date = (field: string): Document => ({ $convert: { input: field, to: 'date', onError: new Date(0), onNull: new Date(0) } });
      const rawConnectors = { $concatArrays: [
        ['$lastInboundConnector', '$lastReplyConnector'], array('$channels'),
        ['$lastInboundChannel', '$lastOutboundChannel', '$lastChannel'], array('$connectors')
      ] };
      const canonical = { $filter: { input: { $map: { input: rawConnectors, as: 'route', in: {
        $switch: { branches: options.routes.map(entry => ({
          case: { $in: [{ $toUpper: text('$$route') }, entry.aliases] }, then: entry.route
        })), default: null }
      } } }, as: 'route', cond: { $ne: ['$$route', null] } } };
      const filters: Document[] = [options.scope, { archived: { $ne: true } }];
      if (options.phone) filters.push({ $or: [{ clientId: { $in: [...phoneClients] } },
        { currentPhone: options.phone }, { phones: options.phone }, { primaryPhone: options.phone }, { phoneNumbers: options.phone }] });
      const ranked = new Map<string, number>();
      for (const backend of backends) {
        const rows = await this.collection<SupportDialog>(backend, 'dialogs').aggregate<SupportDialog & { __listRank: Date }>([
          { $match: { $and: filters } },
          { $set: { __listRoutes: canonical } },
          { $set: { __listRoutes: { $cond: [{ $eq: [{ $size: '$__listRoutes' }, 0] }, [SupportConnectorRoute.LK_WEB_MESSENGER], '$__listRoutes'] } } },
          { $set: { __listAllowed: { $filter: { input: '$__listRoutes', as: 'route', cond: { $in: ['$$route', options.allowedRoutes] } } } } },
          { $match: { '__listAllowed.0': { $exists: true }, ...(options.connector ? { __listAllowed: options.connector } : {}) } },
          { $set: { __listPreferred: options.connector ?? { $arrayElemAt: ['$__listAllowed', 0] },
            __listRank: { $cond: [{ $gt: [date('$lastRankingMessageAt'), new Date(0)] }, date('$lastRankingMessageAt'),
              { $cond: [{ $and: [
                { $ne: [text({ $ifNull: ['$lastMessageSenderRole', '$lastMessageAuthorType'] }), ''] },
                { $not: [{ $in: [{ $toUpper: text({ $ifNull: ['$lastMessageSenderRole', '$lastMessageAuthorType'] }) }, ['SYSTEM', 'BOT', 'SERVICE']] }] }
              ] }, date('$lastMessageAt'), new Date(0)] }] } } },
          { $match: { __listRank: { $gt: new Date(0) }, $or: [{ isResolved: { $ne: true } },
            { $expr: { $gt: [{ $size: array('$pendingClientMessageIds') }, 0] } },
            { __listPreferred: { $ne: SupportConnectorRoute.PROMO_WEB_MESSENGER } }] } },
          { $sort: { __listRank: -1, id: 1 } }, { $limit: limit }, { $project: { _id: 0, id: 1, __listRank: 1 } }
        ], this.historyReadOptions(deadline)).toArray();
        for (const row of rows) ranked.set(row.id, Math.max(ranked.get(row.id) ?? 0, row.__listRank.getTime()));
      }
      return [...ranked].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).map(([id]) => id);
    } catch { throw new ServiceUnavailableException({ code: 'SUPPORT_DIALOG_LIST_UNAVAILABLE' }); }
  }

  async loadDialogListContexts(ids: string[], deadline: number,
    projectDialog: (dialog: SupportDialog) => unknown): Promise<SupportDialogListContext[]> {
    try {
      const unique = [...new Set(ids)];
      if (unique.length > 20000) throw new Error('Dialog context budget exceeded');
      if (!unique.length) return [];
      const backends = this.historyBackends(), dialogs = new Map<string, SupportDialog>();
      for (const backend of backends) {
        const copies = await this.collection<SupportDialog>(backend, 'dialogs').find({ id: { $in: unique } },
          { projection: { _id: 0 }, limit: unique.length + 1, ...this.historyReadOptions(deadline) }).toArray();
        if (copies.length > unique.length) throw new Error('Duplicate dialog records');
        for (const copy of copies) {
          const previous = dialogs.get(copy.id);
          if (previous && supportDialogHistoryBinding(previous) !== supportDialogHistoryBinding(copy)) throw new Error('Dialog authority disagrees');
          // A ranked prefix is safe only if every physical copy has the same
          // normalized list projection. Choosing the freshest divergent copy
          // here could invalidate the prefix selected by another store.
          if (previous && !isDeepStrictEqual(projectDialog(previous), projectDialog(copy))) throw new Error('Dialog list projection disagrees');
          if (!previous || this.resolveDialogTimestamp(copy) >= this.resolveDialogTimestamp(previous)) dialogs.set(copy.id, copy);
        }
      }
      const clientIds = [...new Set([...dialogs.values()].map(dialog => dialog.clientId))];
      const clients = await this.loadDialogSummaryClients(backends, clientIds, deadline);
      return [...dialogs.values()].map(dialog => ({ dialog, client: clients.get(dialog.clientId)?.value ?? null }));
    } catch { throw new ServiceUnavailableException({ code: 'SUPPORT_DIALOG_LIST_UNAVAILABLE' }); }
  }

  private async loadDialogSummaryClients(
    backends: SupportPersistenceBackendState[], clientIds: string[], deadline: number
  ): Promise<Map<string, { value: SupportDialogSummaryClient; timestamp: number }>> {
    const clients = new Map<string, { value: SupportDialogSummaryClient; timestamp: number }>();
    for (const backend of backends) {
      const copies = await this.collection<SupportClientProfile>(backend, 'clients').find({ id: { $in: clientIds } },
        { projection: { _id: 0, id: 1, displayName: 1, primaryPhone: 1, emails: 1, updatedAt: 1, createdAt: 1 },
          limit: clientIds.length + 1, ...this.historyReadOptions(deadline) }).toArray();
      if (copies.length > clientIds.length) throw new Error('Duplicate client records');
      for (const copy of copies) {
        const client = { id: copy.id, displayName: copy.displayName, primaryPhone: copy.primaryPhone, emails: copy.emails ?? [] };
        const timestamp = this.resolveClientTimestamp(copy);
        if (!clients.has(copy.id) || timestamp >= clients.get(copy.id)!.timestamp) clients.set(copy.id, { value: client, timestamp });
      }
    }
    return clients;
  }

  async findExportDialogIds(
    window: SupportDialogsExportWindow, includeService: boolean, deadline: number
  ): Promise<string[]> {
    const ids = new Set<string>();
    const candidateLimit = 20000; // Bound the subsequent exact-ID context lookup.
    try {
      const collections = this.exportMessageCollections(includeService);
      const searches = this.historyBackends().flatMap(backend => collections.map(collection =>
        this.collection(backend, collection).aggregate<{ _id: string }>([
          { $match: { dialogId: { $type: 'string', $ne: '' }, deleted: { $ne: true } } },
          ...this.exportMessageDateStages(window),
          { $group: { _id: '$dialogId' } },
          { $limit: candidateLimit + 1 }
        ], this.historyReadOptions(deadline)).toArray()
      ));
      for (const search of await Promise.allSettled(searches)) {
        if (search.status === 'rejected') throw search.reason;
        search.value.forEach(row => ids.add(row._id));
        if (ids.size > candidateLimit) {
          throw new Error('Export candidate budget exceeded');
        }
      }
      return [...ids];
    } catch {
      throw new ServiceUnavailableException({ code: 'SUPPORT_DIALOGS_EXPORT_UNAVAILABLE' });
    }
  }

  async *readExportMessages(
    dialogIds: string[], window: SupportDialogsExportWindow, includeService: boolean, deadline: number
  ): AsyncGenerator<SupportMessage> {
    if (!dialogIds.length) return;
    try {
      for (const backend of this.historyBackends()) {
        for (const collection of this.exportMessageCollections(includeService)) {
          const cursor = this.collection(backend, collection).aggregate<SupportMessage>([
            { $match: { dialogId: { $in: dialogIds }, deleted: { $ne: true } } },
            ...this.exportMessageDateStages(window),
            { $set: { createdAt: { $dateToString: {
              date: '$__exportCreatedAt', format: '%Y-%m-%dT%H:%M:%S.%LZ', timezone: 'UTC'
            } } } },
            { $project: { _id: 0, __exportCreatedAt: 0 } }
          ], { ...this.historyReadOptions(deadline), batchSize: 1000 });
          for await (const message of cursor) yield message;
        }
      }
    } catch {
      throw new ServiceUnavailableException({ code: 'SUPPORT_DIALOGS_EXPORT_UNAVAILABLE' });
    }
  }

  private exportMessageCollections(includeService: boolean): SupportPersistenceCollectionKey[] {
    return includeService ? ['messages', 'serviceMessages'] : ['messages'];
  }

  private exportMessageDateStages(window: SupportDialogsExportWindow): Document[] {
    return [
      { $set: { __exportCreatedAt: { $convert: {
        input: { $ifNull: ['$createdAt', '$createdTs'] }, to: 'date', onError: null, onNull: null
      } } } },
      { $match: { __exportCreatedAt: { $gte: window.fromInclusive, $lt: window.toExclusive } } }
    ];
  }

  async findHistoryMessages(
    dialog: SupportDialog, options: SupportHistoryPageOptions, deadline = performance.now() + 5000
  ): Promise<SupportMessage[]> {
    try {
      const limit = Math.max(1, Math.min(500, Math.floor(Number.isFinite(options.limit) ? options.limit : 100)));
      const query: Document = { dialogId: dialog.id, deleted: { $ne: true },
        $expr: { $in: [{ $toUpper: { $ifNull: ['$connector', { $ifNull: ['$channel', 'WEB'] }] } },
          [...new Set([...options.connectors, ...(options.connectorAliases ?? [])])]] },
        $and: [{ $or: [{ clientId: dialog.clientId }, { clientId: { $exists: false } }] }] };
      if (!options.includeService) {
        query.$and.push({ $or: [
          { direction: { $ne: 'SYSTEM' }, senderRole: { $ne: 'SYSTEM' }, authorType: { $ne: 'SYSTEM' }, kind: { $ne: 'SYSTEM' } },
          { senderName: { $regex: 'автоответ', $options: 'i' } }
        ] });
      }
      const dateFilter: Document = { $ne: null };
      const before = this.parseTimestamp(options.before);
      if (before > 0) dateFilter.$lt = new Date(before);
      const byId = new Map<string, TimestampedEntity<SupportMessage>>();
      for (const backend of this.historyBackends()) {
        // Conversion is confined to one indexed dialogId. It supports both the
        // legacy numeric createdTs and canonical ISO/BSON createdAt formats.
        const page = await this.collection<SupportMessage>(backend, 'messages').aggregate<SupportMessage>([
          { $match: query },
          { $addFields: { __historyCreatedAt: { $convert: {
            input: { $ifNull: ['$createdAt', '$createdTs'] }, to: 'date', onError: null, onNull: null
          } } } },
          { $match: { __historyCreatedAt: dateFilter } },
          { $sort: { __historyCreatedAt: -1, id: -1 } },
          { $limit: limit },
          { $set: { createdAt: { $dateToString: { date: '$__historyCreatedAt',
            format: '%Y-%m-%dT%H:%M:%S.%LZ', timezone: 'UTC' } } } },
          { $project: { _id: 0, __historyCreatedAt: 0 } }
        ], this.historyReadOptions(deadline)).toArray();
        for (const message of page) {
          if (message.dialogId !== dialog.id || (message.clientId && message.clientId !== dialog.clientId)) {
            throw new Error('History message ownership disagrees');
          }
          this.upsertByTimestamp(byId, message.id, message, this.resolveMessageTimestamp(message));
        }
      }
      return [...byId.values()].map(item => item.entity);
    } catch {
      throw new ServiceUnavailableException({ code: 'SUPPORT_HISTORY_UNAVAILABLE' });
    }
  }

  /** Preserve incoming messages, ownership, resolution and SLA on a racing read. */
  async markHistoryRead(dialog: SupportDialog, deadline = performance.now() + 5000): Promise<boolean> {
    try {
      const backends = this.historyBackends();
      const ownerKey = this.resolveBackendKeyForConnector(this.extractDialogPrimaryConnector(dialog));
      const raw = dialog as unknown as Record<string, unknown>;
      const filter: Document = {};
      for (const key of [...HISTORY_BINDING_FIELDS, 'unreadCount', 'updatedAt', 'lastMessageAt', 'pendingClientMessageIds']) {
        filter[key] = raw[key] === undefined ? { $exists: false } : raw[key];
      }
      // A historical dialog can still live in its old store. Prefer current
      // routing, then try the exact observed snapshot elsewhere without moving it.
      const ordered = [...backends].sort((a, b) => Number(b.config.key === ownerKey) - Number(a.config.key === ownerKey));
      for (const backend of ordered) {
        const result = await this.collection<SupportDialog>(backend, 'dialogs').updateOne(filter,
          { $set: { unreadCount: 0, hasUnreadMessages: false } }, this.historyReadOptions(deadline));
        if (result.matchedCount > 0) return true;
      }
      return false;
    } catch {
      throw new ServiceUnavailableException({ code: 'SUPPORT_HISTORY_UNAVAILABLE' });
    }
  }

  async findDialogIdsByPhone(
    normalizedPhone: string,
    options: SupportDialogPhoneLookupOptions = {}
  ): Promise<string[]> {
    const phone = this.normalizePhoneForLookup(normalizedPhone);
    if (!phone) {
      return [];
    }

    const activeBackends = this.getActiveBackends();
    if (activeBackends.length === 0) {
      return [];
    }

    const limit = Math.min(Math.max(Math.floor(options.limit ?? 100), 1), 300);
    const rankedByDialogId = new Map<string, number>();

    for (const backend of activeBackends) {
      const clientIds = (
        await this.collection<Pick<SupportClientProfile, 'id'>>(backend, 'clients')
          .find(
            { phones: phone },
            {
              projection: { _id: 0, id: 1 },
              limit
            }
          )
          .toArray()
      )
        .map((client) => String(client.id ?? '').trim())
        .filter((id) => id.length > 0);

      if (clientIds.length === 0) {
        continue;
      }

      const query: Document = {
        clientId: { $in: clientIds }
      };

      if (options.stationId) {
        query['stationId'] = String(options.stationId).trim();
      }
      if (options.connector) {
        query['connectors'] = options.connector;
      }

      const dialogs = await this.collection<
        Pick<SupportDialog, 'id' | 'updatedAt' | 'lastMessageAt' | 'createdAt'>
      >(backend, 'dialogs')
        .find(query, {
          projection: {
            _id: 0,
            id: 1,
            updatedAt: 1,
            lastMessageAt: 1,
            createdAt: 1
          },
          sort: { updatedAt: -1 },
          limit
        })
        .toArray();

      for (const dialog of dialogs) {
        const dialogId = String(dialog.id ?? '').trim();
        if (!dialogId) {
          continue;
        }
        const rank =
          this.parseTimestamp(dialog.updatedAt) ||
          this.parseTimestamp(dialog.lastMessageAt) ||
          this.parseTimestamp(dialog.createdAt);
        const existingRank = rankedByDialogId.get(dialogId) ?? 0;
        if (rank >= existingRank) {
          rankedByDialogId.set(dialogId, rank);
        }
      }
    }

    return Array.from(rankedByDialogId.entries())
      .sort((left, right) => right[1] - left[1])
      .slice(0, limit)
      .map((entry) => entry[0]);
  }

  async findClients(query: SupportClientLookupQuery): Promise<SupportClientProfile[]> {
    if (query.requireAllBackends) {
      const active = new Set(this.getActiveBackends().map((backend) => backend.config.key));
      if (this.backendConfigs.some((config) => config.uri && !active.has(config.key))) {
        throw new Error('Support identity lookup backend unavailable');
      }
    }
    const normalizedPhone = this.normalizePhoneForLookup(query.phone ?? '');
    const normalizedEmail = this.normalizeLookupEmail(query.email);
    const normalizedExternalUserId = this.normalizeLookupIdentity(query.externalUserId);
    const normalizedExternalChatId = this.normalizeLookupIdentity(query.externalChatId);
    const normalizedUsername = this.normalizeLookupIdentity(query.username);
    const connector = query.connector;

    if (
      !normalizedPhone &&
      !normalizedEmail &&
      !(connector && normalizedExternalUserId) &&
      !(connector && normalizedExternalChatId) &&
      !(connector && normalizedUsername)
    ) {
      return [];
    }

    const activeBackends = this.getActiveBackends();
    if (activeBackends.length === 0) {
      return [];
    }

    const limit = Math.min(Math.max(Math.floor(query.limit ?? 20), 1), 100);
    const clientsById = new Map<string, TimestampedEntity<SupportClientProfile>>();
    const strictBindings = new Map<string, string>();
    const checkStrictBinding = (client: SupportClientProfile): void => {
      const binding = JSON.stringify({
        authStatus: client.authStatus,
        primaryPhone: client.primaryPhone ?? null,
        phones: [...new Set(client.phones)].sort(),
        emails: [...new Set(client.emails)].sort(),
        identities: [...new Set(client.identities.map((identity) => JSON.stringify([
          identity.connector, identity.externalUserId ?? null, identity.externalChatId ?? null,
          identity.externalThreadId ?? null
        ])))].sort()
      });
      const previous = strictBindings.get(client.id);
      if (previous !== undefined && previous !== binding) {
        throw new Error('Support identity lookup snapshots conflict');
      }
      strictBindings.set(client.id, binding);
    };

    for (const backend of activeBackends) {
      const lookups: Array<Promise<SupportClientProfile[]>> = [];
      if (normalizedPhone) {
        lookups.push(
          this.collection<SupportClientProfile>(backend, 'clients')
            .find(
              { phones: normalizedPhone },
              { projection: { _id: 0 }, limit }
            )
            .toArray()
        );
      }
      if (normalizedEmail) {
        lookups.push(
          this.collection<SupportClientProfile>(backend, 'clients')
            .find(
              { emails: normalizedEmail },
              { projection: { _id: 0 }, limit }
            )
            .toArray()
        );
      }
      if (connector && normalizedExternalUserId) {
        lookups.push(
          this.collection<SupportClientProfile>(backend, 'clients')
            .find(
              {
                identities: {
                  $elemMatch: {
                    connector,
                    externalUserId: normalizedExternalUserId
                  }
                }
              },
              { projection: { _id: 0 }, limit }
            )
            .toArray()
        );
      }
      if (connector && normalizedExternalChatId) {
        lookups.push(
          this.collection<SupportClientProfile>(backend, 'clients')
            .find(
              {
                identities: {
                  $elemMatch: {
                    connector,
                    externalChatId: normalizedExternalChatId
                  }
                }
              },
              { projection: { _id: 0 }, limit }
            )
            .toArray()
        );
      }
      if (connector && normalizedUsername) {
        lookups.push(
          this.collection<SupportClientProfile>(backend, 'clients')
            .find(
              {
                identities: {
                  $elemMatch: {
                    connector,
                    username: normalizedUsername
                  }
                }
              },
              { projection: { _id: 0 }, limit }
            )
            .toArray()
        );
      }

      if (lookups.length === 0) {
        continue;
      }

      const lookupResults = await Promise.all(lookups);
      for (const clients of lookupResults) {
        for (const client of clients) {
          if (query.requireAllBackends) checkStrictBinding(client);
          this.upsertByTimestamp(
            clientsById,
            client.id,
            client,
            this.resolveClientTimestamp(client)
          );
        }
      }
    }

    if (query.requireAllBackends && clientsById.size > 0) {
      // A divergent copy may not match the original identity query at all. Read
      // every discovered ID across all backends before selecting one full profile.
      const ids = [...clientsById.keys()];
      for (const backend of activeBackends) {
        const copies = await this.collection<SupportClientProfile>(backend, 'clients')
          .find({ id: { $in: ids } }, { projection: { _id: 0 } }).toArray();
        for (const copy of copies) checkStrictBinding(copy);
      }
    }

    return Array.from(clientsById.values())
      .map((item) => item.entity)
      .sort((left, right) => {
        const createdDiff =
          this.parseTimestamp(left.createdAt) - this.parseTimestamp(right.createdAt);
        if (createdDiff !== 0) {
          return createdDiff;
        }
        return this.resolveClientTimestamp(left) - this.resolveClientTimestamp(right);
      })
      .slice(0, limit);
  }

  async findDialogsByClientId(clientId: string, limit = 50): Promise<SupportDialog[]> {
    const normalizedClientId = String(clientId ?? '').trim();
    if (!normalizedClientId) {
      return [];
    }

    const activeBackends = this.getActiveBackends();
    if (activeBackends.length === 0) {
      return [];
    }

    const normalizedLimit = Math.min(Math.max(Math.floor(limit), 1), 200);
    const dialogsById = new Map<string, TimestampedEntity<SupportDialog>>();

    for (const backend of activeBackends) {
      const dialogs = await this.collection<SupportDialog>(backend, 'dialogs')
        .find(
          { clientId: normalizedClientId },
          {
            projection: { _id: 0 },
            sort: { updatedAt: -1 },
            limit: normalizedLimit
          }
        )
        .toArray();

      for (const dialog of dialogs) {
        this.upsertByTimestamp(
          dialogsById,
          dialog.id,
          dialog,
          this.resolveDialogTimestamp(dialog)
        );
      }
    }

    return Array.from(dialogsById.values())
      .map((item) => item.entity)
      .sort((left, right) => this.resolveDialogTimestamp(right) - this.resolveDialogTimestamp(left))
      .slice(0, normalizedLimit);
  }

  persistClient(client: SupportClientProfile): void {
    this.fireAndForget(async () => {
      const activeBackends = this.getActiveBackends();
      await Promise.all(
        activeBackends.map((backend) =>
          this.collection<SupportClientProfile>(backend, 'clients').updateOne(
            { id: client.id },
            { $set: client },
            { upsert: true }
          )
        )
      );
    }, 'persistClient');
  }

  deleteClient(id: string): void {
    this.fireAndForget(async () => {
      const activeBackends = this.getActiveBackends();
      await Promise.all(
        activeBackends.map((backend) =>
          this.collection<SupportClientProfile>(backend, 'clients').deleteOne({ id })
        )
      );
    }, 'deleteClient');
  }

  persistDialog(dialog: SupportDialog): void {
    this.fireAndForget(async () => {
      const target = this.resolveTargetBackendForDialog(dialog);
      if (!target) {
        return;
      }

      await this.collection<SupportDialog>(target, 'dialogs').updateOne(
        { id: dialog.id },
        { $set: dialog },
        { upsert: true }
      );

      await this.deleteFromOtherBackends(target.config.key, 'dialogs', dialog.id);
    }, 'persistDialog');
  }

  deleteDialog(id: string): void {
    this.fireAndForget(async () => {
      const activeBackends = this.getActiveBackends();
      await Promise.all(
        activeBackends.map((backend) =>
          this.collection<SupportDialog>(backend, 'dialogs').deleteOne({ id })
        )
      );
    }, 'deleteDialog');
  }

  storeVivaCallback(
    binding: VivaCallbackBinding,
    recipient: SupportClientLookupQuery,
    prepare: (client: SupportClientProfile, existing: SupportDialog) => SupportIngestEventResult & {
      message: SupportMessage; serviceMessage: boolean;
    },
    readOnly: boolean
  ): Promise<{ result: SupportIngestEventResult; replay: boolean }> {
    if (readOnly) return this.commitVivaCallback(binding, recipient, prepare, true);
    // ConflictException is only raised by pre-write binding checks. It must still drain.
    return this.trackedLegacyMax(() => this.commitVivaCallback(binding, recipient, prepare, false),
      error => !(error instanceof ConflictException));
  }

  private async commitVivaCallback(
    binding: VivaCallbackBinding,
    recipient: SupportClientLookupQuery,
    prepare: (client: SupportClientProfile, existing: SupportDialog) => SupportIngestEventResult & {
      message: SupportMessage; serviceMessage: boolean;
    },
    readOnly: boolean
  ): Promise<{ result: SupportIngestEventResult; replay: boolean }> {
    const connector = SupportConnectorRoute.MAX_BOT;
    const target = this.getBackendState(this.resolveBackendKeyForConnector(connector));
    if (!target?.client || !target.db) {
      throw new ServiceUnavailableException({ code: 'C06_PERSISTENCE_UNAVAILABLE' });
    }
    const receipts = target.db.collection<{
      _id: string; wireSha256: string; eventSha256: string; clientId: string; dialogId: string;
      messageId: string; serviceMessage: boolean; canReplyToClient: boolean; outboxId?: string;
    }>('support_viva_callback_receipts_v1');
    const clients = this.collection<SupportClientProfile>(target, 'clients');
    const dialogs = this.collection<SupportDialog>(target, 'dialogs');
    const messages = (service: boolean) => this.collection<SupportMessage>(target, service ? 'serviceMessages' : 'messages');
    const outbox = this.collection<SupportOutboxCommand>(target, 'outbox');
    const session = target.client.startSession();
    const read = { session, projection: { _id: 0 } };
    const unavailable = () => new ServiceUnavailableException({ code: 'C06_COMMIT_UNCONFIRMED' });
    try {
      return await session.withTransaction(async () => {
        const prior = await receipts.findOne({ _id: binding.receiptId }, { session });
        if (prior) {
          if (prior.wireSha256 !== binding.wireSha256 || prior.eventSha256 !== binding.eventSha256) {
            throw new ConflictException({ code: 'C06_ORIGINAL_BINDING_MISMATCH' });
          }
          const client = await clients.findOne({ id: prior.clientId }, read);
          const dialog = await dialogs.findOne({ id: prior.dialogId, clientId: prior.clientId }, read);
          const message = await messages(prior.serviceMessage).findOne({
            id: prior.messageId, clientId: prior.clientId, dialogId: prior.dialogId, connector
          }, read);
          const command = prior.outboxId ? await outbox.findOne({
            id: prior.outboxId, clientId: prior.clientId, dialogId: prior.dialogId, connector
          }, read) : undefined;
          if (!client || !dialog || !message || (prior.outboxId && !command)) throw unavailable();
          return { replay: true, result: {
            client, dialog, message, outbox: command ?? undefined, canReplyToClient: prior.canReplyToClient,
            durableReceipt: { id: binding.receiptId, state: 'STORED', delivery: command ? 'QUEUED' : 'NOT_REQUESTED' }
          } };
        }
        if (readOnly) throw unavailable();
        const recipientBinding = {
          connector,
          ...(recipient.externalUserId ? { externalUserId: recipient.externalUserId } : {}),
          ...(recipient.externalChatId ? { externalChatId: recipient.externalChatId } : {})
        };
        const candidates = await clients.find({
          identities: { $elemMatch: recipientBinding },
          ...(recipient.phone ? { phones: recipient.phone } : {}),
          ...(recipient.email ? { emails: recipient.email } : {})
        }, { ...read, limit: 2 }).toArray();
        if (candidates.length !== 1) throw new ConflictException({ code: 'C06_RECIPIENT_UNVERIFIED' });
        const client = candidates[0];
        const bindings: Document[] = [
          ...(recipient.phone ? [{ phones: recipient.phone }] : []),
          ...(recipient.email ? [{ emails: recipient.email }] : []),
          ...(recipient.externalUserId ? [{ identities: { $elemMatch: { connector, externalUserId: recipient.externalUserId } } }] : []),
          ...(recipient.externalChatId ? [{ identities: { $elemMatch: { connector, externalChatId: recipient.externalChatId } } }] : [])
        ];
        if (await clients.findOne({ id: { $ne: client.id }, $or: bindings }, read)) {
          throw new ConflictException({ code: 'C06_RECIPIENT_UNVERIFIED' });
        }
        const open = await dialogs.find({
          clientId: client.id, status: SupportDialogStatus.OPEN, connectors: connector
        }, { ...read, limit: 2 }).toArray();
        if (open.length !== 1 || this.extractDialogPrimaryConnector(open[0]) !== connector) {
          throw new ConflictException({ code: 'C06_DIALOG_UNVERIFIED' });
        }
        const { serviceMessage, ...result } = prepare(client, open[0]);
        const { dialog, message } = result;
        // Match the existing MAX enqueue document exactly, including absent optionals.
        const command: SupportOutboxCommand | undefined = result.outbox && JSON.parse(JSON.stringify({
          ...result.outbox,
          ...(maxOutboxMode() === 'receipt-v1' ? {
            meta: { ...result.outbox.meta, maxOutboxProtocol: MAX_RECEIPT_PROTOCOL }
          } : {})
        }));
        const deliveryBindings = [
          ...(command?.targetExternalUserId ? [{ identities: {
            $elemMatch: { connector, externalUserId: command.targetExternalUserId }
          } }] : []),
          ...(command?.targetExternalChatId ? [{ identities: {
            $elemMatch: { connector, externalChatId: command.targetExternalChatId }
          } }] : [])
        ];
        if (deliveryBindings.length && await clients.findOne({ id: { $ne: client.id }, $or: deliveryBindings }, read)) {
          throw new ConflictException({ code: 'C06_DELIVERY_TARGET_UNVERIFIED' });
        }
        const claim = await receipts.insertOne({
          _id: binding.receiptId, wireSha256: binding.wireSha256, eventSha256: binding.eventSha256,
          clientId: client.id, dialogId: dialog.id, messageId: message.id, serviceMessage,
          canReplyToClient: result.canReplyToClient, outboxId: command?.id
        }, { session });
        if (!claim.acknowledged) throw unavailable();
        const dialogWrite = await dialogs.updateOne({ id: dialog.id }, { $set: dialog }, { session, upsert: true });
        if (!dialogWrite.acknowledged || dialogWrite.matchedCount + dialogWrite.upsertedCount !== 1) throw unavailable();
        if (!(await messages(serviceMessage).insertOne({ ...message }, { session, ignoreUndefined: true })).acknowledged) throw unavailable();
        if (command && !(await outbox.insertOne({ ...command }, { session })).acknowledged) throw unavailable();
        return { replay: false, result: {
          ...result, outbox: command,
          durableReceipt: { id: binding.receiptId, state: 'STORED', delivery: command ? 'QUEUED' : 'NOT_REQUESTED' }
        } };
      }, {
        readPreference: 'primary', readConcern: { level: 'snapshot' },
        writeConcern: { w: 'majority', j: true }, timeoutMS: 8000
      });
    } catch (error) {
      if (error instanceof ConflictException) throw error;
      // A lost ACK permits only a lookup on the dedicated receipt path.
      throw unavailable();
    } finally {
      await session.endSession();
    }
  }

  persistMessage(message: SupportMessage): void {
    this.fireAndForget(async () => {
      const target = this.resolveTargetBackendForConnector(message.connector);
      if (!target) {
        return;
      }

      await this.collection<SupportMessage>(target, 'messages').updateOne(
        { id: message.id },
        { $set: message },
        { upsert: true }
      );

      await this.deleteFromOtherBackends(target.config.key, 'messages', message.id);
    }, 'persistMessage');
  }

  persistServiceMessage(message: SupportMessage): void {
    this.fireAndForget(async () => {
      const target = this.resolveTargetBackendForConnector(message.connector);
      if (!target) {
        return;
      }

      await this.collection<SupportMessage>(target, 'serviceMessages').updateOne(
        { id: message.id },
        { $set: message },
        { upsert: true }
      );

      await this.deleteFromOtherBackends(target.config.key, 'serviceMessages', message.id);
    }, 'persistServiceMessage');
  }

  async findServiceMessages(
    dialogId: string,
    options: SupportServiceMessagesLookupOptions = {}
  ): Promise<SupportMessage[]> {
    const normalizedDialogId = String(dialogId ?? '').trim();
    if (!normalizedDialogId) {
      return [];
    }

    const activeBackends = options.deadline === undefined ? this.getActiveBackends() : this.historyBackends();
    if (activeBackends.length === 0) {
      return [];
    }

    const limit = Math.min(Math.max(Math.floor(options.limit ?? 100), 1), 300);
    const beforeTs = this.parseTimestamp(options.before);
    const byId = new Map<string, TimestampedEntity<SupportMessage>>();

    for (const backend of activeBackends) {
      const items = await this.collection<SupportMessage>(backend, 'serviceMessages')
        .find(
          { dialogId: normalizedDialogId },
          {
            projection: { _id: 0 },
            sort: { createdAt: -1 },
            limit,
            ...(options.deadline === undefined ? {} : this.historyReadOptions(options.deadline))
          }
        )
        .toArray();

      for (const message of items) {
        if (!this.isServiceMessage(message)) {
          continue;
        }
        if (
          beforeTs > 0 &&
          this.resolveMessageTimestamp(message) >= beforeTs
        ) {
          continue;
        }
        this.upsertByTimestamp(
          byId,
          message.id,
          message,
          this.resolveMessageTimestamp(message)
        );
      }
    }

    const sorted = Array.from(byId.values())
      .map((item) => item.entity)
      .sort(
        (left, right) =>
          this.resolveMessageTimestamp(left) - this.resolveMessageTimestamp(right)
      );

    return sorted.length <= limit ? sorted : sorted.slice(sorted.length - limit);
  }

  persistResponseMetric(metric: SupportResponseMetric): void {
    this.fireAndForget(async () => {
      const target = this.resolveTargetBackendForConnector(metric.connector);
      if (!target) {
        return;
      }

      await this.collection<SupportResponseMetric>(target, 'responseMetrics').updateOne(
        { id: metric.id },
        { $set: metric },
        { upsert: true }
      );

      await this.deleteFromOtherBackends(target.config.key, 'responseMetrics', metric.id);
    }, 'persistResponseMetric');
  }

  legacyMaxCustodyDiagnostics() {
    return { pendingWrites: this.legacyMaxWrites.size, writeFailures: this.legacyMaxWriteFailures };
  }

  private trackedLegacyMax<T>(action: () => Promise<T>, failed: (error: unknown) => boolean = () => true): Promise<T> {
    if (this.legacyMaxClosing) return Promise.reject(missingMaxStore());
    const pending = Promise.resolve().then(action);
    this.legacyMaxWrites.add(pending);
    void pending.then(() => this.legacyMaxWrites.delete(pending), (error) => {
      this.legacyMaxWrites.delete(pending);
      if (failed(error)) this.legacyMaxWriteFailures++;
    });
    return pending;
  }

  private legacyMaxStore(connector: SupportConnectorRoute) {
    const owner = this.getBackendState(this.resolveBackendKeyForConnector(connector));
    if (!owner?.db) throw missingMaxStore();
    return { owner, collection: this.collection<SupportOutboxCommand>(owner, 'outbox') };
  }

  /** Source/operator API only: no HTTP import route, startup import or automatic provider dispatch. */
  async importLegacyMaxCustody(bytes: Buffer, manifest: LegacyMaxImportManifest) {
    if (maxOutboxMode() !== 'legacy') throw new ConflictException({ code: 'MAX_OUTBOX_LEGACY_MODE_REQUIRED' });
    const rows = validateLegacyMaxSnapshot(bytes, manifest);
    // Validate every target before the first write. Never fall back to a different backend.
    for (const row of rows) {
      const { owner, collection } = this.legacyMaxStore(row.connector);
      const actual = createHash('sha256').update(JSON.stringify({
        hosts: owner.client!.options.hosts!.map(value => value.toString()),
        db: owner.db!.databaseName, collection: collection.collectionName
      })).digest('hex');
      if (actual !== manifest.targetFingerprint) throw new ConflictException({ code: 'LEGACY_MAX_IMPORT_TARGET_MISMATCH' });
    }
    return this.trackedLegacyMax(async () => {
      for (const row of rows) await new LegacyMaxCustodyStore(this.legacyMaxStore(row.connector).collection)
        .importHeld(row, manifest.snapshotSha256);
      return { imported: rows.length, snapshotSha256: manifest.snapshotSha256, automaticReplay: false };
    });
  }

  persistOutboxCommand(command: SupportOutboxCommand, operation: LegacyMaxTransition, previous?: SupportOutboxCommand): Promise<SupportOutboxCommand>;
  persistOutboxCommand(command: SupportOutboxCommand): void;
  persistOutboxCommand(command: SupportOutboxCommand, operation?: LegacyMaxTransition,
    previous?: SupportOutboxCommand): void | Promise<SupportOutboxCommand> {
    if (isMaxConnector(command.connector) && maxOutboxMode() === 'legacy') {
      const snapshot = structuredClone(command);
      if (operation) return this.trackedLegacyMax(() =>
        new LegacyMaxCustodyStore(this.legacyMaxStore(snapshot.connector).collection).transition(snapshot, operation, previous));
      // Old reconciliation callers may move client/dialog metadata, never restore stale delivery state.
      void this.trackedLegacyMax(() => new LegacyMaxCustodyStore(this.legacyMaxStore(snapshot.connector).collection)
        .metadata(snapshot)).catch(() => this.logger.error('LEGACY_MAX_METADATA_WRITE_UNKNOWN'));
      return;
    }
    if (isMaxConnector(command.connector) && maxOutboxMode() === 'receipt-v1') {
      if (operation === 'enqueue') return this.enqueueMaxOutbox(command);
      if (operation) throw new ConflictException({ code: 'LEGACY_MAX_CUSTODY_MODE_REQUIRED' });
      // Reconciliation snapshots may move identifiers, never enqueue or resurrect delivery state.
      const snapshot = structuredClone(command);
      void this.trackedLegacyMax(() => this.collection<SupportOutboxCommand>(this.maxBackend(), 'outbox')
        .updateOne({ id: snapshot.id, connector: snapshot.connector, ...maxOutboxEligible() },
          { $set: { clientId: snapshot.clientId, dialogId: snapshot.dialogId } },
          { writeConcern: { w: 'majority', j: true }, timeoutMS: MAX_OUTBOX_TIMEOUT_MS }))
        .catch(() => this.logger.error('MAX_OUTBOX_METADATA_WRITE_UNCONFIRMED'));
      return;
    }
    if (operation) throw new ConflictException({ code: 'LEGACY_MAX_CUSTODY_MODE_REQUIRED' });
    supportDiagnostics.observe(command, 'max_outbox', { code: 'OUTCOME_UNKNOWN', connector: command.connector,
      outboxRef: supportDiagnostics.ref('outbox', command.id), leaseAttempt: command.attempts, outcome: 'outcome_unknown' });
    this.fireAndForget(async () => {
      const target = this.resolveTargetBackendForConnector(command.connector);
      if (!target) {
        return;
      }

      const diagnosticWriteResult = await this.collection<SupportOutboxCommand>(target, 'outbox').updateOne(
        { id: command.id }, { $set: command }, { upsert: true }
      );

      await this.deleteFromOtherBackends(target.config.key, 'outbox', command.id);
      supportDiagnostics.observe(command, 'max_outbox', { eventKind: 'operation_result', connector: command.connector,
        code: diagnosticWriteResult.acknowledged === true ? 'DB_ACK' : 'DB_UNACKNOWLEDGED', acknowledged: diagnosticWriteResult.acknowledged === true,
        matchedCount: diagnosticWriteResult.matchedCount, modifiedCount: diagnosticWriteResult.modifiedCount,
        outboxRef: supportDiagnostics.ref('outbox', command.id), outcome: diagnosticWriteResult.acknowledged === true ? 'acknowledged' : 'outcome_unknown' });
    }, 'persistOutboxCommand');
  }

  private maxBackend(): SupportPersistenceBackendState {
    if (maxOutboxMode() !== 'receipt-v1') {
      throw new ConflictException({ code: 'MAX_OUTBOX_RECEIPT_MODE_DISABLED' });
    }
    const key = this.resolveBackendKeyForConnector(SupportConnectorRoute.MAX_BOT);
    const target = this.getBackendState(key);
    // Never fall back to a different queue authority during a backend outage.
    if (!target?.db) return missingMaxStore();
    return target;
  }

  private maxStore(): MaxOutboxStore {
    return new MaxOutboxStore(this.collection<SupportOutboxCommand>(this.maxBackend(), 'outbox'));
  }

  enqueueMaxOutbox(command: SupportOutboxCommand): Promise<SupportOutboxCommand> {
    const snapshot = structuredClone(command);
    return this.trackedLegacyMax(() => this.maxOperation(() => this.maxStore().enqueue(snapshot)));
  }

  getMaxOutboxHealth(connector: SupportConnectorRoute) {
    return this.maxOperation(() => this.maxStore().health(connector));
  }

  pullMaxOutbox(connector: SupportConnectorRoute, limit: number, leaseSec: number) {
    const store = this.maxStore();
    return this.maxOperation(() => store.pull(connector, limit, leaseSec));
  }

  async hasMaxOutbox(id: string): Promise<boolean> {
    const target = this.maxBackend();
    return this.maxOperation(async () => !!await this.collection<SupportOutboxCommand>(target, 'outbox').findOne({ id, ...maxOutboxEligible(),
      connector: { $in: [SupportConnectorRoute.MAX_BOT, SupportConnectorRoute.MAX_ACADEMY_BOT] } },
    { projection: { _id: 1 }, timeoutMS: MAX_OUTBOX_TIMEOUT_MS }));
  }

  acceptMaxReceipt(id: string, kind: 'ack' | 'fail', body: MaxReceipt) {
    const store = this.maxStore();
    return this.maxOperation(() => store.receipt(id, kind, body));
  }

  private async maxOperation<T>(operation: () => Promise<T>): Promise<T> {
    try { return await operation(); }
    catch (error) {
      if (error instanceof MongoOperationTimeoutError) {
        throw new ServiceUnavailableException({ code: 'MAX_OUTBOX_OPERATION_TIMEOUT' });
      }
      throw error;
    }
  }

  private buildBackendConfigs(): SupportPersistenceBackendConfig[] {
    const primaryUri = this.supportMongoUri ?? this.fallbackMongoUri;
    const primaryDbName = this.resolvePrimaryDbName();
    const webUri = this.supportWebMongoUri ?? this.gamesMongoUri ?? primaryUri;
    const webDbName = this.resolveWebDbName(primaryDbName);

    const primary: SupportPersistenceBackendConfig = {
      key: 'primary',
      uri: primaryUri,
      dbName: primaryDbName,
      collections: this.primaryCollections
    };

    const configs: SupportPersistenceBackendConfig[] = [primary];

    if (
      webUri &&
      webDbName &&
      (
        Boolean(this.supportWebMongoUri) ||
        Boolean(this.supportWebMongoDb) ||
        Boolean(this.gamesMongoUri) ||
        Boolean(this.gamesMongoDb) ||
        webDbName !== primaryDbName
      )
    ) {
      configs.push({
        key: 'web',
        uri: webUri,
        dbName: webDbName,
        collections: {
          clients:
            this.readEnv('SUPPORT_WEB_CLIENTS_COLLECTION') ?? this.primaryCollections.clients,
          dialogs:
            this.readEnv('SUPPORT_WEB_DIALOGS_COLLECTION') ?? this.primaryCollections.dialogs,
          messages:
            this.readEnv('SUPPORT_WEB_MESSAGES_COLLECTION') ?? this.primaryCollections.messages,
          serviceMessages:
            this.readEnv('SUPPORT_WEB_SERVICE_MESSAGES_COLLECTION') ??
            this.primaryCollections.serviceMessages,
          responseMetrics:
            this.readEnv('SUPPORT_WEB_RESPONSE_METRICS_COLLECTION') ??
            this.primaryCollections.responseMetrics,
          outbox:
            this.readEnv('SUPPORT_WEB_OUTBOX_COLLECTION') ?? this.primaryCollections.outbox
        }
      });
    }

    if (this.supportMaxMongoDb) {
      configs.push({
        key: 'max',
        uri: this.supportMaxMongoUri ?? primaryUri,
        dbName: this.supportMaxMongoDb,
        collections: {
          clients:
            this.readEnv('SUPPORT_MAX_CLIENTS_COLLECTION') ?? this.primaryCollections.clients,
          dialogs:
            this.readEnv('SUPPORT_MAX_DIALOGS_COLLECTION') ?? this.primaryCollections.dialogs,
          messages:
            this.readEnv('SUPPORT_MAX_MESSAGES_COLLECTION') ?? this.primaryCollections.messages,
          serviceMessages:
            this.readEnv('SUPPORT_MAX_SERVICE_MESSAGES_COLLECTION') ??
            this.primaryCollections.serviceMessages,
          responseMetrics:
            this.readEnv('SUPPORT_MAX_RESPONSE_METRICS_COLLECTION') ??
            this.primaryCollections.responseMetrics,
          outbox:
            this.readEnv('SUPPORT_MAX_OUTBOX_COLLECTION') ?? this.primaryCollections.outbox
        }
      });
    }

    return configs;
  }

  private normalizePhoneForLookup(rawPhone: string): string | undefined {
    const digits = String(rawPhone ?? '').replace(/\D+/g, '');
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

  private normalizeLookupEmail(rawEmail?: string): string | undefined {
    const value = String(rawEmail ?? '').trim().toLowerCase();
    return value || undefined;
  }

  private normalizeLookupIdentity(rawValue?: string): string | undefined {
    const value = String(rawValue ?? '').trim();
    return value || undefined;
  }

  private resolvePrimaryDbName(): string {
    if (this.supportMongoDb) {
      return this.supportMongoDb;
    }

    const fallback = String(this.fallbackMongoDb ?? '').trim();
    if (!fallback) {
      return DEFAULT_DIALOGS_MONGODB_DB;
    }

    const normalized = fallback.toLowerCase();
    if (['ph_admin', 'admin', 'games', 'games_chat'].includes(normalized)) {
      return DEFAULT_DIALOGS_MONGODB_DB;
    }

    return fallback;
  }

  private resolveWebDbName(primaryDbName: string): string {
    const explicit = String(this.supportWebMongoDb ?? '').trim();
    if (explicit) {
      return explicit;
    }

    const gamesDb = String(this.gamesMongoDb ?? '').trim();
    if (gamesDb) {
      return gamesDb;
    }

    return primaryDbName === 'games' ? primaryDbName : 'games';
  }

  private getBackendState(key: SupportPersistenceBackendKey):
    | SupportPersistenceBackendState
    | undefined {
    return this.backendStates.get(key);
  }

  private getActiveBackends(): SupportPersistenceBackendState[] {
    return Array.from(this.backendStates.values()).filter((state) => Boolean(state.db));
  }

  private hasActiveBackend(key: SupportPersistenceBackendKey): boolean {
    return Boolean(this.getBackendState(key)?.db);
  }

  private resolveTargetBackendForDialog(
    dialog: SupportDialog
  ): SupportPersistenceBackendState | undefined {
    const connector = this.extractDialogPrimaryConnector(dialog);
    return this.resolveTargetBackendForConnector(connector);
  }

  private resolveTargetBackendForConnector(
    connector?: SupportConnectorRoute
  ): SupportPersistenceBackendState | undefined {
    const preferredKey = this.resolveBackendKeyForConnector(connector);

    const preferred = this.getBackendState(preferredKey);
    if (preferred?.db) {
      return preferred;
    }

    const primary = this.getBackendState('primary');
    if (primary?.db) {
      return primary;
    }

    return this.getActiveBackends()[0];
  }

  private resolveBackendKeyForConnector(
    connector?: SupportConnectorRoute
  ): SupportPersistenceBackendKey {
    if (
      (connector === SupportConnectorRoute.LK_WEB_MESSENGER ||
        connector === SupportConnectorRoute.LK_ACADEMY_WEB_MESSENGER ||
        connector === SupportConnectorRoute.PROMO_WEB_MESSENGER) &&
      this.backendConfigs.some((config) => config.key === 'web')
    ) {
      return 'web';
    }

    if (
      (connector === SupportConnectorRoute.MAX_BOT ||
        connector === SupportConnectorRoute.MAX_ACADEMY_BOT) &&
      this.backendConfigs.some((config) => config.key === 'max')
    ) {
      return 'max';
    }

    return 'primary';
  }

  private resolveLoadBackendKeyForConnector(
    connector?: SupportConnectorRoute
  ): SupportPersistenceBackendKey {
    const preferred = this.resolveBackendKeyForConnector(connector);
    if (this.hasActiveBackend(preferred)) {
      return preferred;
    }
    if (this.hasActiveBackend('primary')) {
      return 'primary';
    }
    return preferred;
  }

  private shouldIncludeDialogForBackend(
    dialog: SupportDialog,
    backendKey: SupportPersistenceBackendKey
  ): boolean {
    if (backendKey === 'primary') {
      return true;
    }

    const connector = this.extractDialogPrimaryConnector(dialog);
    if (!connector) {
      return true;
    }
    return this.resolveLoadBackendKeyForConnector(connector) === backendKey;
  }

  private shouldIncludeMessageForBackend(
    message: SupportMessage,
    backendKey: SupportPersistenceBackendKey
  ): boolean {
    if (backendKey === 'primary') {
      return true;
    }

    const rawMessage = message as unknown as Record<string, unknown>;
    const resolvedConnector =
      this.normalizeConnector(message.connector) ??
      this.normalizeConnector(rawMessage['channel']);

    if (!resolvedConnector) {
      return true;
    }

    return this.resolveLoadBackendKeyForConnector(resolvedConnector) === backendKey;
  }

  private shouldIncludeResponseMetricForBackend(
    metric: SupportResponseMetric,
    backendKey: SupportPersistenceBackendKey
  ): boolean {
    if (backendKey === 'primary') {
      return true;
    }

    const resolvedConnector = this.normalizeConnector(metric.connector);
    if (!resolvedConnector) {
      return true;
    }

    return this.resolveLoadBackendKeyForConnector(resolvedConnector) === backendKey;
  }

  private shouldIncludeOutboxForBackend(
    command: SupportOutboxCommand,
    backendKey: SupportPersistenceBackendKey
  ): boolean {
    if (backendKey === 'primary') {
      return true;
    }

    const resolvedConnector = this.normalizeConnector(command.connector);
    if (!resolvedConnector) {
      return true;
    }

    return this.resolveLoadBackendKeyForConnector(resolvedConnector) === backendKey;
  }

  private extractDialogPrimaryConnector(dialog: SupportDialog): SupportConnectorRoute | undefined {
    const rawDialog = dialog as unknown as Record<string, unknown>;
    const candidates: unknown[] = [
      dialog.lastInboundConnector,
      dialog.lastReplyConnector,
      rawDialog['lastInboundChannel'],
      rawDialog['lastOutboundChannel'],
      rawDialog['lastChannel']
    ];

    if (Array.isArray(dialog.connectors)) {
      candidates.push(...dialog.connectors);
    }

    const channels = rawDialog['channels'];
    if (Array.isArray(channels)) {
      candidates.push(...channels);
    }

    for (const candidate of candidates) {
      const normalized = this.normalizeConnector(candidate);
      if (normalized) {
        return normalized;
      }
    }

    return undefined;
  }

  private normalizeConnector(rawConnector: unknown): SupportConnectorRoute | undefined {
    const normalized = String(rawConnector ?? '').trim().toUpperCase();
    if (!normalized) {
      return undefined;
    }

    if (['LK_WEB_MESSENGER', 'WEB', 'WEB_LK', 'LK_WEB', 'LK', 'WIDGET'].includes(normalized)) {
      return SupportConnectorRoute.LK_WEB_MESSENGER;
    }
    if (
      [
        'LK_ACADEMY_WEB_MESSENGER',
        'LK_ACADEMY',
        'ACADEMY_WEB',
        'ACADEMY_LK',
        'AF_LK',
        'AB_LK'
      ].includes(normalized)
    ) {
      return SupportConnectorRoute.LK_ACADEMY_WEB_MESSENGER;
    }
    if (
      [
        'PROMO_WEB_MESSENGER',
        'PROMO_WEB',
        'WEB_PROMO',
        'PROMO_WIDGET',
        'SITE_WIDGET',
        'PROMO'
      ].includes(normalized)
    ) {
      return SupportConnectorRoute.PROMO_WEB_MESSENGER;
    }
    if (['TG_BOT', 'TG', 'TELEGRAM'].includes(normalized)) {
      return SupportConnectorRoute.TG_BOT;
    }
    if (['MAX_BOT', 'MAX'].includes(normalized)) {
      return SupportConnectorRoute.MAX_BOT;
    }
    if (
      ['MAX_ACADEMY_BOT', 'MAX_ACADEMY', 'ACADEMY_MAX_BOT', 'AF_MAX_BOT', 'AB_MAX_BOT'].includes(
        normalized
      )
    ) {
      return SupportConnectorRoute.MAX_ACADEMY_BOT;
    }
    if (['EMAIL', 'MAIL'].includes(normalized)) {
      return SupportConnectorRoute.EMAIL;
    }
    if (['PHONE_CALL', 'CALL', 'PHONE'].includes(normalized)) {
      return SupportConnectorRoute.PHONE_CALL;
    }
    if (['BITRIX', 'BITRIX24'].includes(normalized)) {
      return SupportConnectorRoute.BITRIX;
    }

    return undefined;
  }

  private collection<T extends Document>(
    backend: SupportPersistenceBackendState,
    key: SupportPersistenceCollectionKey
  ): Collection<T> {
    if (!backend.db) {
      throw new Error(`MongoDB backend ${backend.config.key} is not initialized`);
    }
    return backend.db.collection<T>(backend.config.collections[key]);
  }

  private async ensureIndexes(backend: SupportPersistenceBackendState): Promise<void> {
    await Promise.all([
      ensureMongoIndex(this.collection<SupportClientProfile>(backend, 'clients'),
        { id: 1 },
        { unique: true }
      ),
      ensureMongoIndex(this.collection<SupportClientProfile>(backend, 'clients'), { phones: 1 }),
      ensureMongoIndex(this.collection<SupportClientProfile>(backend, 'clients'), { emails: 1 }),
      ensureMongoIndex(this.collection<SupportClientProfile>(backend, 'clients'),
        { 'identities.connector': 1, 'identities.externalUserId': 1 }
      ),
      ensureMongoIndex(this.collection<SupportClientProfile>(backend, 'clients'),
        { 'identities.connector': 1, 'identities.externalChatId': 1 }
      ),
      ensureMongoIndex(this.collection<SupportDialog>(backend, 'dialogs'), { id: 1 }, { unique: true }),
      ensureMongoIndex(this.collection<SupportDialog>(backend, 'dialogs'), { stationId: 1, updatedAt: -1 }),
      ensureMongoIndex(this.collection<SupportDialog>(backend, 'dialogs'), { accessStationIds: 1, updatedAt: -1 }),
      ensureMongoIndex(this.collection<SupportDialog>(backend, 'dialogs'), { clientId: 1, status: 1 }),
      ensureMongoIndex(this.collection<SupportMessage>(backend, 'messages'), { id: 1 }, { unique: true }),
      ensureMongoIndex(this.collection<SupportMessage>(backend, 'messages'), { dialogId: 1, createdAt: 1 }),
      ensureMongoIndex(this.collection<SupportMessage>(backend, 'messages'), { clientId: 1, createdAt: 1 }),
      ensureMongoIndex(this.collection<SupportMessage>(backend, 'serviceMessages'),
        { id: 1 },
        { unique: true }
      ),
      ensureMongoIndex(this.collection<SupportMessage>(backend, 'serviceMessages'), {
        dialogId: 1,
        createdAt: 1
      }),
      ensureMongoIndex(this.collection<SupportMessage>(backend, 'serviceMessages'), {
        clientId: 1,
        createdAt: 1
      }),
      ensureMongoIndex(this.collection<SupportResponseMetric>(backend, 'responseMetrics'),
        { id: 1 },
        { unique: true }
      ),
      ensureMongoIndex(this.collection<SupportResponseMetric>(backend, 'responseMetrics'), {
        dialogId: 1,
        startedAt: -1
      }),
      ensureMongoIndex(this.collection<SupportOutboxCommand>(backend, 'outbox'),
        { id: 1 },
        { unique: true }
      ),
      ensureMongoIndex(this.collection<SupportOutboxCommand>(backend, 'outbox'), {
        connector: 1,
        status: 1,
        createdAt: 1
      })
    ]);
  }

  private async collectBackendDiagnostics(
    config: SupportPersistenceBackendConfig
  ): Promise<SupportPersistenceBackendDiagnostics> {
    const state = this.getBackendState(config.key);
    const diagnostics: SupportPersistenceBackendDiagnostics = {
      key: config.key,
      enabled: Boolean(state?.db),
      resolvedDbName: config.dbName,
      activeDbName: state?.db?.databaseName,
      collections: config.collections
    };

    if (!state?.db) {
      return diagnostics;
    }

    try {
      const [clients, dialogs, messages, serviceMessages, responseMetrics, outbox] = await Promise.all([
        this.collection<SupportClientProfile>(state, 'clients').countDocuments({}),
        this.collection<SupportDialog>(state, 'dialogs').countDocuments({}),
        this.collection<SupportMessage>(state, 'messages').countDocuments({}),
        this.collection<SupportMessage>(state, 'serviceMessages').countDocuments({}),
        this.collection<SupportResponseMetric>(state, 'responseMetrics').countDocuments({}),
        this.collection<SupportOutboxCommand>(state, 'outbox').countDocuments({})
      ]);

      diagnostics.counts = {
        clients,
        dialogs,
        messages,
        serviceMessages,
        responseMetrics,
        outbox
      };
    } catch (error) {
      diagnostics.countError = String(error);
    }

    return diagnostics;
  }

  private upsertByTimestamp<T>(
    target: Map<string, TimestampedEntity<T>>,
    id: string | undefined,
    entity: T,
    timestamp: number
  ): void {
    if (!id) {
      return;
    }

    const existing = target.get(id);
    if (!existing || timestamp >= existing.timestamp) {
      target.set(id, {
        entity,
        timestamp
      });
    }
  }

  private resolveClientTimestamp(client: SupportClientProfile): number {
    return this.parseTimestamp(client.updatedAt) || this.parseTimestamp(client.createdAt);
  }

  private resolveDialogTimestamp(dialog: SupportDialog): number {
    return (
      this.parseTimestamp(dialog.updatedAt) ||
      this.parseTimestamp(dialog.lastMessageAt) ||
      this.parseTimestamp(dialog.createdAt)
    );
  }

  private resolveMessageTimestamp(message: SupportMessage): number {
    const typed = message as unknown as Record<string, unknown>;
    return this.parseTimestamp(message.createdAt) || this.parseTimestamp(typed['createdTs']);
  }

  private isServiceMessage(message: SupportMessage): boolean {
    return (
      String(message.direction ?? '').toUpperCase() === 'SYSTEM' ||
      String(message.senderRole ?? '').toUpperCase() === 'SYSTEM' ||
      String(message.kind ?? '').toUpperCase() === 'SYSTEM'
    );
  }

  private resolveResponseMetricTimestamp(metric: SupportResponseMetric): number {
    return this.parseTimestamp(metric.respondedAt) || this.parseTimestamp(metric.startedAt);
  }

  private resolveOutboxTimestamp(command: SupportOutboxCommand): number {
    return this.parseTimestamp(command.createdAt);
  }

  private parseTimestamp(rawValue: unknown): number {
    if (typeof rawValue === 'number' && Number.isFinite(rawValue)) {
      return rawValue;
    }

    const asString = String(rawValue ?? '').trim();
    if (!asString) {
      return 0;
    }

    const numeric = Number(asString);
    if (Number.isFinite(numeric) && numeric > 0) {
      return numeric;
    }

    const date = new Date(asString).getTime();
    return Number.isFinite(date) ? date : 0;
  }

  private async deleteFromOtherBackends(
    keepKey: SupportPersistenceBackendKey,
    collectionKey: SupportPersistenceCollectionKey,
    id: string
  ): Promise<void> {
    const targets = this.getActiveBackends().filter(
      (backend) => backend.config.key !== keepKey
    );

    await Promise.all(
      targets.map((backend) => this.collection(backend, collectionKey).deleteOne({ id }))
    );
  }

  private readEnv(name: string): string | undefined {
    const value = String(process.env[name] ?? '').trim();
    return value || undefined;
  }

  private fireAndForget(task: () => Promise<void>, context: string): void {
    if (!this.isEnabled()) {
      return;
    }

    task().catch((error) => {
      this.logger.error(`${context} failed: ${String(error)}`);
    });
  }

  private async safeCloseBackend(state: SupportPersistenceBackendState): Promise<void> {
    if (!state.client) {
      state.db = undefined;
      return;
    }

    try {
      await state.client.close();
    } catch (_error) {
      // ignore close errors
    }

    state.client = undefined;
    state.db = undefined;
  }
}
