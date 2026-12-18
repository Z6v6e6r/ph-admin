import { ServiceUnavailableException } from '@nestjs/common';
import { Collection, Db, MongoClient, MongoServerError } from 'mongodb';
import {
  ScheduleEvent,
  ScheduleIdempotencyRecord,
  ScheduleOccurrence
} from './scheduling.types';

export const SCHEDULING_STORE = Symbol('SCHEDULING_STORE');

export interface SchedulingStore {
  listByDay(stationId: string, date: string): Promise<ScheduleOccurrence[]>;
  getById(id: string): Promise<ScheduleOccurrence | null>;
  insert(occurrence: ScheduleOccurrence): Promise<void>;
  replaceWithVersion(id: string, expectedVersion: number, next: ScheduleOccurrence): Promise<boolean>;
  appendEvent(event: ScheduleEvent): Promise<void>;
  listEvents(occurrenceId: string): Promise<ScheduleEvent[]>;
  findIdempotency(actorId: string, key: string): Promise<ScheduleIdempotencyRecord | null>;
  saveIdempotency(
    record: ScheduleIdempotencyRecord
  ): Promise<{ inserted: boolean; existing?: ScheduleIdempotencyRecord }>;
  close?(): Promise<void>;
}

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

export class MemorySchedulingStore implements SchedulingStore {
  private readonly occurrences = new Map<string, ScheduleOccurrence>();
  private readonly events = new Map<string, ScheduleEvent[]>();
  private readonly idempotency = new Map<string, ScheduleIdempotencyRecord>();

  async listByDay(stationId: string, date: string): Promise<ScheduleOccurrence[]> {
    return Array.from(this.occurrences.values())
      .filter((item) => item.stationId === stationId && item.date === date)
      .sort((a, b) => a.courtId.localeCompare(b.courtId) || a.startMinute - b.startMinute)
      .map(clone);
  }

  async getById(id: string): Promise<ScheduleOccurrence | null> {
    const found = this.occurrences.get(id);
    return found ? clone(found) : null;
  }

  async insert(occurrence: ScheduleOccurrence): Promise<void> {
    if (this.occurrences.has(occurrence.id)) throw new Error('SCHEDULE_OCCURRENCE_DUPLICATE');
    this.occurrences.set(occurrence.id, clone(occurrence));
  }

  async replaceWithVersion(
    id: string,
    expectedVersion: number,
    next: ScheduleOccurrence
  ): Promise<boolean> {
    const current = this.occurrences.get(id);
    if (!current || current.version !== expectedVersion) return false;
    this.occurrences.set(id, clone(next));
    return true;
  }

  async appendEvent(event: ScheduleEvent): Promise<void> {
    const list = this.events.get(event.occurrenceId) ?? [];
    list.push(clone(event));
    this.events.set(event.occurrenceId, list);
  }

  async listEvents(occurrenceId: string): Promise<ScheduleEvent[]> {
    return (this.events.get(occurrenceId) ?? []).slice().sort((a, b) => a.at.localeCompare(b.at));
  }

  async findIdempotency(actorId: string, key: string): Promise<ScheduleIdempotencyRecord | null> {
    const found = this.idempotency.get(actorId + ':' + key);
    return found ? clone(found) : null;
  }

  async saveIdempotency(
    record: ScheduleIdempotencyRecord
  ): Promise<{ inserted: boolean; existing?: ScheduleIdempotencyRecord }> {
    const key = record.actorId + ':' + record.key;
    const existing = this.idempotency.get(key);
    if (existing) return { inserted: false, existing: clone(existing) };
    this.idempotency.set(key, clone(record));
    return { inserted: true };
  }
}

export class UnavailableSchedulingStore implements SchedulingStore {
  private unavailable(): never {
    throw new ServiceUnavailableException({
      code: 'SCHEDULING_PERSISTENCE_UNAVAILABLE',
      message: 'Хранилище расписания недоступно'
    });
  }

  async listByDay(): Promise<ScheduleOccurrence[]> {
    return this.unavailable();
  }

  async getById(): Promise<ScheduleOccurrence | null> {
    return this.unavailable();
  }

  async insert(): Promise<void> {
    return this.unavailable();
  }

  async replaceWithVersion(): Promise<boolean> {
    return this.unavailable();
  }

  async appendEvent(): Promise<void> {
    return this.unavailable();
  }

  async listEvents(): Promise<ScheduleEvent[]> {
    return this.unavailable();
  }

  async findIdempotency(): Promise<ScheduleIdempotencyRecord | null> {
    return this.unavailable();
  }

  async saveIdempotency(): Promise<{ inserted: boolean; existing?: ScheduleIdempotencyRecord }> {
    return this.unavailable();
  }
}

export class MongoSchedulingStore implements SchedulingStore {
  private client?: MongoClient;
  private db?: Db;
  private connecting?: Promise<Db>;

  private get uri(): string {
    return String(process.env.SCHEDULING_MONGODB_URI ?? process.env.MONGODB_URI ?? '').trim();
  }

  private get dbName(): string {
    return String(
      process.env.SCHEDULING_MONGODB_DB ?? process.env.MONGODB_DB ?? 'dialog'
    ).trim() || 'dialog';
  }

  private collectionName(envName: string, fallback: string): string {
    return String(process.env[envName] ?? fallback).trim() || fallback;
  }

  private async getDb(): Promise<Db> {
    if (this.db) return this.db;
    if (!this.uri) {
      throw new ServiceUnavailableException({
        code: 'SCHEDULING_PERSISTENCE_UNAVAILABLE',
        message: 'SCHEDULING_MONGODB_URI или MONGODB_URI не настроен'
      });
    }
    if (!this.connecting) {
      this.connecting = this.connect();
    }
    try {
      this.db = await this.connecting;
      return this.db;
    } catch (error) {
      this.connecting = undefined;
      if (error instanceof ServiceUnavailableException) throw error;
      throw new ServiceUnavailableException({
        code: 'SCHEDULING_PERSISTENCE_UNAVAILABLE',
        message: 'Не удалось подключиться к хранилищу расписания'
      });
    }
  }

  private async connect(): Promise<Db> {
    const client = new MongoClient(this.uri, {
      serverSelectionTimeoutMS: 5000,
      maxPoolSize: 10
    });
    await client.connect();
    this.client = client;
    return client.db(this.dbName);
  }

  private occurrences(): Promise<Collection<Record<string, unknown>>> {
    return this.getDb().then((db) =>
      db.collection<Record<string, unknown>>(
        this.collectionName('SCHEDULING_OCCURRENCES_COLLECTION', 'cup_schedule_occurrences')
      )
    );
  }

  private events(): Promise<Collection<Record<string, unknown>>> {
    return this.getDb().then((db) =>
      db.collection<Record<string, unknown>>(
        this.collectionName('SCHEDULING_EVENTS_COLLECTION', 'cup_schedule_events')
      )
    );
  }

  private idempotency(): Promise<Collection<Record<string, unknown>>> {
    return this.getDb().then((db) =>
      db.collection<Record<string, unknown>>(
        this.collectionName('SCHEDULING_IDEMPOTENCY_COLLECTION', 'cup_schedule_idempotency')
      )
    );
  }

  async listByDay(stationId: string, date: string): Promise<ScheduleOccurrence[]> {
    const collection = await this.occurrences();
    const rows = await collection
      .find({ stationId, date }, { projection: { _id: 0 } })
      .sort({ courtId: 1, startMinute: 1 })
      .toArray();
    return rows as unknown as ScheduleOccurrence[];
  }

  async getById(id: string): Promise<ScheduleOccurrence | null> {
    const collection = await this.occurrences();
    const row = await collection.findOne({ _id: id as never }, { projection: { _id: 0 } });
    return (row as unknown as ScheduleOccurrence) ?? null;
  }

  async insert(occurrence: ScheduleOccurrence): Promise<void> {
    const collection = await this.occurrences();
    await collection.insertOne({ ...occurrence, _id: occurrence.id as never });
  }

  async replaceWithVersion(
    id: string,
    expectedVersion: number,
    next: ScheduleOccurrence
  ): Promise<boolean> {
    const collection = await this.occurrences();
    const result = await collection.updateOne(
      { _id: id as never, version: expectedVersion },
      { $set: { ...next } }
    );
    return result.modifiedCount === 1;
  }

  async appendEvent(event: ScheduleEvent): Promise<void> {
    const collection = await this.events();
    await collection.insertOne({ ...event, _id: event.id as never });
  }

  async listEvents(occurrenceId: string): Promise<ScheduleEvent[]> {
    const collection = await this.events();
    const rows = await collection
      .find({ occurrenceId }, { projection: { _id: 0 } })
      .sort({ at: 1, id: 1 })
      .toArray();
    return rows as unknown as ScheduleEvent[];
  }

  async findIdempotency(actorId: string, key: string): Promise<ScheduleIdempotencyRecord | null> {
    const collection = await this.idempotency();
    const row = await collection.findOne(
      { actorId, key },
      { projection: { _id: 0 } }
    );
    return (row as unknown as ScheduleIdempotencyRecord) ?? null;
  }

  async saveIdempotency(
    record: ScheduleIdempotencyRecord
  ): Promise<{ inserted: boolean; existing?: ScheduleIdempotencyRecord }> {
    const collection = await this.idempotency();
    try {
      await collection.insertOne({ ...record, _id: (record.actorId + ':' + record.key) as never });
      return { inserted: true };
    } catch (error) {
      if (!(error instanceof MongoServerError) || error.code !== 11000) throw error;
      const existing = await this.findIdempotency(record.actorId, record.key);
      return { inserted: false, existing: existing ?? undefined };
    }
  }

  async close(): Promise<void> {
    const client = this.client;
    this.client = undefined;
    this.db = undefined;
    this.connecting = undefined;
    await client?.close().catch(() => undefined);
  }
}

export function createSchedulingStore(): SchedulingStore {
  const uri = String(process.env.SCHEDULING_MONGODB_URI ?? process.env.MONGODB_URI ?? '').trim();
  const forceMemory = ['1', 'true', 'yes'].includes(
    String(process.env.SCHEDULING_MEMORY_STORE ?? '').trim().toLowerCase()
  );
  if (forceMemory) return new MemorySchedulingStore();
  if (uri) return new MongoSchedulingStore();
  const production = String(process.env.NODE_ENV ?? '').trim().toLowerCase() === 'production';
  return production ? new UnavailableSchedulingStore() : new MemorySchedulingStore();
}

