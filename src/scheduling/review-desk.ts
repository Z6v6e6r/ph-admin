import { BadRequestException, ConflictException, ForbiddenException, HttpException, Logger, ServiceUnavailableException } from '@nestjs/common';
import { createHash, createHmac, randomUUID } from 'node:crypto';
import { existsSync, lstatSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import type { RequestUser } from '../common/rbac/request-user.interface';
import { Availability, bookingCard, CardFields } from './booking-card';
import type { Interval } from './viva-grid';
import { overlaps } from './viva-grid';
import { RecheckReason, safeReason } from './recheck-diagnostics';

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
  request: string | null; action: 'CHECK' | 'HOLD' | 'RELEASE' | 'CARD' | 'RECHECK'; outcome: Outcome | 'HELD' | 'RELEASED' | 'ENDED' | 'LIMIT' | 'SAVED' | 'CONFIRMED';
};
type Result = { outcome:Row['outcome']; id?:string; expiresAt?:number };
const ttl = 300000;
const day = 86400000;
const digest = (s: string) => createHash('sha256').update(s).digest('hex');
export const deskActor = (id: string) => digest('Zavidovo/desk/' + id);
const owner = (user: RequestUser) => deskActor(user.id);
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

// Explicit additive preparation on the existing desk file. A v1-only launcher can
// continue to use desk independently. Never create tables on service startup.
export function prepareBookingCards(file: string) {
  new ReviewDesk(file).close();
  const db = connect(file);
  try {
    db.exec(`BEGIN IMMEDIATE;
      CREATE TABLE IF NOT EXISTS desk_details (
        hold TEXT PRIMARY KEY, version INTEGER NOT NULL DEFAULT 0, payload TEXT,
        checked INTEGER NOT NULL, availability TEXT NOT NULL
      ) STRICT;
      COMMIT;`);
    trackExisting(db,Date.now());
  } finally { db.close(); }
}

export type Watched = Row & { checked:number; availability:Availability; version:number };
type Receipt = {version:number;payload:string|null};

function trackExisting(db: Database, now: number) {
  db.prepare(`INSERT OR IGNORE INTO desk_details(hold,checked,availability)
    SELECT id,0,'UNAVAILABLE' FROM desk WHERE released IS NULL AND expires>?`).run(now);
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
  readonly cardsEnabled: boolean;
  readonly identity: {dev:bigint; ino:bigint};
  constructor(readonly file: string) {
    if (!existsSync(file)) throw Error('SCHEDULE_DESK_UNPREPARED');
    this.identity = lstatSync(file,{bigint:true});
    this.db = connect(file);
    try {
      const version = this.db.prepare('PRAGMA user_version').get<{user_version:number}>();
      if (version?.user_version !== 1) throw Error('SCHEDULE_DESK_SCHEMA');
      this.cardsEnabled = !!this.db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='desk_details'").get();
      if (this.cardsEnabled) {
        this.db.prepare('SELECT hold,version,payload,checked,availability FROM desk_details LIMIT 0').all();
        this.db.exec('PRAGMA secure_delete=ON;');
      }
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

  private owned(user: RequestUser, id: string, now: number) {
    const row = this.db.prepare("SELECT * FROM desk WHERE id=? AND actor=? AND outcome='HELD' AND released IS NULL AND expires>?")
      .get(id,owner(user),now);
    if (!row || !this.cardsEnabled) throw new ForbiddenException({
      code:'SCHEDULE_CARD_FORBIDDEN',message:'Карточка доступна только владельцу действующего удержания'
    });
    return row;
  }

  // Check before provider I/O without returning or parsing personal fields.
  assertConfirmable(user: RequestUser, id: string, version: number, date: string) {
    this.tx(now => {
      const row = this.owned(user,id,now);
      if (row.date !== date || !this.db.prepare(
        'SELECT 1 FROM desk_details WHERE hold=? AND version=? AND payload IS NOT NULL'
      ).get(id,version)) throw new ConflictException({code:'SCHEDULE_CARD_VERSION'});
    },false);
  }

  card(user: RequestUser, id: string) {
    return this.tx(now => {
      const row = this.owned(user,id,now);
      const data = this.db.prepare('SELECT version,payload FROM desk_details WHERE hold=?').get<Receipt>(id);
      if (!data) throw offline();
      const others = this.db.prepare(`SELECT payload FROM desk_details JOIN desk ON desk.id=desk_details.hold
        WHERE actor=? AND id<>? AND released IS NULL AND expires>? AND payload IS NOT NULL LIMIT 1`)
        .get<Pick<Receipt,'payload'>>(owner(user),id,now);
      const other: CardFields | null = others?.payload ? JSON.parse(others.payload) : null;
      return {id, ...slot(row), date:row.date, expiresAt:row.expires, version:data.version,
        fields:data.payload ? JSON.parse(data.payload) as CardFields : null,
        suggestion:other ? {customer:other.customer,phone:other.phone,coach:other.coach} : null};
    },false);
  }

  saveCard(user: RequestUser, id: string, body: unknown, key: unknown) {
    const {fields,version} = bookingCard(body);
    const cmd = command(user,key);
    // Never store personal fields or a bare fingerprint of them in the history.
    const request = createHmac('sha256',String(key)).update(JSON.stringify(['card',id,version,fields])).digest('hex');
    return this.tx(now => {
      // Only a receipt can be replayed after expiry. No card read or recreation.
      const retry = this.replay(cmd,request,now);
      if (!retry) {
        const row = this.owned(user,id,now);
        const updated = this.db.prepare('UPDATE desk_details SET version=version+1,payload=? WHERE hold=? AND version=? RETURNING version')
          .get<Receipt>(JSON.stringify(fields),id,version);
        if (!updated) throw new ConflictException({code:'SCHEDULE_CARD_VERSION',message:'Карточка изменена в другой вкладке'});
        this.insert(owner(user),now,row,'CARD','SAVED',cmd,request);
      }
      return {version:version+1, outcome:'SAVED' as const};
    });
  }

  private watched(now: number, date?: string) {
    const statement = this.db.prepare(`SELECT d.*, w.checked, w.availability, w.version
      FROM desk_details w JOIN desk d ON d.id=w.hold
      WHERE d.released IS NULL AND d.expires>? AND (?='' OR d.date=?) ORDER BY w.checked,d.startMinute`);
    return statement.all(now,date ?? '',date ?? '') as Watched[];
  }

  due(priorityDate?: string) {
    if (!this.tx(now=>this.db.prepare(`SELECT 1 FROM desk_details
        UNION ALL SELECT 1 FROM desk WHERE released IS NULL AND expires>? LIMIT 1`).get(now),false)) return [];
    return this.tx(now => {
      this.db.prepare(`DELETE FROM desk_details WHERE NOT EXISTS
        (SELECT 1 FROM desk WHERE id=desk_details.hold AND expires>? AND released IS NULL)`).run(now);
      trackExisting(this.db,now);
      const pending = this.watched(now);
      const date = pending.find(h=>h.checked<=now-20000 || h.checked>now)?.date ??
        pending.find(h=>h.date===priorityDate && h.checked<=now-5000)?.date;
      return date ? pending.filter(h=>h.date===date) : [];
    });
  }

  reconcile(rows: Watched[], checked: number, assess: (s:Interval)=>Availability,
    failure: (s:Interval)=>RecheckReason) {
    return this.tx(now => {
      const reasons = new Set<RecheckReason>();
      for (const row of rows) {
        const stale = checked>now || now-checked>60000;
        const value = stale ? 'UNAVAILABLE' : assess(row);
        const updated = this.db.prepare(`UPDATE desk_details SET availability=?,checked=?
          WHERE hold=? AND checked=? AND EXISTS
          (SELECT 1 FROM desk WHERE id=? AND expires>? AND released IS NULL) RETURNING hold`)
          .get(value,checked,row.id,row.checked,row.id,now);
        if (!updated) continue;
        const reason = value==='UNAVAILABLE' ? (stale ? 'STALE' : safeReason(failure(row))) : undefined;
        if (reason) reasons.add(reason);
        // RECHECK is never a user command. Its nullable request field has no replay hash.
        if (row.availability===value) {
          if (!reason) continue;
          // Repeated failures do not displace journal history. A changed cause is a new observation.
          const last = this.db.prepare(`SELECT request FROM desk WHERE date=? AND action='RECHECK'
            AND at>=? AND actor=? AND courtId=? AND startMinute=? AND durationMinutes=?
            ORDER BY at DESC,rowid DESC LIMIT 1`)
            .get(row.date,row.at,row.actor,row.courtId,row.startMinute,row.durationMinutes);
          if (last?.request===reason) continue;
        }
        this.insert(row.actor,now,row,'RECHECK',value,null,reason ?? null);
      }
      return reasons;
    });
  }

  private active(date: string, now: number) {
    return this.db.prepare('SELECT * FROM desk WHERE date=? AND expires>? AND released IS NULL ORDER BY startMinute').all(date, now);
  }

  // Keep the hold snapshot locked through the synchronous simulation commit. No desk mutation.
  withHoldSnapshot<T>(date:string,fn:(holds:Interval[])=>T):T {
    return this.tx(now=>fn(this.active(date,now).map(slot)),false);
  }

  view(user: RequestUser, date: string, canHold: boolean) {
    const actor = owner(user);
    return this.tx(now => {
      const observations = this.cardsEnabled ? this.watched(now,date) : [];
      const holds = this.active(date, now).map(r => {
        const mine = r.actor === actor;
        const watch = observations.find(h=>h.id===r.id);
        const availability: Availability = watch && now>=watch.checked && now-watch.checked<=60000
          ? watch.availability : 'UNAVAILABLE';
        return {...slot(r), expiresAt:r.expires!, mine,
          ...(this.cardsEnabled ? {availability,checkedAt:watch?.checked ?? 0} : {}),
          ...(canHold && mine ? {id:r.id, ...(watch ? {cardVersion:watch.version} : {})} : {})};
      });
      // A stream of read checks must never displace hold/release history.
      const recent = (action: Row['action']) => this.db.prepare(
        'SELECT *,rowid AS seq FROM desk WHERE date=? AND action=? AND at>=? ORDER BY at DESC,rowid DESC LIMIT 50'
      ).all(date,action,now - 30 * day);
      const byTime = (a: Row, b: Row) => b.at-a.at || b.seq-a.seq;
      const commands = [...recent('HOLD'), ...recent('RELEASE')].sort(byTime).slice(0,50);
      const updates = this.cardsEnabled ? [...recent('CARD'), ...recent('RECHECK')] : [];
      const journal = [...commands, ...recent('CHECK'), ...updates].sort(byTime).map(r => ({
          ...slot(r), at:r.at, mine:r.actor === actor, action:r.action, outcome:r.outcome,
          ...(r.action==='RECHECK' && r.outcome==='UNAVAILABLE' && safeReason(r.request)
            ? {reason:safeReason(r.request)} : {}),
          ...(r.expires ? {expiresAt:r.expires, releasedAt:r.released} : {})
        }));
      return {canHold, holds, journal};
    }, false);
  }

  private insert(actor: string, now: number, s: Slot, action: Row['action'], outcome: Row['outcome'],
    cmd: string | null = null, request: string | null = null, expires: number | null = null) {
    if (action !== 'RELEASE' && action !== 'RECHECK' && this.db.prepare(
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
      if (expiresAt && this.cardsEnabled) this.db.prepare(
        "INSERT INTO desk_details(hold,checked,availability) VALUES (?,?,'OFFER')"
      ).run(id,Date.parse(result.checkedAt!));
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
      if (this.cardsEnabled) this.db.prepare('DELETE FROM desk_details WHERE hold=?').run(id);
      this.insert(actor,now,r,'RELEASE','RELEASED',cmd,request);
      return {outcome:'RELEASED'};
    });
  }
}
