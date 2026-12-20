import { BadRequestException, ConflictException, ForbiddenException, HttpException, Logger, ServiceUnavailableException } from '@nestjs/common';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import type { RequestUser } from '../common/rbac/request-user.interface';
import type { Interval } from './viva-grid';
import { overlaps } from './viva-grid';

// Loaded only in the isolated process. The project still compiles against Node 20 types.
type Statement = {
  run(...values: (string | number | null)[]): unknown;
  get<T = Row>(...values: (string | number)[]): T | undefined;
  all(...values: (string | number)[]): Row[];
};
type Database = { exec(sql: string): void; prepare(sql: string): Statement; close(): void };
type Slot = Interval & { date: string };
type Outcome = 'OFFER' | 'UNAVAILABLE' | 'NOT_OFFERED' | 'BUSY' | 'CLOSED' | 'IN_USE' | 'CONCURRENT';
type Row = Slot & {
  seq: number; id: string; actor: string; at: number; expires: number | null; released: number | null;
  request: string | null; action: 'CHECK' | 'HOLD' | 'RELEASE'; outcome: Outcome | 'HELD' | 'RELEASED' | 'ENDED' | 'LIMIT';
};
type Result = { outcome:Row['outcome']; id?:string; expiresAt?:number };
const ttl = 300000;
const day = 86400000;
const digest = (s: string) => createHash('sha256').update(s).digest('hex');
const owner = (user: RequestUser) => digest('Zavidovo/desk/' + user.id);
function offline() {
  Logger.error('SCHEDULE_DESK_OFFLINE','ReviewDesk');
  return new ServiceUnavailableException({ code: 'SCHEDULE_DESK_OFFLINE', message: 'Журнал недоступен. Обновите сетку.' });
}

function connect(file: string): Database {
  if (!isAbsolute(file)) throw Error('SCHEDULE_DESK_PATH');
  const db: Database = new (require('node:sqlite').DatabaseSync)(file);
  db.exec('PRAGMA busy_timeout=100; PRAGMA synchronous=FULL;');
  return db;
}

// Explicit one-off preparation. Never executed by the application on startup.
export function prepareReviewDesk(file: string) {
  const db = connect(file);
  try {
    const version = db.prepare('PRAGMA user_version').get<{user_version:number}>();
    if (version?.user_version === 1) return;
    if (version?.user_version !== 0 || db.prepare("SELECT name FROM sqlite_master WHERE type='table'").get())
      throw Error('SCHEDULE_DESK_SCHEMA');
    db.exec(`BEGIN IMMEDIATE;
      CREATE TABLE desk (
        id TEXT PRIMARY KEY, actor TEXT NOT NULL, at INTEGER NOT NULL, date TEXT NOT NULL,
        courtId TEXT NOT NULL, startMinute INTEGER NOT NULL, durationMinutes INTEGER NOT NULL,
        action TEXT NOT NULL, outcome TEXT NOT NULL, expires INTEGER, released INTEGER,
        command TEXT UNIQUE, request TEXT
      ) STRICT;
      CREATE INDEX journal_day ON desk(date, action, at);
      CREATE INDEX command_rate ON desk(actor, action, at);
      CREATE INDEX active_holds ON desk(date, expires) WHERE released IS NULL AND expires IS NOT NULL;
      CREATE INDEX active_actor ON desk(actor, expires) WHERE released IS NULL AND expires IS NOT NULL;
      CREATE INDEX purge_time ON desk(at);
      PRAGMA user_version=1;
      COMMIT;`);
  } finally { db.close(); }
}

function command(user: RequestUser, key: unknown) {
  if (typeof key !== 'string' || !/^[a-zA-Z0-9_-]{16,96}$/.test(key))
    throw new BadRequestException({code:'SCHEDULE_HOLD_KEY', message:'Нужен ключ повторного запроса'});
  return digest(owner(user) + '/' + key);
}
function slot(row: Slot) {
  return {courtId:row.courtId, startMinute:row.startMinute, durationMinutes:row.durationMinutes};
}

export class ReviewDesk {
  private readonly db: Database;
  constructor(file: string) {
    if (!existsSync(file)) throw Error('SCHEDULE_DESK_UNPREPARED');
    this.db = connect(file);
    try {
      const version = this.db.prepare('PRAGMA user_version').get<{user_version:number}>();
      if (version?.user_version !== 1) throw Error('SCHEDULE_DESK_SCHEMA');
      this.db.prepare('SELECT id, actor, date, at, command, request, action, outcome, released, expires, courtId, startMinute, durationMinutes FROM desk LIMIT 0').all();
    } catch (e) { this.close(); throw e; }
  }
  close() { this.db.close(); }

  private tx<T>(fn: (now: number) => T, write = true): T {
    try {
      this.db.exec(write ? 'BEGIN IMMEDIATE' : 'BEGIN');
      try {
        const now = Date.now();
        if (write) this.db.prepare('DELETE FROM desk WHERE at < ?').run(now - 30 * day);
        const result = fn(now);
        this.db.exec('COMMIT');
        return result;
      } catch (e) { this.db.exec('ROLLBACK'); throw e; }
    } catch (e) {
      if (e instanceof HttpException) throw e;
      throw offline();
    }
  }

  private active(date: string, now: number) {
    return this.db.prepare('SELECT * FROM desk WHERE date=? AND expires>? AND released IS NULL ORDER BY startMinute').all(date, now);
  }

  view(user: RequestUser, date: string, canHold: boolean) {
    const actor = owner(user);
    return this.tx(now => {
      const holds = this.active(date, now).map(r => ({
        ...slot(r), expiresAt: r.expires!, mine: r.actor === actor,
        ...(canHold && r.actor === actor ? {id:r.id} : {})
      }));
      // A stream of read checks must never displace hold/release history.
      const recent = (action: Row['action']) => this.db.prepare(
        'SELECT *,rowid AS seq FROM desk WHERE date=? AND action=? AND at>=? ORDER BY at DESC,rowid DESC LIMIT 50'
      ).all(date,action,now - 30 * day);
      const byTime = (a: Row, b: Row) => b.at-a.at || b.seq-a.seq;
      const commands = [...recent('HOLD'), ...recent('RELEASE')].sort(byTime).slice(0,50);
      const journal = [...commands, ...recent('CHECK')].sort(byTime).map(r => ({
          ...slot(r), at:r.at, mine:r.actor === actor, action:r.action, outcome:r.outcome,
          ...(r.expires ? {expiresAt:r.expires, releasedAt:r.released} : {})
        }));
      return {canHold, holds, journal};
    }, false);
  }

  private insert(actor: string, now: number, s: Slot, action: Row['action'], outcome: Row['outcome'],
    cmd: string | null = null, request: string | null = null, expires: number | null = null) {
    if (action !== 'RELEASE' && this.db.prepare(
      'SELECT 1 FROM desk WHERE actor=? AND action=? AND at>? LIMIT 1 OFFSET 29'
    ).get(actor,action,now-60000)) {
      throw new HttpException({code:'SCHEDULE_DESK_RATE',message:'Слишком много запросов. Повторите через минуту.'},429);
    }
    const id = randomUUID();
    this.db.prepare(`INSERT INTO desk(id,actor,at,date,courtId,startMinute,durationMinutes,action,outcome,command,request,expires)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`).run(id,actor,now,s.date,s.courtId,s.startMinute,s.durationMinutes,action,outcome,cmd,request,expires);
    return id;
  }

  check(user: RequestUser, s: Slot, outcome: Outcome) {
    return this.tx(now => {
      const held = this.active(s.date,now).some(r => overlaps(r,s));
      this.insert(owner(user),now,s,'CHECK',held ? 'IN_USE' : outcome);
      return held;
    });
  }

  private replay(cmd: string, request: string, now: number): Result | undefined {
    const r = this.db.prepare('SELECT * FROM desk WHERE command=?').get(cmd);
    if (!r) return;
    if (r.request !== request) throw new ConflictException({code:'SCHEDULE_HOLD_KEY_REUSED',message:'Запрос с этим ключом уже обработан'});
    if (r.outcome === 'HELD' && (r.released || r.expires! <= now)) return {outcome:'ENDED'};
    return {outcome:r.outcome, ...(r.expires ? {id:r.id,expiresAt:r.expires} : {})};
  }

  async acquire(user: RequestUser, s: Slot, key: unknown,
    verify: () => Promise<{outcome:Outcome; checkedAt:string | null}>): Promise<Result> {
    const cmd = command(user,key);
    const request = digest(JSON.stringify(['hold',s.date,s.courtId,s.startMinute,s.durationMinutes]));
    const prior = this.tx(now => this.replay(cmd,request,now),false);
    if (prior) return prior;
    // Keep provider I/O outside the transaction. Recheck all local leases under the file write lock.
    const result = await verify().catch(error => {
      if (error instanceof ForbiddenException || error instanceof BadRequestException) throw error;
      Logger.warn('SCHEDULE_HOLD_RECHECK_UNAVAILABLE','ReviewDesk');
      return {outcome:'UNAVAILABLE' as const,checkedAt:null};
    });
    return this.tx(now => {
      const retry = this.replay(cmd,request,now);
      if (retry) return retry;
      const start = Date.parse(s.date+'T00:00:00+03:00') + s.startMinute*60000;
      const age = now - Date.parse(result.checkedAt ?? '');
      const limited = this.db.prepare('SELECT id FROM desk WHERE actor=? AND expires>? AND released IS NULL LIMIT 1 OFFSET 1')
        .get(owner(user),now);
      const outcome = this.active(s.date,now).some(r => overlaps(r,s)) ? 'IN_USE' :
        result.outcome !== 'OFFER' ? result.outcome :
        start <= now || !(age >= 0 && age <= 60000) ? 'UNAVAILABLE' : limited ? 'LIMIT' : 'HELD';
      const expiresAt = outcome === 'HELD' ? Math.min(start,now+ttl) : null;
      const id = this.insert(owner(user),now,s,'HOLD',outcome,cmd,request,expiresAt);
      return {outcome,...(expiresAt ? {id,expiresAt} : {})};
    });
  }

  release(user: RequestUser, id: string, key: unknown) {
    const cmd = command(user,key);
    const request = digest('release/'+id);
    return this.tx(now => {
      const prior = this.replay(cmd,request,now);
      if (prior) return prior;
      const actor = owner(user);
      const r = this.db.prepare("SELECT * FROM desk WHERE id=? AND actor=? AND outcome='HELD'").get(id,actor);
      if (!r) throw new ForbiddenException({code:'SCHEDULE_HOLD_OWNER',message:'Можно снять только своё удержание'});
      if (r.released || r.expires! <= now) {
        this.insert(actor,now,r,'RELEASE','ENDED',cmd,request);
        return {outcome:'ENDED'};
      }
      this.db.prepare('UPDATE desk SET released=? WHERE id=?').run(now,id);
      this.insert(actor,now,r,'RELEASE','RELEASED',cmd,request);
      return {outcome:'RELEASED'};
    });
  }
}
