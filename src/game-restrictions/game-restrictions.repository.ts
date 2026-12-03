import {
  Collection,
  Db,
  Filter,
  MongoClient,
  MongoServerError,
  TransactionOptions
} from 'mongodb';
import { ensureMongoIndex } from '../common/mongo-index.guard';
import {
  GAME_RESTRICTIONS_SETTINGS_ID,
  GameRestrictionsEventDocument,
  GameRestrictionsSettingsDocument
} from './game-restrictions.types';

export type GameRestrictionsEventCursor = {
  at: string;
  id?: string;
};

export type GameRestrictionsEventFilter = {
  before?: GameRestrictionsEventCursor;
  limit: number;
};

export type GameRestrictionsApplyInput = {
  event: GameRestrictionsEventDocument;
  nextSettings: GameRestrictionsSettingsDocument;
  expectedRevision: number;
};

export class GameRestrictionsRepository {
  private readonly mongoUri = String(
    process.env.GAME_RESTRICTIONS_MONGODB_URI ??
      process.env.PLAYER_RATINGS_MONGODB_URI ??
      process.env.MONGODB_URI ??
      ''
  ).trim();
  private readonly dbName =
    String(
      process.env.GAME_RESTRICTIONS_MONGODB_DB ??
        process.env.PLAYER_RATINGS_MONGODB_DB ??
        process.env.GAMES_MONGODB_DB ??
        'games'
    ).trim() || 'games';
  private client?: MongoClient;
  private db?: Db;
  private connectPromise?: Promise<void>;

  async connect(): Promise<void> {
    if (this.db) return;
    if (this.connectPromise) return this.connectPromise;
    if (!this.mongoUri) {
      throw new Error(
        'GAME_RESTRICTIONS_MONGODB_URI, PLAYER_RATINGS_MONGODB_URI or MONGODB_URI is required'
      );
    }
    const pending = this.connectOnce();
    this.connectPromise = pending;
    try {
      await pending;
    } finally {
      if (this.connectPromise === pending) this.connectPromise = undefined;
    }
  }

  private async connectOnce(): Promise<void> {
    const client = new MongoClient(this.mongoUri, {
      serverSelectionTimeoutMS: 5000,
      maxPoolSize: 10
    });
    try {
      await client.connect();
      const db = client.db(this.dbName);
      await this.ensureIndexes(db);
      this.client = client;
      this.db = db;
    } catch (error) {
      this.client = undefined;
      this.db = undefined;
      await client.close().catch(() => undefined);
      throw error;
    }
  }

  async close(): Promise<void> {
    await this.connectPromise?.catch(() => undefined);
    await this.client?.close().catch(() => undefined);
    this.client = undefined;
    this.db = undefined;
  }

  async getSettings(): Promise<GameRestrictionsSettingsDocument | null> {
    return this.settings().findOne(
      { _id: GAME_RESTRICTIONS_SETTINGS_ID },
      { projection: { _id: 1, schemaVersion: 1, mode: 1, corridor: 1, revision: 1, updatedAt: 1, updatedBy: 1, lastEventId: 1 } }
    );
  }

  async eventByIdempotencyKey(key: string): Promise<GameRestrictionsEventDocument | null> {
    return this.events().findOne({ idempotencyKey: key }, { projection: { _id: 0 } });
  }

  async listEvents(filter: GameRestrictionsEventFilter): Promise<GameRestrictionsEventDocument[]> {
    const query: Filter<GameRestrictionsEventDocument> = {};
    if (filter.before?.at) {
      const at = filter.before.at;
      const id = filter.before.id;
      if (id) {
        (query as Record<string, unknown>).$or = [
          { occurredAt: { $lt: at } },
          { occurredAt: at, id: { $lt: id } }
        ];
      } else {
        query.occurredAt = { $lt: at };
      }
    }
    return this.events()
      .find(query, { projection: { _id: 0 } })
      .sort({ occurredAt: -1, id: -1 })
      .limit(filter.limit)
      .toArray();
  }

  async applyChange(input: GameRestrictionsApplyInput): Promise<'ok' | 'conflict' | 'duplicate'> {
    const client = this.requireClient();
    const session = client.startSession();
    const options: TransactionOptions = {
      readConcern: { level: 'snapshot' },
      writeConcern: { w: 'majority' }
    };
    try {
      // The callback is the single source of truth: a transient retry re-reads
      // the revision and must be able to return 'conflict' instead of the first
      // attempt's 'ok'. Never keep the outcome in a mutable outer variable.
      return await session.withTransaction(async () => {
        const current = await this.settings().findOne(
          { _id: GAME_RESTRICTIONS_SETTINGS_ID },
          { session }
        );
        const currentRevision = current?.revision ?? 0;
        if (currentRevision !== input.expectedRevision) return 'conflict' as const;

        await this.events().insertOne(input.event, { session });
        await this.settings().replaceOne(
          { _id: GAME_RESTRICTIONS_SETTINGS_ID },
          input.nextSettings,
          { upsert: true, session }
        );
        return 'ok' as const;
      }, options);
    } catch (error) {
      // Only the event idempotency index means "this command already happened".
      // A duplicate on the settings _id (or anything else) is a conflict, not a
      // replay; classifying every 11000 as a replay would mask a broken write.
      if (this.isIdempotencyDuplicate(error)) return 'duplicate';
      if (this.isDuplicateKey(error)) return 'conflict';
      throw error;
    } finally {
      await session.endSession();
    }
  }

  isDuplicateKey(error: unknown): boolean {
    return error instanceof MongoServerError && error.code === 11000;
  }

  isIdempotencyDuplicate(error: unknown): boolean {
    if (!this.isDuplicateKey(error)) return false;
    const keyPattern = (error as MongoServerError).keyPattern as
      | Record<string, unknown>
      | undefined;
    if (keyPattern && Object.prototype.hasOwnProperty.call(keyPattern, 'idempotencyKey')) {
      return true;
    }
    const message = String((error as MongoServerError).message ?? '');
    return (
      message.includes('game_restrictions_event_idem_uq') ||
      message.includes('idempotencyKey')
    );
  }

  private settings(): Collection<GameRestrictionsSettingsDocument> {
    return this.requireDb().collection<GameRestrictionsSettingsDocument>(
      'game_restrictions_settings'
    );
  }

  private events(): Collection<GameRestrictionsEventDocument> {
    return this.requireDb().collection<GameRestrictionsEventDocument>('game_restrictions_event');
  }

  private requireDb(): Db {
    if (!this.db) throw new Error('Game restrictions MongoDB is not connected');
    return this.db;
  }

  private requireClient(): MongoClient {
    if (!this.client) throw new Error('Game restrictions MongoDB is not connected');
    return this.client;
  }

  private async ensureIndexes(db: Db): Promise<void> {
    const events = db.collection<GameRestrictionsEventDocument>('game_restrictions_event');
    await Promise.all([
      ensureMongoIndex(
        events,
        { idempotencyKey: 1 },
        { unique: true, name: 'game_restrictions_event_idem_uq' }
      ),
      ensureMongoIndex(
        events,
        { occurredAt: -1, id: -1 },
        { name: 'game_restrictions_event_time_id' }
      )
    ]);
  }
}
