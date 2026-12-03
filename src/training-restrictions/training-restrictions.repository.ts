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
  TRAINING_RESTRICTIONS_META_ID,
  TrainingLevelRuleDocument,
  TrainingLevelRuleEventDocument,
  TrainingRestrictionsMetaDocument,
  TrainingTypeCatalogRecord,
  TrainingTypeCatalogRefreshFailure,
  TrainingTypeCatalogSnapshotDocument
} from './training-restrictions.types';

export type TrainingRestrictionsEventCursor = {
  at: string;
  id?: string;
};

export type TrainingRestrictionsEventFilter = {
  typeId?: number;
  before?: TrainingRestrictionsEventCursor;
  limit: number;
};

export class TrainingRestrictionsRepository {
  private readonly mongoUri = String(
    process.env.TRAINING_RESTRICTIONS_MONGODB_URI ??
      process.env.PLAYER_RATINGS_MONGODB_URI ??
      process.env.MONGODB_URI ??
      ''
  ).trim();
  private readonly dbName =
    String(
      process.env.TRAINING_RESTRICTIONS_MONGODB_DB ??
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
        'TRAINING_RESTRICTIONS_MONGODB_URI, PLAYER_RATINGS_MONGODB_URI or MONGODB_URI is required'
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

  async listRules(): Promise<TrainingLevelRuleDocument[]> {
    return this.rules()
      .find({}, { projection: { _id: 0 } })
      .sort({ typeId: 1 })
      .toArray();
  }

  async ruleByTypeId(typeId: number): Promise<TrainingLevelRuleDocument | null> {
    return this.rules().findOne({ typeId }, { projection: { _id: 0 } });
  }

  async meta(): Promise<TrainingRestrictionsMetaDocument> {
    const stored = await this.metaCollection().findOne({ _id: TRAINING_RESTRICTIONS_META_ID });
    return stored ?? {
      _id: TRAINING_RESTRICTIONS_META_ID,
      revision: 0,
      updatedAt: new Date(0).toISOString()
    };
  }

  async eventByIdempotencyKey(key: string): Promise<TrainingLevelRuleEventDocument | null> {
    return this.events().findOne({ idempotencyKey: key }, { projection: { _id: 0 } });
  }

  async listEvents(filter: TrainingRestrictionsEventFilter): Promise<TrainingLevelRuleEventDocument[]> {
    const query: Filter<TrainingLevelRuleEventDocument> = {};
    if (filter.typeId !== undefined) query.typeId = filter.typeId;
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

  async applyRuleChange(input: {
    event: TrainingLevelRuleEventDocument;
    nextRule: TrainingLevelRuleDocument | null;
    typeId: number;
    expectedRevision: number;
    now: string;
  }): Promise<'ok' | 'conflict' | 'duplicate'> {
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
        const meta = await this.metaCollection().findOne(
          { _id: TRAINING_RESTRICTIONS_META_ID },
          { session }
        );
        const currentRevision = meta?.revision ?? 0;
        if (currentRevision !== input.expectedRevision) return 'conflict' as const;

        await this.events().insertOne(input.event, { session });
        if (input.nextRule) {
          await this.rules().replaceOne(
            { typeId: input.typeId },
            input.nextRule,
            { upsert: true, session }
          );
        } else {
          await this.rules().deleteOne({ typeId: input.typeId }, { session });
        }
        await this.metaCollection().updateOne(
          { _id: TRAINING_RESTRICTIONS_META_ID },
          {
            $set: {
              revision: input.event.revisionAfter,
              updatedAt: input.now
            }
          },
          { upsert: true, session }
        );
        return 'ok' as const;
      }, options);
    } catch (error) {
      // A concurrent request with the same idempotency key aborts the loser with
      // E11000. The service re-reads the winning event and returns the replay.
      if (this.isDuplicateKey(error)) return 'duplicate';
      throw error;
    } finally {
      await session.endSession();
    }
  }

  async saveCatalog(snapshot: TrainingTypeCatalogSnapshotDocument): Promise<void> {
    await this.catalog().updateOne(
      { tenantId: snapshot.tenantId },
      [{
        $replaceWith: {
          $cond: [
            { $and: [
              { $gte: [snapshot.fetchedAt, '$fetchedAt'] },
              { $gt: [snapshot.fetchedAt, '$refreshFailure.at'] }
            ] },
            { $mergeObjects: [{ _id: '$_id' }, { $literal: snapshot }] },
            '$$ROOT'
          ]
        }
      }],
      { upsert: true }
    );
  }

  async markCatalogRefreshFailed(tenantId: string, failure: TrainingTypeCatalogRefreshFailure): Promise<void> {
    await this.catalog().updateOne(
      { tenantId },
      [{
        $set: {
          // A failure before the first successful load still reads as an empty catalogue after rollback.
          observedAt: { $ifNull: ['$observedAt', null] },
          fetchedAt: { $ifNull: ['$fetchedAt', null] },
          types: { $ifNull: ['$types', []] },
          refreshFailure: {
            $cond: [
              { $gte: [failure.at, { $max: ['$fetchedAt', '$refreshFailure.at'] }] },
              { $literal: failure },
              '$refreshFailure'
            ]
          }
        }
      }],
      { upsert: true }
    );
  }

  async latestCatalog(tenantId: string): Promise<TrainingTypeCatalogRecord | null> {
    return this.catalog().findOne({ tenantId }, { projection: { _id: 0 } });
  }

  isDuplicateKey(error: unknown): boolean {
    return error instanceof MongoServerError && error.code === 11000;
  }

  private rules(): Collection<TrainingLevelRuleDocument> {
    return this.requireDb().collection<TrainingLevelRuleDocument>('training_level_rule');
  }

  private events(): Collection<TrainingLevelRuleEventDocument> {
    return this.requireDb().collection<TrainingLevelRuleEventDocument>(
      'training_level_rule_event'
    );
  }

  private metaCollection(): Collection<TrainingRestrictionsMetaDocument> {
    return this.requireDb().collection<TrainingRestrictionsMetaDocument>(
      'training_restrictions_meta'
    );
  }

  private catalog(): Collection<TrainingTypeCatalogRecord> {
    return this.requireDb().collection<TrainingTypeCatalogRecord>(
      'training_type_catalog'
    );
  }

  private requireDb(): Db {
    if (!this.db) throw new Error('Training restrictions MongoDB is not connected');
    return this.db;
  }

  private requireClient(): MongoClient {
    if (!this.client) throw new Error('Training restrictions MongoDB is not connected');
    return this.client;
  }

  private async ensureIndexes(db: Db): Promise<void> {
    const rules = db.collection<TrainingLevelRuleDocument>('training_level_rule');
    const events = db.collection<TrainingLevelRuleEventDocument>('training_level_rule_event');
    const catalog = db.collection<TrainingTypeCatalogRecord>('training_type_catalog');
    await Promise.all([
      ensureMongoIndex(rules, { typeId: 1 }, { unique: true, name: 'training_level_rule_type_uq' }),
      ensureMongoIndex(
        events,
        { idempotencyKey: 1 },
        { unique: true, name: 'training_level_rule_event_idem_uq' }
      ),
      ensureMongoIndex(
        events,
        { occurredAt: -1, id: -1 },
        { name: 'training_level_rule_event_time_id' }
      ),
      ensureMongoIndex(
        events,
        { typeId: 1, occurredAt: -1, id: -1 },
        { name: 'training_level_rule_event_type_time_id' }
      ),
      ensureMongoIndex(
        catalog,
        { tenantId: 1 },
        { unique: true, name: 'training_type_catalog_tenant_uq' }
      )
    ]);
  }
}
