import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { Collection, Db, MongoClient, MongoServerError } from 'mongodb';
import { ensureMongoIndex, isMongoIndexReadinessError } from '../common/mongo-index.guard';
import { DEFAULT_DIALOGS_MONGODB_DB } from '../common/constants/dialogs-mongo.constants';
import {
  AiReplySuggestion,
  ChatMessage,
  ChatThread,
  DialogAiInsight,
  MessengerAccessRule,
  MessengerConnectorConfig,
  MessengerStationConfig,
  StaffResponseMetric,
  ThreadAiConfig,
  TournamentBroadcastTargets
} from './messenger.types';

interface PersistedMetrics {
  threadId: string;
  metrics: StaffResponseMetric[];
}

interface PersistedAiConfig {
  threadId: string;
  config: ThreadAiConfig;
}

interface PersistedAiInsight {
  threadId: string;
  insight: DialogAiInsight;
}

interface StationBroadcastSettings {
  _id: string;
  tournamentBroadcastTargets?: TournamentBroadcastTargets;
}

const STATION_BROADCAST_TIMEOUT_MS = 4000;

export interface MessengerPersistedState {
  threads: ChatThread[];
  messages: ChatMessage[];
  stations: MessengerStationConfig[];
  connectors: MessengerConnectorConfig[];
  accessRules: MessengerAccessRule[];
  metrics: PersistedMetrics[];
  aiConfigs: PersistedAiConfig[];
  aiInsights: PersistedAiInsight[];
  aiSuggestions: AiReplySuggestion[];
}

@Injectable()
export class MessengerPersistenceService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(MessengerPersistenceService.name);
  private client?: MongoClient;
  private db?: Db;

  async onModuleInit(): Promise<void> {
    const uri = String(process.env.MONGODB_URI ?? '').trim();
    if (!uri) {
      this.logger.log('MONGODB_URI is empty. Messenger persistence disabled (in-memory mode).');
      return;
    }

    const dbName =
      String(process.env.MONGODB_DB ?? DEFAULT_DIALOGS_MONGODB_DB).trim() ||
      DEFAULT_DIALOGS_MONGODB_DB;
    this.client = new MongoClient(uri, {
      serverSelectionTimeoutMS: 5000,
      maxPoolSize: 20
    });

    try {
      await this.client.connect();
      this.db = this.client.db(dbName);
      await this.ensureIndexes();
      this.logger.log(`MongoDB persistence enabled. db=${dbName}`);
    } catch (error) {
      this.logger.error(`MongoDB connect failed: ${String(error)}`);
      this.db = undefined;
      await this.safeCloseClient();
      if (isMongoIndexReadinessError(error)) throw error;
    }
  }

  async onModuleDestroy(): Promise<void> {
    await this.safeCloseClient();
  }

  isEnabled(): boolean {
    return Boolean(this.db);
  }

  async loadState(): Promise<MessengerPersistedState> {
    if (!this.db) {
      return {
        threads: [],
        messages: [],
        stations: [],
        connectors: [],
        accessRules: [],
        metrics: [],
        aiConfigs: [],
        aiInsights: [],
        aiSuggestions: []
      };
    }

    const [
      threads,
      messages,
      stations,
      connectors,
      accessRules,
      metrics,
      aiConfigs,
      aiInsights,
      aiSuggestions
    ] = await Promise.all([
      this.threads()
        .find({ archived: { $ne: true } }, { projection: { _id: 0 } })
        .toArray(),
      this.messages().find({}, { projection: { _id: 0 } }).toArray(),
      this.stations().find({}, { projection: { _id: 0 } }).toArray(),
      this.connectors().find({}, { projection: { _id: 0 } }).toArray(),
      this.accessRules().find({}, { projection: { _id: 0 } }).toArray(),
      this.metrics().find({}, { projection: { _id: 0 } }).toArray(),
      this.aiConfigs().find({}, { projection: { _id: 0 } }).toArray(),
      this.aiInsights().find({}, { projection: { _id: 0 } }).toArray(),
      this.aiSuggestions().find({}, { projection: { _id: 0 } }).toArray()
    ]);

    return {
      threads: threads as ChatThread[],
      messages: messages as ChatMessage[],
      stations: stations as MessengerStationConfig[],
      connectors: connectors as MessengerConnectorConfig[],
      accessRules: accessRules as MessengerAccessRule[],
      metrics: metrics as PersistedMetrics[],
      aiConfigs: aiConfigs as PersistedAiConfig[],
      aiInsights: aiInsights as PersistedAiInsight[],
      aiSuggestions: aiSuggestions as AiReplySuggestion[]
    };
  }

  persistThread(thread: ChatThread): void {
    this.fireAndForget(
      async () => {
        await this.threads().updateOne({ id: thread.id }, { $set: thread }, { upsert: true });
      },
      'persistThread'
    );
  }

  persistMessage(message: ChatMessage): void {
    this.fireAndForget(
      async () => {
        await this.messages().updateOne({ id: message.id }, { $set: message }, { upsert: true });
      },
      'persistMessage'
    );
  }

  persistStation(station: MessengerStationConfig): void {
    this.fireAndForget(
      async () => {
        const update = station.tournamentBroadcastBoxId
          ? { $set: station }
          : {
              $set: station,
              $unset: { tournamentBroadcastBoxId: '' as const }
            };
        await this.stations().updateOne(
          { stationId: station.stationId },
          update,
          { upsert: true }
        );
      },
      'persistStation'
    );
  }

  async persistStationBroadcastTargets(
    stationId: string,
    targets: TournamentBroadcastTargets | null,
    expected: TournamentBroadcastTargets | null
  ): Promise<boolean> {
    const filter = { _id: stationId, tournamentBroadcastTargets: expected ?? { $exists: false } };
    try {
      const result = await this.stationBroadcastSettings().updateOne(
        filter,
        targets
          ? { $set: { tournamentBroadcastTargets: targets } }
          : { $unset: { tournamentBroadcastTargets: '' } },
        {
          upsert: expected === null && targets !== null,
          writeConcern: { w: 'majority' },
          timeoutMS: STATION_BROADCAST_TIMEOUT_MS
        }
      );
      if (!result.acknowledged) {
        throw new Error('Station broadcast settings write was not acknowledged');
      }
      if (result.matchedCount === 1 || result.upsertedCount === 1) return true;
      if (expected !== null || targets !== null) return false;
      return (await this.loadStationBroadcastTargets(stationId)) === null;
    } catch (error) {
      if (expected === null && error instanceof MongoServerError && error.code === 11000) {
        return false;
      }
      throw error;
    }
  }

  async loadStationBroadcastTargets(stationId: string): Promise<TournamentBroadcastTargets | null> {
    const settings = await this.stationBroadcastSettings().findOne(
      { _id: stationId },
      { timeoutMS: STATION_BROADCAST_TIMEOUT_MS }
    );
    return settings?.tournamentBroadcastTargets ?? null;
  }

  persistConnector(connector: MessengerConnectorConfig): void {
    this.fireAndForget(
      async () => {
        await this.connectors().updateOne({ id: connector.id }, { $set: connector }, { upsert: true });
      },
      'persistConnector'
    );
  }

  persistAccessRule(rule: MessengerAccessRule): void {
    this.fireAndForget(
      async () => {
        await this.accessRules().updateOne({ id: rule.id }, { $set: rule }, { upsert: true });
      },
      'persistAccessRule'
    );
  }

  persistResponseMetrics(threadId: string, metrics: StaffResponseMetric[]): void {
    this.fireAndForget(
      async () => {
        await this.metrics().updateOne(
          { threadId },
          { $set: { threadId, metrics } },
          { upsert: true }
        );
      },
      'persistResponseMetrics'
    );
  }

  persistAiConfig(threadId: string, config: ThreadAiConfig): void {
    this.fireAndForget(
      async () => {
        await this.aiConfigs().updateOne(
          { threadId },
          { $set: { threadId, config } },
          { upsert: true }
        );
      },
      'persistAiConfig'
    );
  }

  persistAiInsight(threadId: string, insight: DialogAiInsight): void {
    this.fireAndForget(
      async () => {
        await this.aiInsights().updateOne(
          { threadId },
          { $set: { threadId, insight } },
          { upsert: true }
        );
      },
      'persistAiInsight'
    );
  }

  persistAiSuggestion(suggestion: AiReplySuggestion): void {
    this.fireAndForget(
      async () => {
        await this.aiSuggestions().updateOne(
          { id: suggestion.id },
          { $set: suggestion },
          { upsert: true }
        );
      },
      'persistAiSuggestion'
    );
  }

  private threads(): Collection<ChatThread> {
    return this.requireDb().collection<ChatThread>('messenger_threads');
  }

  private messages(): Collection<ChatMessage> {
    return this.requireDb().collection<ChatMessage>('messenger_messages');
  }

  private stations(): Collection<MessengerStationConfig> {
    return this.requireDb().collection<MessengerStationConfig>('messenger_station_configs');
  }

  private stationBroadcastSettings(): Collection<StationBroadcastSettings> {
    return this.requireDb().collection<StationBroadcastSettings>('messenger_station_broadcast_settings');
  }

  private connectors(): Collection<MessengerConnectorConfig> {
    return this.requireDb().collection<MessengerConnectorConfig>('messenger_connector_configs');
  }

  private accessRules(): Collection<MessengerAccessRule> {
    return this.requireDb().collection<MessengerAccessRule>('messenger_access_rules');
  }

  private metrics(): Collection<PersistedMetrics> {
    return this.requireDb().collection<PersistedMetrics>('messenger_response_metrics');
  }

  private aiConfigs(): Collection<PersistedAiConfig> {
    return this.requireDb().collection<PersistedAiConfig>('messenger_ai_configs');
  }

  private aiInsights(): Collection<PersistedAiInsight> {
    return this.requireDb().collection<PersistedAiInsight>('messenger_ai_insights');
  }

  private aiSuggestions(): Collection<AiReplySuggestion> {
    return this.requireDb().collection<AiReplySuggestion>('messenger_ai_suggestions');
  }

  private requireDb(): Db {
    if (!this.db) {
      throw new Error('MongoDB is not initialized');
    }
    return this.db;
  }

  private async ensureIndexes(): Promise<void> {
    await Promise.all([
      ensureMongoIndex(this.threads(), { id: 1 }, { unique: true }),
      ensureMongoIndex(this.threads(), { connector: 1, stationId: 1, updatedAt: -1 }),
      ensureMongoIndex(this.messages(), { id: 1 }, { unique: true }),
      ensureMongoIndex(this.messages(), { threadId: 1, createdAt: 1 }),
      ensureMongoIndex(this.stations(), { stationId: 1 }, { unique: true }),
      ensureMongoIndex(this.connectors(), { id: 1 }, { unique: true }),
      ensureMongoIndex(this.accessRules(), { id: 1 }, { unique: true }),
      ensureMongoIndex(this.metrics(), { threadId: 1 }, { unique: true }),
      ensureMongoIndex(this.aiConfigs(), { threadId: 1 }, { unique: true }),
      ensureMongoIndex(this.aiInsights(), { threadId: 1 }, { unique: true }),
      ensureMongoIndex(this.aiSuggestions(), { id: 1 }, { unique: true }),
      ensureMongoIndex(this.aiSuggestions(), { threadId: 1, createdAt: -1 })
    ]);
  }

  private fireAndForget(task: () => Promise<void>, context: string): void {
    if (!this.db) {
      return;
    }

    task().catch((error) => {
      this.logger.error(`${context} failed: ${String(error)}`);
    });
  }

  private async safeCloseClient(): Promise<void> {
    if (!this.client) {
      return;
    }

    try {
      await this.client.close();
    } catch (_error) {
      // ignore close errors
    }

    this.client = undefined;
    this.db = undefined;
  }
}
