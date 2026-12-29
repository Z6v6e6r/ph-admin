import { ServiceUnavailableException } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { Collection, Db, MongoClient, MongoServerError, TransactionOptions } from 'mongodb';
import {
  ScheduleEvent,
  ScheduleIdempotencyRecord,
  ScheduleOccurrence
} from './scheduling.types';

import { rememberLunda } from './lunda-reference';
import type { LundaJob, Claim, Resolution } from './lunda';

type OccurrenceDocument = ScheduleOccurrence & {
  _id: string;
  lundaJob?: LundaJob;
  lundaUid?: string;
  lundaReceipts?: Array<{
    version: number;
    attempt: number;
    at: Date;
    operation: string;
    state: Resolution['state'];
  }>;
};

function occurrenceRow(doc: OccurrenceDocument): ScheduleOccurrence {
  const { _id, lundaUid, lundaJob, lundaReceipts, ...row } = doc;
  return rememberLunda(row, lundaUid, lundaJob?.placeholderProof);
}

export const SCHEDULING_STORE = Symbol('SCHEDULING_STORE');

export type ScheduleOccurrenceWrite =
  | { kind: 'insert'; occurrence: ScheduleOccurrence }
  | { kind: 'replace'; id: string; expectedVersion: number; next: ScheduleOccurrence }
  | { kind: 'none' };

export interface ScheduleCommitInput {
  actorId: string;
  key: string;
  requestHash: string;
  write: ScheduleOccurrenceWrite;
  job?: LundaJob;
  event: ScheduleEvent | null;
  idempotency: ScheduleIdempotencyRecord;
}

export type ScheduleCommitResult =
  | { status: 'committed'; result: unknown }
  | { status: 'replayed'; existing: ScheduleIdempotencyRecord }
  | { status: 'version_conflict' };

export interface SchedulingStore {
  upcomingDays(stationId: string, from: string): Promise<string[]>;
  listByDay(stationId: string, date: string): Promise<ScheduleOccurrence[]>;
  getById(id: string): Promise<ScheduleOccurrence | null>;
  listEvents(occurrenceId: string): Promise<ScheduleEvent[]>;
  findIdempotency(actorId: string, key: string): Promise<ScheduleIdempotencyRecord | null>;
  commit(input: ScheduleCommitInput): Promise<ScheduleCommitResult>;
  withDayLocks<T>(keys: string[], fn: () => Promise<T>): Promise<T>;
  governLunda?(station: string, pauseUntil?: number): Promise<void>;
  claim(stations: string[], now: number): Promise<Claim | null>;
  markSent(claim: Claim): Promise<boolean>;
  resolveJob(claim: Claim, result: Resolution): Promise<void>;
  close?(): Promise<void>;
}

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function stripId<T extends Record<string, unknown>>(value: T | null): ScheduleIdempotencyRecord | null {
  if (!value) return null;
  const copy = { ...value } as Record<string, unknown>;
  delete copy._id;
  return copy as unknown as ScheduleIdempotencyRecord;
}

export class MemorySchedulingStore implements SchedulingStore {
  private readonly jobs = new Map<string, LundaJob>();
  private readonly uids = new Map<string, string>();

  async claim(stations: string[], now: number): Promise<Claim | null> {
    for (const [id, job] of this.jobs) {
      const row = this.occurrences.get(id)!;
      if (!stations.includes(row.stationId) || !row.lundaSync || row.lundaSync === 'SYNCED' || job.due > now) continue;
      job.lease = randomUUID();
      job.due = now + 30000;
      job.attempts++;
      return { id, version: row.version, lundaSync: row.lundaSync, stationId: row.stationId, lundaJob: clone(job), lundaUid: this.uids.get(id) };
    }
    return null;
  }

  async markSent({ id, lundaJob }: Claim) {
    const job = this.jobs.get(id);
    if (!job || job.lease !== lundaJob.lease || job.sent || job.due <= Date.now()) return false;
    job.sent = true;
    return true;
  }

  async resolveJob({ id, lundaJob, version }: Claim, result: Resolution) {
    const row = this.occurrences.get(id);
    const job = this.jobs.get(id);
    if (!row || row.version !== version || !job || job.lease !== lundaJob.lease) return;
    row.lundaSync = result.state;
    if (result.uid) this.uids.set(id, result.uid);
    if (result.placeholderProof) job.placeholderProof = result.placeholderProof;
    job.due = result.due ?? Number.MAX_SAFE_INTEGER;
    if (result.state !== 'PENDING') job.verifyOnly = true;
    delete job.lease;
  }

  private readonly occurrences = new Map<string, ScheduleOccurrence>();
  private readonly events = new Map<string, ScheduleEvent[]>();
  private readonly idempotency = new Map<string, ScheduleIdempotencyRecord>();
  private lockQueue: Promise<void> = Promise.resolve();

  async upcomingDays(stationId: string, from: string) {
    const dates = [...this.occurrences.values()].filter(item => item.stationId.toLowerCase() === stationId.toLowerCase() &&
      item.status === 'CONFIRMED' && item.date >= from).map(item => item.date);
    return [...new Set(dates)].sort().slice(0, 32);
  }

  async listByDay(stationId: string, date: string): Promise<ScheduleOccurrence[]> {
    return Array.from(this.occurrences.values())
      .filter((item) => item.stationId === stationId && item.date === date)
      .sort((a, b) => a.courtId.localeCompare(b.courtId) || a.startMinute - b.startMinute)
      .map(item => rememberLunda(clone(item), this.uids.get(item.id), this.jobs.get(item.id)?.placeholderProof));
  }

  async getById(id: string): Promise<ScheduleOccurrence | null> {
    const found = this.occurrences.get(id);
    return found ? rememberLunda(clone(found), this.uids.get(found.id), this.jobs.get(found.id)?.placeholderProof) : null;
  }

  async listEvents(occurrenceId: string): Promise<ScheduleEvent[]> {
    return (this.events.get(occurrenceId) ?? []).slice().sort((a, b) => a.at.localeCompare(b.at));
  }

  async findIdempotency(actorId: string, key: string): Promise<ScheduleIdempotencyRecord | null> {
    const found = this.idempotency.get(actorId + ':' + key);
    return found ? clone(found) : null;
  }

  async commit(input: ScheduleCommitInput): Promise<ScheduleCommitResult> {
    const key = input.actorId + ':' + input.key;
    const existing = this.idempotency.get(key);
    if (existing) return { status: 'replayed', existing: clone(existing) };
    if (input.write.kind === 'insert') {
      if (this.occurrences.has(input.write.occurrence.id)) {
        throw new Error('SCHEDULE_OCCURRENCE_DUPLICATE');
      }
    }
    if (input.write.kind === 'replace') {
      const current = this.occurrences.get(input.write.id);
      if (!current || current.version !== input.write.expectedVersion) {
        return { status: 'version_conflict' };
      }
    }
    if (input.write.kind === 'insert') {
      this.occurrences.set(input.write.occurrence.id, clone(input.write.occurrence));
    } else if (input.write.kind === 'replace') {
      this.occurrences.set(input.write.id, clone(input.write.next));
    }
    if (input.job && input.event) this.jobs.set(input.event.occurrenceId, clone(input.job));
    if (input.event) {
      const list = this.events.get(input.event.occurrenceId) ?? [];
      list.push(clone(input.event));
      this.events.set(input.event.occurrenceId, list);
    }
    this.idempotency.set(key, clone(input.idempotency));
    return { status: 'committed', result: input.idempotency.result };
  }

  async withDayLocks<T>(_keys: string[], fn: () => Promise<T>): Promise<T> {
    const previous = this.lockQueue;
    let release!: () => void;
    this.lockQueue = new Promise<void>((resolve) => {
      release = resolve;
    });
    await previous;
    try {
      return await fn();
    } finally {
      release();
    }
  }
}

export class UnavailableSchedulingStore implements SchedulingStore {
  async upcomingDays(): Promise<never> { return this.unavailable(); }
  async claim(): Promise<never> { return this.unavailable(); }
  async markSent(): Promise<never> { return this.unavailable(); }
  async resolveJob(): Promise<never> { return this.unavailable(); }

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

  async listEvents(): Promise<ScheduleEvent[]> {
    return this.unavailable();
  }

  async findIdempotency(): Promise<ScheduleIdempotencyRecord | null> {
    return this.unavailable();
  }

  async commit(): Promise<ScheduleCommitResult> {
    return this.unavailable();
  }

  async withDayLocks<T>(): Promise<T> {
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

  private storageError(): ServiceUnavailableException {
    return new ServiceUnavailableException({
      code: 'SCHEDULING_PERSISTENCE_UNAVAILABLE',
      message: 'Хранилище расписания временно недоступно'
    });
  }

  private async guard<T>(fn: () => Promise<T>): Promise<T> {
    try {
      return await fn();
    } catch (error) {
      if (error instanceof ServiceUnavailableException) throw error;
      throw this.storageError();
    }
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
      throw this.storageError();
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

  private async requireClient(): Promise<MongoClient> {
    await this.getDb();
    if (!this.client) throw this.storageError();
    return this.client;
  }

  private async occurrences(): Promise<Collection<OccurrenceDocument>> {
    const db = await this.getDb();
    return db.collection<OccurrenceDocument>(
      this.collectionName('SCHEDULING_OCCURRENCES_COLLECTION', 'cup_schedule_occurrences')
    );
  }

  private async events(): Promise<Collection<Record<string, unknown>>> {
    const db = await this.getDb();
    return db.collection<Record<string, unknown>>(
      this.collectionName('SCHEDULING_EVENTS_COLLECTION', 'cup_schedule_events')
    );
  }

  private async idempotency(): Promise<Collection<Record<string, unknown>>> {
    const db = await this.getDb();
    return db.collection<Record<string, unknown>>(
      this.collectionName('SCHEDULING_IDEMPOTENCY_COLLECTION', 'cup_schedule_idempotency')
    );
  }

  private async locks(): Promise<Collection<Record<string, unknown>>> {
    const db = await this.getDb();
    return db.collection<Record<string, unknown>>(
      this.collectionName('SCHEDULING_LOCKS_COLLECTION', 'cup_schedule_locks')
    );
  }

  async upcomingDays(stationId: string, from: string) {
    return this.guard(async () => {
      const rows = await (await this.occurrences()).aggregate<{ _id: string }>([
        { $match: { stationId, status: 'CONFIRMED', date: { $gte: from } } },
        { $group: { _id: '$date' } }, { $sort: { _id: 1 } }, { $limit: 32 }
      ], { maxTimeMS: 2000, collation: { locale: 'en', strength: 2 } }).toArray();
      return rows.map(row => row._id);
    });
  }

  async listByDay(stationId: string, date: string): Promise<ScheduleOccurrence[]> {
    return this.guard(async () => {
      const collection = await this.occurrences();
      const rows = await collection
        .find({ stationId, date }, { projection: { _id: 0, lundaReceipts: 0 } })
        .sort({ courtId: 1, startMinute: 1 })
        .toArray();
      return rows.map(occurrenceRow);
    });
  }

  async getById(id: string): Promise<ScheduleOccurrence | null> {
    return this.guard(async () => {
      const collection = await this.occurrences();
      const row = await collection.findOne({ _id: id as never }, { projection: { _id: 0, lundaReceipts: 0 } });
      return row ? occurrenceRow(row) : null;
    });
  }

  async listEvents(occurrenceId: string): Promise<ScheduleEvent[]> {
    return this.guard(async () => {
      const collection = await this.events();
      const rows = await collection
        .find({ occurrenceId }, { projection: { _id: 0 } })
        .sort({ at: 1, id: 1 })
        .toArray();
      return rows as unknown as ScheduleEvent[];
    });
  }

  async findIdempotency(actorId: string, key: string): Promise<ScheduleIdempotencyRecord | null> {
    return this.guard(async () => {
      const collection = await this.idempotency();
      const row = await collection.findOne(
        { _id: (actorId + ':' + key) as never },
        { projection: { _id: 0 } }
      );
      return (row as unknown as ScheduleIdempotencyRecord) ?? null;
    });
  }

  async commit(input: ScheduleCommitInput): Promise<ScheduleCommitResult> {
    return this.guard(async () => {
      const client = await this.requireClient();
      const session = client.startSession();
      const options: TransactionOptions = {
        readConcern: { level: 'snapshot' },
        writeConcern: { w: 'majority' }
      };
      try {
        const outcome = await session.withTransaction(async (): Promise<ScheduleCommitResult> => {
          const idempotencyCollection = await this.idempotency();
          const idempotencyId = (input.actorId + ':' + input.key) as never;
          const existing = await idempotencyCollection.findOne(
            { _id: idempotencyId },
            { session }
          );
          if (existing) {
            return { status: 'replayed', existing: stripId(existing) as ScheduleIdempotencyRecord };
          }
          const occurrencesCollection = await this.occurrences();
          const outbox = input.job ? { lundaJob: input.job } : {};
          if (input.write.kind === 'insert') {
            await occurrencesCollection.insertOne(
              { ...input.write.occurrence, ...outbox, _id: input.write.occurrence.id as never },
              { session }
            );
          } else if (input.write.kind === 'replace') {
            const result = await occurrencesCollection.updateOne(
              {
                _id: input.write.id as never,
                version: input.write.expectedVersion,
                ...(input.job?.previous ? { 'lundaJob.binding': input.job.binding, lundaSync: 'SYNCED' } : {})
              },
              { $set: { ...input.write.next, ...outbox } },
              { session }
            );
            if (result.modifiedCount !== 1) return { status: 'version_conflict' };
          }
          if (input.event) {
            const eventsCollection = await this.events();
            await eventsCollection.insertOne(
              { ...input.event, _id: input.event.id as never },
              { session }
            );
          }
          await idempotencyCollection.insertOne(
            { ...input.idempotency, _id: idempotencyId },
            { session }
          );
          return { status: 'committed', result: input.idempotency.result };
        }, options);
        return outcome;
      } catch (error) {
        if (error instanceof MongoServerError && error.code === 11000) {
          const existing = await this.findIdempotency(input.actorId, input.key).catch(() => null);
          if (existing) return { status: 'replayed', existing };
        }
        throw error;
      } finally {
        await session.endSession().catch(() => undefined);
      }
    });
  }

  async withDayLocks<T>(keys: string[], fn: () => Promise<T>): Promise<T> {
    const uniqueKeys = Array.from(new Set(keys.filter(Boolean))).sort();
    let lockCollection: Collection<Record<string, unknown>>;
    try {
      lockCollection = await this.locks();
    } catch (error) {
      if (error instanceof ServiceUnavailableException) throw error;
      throw this.storageError();
    }
    const owner = randomUUID();
    const acquired: string[] = [];
    const deadline = Date.now() + 5000;
    try {
      for (const key of uniqueKeys) {
        let acquiredKey = false;
        while (!acquiredKey) {
          const now = new Date();
          try {
            const result = await lockCollection.findOneAndUpdate(
              {
                _id: key as never,
                $or: [{ expiresAt: { $lte: now } }, { owner }]
              },
              {
                $set: {
                  owner,
                  expiresAt: new Date(now.getTime() + 15000)
                }
              },
              { upsert: true, returnDocument: 'after' }
            );
            if (result) acquiredKey = true;
          } catch (error) {
            if (!(error instanceof MongoServerError) || error.code !== 11000) {
              if (error instanceof ServiceUnavailableException) throw error;
              throw this.storageError();
            }
          }
          if (!acquiredKey) {
            if (Date.now() > deadline) {
              throw new ServiceUnavailableException({
                code: 'SCHEDULE_STORAGE_BUSY',
                message: 'Расписание занято другой операцией, повторите позже'
              });
            }
            await new Promise<void>((resolve) => setTimeout(resolve, 20));
          }
        }
        acquired.push(key);
      }
      return await fn();
    } finally {
      for (const key of acquired) {
        await lockCollection.deleteOne({ _id: key as never, owner }).catch(() => undefined);
      }
    }
  }

  // The two standalone processes share one FIFO. Keep expiresAt as the actual
  // gate so older workers and Retry-After can still push the next grant back.
  private zavidovoSlowUntil = 0;
  private async zavidovoQuota(locks:Collection<Record<string,unknown>>, key:string) {
    const _id=key as never;
    // Pick the lease before CAS. An acknowledgement must leave >=50 ms
    // before the next reservation. A seventh admission takes >=50+5*200 ms,
    // including mixed workers using the fixed 200 ms lease.
    const normal=200, extended=400, margin=50, started=Date.now(), deadline=started+1500;
    const noteLatency=(before:number,after:number)=>{
      if (after-before>normal-margin) this.zavidovoSlowUntil=after+5000;
    };
    const id=randomUUID();
    let discarded=0,maxAckMs=0,depth=0,collisions=0;
    const busy=()=>{
      console.warn('LUNDA_QUOTA '+JSON.stringify({event:'QUOTA_WAIT',elapsedMs:Date.now()-started,
        discarded,maxAckMs,depth,collisions}));
      return Object.assign(this.storageError(),{lundaQueueBusy:true});
    };
    const sleep=(ms:number)=>new Promise(resolve=>setTimeout(resolve,ms));
    type Ticket={id:string;until:Date};
    while (Date.now()<deadline) {
      const readAt=Date.now();
      const row=await locks.findOne({_id});
      const now=Date.now();
      noteLatency(readAt,now);
      const interval=now<this.zavidovoSlowUntil ? extended : normal;
      if (now<started || now>=deadline) break;
      if (row && !(row.expiresAt instanceof Date)) throw this.storageError();
      const next=row ? (row.expiresAt as Date).getTime() : 0;
      if (!Number.isSafeInteger(next)) throw this.storageError();
      if (next>=deadline && next-now>extended)
        throw Object.assign(this.storageError(),{lundaPauseUntil:next});

      const list=row?.lundaQueue ?? [];
      if (!Array.isArray(list) || list.length>8 || list.some(t=>!t || typeof t.id!=='string' ||
          !(t.until instanceof Date) || !Number.isSafeInteger(t.until.getTime()))) throw this.storageError();
      const queue:Ticket[]=list.filter(t=>t.until.getTime()>now);
      depth=Math.max(depth,queue.length);
      let index=queue.findIndex(t=>t.id===id);
      const joined=index>=0;
      if (!joined) {
        if (queue.length>=8) throw busy();
        index=queue.push({id,until:new Date(deadline)})-1;
      }
      const grant=index===0 && now>=next;
      if (!joined || grant || queue.length!==list.length) {
        // Match both the FIFO revision and the legacy gate. A concurrent pause
        // or grant invalidates the snapshot, including for a sleeping waiter.
        const match=row ? {_id,expiresAt:row.expiresAt,lundaRevision:row.lundaRevision ?? null} : {_id,expiresAt:{$exists:false}};
        try {
          const result=await locks.updateOne(match,{$set:{
            expiresAt:grant ? new Date(now+interval) : new Date(next),
            lundaRevision:randomUUID(),lundaQueue:grant ? queue.slice(1) : queue
          }},{upsert:!row});
          noteLatency(now,Date.now());
          if (!result.matchedCount && !result.upsertedCount) {collisions++;continue;}
        } catch (e) {
          if (!row && e instanceof MongoServerError && e.code===11000) {collisions++;continue;}
          throw e;
        }
        if (grant) {
          const at=Date.now();
          maxAckMs=Math.max(maxAckMs,at-now);
          if (at>=now && at<deadline && at-now<=interval-margin) return;
          discarded++;
          // A slow database acknowledgement cannot be spent next to a later
          // grant. Discard this turn before the caller can authorize a send.
          continue;
        }
      }
      const wait=index===0 ? next-now : Math.min(normal,queue[0].until.getTime()-now,next>now ? next-now+10 : 20);
      await sleep(Math.max(1,Math.min(deadline-Date.now(),now+wait-Date.now())));
    }
    throw busy();
  }

  async governLunda(station: string, pauseUntil?: number) {
    await this.guard(async () => {
      const locks = await this.locks();
      const key = 'lunda-rate/' + station;
      const _id = key as never;
      if (pauseUntil) {
        await locks.updateOne({ _id }, { $max: { expiresAt: new Date(pauseUntil) } }, { upsert: true });
        return;
      }
      if (station==='Zavidovo') return this.zavidovoQuota(locks,key);
      const deadline = Date.now() + 1500;
      do {
        const now = new Date();
        try {
          const slot = await locks.findOneAndUpdate(
            { _id, expiresAt: { $lte: now } },
            { $set: { expiresAt: new Date(now.getTime() + 125) } },
            { upsert: true, returnDocument: 'after' }
          );
          if (slot) return;
        } catch (e) {
          if (!(e instanceof MongoServerError) || e.code !== 11000) throw e;
        }
        await new Promise(resolve => setTimeout(resolve, 65));
      } while (Date.now() < deadline);
      throw this.storageError();
    });
  }

  async claim(stations: string[], now: number): Promise<Claim | null> {
    return this.guard(async () => {
      const row = await (await this.occurrences()).findOneAndUpdate(
        { stationId: { $in: stations }, lundaSync: { $in: ['PENDING','REVIEW','CONFLICT'] }, 'lundaJob.due': { $lte: now } },
        { $set: { 'lundaJob.due': now + 30000, 'lundaJob.lease': randomUUID() }, $inc: { 'lundaJob.attempts': 1 } },
        { returnDocument: 'after', sort: { 'lundaJob.due': 1 }, writeConcern: { w: 'majority' },
          projection: { _id: 0, stationId: 1, id: 1, version: 1, lundaJob: 1, lundaUid: 1, lundaSync: 1 } }
      );
      return row as unknown as Claim | null;
    });
  }

  private lease(claim: Claim) {
    return { _id: claim.id as never, stationId: claim.stationId, version: claim.version,
      lundaSync: claim.lundaSync, 'lundaJob.lease': claim.lundaJob.lease };
  }

  async markSent(claim: Claim): Promise<boolean> {
    return this.guard(async () => {
      const result = await (await this.occurrences()).updateOne(
        { ...this.lease(claim), lundaSync: 'PENDING', 'lundaJob.verifyOnly': { $ne: true }, 'lundaJob.sent': { $ne: true }, 'lundaJob.due': { $gt: Date.now() } },
        { $set: { 'lundaJob.sent': true } }, { writeConcern: { w: 'majority' } }
      );
      return result.modifiedCount === 1;
    });
  }

  async resolveJob(claim: Claim, result: Resolution): Promise<void> {
    await this.guard(async () => {
      const fields: Record<string, unknown> = { lundaSync: result.state };
      if (result.uid) fields.lundaUid = result.uid;
      if (result.placeholderProof) fields['lundaJob.placeholderProof'] = result.placeholderProof;
      if (result.state !== 'PENDING') fields['lundaJob.verifyOnly'] = true;
      fields['lundaJob.due'] = result.due ?? Number.MAX_SAFE_INTEGER;
      const receipt = {
        version: claim.version, attempt: claim.lundaJob.attempts, at: new Date(),
        operation: !claim.lundaJob.target ? 'cancel' : claim.lundaJob.previous ? 'move' : 'create',
        state: result.state
      };
      await (await this.occurrences()).updateOne(this.lease(claim), {
        $set: fields, $unset: { 'lundaJob.lease': '' }, $push: { lundaReceipts: receipt }
      }, { writeConcern: { w: 'majority' } });
    });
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
  const production = String(process.env.NODE_ENV ?? '').trim().toLowerCase() === 'production';
  const forceMemory = ['1', 'true', 'yes'].includes(
    String(process.env.SCHEDULING_MEMORY_STORE ?? '').trim().toLowerCase()
  );
  if (production) {
    return uri ? new MongoSchedulingStore() : new UnavailableSchedulingStore();
  }
  if (forceMemory) return new MemorySchedulingStore();
  return uri ? new MongoSchedulingStore() : new MemorySchedulingStore();
}
