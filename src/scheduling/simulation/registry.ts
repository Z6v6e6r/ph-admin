import { BadRequestException, ConflictException, ForbiddenException, HttpException } from '@nestjs/common';
import { createHash, randomUUID } from 'node:crypto';
import { closeSync, existsSync, fsyncSync, linkSync, lstatSync, openSync, unlinkSync } from 'node:fs';
import { open, rename, unlink } from 'node:fs/promises';
import { dirname, isAbsolute } from 'node:path';
import type { ZavidovoSchedule } from '../../integrations/viva/zavidovo-schedule';
import type { ScheduleOccurrence } from '../scheduling.types';
import { deskActor, ReviewDesk } from '../review-desk';
import { attempt, Failure, isRecovery, Recovery, Target } from './recovery';
import { ChangePage, ChangeState, cursorValue, enqueueDays, ObservedBooking, operationalDay, sweep } from './observed';
import { describeVivaBreak } from './viva-breaks';
import { planCommands, Preview } from './dispatch-preview';
import { Interval, overlaps } from '../viva-grid';

type Frame = Awaited<ReturnType<ZavidovoSchedule['simulationDay']>>;
type Slot = Interval & {date:string};
type Source = Target | 'CUP';
type Status = 'PENDING' | 'SIMULATED' | 'CONFLICT' | 'MISSING' | 'CANCELLED' | 'REVIEW' | 'PAST' | 'PARTIAL' | 'VERIFY' | 'MANUAL';
type Entry = Slot & {
  id:string; source:Source; binding:string; owner?:string; revision:number; seen:number;
  recovery?:Recovery; fromCard?:boolean;
  observedAt?:string; listedAt?:string; observedShape?:string; status:Status; cancelled:boolean; missing:boolean; technical:boolean;
};
type Copy = {origin:string; target:Target; slot:Slot; revision:number};
type Day = {checked:number; failed:boolean; blocks:Interval[]; offers:Interval[]; unknown:string[]};
type State = {
  departed?: Record<string, {version:string; listedAt?:string; shape:string; at:number}>;
  entries:Entry[]; copies:Copy[]; days:Record<string,Day>; feed?:ChangeState; plans?:Preview[]};
type Statement = {
  run(...args:(string|number)[]):unknown;
  get<T>(...args:(string|number)[]):T|undefined;
  all<T>(...args:(string|number)[]):T[];
};
type DB = {exec(q:string):void; prepare(q:string):Statement; close():void};
type Command = {action:'CREATE'|'MOVE'|'CANCEL'|'CONFIRM'|'RETRY'; holdId?:string; cardVersion?:number; fault?:{target:Target;failure:Failure}; source:'CUP'|'LUNDA'; date:string; id?:string; revision?:number; slot?:Slot};
type Log = {at:number; origin:string; source:Source; target:Source|'REGISTRY'; action:string; revision:number};
const mode = 'SIMULATION' as const;
const hash = (s:string) => createHash('sha256').update('Zavidovo/simulation/'+s).digest('hex');
const instant = (s:Slot) => Date.parse(s.date+'T00:00:00+03:00')+s.startMinute*60000;
const interval = (s:Interval):Interval => ({courtId:s.courtId,startMinute:s.startMinute,durationMinutes:s.durationMinutes});
const slot = (s:Slot):Slot => ({date:s.date,...interval(s)});
const same = (a:Slot,b:Slot) => a.date===b.date && a.courtId===b.courtId && a.startMinute===b.startMinute && a.durationMinutes===b.durationMinutes;
const hits = (a:Slot,b:Slot) => a.date===b.date && overlaps(a,b);
const destinations = (s:Source):Target[] => s==='CUP' ? ['VIVA','LUNDA'] : [s==='VIVA'?'LUNDA':'VIVA'];
const fresh = (day:Day|undefined,now:number) => day && !day.failed && now>=day.checked && now-day.checked<=60000;
function valid(ok:unknown):asserts ok {
  if (!ok) throw new BadRequestException({code:'SIMULATION_INVALID'});
}
function limited():never { throw new HttpException({code:'SIMULATION_LIMIT'},429); }
function conflict(code:string):never { throw new ConflictException({code}); }
export function simulationDate(value:unknown):string {
  valid(typeof value==='string' && /^\d{4}-\d\d-\d\d$/.test(value) && Number.isFinite(Date.parse(value))
    && new Date(value).toISOString().slice(0,10)===value);
  return value;
}
function validateInterval(s:Interval) {
  valid(/^court-[1-6]$/.test(s.courtId) && Number.isInteger(s.startMinute) && Number.isInteger(s.durationMinutes) &&
    s.startMinute>=0 && s.startMinute<1440 && s.durationMinutes>0 && s.durationMinutes<=1440);
}
export function parseSimulationCommand(raw:unknown):Command {
  valid(raw && typeof raw==='object' && !Array.isArray(raw));
  const body=raw as Record<string,unknown>;
  const {action,source,id,revision}=body;
  valid(body.stationId==='Zavidovo' && (source==='CUP'||source==='LUNDA') &&
    (action==='CREATE'||action==='MOVE'||action==='CANCEL'||action==='CONFIRM'||action==='RETRY'));
  const date=simulationDate(body.date);
  const c:Command={action,source,date};
  let count=4;
  if (body.fault !== undefined) {
    valid(action!=='RETRY' && typeof body.fault==='string' && /^(VIVA|LUNDA)_(DOWN|LOST|STOP)$/.test(body.fault));
    const [target,failure]=body.fault.split('_') as [Target,Failure];
    valid(destinations(source).includes(target));
    c.fault={target,failure}; count++;
  }
  if (action==='CONFIRM') {
    const {holdId,cardVersion}=body;
    valid(source==='CUP' && typeof holdId==='string' &&
      /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(holdId) &&
      typeof cardVersion==='number' && Number.isSafeInteger(cardVersion) && cardVersion>0);
    c.holdId=holdId; c.cardVersion=cardVersion; count+=2;
  } else if (action!=='CREATE') {
    valid(typeof id==='string' && /^[a-f0-9-]{36}$/.test(id) && typeof revision==='number' && Number.isSafeInteger(revision) && revision>0);
    c.id=id; c.revision=revision; count+=2;
  }
  if (action==='CREATE'||action==='MOVE') {
    const {courtId,startMinute,durationMinutes}=body;
    valid(typeof courtId==='string' && typeof startMinute==='number' && typeof durationMinutes==='number');
    c.slot={date,courtId,startMinute,durationMinutes};
    validateInterval(c.slot);
    valid(startMinute%30===0 && startMinute>=660 && startMinute+durationMinutes<=1380 && [60,90,120].includes(durationMinutes));
    count+=3;
  }
  valid(Object.keys(body).length===count);
  return c;
}

function connect(file:string):DB {
  const stat=lstatSync(file);
  if (!isAbsolute(file) || !stat.isFile() || stat.nlink!==1 || (stat.mode&0o777)!==0o600 ||
    stat.uid!==process.getuid?.()) throw Error('SIMULATION_PRIVATE_FILE');
  const db:DB=new (require('node:sqlite').DatabaseSync)(file);
  db.exec('PRAGMA trusted_schema=OFF; PRAGMA synchronous=FULL; PRAGMA busy_timeout=1000;');
  return db;
}

// Explicit preparation of a separate file. Never migrate the review desk or a CUP store.
export function prepareSimulation(file:string, binding?:string) {
  if (!isAbsolute(file)) throw Error('SIMULATION_PRIVATE_FILE');
  if (existsSync(file)) { new SimulationRegistry(file,binding).close(); return; }
  const tmp=file+'.'+randomUUID()+'.tmp';
  closeSync(openSync(tmp,'wx',0o600));
  try {
    const db=connect(tmp);
    try {
      db.exec(`BEGIN IMMEDIATE;
      CREATE TABLE zavidovo_sim (id INTEGER PRIMARY KEY CHECK(id=1), body TEXT NOT NULL) STRICT;
      INSERT INTO zavidovo_sim VALUES(1,'{"entries":[],"copies":[],"days":{}}');
      CREATE TABLE attempts (owner TEXT NOT NULL, at INTEGER NOT NULL) STRICT;
      CREATE TABLE receipts (command TEXT PRIMARY KEY, request TEXT NOT NULL, reply TEXT NOT NULL, at INTEGER NOT NULL) STRICT;
      CREATE TABLE events (seq INTEGER PRIMARY KEY, date TEXT NOT NULL, at INTEGER NOT NULL, origin TEXT NOT NULL,
        source TEXT NOT NULL, target TEXT NOT NULL, action TEXT NOT NULL, revision INTEGER NOT NULL) STRICT;
      CREATE INDEX sim_day ON events(date,seq);
      PRAGMA application_id=1515408691;
      PRAGMA user_version=1;
      COMMIT;`);
    } finally { db.close(); }
    if (binding) {
      valid(/^[a-f0-9]{64}$/.test(binding));
      const registry=connect(tmp);
      try {
        registry.exec('BEGIN IMMEDIATE; PRAGMA application_id=1515408692;');
        registry.prepare('UPDATE zavidovo_sim SET body=? WHERE id=1').run(JSON.stringify({
          entries:[],copies:[],days:{},feed:{binding,more:false,pending:[]}
        }));
        registry.exec('COMMIT');
      } finally { registry.close(); }
    }
    new SimulationRegistry(tmp,binding).close();
    // Publish a fully committed database without ever replacing another writer's file.
    linkSync(tmp,file);
  } finally { unlinkSync(tmp); }
  const dir=openSync(dirname(file),'r');
  try { fsyncSync(dir); } finally { closeSync(dir); }
}

type Receipt = {request:string; reply:string};
type Result = {mode:typeof mode; id:string; revision:number; status:Status};
// The isolated observer publishes dates only. This is neither a command nor a
// snapshot of bookings. No file operation is awaited by the registry or monitor.
type HintSource='VIVA'|'LUNDA';
type ChangedDates=Map<string,HintSource|'BOTH'>;
function noteChange(dates:ChangedDates|undefined,e:Entry) {
  if (!dates || e.source==='CUP' || e.technical || e.owner || e.cancelled) return;
  const previous=dates.get(e.date);
  dates.set(e.date,previous && previous!==e.source ? 'BOTH' : e.source);
}

export class ObserverPriorityWriter {
  private latest=new Map<string,{date:string;source:HintSource|'BOTH';at:number}>();
  private writing?:Promise<void>;
  private dirty=false;
  private failed=false;
  constructor(private readonly file:string) {}

  ready() {
    // An empty snapshot also proves that both isolated processes can use the
    // channel on a quiet day. No periodic writes or persisted queue.
    this.dirty=true;
    if (!this.writing) this.writing=this.flush();
  }

  publish(dates:ChangedDates) {
    const at=Date.now(),first=operationalDay(at),last=operationalDay(at,13);
    for (const [d,h] of this.latest)
      if (d<first || d>last || at<h.at || at-h.at>=180000) this.latest.delete(d);
    for (const [date,source] of dates) {
      if (date<first || date>last) continue;
      this.latest.set(date,{date,source,at});
      this.dirty=true;
    }
    if (this.dirty && !this.writing) this.writing=this.flush();
  }

  private async flush() {
    // At most one write in flight, plus the latest coalesced snapshot.
    while (this.dirty) {
      this.dirty=false;
      let created:string|undefined;
      try {
        const temp=this.file+'.'+randomUUID();
        const fd=await open(temp,'wx',0o600);
        created=temp;
        try { await fd.writeFile(JSON.stringify([...this.latest.values()])); }
        finally { await fd.close(); }
        await rename(temp,this.file);
        this.failed=false;
      } catch {
        if (created) await unlink(created).catch(()=>{});
        if (!this.failed) {
          this.failed=true;
          try { console.warn('SCHEDULE_PRIORITY WRITE_FAILED'); } catch { /* diagnostic only */ }
        }
      }
    }
    this.writing=undefined;
  }
  settled() { return this.writing; }
}

export class SimulationRegistry {
  private db:DB;
  private readonly identity: {dev:bigint; ino:bigint};
  constructor(private readonly file:string, binding?:string, readonly horizon:14|183=183,
    private readonly priority=binding && horizon===183 && process.env.ZAVIDOVO_PRIORITY_SHADOW==='1'
      ? new ObserverPriorityWriter('/run/phab-zavidovo-priority/dates.json') : undefined) {
    this.identity=lstatSync(file,{bigint:true});
    this.db=connect(file);
    try {
      if (this.db.prepare('PRAGMA application_id').get<{application_id:number}>()?.application_id!==(binding ? 1515408692 : 1515408691) ||
        this.db.prepare('PRAGMA user_version').get<{user_version:number}>()?.user_version!==1) throw Error('SIMULATION_SCHEMA');
      const {entries,copies,days,feed,departed}=this.state();
      if (this.horizon===14) {
        const last=operationalDay(Date.now(),13);
        valid(feed && entries.every(e=>!e.owner && e.courtId==='court-1' && e.date<=last) &&
          copies.every(c=>c.slot.courtId==='court-1' && c.slot.date<=last) &&
          Object.keys(days).every(d=>d<=last));
        for (const [key,mark] of Object.entries(departed ?? {})) {
          valid(/^[a-f0-9]{64}$/.test(key) && /^[a-f0-9]{64}$/.test(mark.shape) && Number.isSafeInteger(mark.at));
          cursorValue(mark.version);
          if (mark.listedAt!==undefined) valid(cursorValue(mark.listedAt)>cursorValue(mark.version));
        }
      }
      if (binding!==feed?.binding || !!binding!==!!feed) throw Error('SIMULATION_BINDING');
      if (feed) {
        valid(feed.reason===undefined || ['CURSOR','DETAIL','LIMIT','PROVIDER'].includes(feed.reason));
        valid(feed.failures===undefined || Number.isSafeInteger(feed.failures));
        valid([feed.checked,feed.blockedSince,feed.reconciled,feed.sweep].every(n=>n===undefined||Number.isSafeInteger(n)));
        valid(Array.isArray(feed.pending) && feed.pending.length<=this.horizon && typeof feed.more==='boolean');
        feed.pending.forEach(simulationDate);
        if (feed.cursor!==undefined) cursorValue(feed.cursor);
      }
      if (!Array.isArray(entries) || !Array.isArray(copies) || !days || typeof days!=='object' ||
          Array.isArray(days) || new Set(entries.map(e=>e.id)).size!==entries.length ||
          copies.some(c=>!entries.some(e=>e.id===c.origin && destinations(e.source).includes(c.target))))
        throw Error('SIMULATION_STATE');
      for (const e of entries) {
        simulationDate(e.date); validateInterval(e);
        if (e.observedAt!==undefined) cursorValue(e.observedAt);
        if (e.listedAt!==undefined) valid(cursorValue(e.listedAt)>cursorValue(e.observedAt));
        if (e.observedShape!==undefined) valid(/^[a-f0-9]{64}$/.test(e.observedShape));
        if (e.recovery!==undefined) valid(isRecovery(e.recovery) && !!e.owner && destinations(e.source).includes(e.recovery.target));
        valid(['CUP','VIVA','LUNDA'].includes(e.source) && typeof e.binding==='string' && Number.isInteger(e.revision));
      }
      for (const c of copies) { simulationDate(c.slot.date); validateInterval(c.slot); }
      for (const [date,d] of Object.entries(days)) {
        simulationDate(date); valid(Array.isArray(d.blocks) && Array.isArray(d.offers) && Array.isArray(d.unknown) && Number.isFinite(d.checked));
      }
    } catch (e) { this.close(); throw e; }
    this.priority?.ready();
  }
  checkDeskFile(desk:string) {
    const s=lstatSync(desk,{bigint:true});
    valid(isAbsolute(desk) && s.isFile() && s.dev===this.identity.dev && s.ino!==this.identity.ino &&
      Number(s.mode & BigInt(511))===0o600 && Number(s.nlink)===1 && Number(s.uid)===process.getuid?.());
  }
  close(){ this.db.close(); }
  private state():State {
    const row=this.db.prepare('SELECT body FROM zavidovo_sim WHERE id=1').get<{body:string}>();
    if (!row) throw Error('SIMULATION_SCHEMA');
    return JSON.parse(row.body);
  }
  private tx<T>(fn:(state:State,now:number,dates?:ChangedDates)=>T,write=true):T {
    const dates=write && this.priority && this.horizon===183 ? new Map<string,HintSource|'BOTH'>() : undefined;
    this.db.exec(write?'BEGIN IMMEDIATE':'BEGIN');
    try {
      const now=Date.now(), state=this.state();
      // Preserve the actual preimage even if the previous pass paused planning.
      if (write && this.horizon===14) {
        const first=operationalDay(now), last=operationalDay(now,13);
        const inside=(d:string)=>d>=first && d<=last;
        state.entries=state.entries.filter(e=>inside(e.date));
        state.copies=state.copies.filter(c=>inside(c.slot.date));
        for (const d of Object.keys(state.days)) if (!inside(d)) delete state.days[d];
        for (const [key,mark] of Object.entries(state.departed ?? {}))
          if (now-mark.at>14*86400000) delete state.departed![key];
      }
      const copySnapshot=write ? state.copies.map(c=>({...c})) : [];
      const result=fn(state,now,dates);
      if (write) {
        const cutoff=now-30*86400000;
        this.db.prepare('DELETE FROM receipts WHERE at<?').run(cutoff);
        this.db.prepare('DELETE FROM events WHERE at<?').run(cutoff);
        const before=new Date(cutoff).toISOString().slice(0,10);
        for (const date of Object.keys(state.days)) if (date<before) delete state.days[date];
        state.entries=state.entries.filter(e=>e.date>=before);
        const ids=new Set(state.entries.map(e=>e.id));
        state.copies=state.copies.filter(c=>ids.has(c.origin));
        if (state.feed && state.entries.length + Object.keys(state.departed ?? {}).length>10000) limited();
        state.plans=planCommands(state.entries,copySnapshot,state.plans ?? []);
        const body=JSON.stringify(state);
        if (state.feed && Buffer.byteLength(body)>32*1024*1024) limited();
        this.db.prepare('UPDATE zavidovo_sim SET body=? WHERE id=1').run(body);
      }
      this.db.exec('COMMIT');
      // A rejected transaction must never produce a hint, nor can a failed
      // diagnostic roll back an already committed observation.
      if (dates?.size) {
        try { this.priority?.publish(dates); } catch { /* diagnostic only */ }
      }
      return result;
    } catch (e) { this.db.exec('ROLLBACK'); throw e; }
  }
  private log(e:Entry,at:number,action:string,target:Log['target']='REGISTRY') {
    this.db.prepare('INSERT INTO events(date,at,origin,source,target,action,revision) VALUES(?,?,?,?,?,?,?)')
      .run(e.date,at,e.id,e.source,target,action,e.revision);
  }
  unavailable(date:string,started:number) {
    simulationDate(date);
    this.tx((state,now)=>{
      // Rotate a failed day behind other candidates instead of starving the sweep.
      if (state.feed) {
        state.feed.pending=state.feed.pending.filter(d=>d!==date);
        enqueueDays(state.feed,[date],now,false,this.horizon);
      }
      const day=state.days[date];
      if (!day || started>=day.checked) state.days[date]={checked:started,failed:true,blocks:[],offers:[],unknown:[]};
    });
  }

  feedState() {
    return this.tx(state=>state.feed,false);
  }

  feedFailure(reason:NonNullable<ChangeState['reason']>) {
    this.tx((state,now)=>{
      const feed=state.feed!;
      if (!feed.failed || !feed.sweep || now-feed.sweep>=86400000) sweep(feed,now,this.horizon);
      feed.failed=true;
      feed.reason=reason;
      feed.failures=(feed.failures ?? 0)+1;
      feed.blockedSince ??=now;
    });
  }

  applyChanges(page:ChangePage) {
    this.tx((state,now,dates)=>{
      const feed=state.feed!;
      valid(feed && feed.cursor===page.cursor);
      const next=cursorValue(page.next);
      if (feed.cursor && next<=cursorValue(feed.cursor)) {
        valid(next===cursorValue(feed.cursor) && !page.more);
        // Keep the entire inclusive boundary. A different booking can have
        // exactly the same timestamp. importBookings checks both saved clocks.
        if (page.bookings.length) valid(page.bookings.length<10 &&
          page.bookings.every(b=>cursorValue(b.listedAt ?? b.updatedAt)===next));
      }
      this.importBookings(state,page.bookings,now,dates);
      if (!feed.cursor || feed.failed || !feed.sweep || operationalDay(now)!==operationalDay(feed.sweep) ||
          (feed.checked && now-feed.checked>60000)) sweep(feed,now,this.horizon);
      delete feed.reason;
      delete feed.blockedSince;
      feed.failures=0;
      feed.cursor=page.next;
      feed.more=page.more;
      feed.failed=false;
      feed.checked=now;
    });
  }

  // Group slots by a club-bound opaque identity, including both halves of midnight.
  // A full detail replaces its group. An omitted group is never a cancellation.
  private importBookings(state:State,bookings:ObservedBooking[],now:number,dates?:ChangedDates,date?:string) {
    const seen=new Set<string>();
    const dirty=new Set<string>();
    for (const b of bookings) {
      valid(/^[a-f0-9]{64}$/.test(b.key) && !seen.has(b.key) &&
        (b.outsideCourt===undefined ? b.cancelled===(b.slots.length===0) :
          this.horizon===14 && b.outsideCourt===true && b.cancelled===false && !b.slots.length));
      seen.add(b.key);
      const prefix='l/'+b.key+'/';
      const previous=state.entries.filter(e=>e.binding.startsWith(prefix));
      const version=b.updatedAt===undefined ? undefined : cursorValue(b.updatedAt);
      // Compare the entire source version before clipping slots. A midnight boundary
      // can reveal a new half of the same booking without a change at the provider.
      const shape=version && hash(JSON.stringify([b.cancelled,b.slots]));
      // Neither clock may go backwards. A newer detail alone must not replace
      // a booking from a newer list, including after cancellation or restart.
      const listed=b.listedAt===undefined ? version : cursorValue(b.listedAt);
      if (b.listedAt!==undefined) valid(listed && version && listed>version);
      const verify=(stamp:string, priorShape?:string, priorList?:string)=>{
        const prior=cursorValue(stamp);
        const high=priorList===undefined ? prior : cursorValue(priorList);
        valid(version && listed && version>=prior && listed>=high &&
          ((version>prior && listed>high) || shape===priorShape));
      };
      for (const old of previous) {
        if (old.observedAt) verify(old.observedAt,old.observedShape,old.listedAt);
        old.listedAt=b.listedAt;
        old.observedAt=b.updatedAt;
        old.observedShape=shape;
      }
      const inside=(d:string)=>this.horizon!==14 ||
        (d>=operationalDay(now) && d<=operationalDay(now,13));
      if (this.horizon===14) {
        valid(b.updatedAt && shape && b.slots.every(s=>s.courtId==='court-1'));
        const mark=state.departed?.[b.key];
        if (mark) verify(mark.version,mark.shape,mark.listedAt);
        if (!b.slots.some(s=>inside(s.date))) {
          (state.departed ??= {})[b.key]={version:b.updatedAt,listedAt:b.listedAt,shape,at:now};
        } else if (mark) delete state.departed![b.key];
        // Retire only the affected indices on a move outside this window.
        // This is not a cancellation and must never generate a REMOVE plan.
        const retired=new Set<string>();
        for (const old of previous) {
          const s=b.slots[Number(old.binding.slice(prefix.length))];
          if (b.outsideCourt || (s && !inside(s.date))) { dirty.add(old.date); retired.add(old.id); }
        }
        if (retired.size) {
          state.entries=state.entries.filter(e=>!retired.has(e.id));
          state.copies=state.copies.filter(c=>!retired.has(c.origin));
        }
      }
      for (const old of previous) {
        const index=Number(old.binding.slice(prefix.length));
        if (index<b.slots.length || old.cancelled) continue;
        noteChange(dates,old);
        old.cancelled=true; old.missing=false; old.seen=now; old.revision++;
        dirty.add(old.date);
        this.log(old,now,'CANCEL','CUP');
      }
      b.slots.forEach((s,i)=>{
        simulationDate(s.date); validateInterval(s);
        if (!inside(s.date)) return;
        const binding=prefix+i;
        const old=previous.find(e=>e.binding===binding);
        if (old) {
          old.seen=now;
          const changed=old.cancelled || !same(old,s) || old.technical!==s.technical;
          if (!old.missing && !changed) return;
          dirty.add(old.date);
          if (changed) noteChange(dates,old);
          Object.assign(old,slot(s),{cancelled:false,missing:false,technical:s.technical,revision:old.revision+1,status:'PENDING'});
          if (changed) noteChange(dates,old);
          this.log(old,now,'UPDATE','CUP');
        } else {
          const e:Entry={...slot(s),id:randomUUID(),source:'LUNDA',binding,revision:1,seen:now,observedAt:b.updatedAt,listedAt:b.listedAt,observedShape:shape,
            technical:s.technical,cancelled:false,missing:false,status:'PENDING'};
          state.entries.push(e);
          noteChange(dates,e);
          this.log(e,now,'IMPORT','CUP');
        }
        dirty.add(s.date);
      });
    }
    if (date) {
      for (const e of state.entries) {
        if (e.source==='LUNDA' && !e.owner && e.date===date && !e.cancelled && !seen.has(e.binding.split('/')[1])) {
          e.missing=true;
        }
      }
    }
    for (const d of dirty) {
      if (state.days[d]) state.days[d].failed=true;
      this.reconcile(state,now,d,undefined,true);
    }
    enqueueDays(state.feed!,[...dirty],now,true,this.horizon);
  }

  // Reconcile by stable source key. Absence, partial coverage and explicit cancellation are distinct.
  ingest(date:string,frame:Frame,local:ScheduleOccurrence[],observed?:ObservedBooking[]) {
    simulationDate(date);
    const {snapshot,observations}=frame;
    const checked=Date.parse(snapshot.checkedAt);
    valid(snapshot.closures && Array.isArray(observations) && Number.isFinite(checked));
    const blocks=[...snapshot.closures,...snapshot.slots.filter(s=>s.kind==='closure'||s.startMinute===0 && !observations.some(o=>o.slot && same({date,...o.slot},{date,...s})))];
    [...blocks,...snapshot.offers].forEach(validateInterval);
    valid(snapshot.unverifiedCourts.every(id=>/^court-[1-6]$/.test(id)));
    return this.tx((state,now,dates)=>{
      valid(!!state.feed===!!observed);
      if (this.horizon===14) valid(date>=operationalDay(now) && date<=operationalDay(now,13));
      if (state.days[date]?.checked>=checked) return false;
      valid(checked<=now && now-checked<=60000);
      if (observed && state.feed) {
        this.importBookings(state,observed,now,dates,date);
        enqueueDays(state.feed,[],now,false,this.horizon);
        state.feed.pending=state.feed.pending.filter(d=>d!==date);
        if (!state.feed.pending.length && !state.feed.more && !state.feed.failed && state.feed.sweep &&
            (state.feed.reconciled ?? 0)<state.feed.sweep) state.feed.reconciled=now;
      }
      const seen=new Set<string>();
      const vivaDates=!dates || snapshot.unverifiedCourts.length || snapshot.rentalFailures?.panoramic ||
        snapshot.rentalFailures?.single ? undefined : dates;
      const take=(source:'VIVA'|'CUP',binding:string,value:Interval|null,technical=false)=>{
        valid(!seen.has(binding));
        seen.add(binding);
        const old=state.entries.find(e=>e.binding===binding);
        if (old && old.seen>=checked) return;
        if (!value) {
          if (old && old.date===date) {
            old.seen=checked;
            noteChange(vivaDates,old);
            if (!old.cancelled) { old.cancelled=true; old.missing=false; old.revision++; this.log(old,now,'CANCEL','CUP'); }
          }
          return;
        }
        validateInterval(value);
        const next={date,...interval(value)};
        if (old) {
          old.seen=checked; old.missing=false;
          if (!same(old,next) || old.cancelled || old.technical!==technical) {
            noteChange(vivaDates,old);
            Object.assign(old,next,{cancelled:false,technical,revision:old.revision+1});
            noteChange(vivaDates,old);
            this.log(old,now,'UPDATE','CUP');
          }
        } else {
          const e:Entry={...next,id:randomUUID(),source,binding,revision:1,seen:checked,technical,
            cancelled:false,missing:false,status:'PENDING'};
          noteChange(vivaDates,e);
          state.entries.push(e); this.log(e,now,'IMPORT','CUP');
        }
      };
      for (const {key,slot:s} of observations) {
        valid(/^[a-f0-9]{64}$/.test(key));
        take('VIVA','v/'+key,s,s?.kind==='closure');
      }
      for (const row of local) {
        valid(row.stationId==='Zavidovo' && row.source==='CUP' && row.date===date && row.id &&
          (row.status==='CANCELLED'||row.status==='CONFIRMED'));
        take('CUP','c/'+hash(row.id),row.status==='CANCELLED'?null:row,row.type==='TECHNICAL_CLOSURE');
      }
      for (const e of state.entries) {
        if (e.date===date && e.source!=='LUNDA' && !e.owner && !e.cancelled && !seen.has(e.binding) && checked>e.seen) {
          e.seen=checked; e.missing=true;
        }
      }
      state.days[date]={checked,failed:false,blocks:blocks.map(interval),offers:snapshot.offers.map(interval),
        unknown:[...snapshot.unverifiedCourts]};
      this.reconcile(state,now,date);
      return true;
    });
  }


  // Only the simulator owns these copies. They never enter either source feed.
  // The target pair, source version and journal commit together. No transport is installed.
  private reconcile(state:State,now:number,date:string,manualId?:string,removalsOnly=false) {
    const day=state.days[date];
    const rows=state.entries.filter(e=>e.date===date);
    const mark=(e:Entry,status:Status)=>{
      if (e.recovery && e.recovery.attempts && ['CONFLICT','REVIEW','PAST'].includes(status)) {
        // A new block must never overwrite someone else's sale. The operator
        // can cancel this test or retry after resolving the conflict.
        if (e.recovery.nextAt!==null) this.log(e,now,'MANUAL',e.recovery.target);
        e.recovery.nextAt=null;
      }
      if (e.status!==status) { e.status=status; this.log(e,now,status); }
    };
    const deliver=(e:Entry,target:Target,apply:()=>void)=>{
      const pending=e.recovery;
      if (!pending || pending.target!==target) { apply(); return; }
      const result=attempt(pending,now,e.id===manualId);
      if (result==='WAIT') return;
      if (result==='RECOVERED') {
        apply(); // already-applied versions are a no-op, including after a lost reply
        delete e.recovery;
      } else if (result==='UNCERTAIN' && !e.cancelled) {
        apply();
      }
      this.log(e,now,result,target);
    };
    const finish=(e:Entry)=>{
      const pending=e.recovery;
      mark(e,!pending ? (e.cancelled?'CANCELLED':'SIMULATED') :
        pending.nextAt===null?'MANUAL':pending.failure==='LOST'?'VERIFY':'PARTIAL');
    };
    for (const e of rows.filter(r=>r.cancelled)) {
      // Keep old intervals reserved until removal has been confirmed.
      for (const copy of state.copies.filter(c=>c.origin===e.id)) {
        deliver(e,copy.target,()=>{
          this.log(e,now,'REMOVE',copy.target);
          state.copies=state.copies.filter(c=>c!==copy);
        });
      }
      finish(e);
    }
    if (removalsOnly) return;
    const active=rows.filter(e=>!e.cancelled);
    for (const e of active) {
      // An acknowledged-by-read copy resolves a lost reply even if the
      // interval is now in conflict. Never send another block in that case.
      const lost=e.recovery;
      if (lost?.failure==='LOST' && lost.attempts>0 &&
          (e.id===manualId || lost.nextAt===null || lost.nextAt<=now) &&
          state.copies.some(c=>c.origin===e.id && c.target===lost.target && c.revision===e.revision && same(c.slot,e))) {
        this.log(e,now,'RECOVERED',lost.target);
        delete e.recovery;
      }
      if (e.missing) { mark(e,'MISSING'); continue; }
      if (instant(e)+e.durationMinutes*60000<=now) { mark(e,'PAST'); continue; }
      if (!fresh(day,now)) { mark(e,'PENDING'); continue; }
      if (e.technical || e.startMinute%30 || e.durationMinutes%30 || e.startMinute+e.durationMinutes>1440) {
        mark(e,'REVIEW'); continue;
      }
      if (day.blocks.some(s=>overlaps(e,s)) || active.some(s=>s.id!==e.id && overlaps(e,s)) ||
          state.copies.some(c=>c.origin!==e.id && hits(c.slot,e))) {
        mark(e,'CONFLICT'); continue;
      }
      const targets=destinations(e.source);
      if (targets.includes('VIVA') && (day.unknown.includes(e.courtId) ||
        !day.offers.some(o=>o.courtId===e.courtId && o.startMinute===e.startMinute && o.durationMinutes>=e.durationMinutes))) {
        mark(e,'REVIEW'); continue;
      }
      for (const target of targets) deliver(e,target,()=>{
        const previous=state.copies.find(c=>c.origin===e.id && c.target===target);
        if (!previous) {
          state.copies.push({origin:e.id,target,slot:slot(e),revision:e.revision});
          this.log(e,now,'BLOCK',target);
        } else if (!same(previous.slot,e) || previous.revision!==e.revision) {
          previous.slot=slot(e); previous.revision=e.revision;
          this.log(e,now,'MOVE',target);
        }
      });
      finish(e);
    }
  }

  private receipt(actor:string,key:unknown,c:Command) {
    valid(typeof key==='string' && /^[a-zA-Z0-9_-]{16,96}$/.test(key));
    const command=hash(JSON.stringify([actor,key])), request=hash(JSON.stringify(c));
    const row=this.db.prepare('SELECT request,reply FROM receipts WHERE command=?').get<Receipt>(command);
    if (row && row.request!==request) conflict('SIMULATION_KEY_REUSED');
    return {command,request,reply:row ? JSON.parse(row.reply) as Result : undefined};
  }

  // Commit an attempt before provider I/O, even if freshness or availability later rejects the command.
  reserve(actor:string,key:unknown,c:Command) {
    return this.tx((_state,now)=>{
      const replay=this.receipt(actor,key,c).reply;
      if (replay) return replay;
      const owner=hash(actor);
      this.db.prepare('DELETE FROM attempts WHERE at<=?').run(now-60000);
      if (this.db.prepare('SELECT 1 FROM attempts WHERE owner=? LIMIT 1 OFFSET 11').get(owner) ||
          this.db.prepare('SELECT 1 FROM attempts LIMIT 1 OFFSET 23').get()) limited();
      this.db.prepare('INSERT INTO attempts VALUES(?,?)').run(owner,now);
    });
  }

  // The existing desk and registry are two private files on the same volume.
  // Use SQLite's super-journal. Never consume a hold in a second transaction.
  confirm(actor:string,key:unknown,c:Command,desk:ReviewDesk):Result {
    const deskFile=desk.file;
    valid(c.action==='CONFIRM' && isAbsolute(deskFile));
    const verifyFiles=()=>{
      const a=lstatSync(this.file,{bigint:true}), b=lstatSync(deskFile,{bigint:true});
      if (a.dev!==b.dev || a.ino===b.ino || a.dev!==this.identity.dev || a.ino!==this.identity.ino ||
          b.dev!==desk.identity.dev || b.ino!==desk.identity.ino ||
          ![a,b].every(f=>f.isFile() && Number(f.mode & BigInt(511))===0o600 &&
            Number(f.nlink)===1 && Number(f.uid)===process.getuid?.())) conflict('SIMULATION_STORAGE_MODE');
    };
    verifyFiles();
    this.db.prepare('ATTACH DATABASE ? AS held').run(deskFile);
    try {
      verifyFiles();
      this.db.exec('PRAGMA held.synchronous=FULL; PRAGMA held.secure_delete=ON;');
      for (const schema of ['main','held']) {
        const mode=this.db.prepare('PRAGMA '+schema+'.journal_mode').get<{journal_mode:string}>();
        if (mode?.journal_mode!=='delete') conflict('SIMULATION_STORAGE_MODE');
      }
      return this.apply(actor,key,c,[]);
    } finally { this.db.exec('DETACH DATABASE held'); }
  }

  private consume(actor:string,c:Command,now:number):Slot {
    const who=deskActor(actor);
    const held=this.db.prepare(`SELECT d.date,d.courtId,d.startMinute,d.durationMinutes,v.version
      FROM held.desk d JOIN held.desk_details v ON d.id=v.hold
      WHERE d.id=? AND d.actor=? AND d.outcome='HELD' AND d.released IS NULL
      AND d.expires>? AND v.payload IS NOT NULL`).get<Slot & {version:number}>(c.holdId!,who,now);
    if (!held) throw new ForbiddenException({code:'SCHEDULE_CARD_FORBIDDEN'});
    if (held.version!==c.cardVersion || held.date!==c.date) conflict('SCHEDULE_CARD_VERSION');
    validateInterval(held);
    if (this.db.prepare(`SELECT 1 FROM held.desk WHERE date=? AND courtId=? AND id<>?
      AND expires>? AND released IS NULL AND startMinute<? AND startMinute+durationMinutes>?`)
      .get(c.date,held.courtId,c.holdId!,now,held.startMinute+held.durationMinutes,held.startMinute)) conflict('SIMULATION_BUSY');
    this.db.prepare('UPDATE held.desk SET released=? WHERE id=?').run(now,c.holdId!);
    this.db.prepare('DELETE FROM held.desk_details WHERE hold=?').run(c.holdId!);
    this.db.prepare(`INSERT INTO held.desk(id,actor,at,date,courtId,startMinute,durationMinutes,action,outcome)
      VALUES(?,?,?,?,?,?,?,'RELEASE','CONFIRMED')`).run(randomUUID(),who,now,held.date,held.courtId,held.startMinute,held.durationMinutes);
    return slot(held);
  }

  execute(actor:string,key:unknown,c:Command,holds:Interval[]):Result {
    valid(c.action!=='CONFIRM');
    return this.apply(actor,key,c,holds);
  }

  private apply(actor:string,key:unknown,c:Command,holds:Interval[]):Result {
    return this.tx((state,now)=>{
      if (state.feed && c.source==='LUNDA') conflict('SIMULATION_OBSERVED');
      const {command,request,reply}=this.receipt(actor,key,c);
      if (reply) return reply;
      const owner=hash(actor);
      let e=state.entries.find(r=>r.id===c.id);
      if (c.action!=='CREATE' && c.action!=='CONFIRM') {
        if (!e || e.owner!==owner || e.source!==c.source || (e.cancelled && c.action!=='RETRY'))
          throw new ForbiddenException({code:'SIMULATION_OWNER'});
        if (e.revision!==c.revision) conflict('SIMULATION_VERSION');
      }
      const oldDate=e?.date;
      if (c.action==='RETRY') {
        if (!e || e.date!==c.date) conflict('SIMULATION_DATE');
        // refresh() can already have resolved this exact revision.
        if (e.recovery) this.log(e,now,'RETRY',e.recovery.target);
      } else if (c.action==='CANCEL') {
        if (!e || e.date!==c.date) conflict('SIMULATION_DATE');
        delete e.recovery;
        e.cancelled=true;
        e.revision++;
      } else {
        const simulated=state.entries.filter(r=>r.owner);
        if ((!e && simulated.length>=1000) ||
          simulated.filter(r=>r.date===c.date && r.id!==c.id).length>=100) limited();
        if (e?.recovery) conflict('SIMULATION_UNRESOLVED');
        const next=c.action==='CONFIRM' ? this.consume(actor,c,now) : c.slot!;
        if (e && same(e,next)) conflict('SIMULATION_NO_CHANGE');
        const day=state.days[c.date];
        if (instant(next)<=now || instant(next)-now>183*86400000) conflict('SIMULATION_STALE');
        if (c.source==='CUP' && !fresh(day,now)) conflict('SIMULATION_STALE');
        if (c.source==='CUP') {
          if (day.unknown.includes(next.courtId) || !day.offers.some(o=>o.courtId===next.courtId &&
            o.startMinute===next.startMinute && o.durationMinutes>=next.durationMinutes)) conflict('SIMULATION_NO_OFFER');
          if (day.blocks.some(s=>overlaps(s,next)) || holds.some(h=>overlaps(h,next)) ||
            state.entries.some(s=>s.id!==c.id && !s.cancelled && hits(s,next)) ||
            state.copies.some(s=>s.origin!==c.id && hits(s.slot,next))) conflict('SIMULATION_BUSY');
        }
        // A simulated independent Lunda sale may race a Viva sale. Keep both facts.
        if (e) Object.assign(e,next,{revision:e.revision+1,seen:now});
        else {
          e={...next,id:randomUUID(),source:c.source,binding:'test/'+command,owner,revision:1,seen:now,
            status:'PENDING',cancelled:false,missing:false,technical:false};
          state.entries.push(e);
        }
      }
      if (c.action==='CONFIRM') e.fromCard=true;
      if (c.action!=='RETRY') this.log(e,now,c.action,'CUP');
      if (c.fault && (!e.cancelled || state.copies.some(copy=>copy.origin===e!.id && copy.target===c.fault!.target))) {
        e.recovery={...c.fault,attempts:0,nextAt:now};
      }
      this.reconcile(state,now,c.date,c.action==='RETRY'?e.id:undefined,c.action==='RETRY' && e.cancelled);
      // A conflict or missing offer prevented dispatch altogether.
      if (e.recovery?.attempts===0) delete e.recovery;
      if (oldDate && oldDate!==c.date) this.reconcile(state,now,oldDate);
      const result={mode,id:e.id,revision:e.revision,status:e.status};
      this.db.prepare('INSERT INTO receipts VALUES(?,?,?,?)').run(command,request,JSON.stringify(result),now);
      return result;
    });
  }

  removalRetry(actor:string,c:Command) {
    return this.tx(state=>{
      const e=state.entries.find(r=>r.id===c.id);
      if (!e || e.owner!==hash(actor) || e.source!==c.source) throw new ForbiddenException({code:'SIMULATION_OWNER'});
      if (e.revision!==c.revision || e.date!==c.date) conflict('SIMULATION_VERSION');
      return e.cancelled;
    },false);
  }

  // Removal only touches our own mock copies. It is safe during an outage,
  // even when a pending provider read is waiting for its timeout.
  retryRemovals() {
    const due=(state:State,now:number)=>state.entries.filter(e=>e.cancelled &&
      e.recovery?.nextAt!=null && e.recovery.nextAt<=now);
    if (!this.tx((state,now)=>due(state,now).length,false)) return;
    this.tx((state,now)=>{
      for (const date of new Set(due(state,now).map(e=>e.date))) this.reconcile(state,now,date,undefined,true);
    });
  }

  dueRecovery(today:string) {
    return this.tx((state,now)=>state.entries
      .filter(e=>!e.cancelled && e.date>=today && e.recovery?.nextAt!=null && e.recovery.nextAt<=now)
      .sort((a,b)=>a.recovery!.nextAt!-b.recovery!.nextAt!)[0]?.date,false);
  }

  // A rotating poll revisits dates beyond the near-term window.
  trackedDates(today:string) {
    return this.tx(state=>Array.from(new Set(state.entries.filter(e=>(!e.cancelled || e.recovery) && e.date>=today)
      .map(e=>e.date))).sort(),false);
  }

  // One consistent read across the pilot window. No writable desk, actor or provider identifiers.
  courtOneReport() {
    return this.tx((state,now)=>{
      const feed=state.feed;
      valid(this.horizon===14 && feed);
      const connection = feed.failed ? 'FAILED' : !feed.checked ? 'STARTING' :
        now-feed.checked>60000 || feed.checked>now ? 'STALE' : feed.more ? 'CATCHING_UP' : 'OBSERVED';
      const plans=new Map<string, Preview[]>();
      for (const plan of state.plans ?? []) {
        const {origin}=plan;
        const list=plans.get(origin) ?? [];
        list.push(plan);
        plans.set(origin,list);
      }
      return Array.from({length:this.horizon},(_,index)=>{
        const date=operationalDay(now,index), day=state.days[date];
        const rows=state.entries.filter(e=>e.date===date && e.courtId==='court-1');
        const current=!!fresh(day,now) && !feed.pending.includes(date) && connection==='OBSERVED';
        return {
          date, courtId:'court-1', checkedAt:day && !day.failed ? day.checked : null,
          current, feed:connection, reason:feed.reason, pendingDays:feed.pending.length,
          dispatch:'DISABLED' as const,
          closures:(day?.blocks ?? []).filter(b=>b.courtId==='court-1').map(interval),
          intervals:rows.map(e=>{
            const {id,source,startMinute,durationMinutes,status,technical}=e;
            const commands=current ? plans.get(id) ?? [] : [];
            const plan=commands.find(p=>p.target==='VIVA');
            const inspect=source==='LUNDA' && e.observedAt && !technical && !e.missing && !e.owner &&
              !e.recovery && plan && plan.revision===e.revision && !day.unknown.includes(e.courtId) &&
              (e.cancelled ? status==='CANCELLED' && plan.action==='REMOVE' && plan.previous && same(e,plan.previous)
                : status==='SIMULATED' && plan.desired && same(e,plan.desired));
            return {source,startMinute,durationMinutes,status,technical,
              preview:commands.map(({target,action})=>({target,action})),
              ...(inspect && plan ? {vivaBreak:describeVivaBreak(plan,now)} : {})};
          })
        };
      });
    },false);
  }

  view(date:string,actor:string) {
    simulationDate(date);
    return this.tx((state,now)=>{
      const day=state.days[date];
      const ready=!!fresh(day,now) && !state.feed?.pending.includes(date);
      const rows=state.entries.filter(e=>e.date===date);
      const entries=rows.sort((a,b)=>Number(!!b.recovery)-Number(!!a.recovery) || Number(!!b.owner)-Number(!!a.owner)).slice(0,300).map(e=>({
        ...slot(e),id:e.id,source:e.source,status:e.status,revision:e.revision,
        // The CUP projection is the durable registry entry itself, even if a remote block conflicts.
        registeredIn:'CUP' as const, simulatedInput:!!e.owner,
        editable:e.owner===hash(actor) && !e.cancelled,
        fromCard:!!e.fromCard,
        ...(e.recovery ? {recovery:{target:e.recovery.target,attempts:e.recovery.attempts,
          nextAt:e.recovery.nextAt,removing:e.cancelled,canRetry:e.owner===hash(actor) && e.status!=='PAST'}} : {}),
        copies:state.copies.filter(c=>c.origin===e.id).map(c=>({
          target:c.target, ...slot(c.slot), current:same(e,c.slot) && c.revision===e.revision
        }))
      }));
      const journal=this.db.prepare('SELECT at,origin,source,target,action,revision FROM events WHERE date=? ORDER BY seq DESC LIMIT 50')
        .all<Log>(date);
      const feed=state.feed;
      const connection={
        lunda:!feed ? 'SIMULATED' : feed.failed ? 'FAILED' : !feed.checked ? 'STARTING' :
          now-feed.checked>60000 || feed.checked>now ? 'STALE' : feed.more ? 'CATCHING_UP' : 'OBSERVED',
        complete:!!feed && !!feed.reconciled && !feed.pending.length && !feed.more && !feed.failed &&
          !!feed.checked && feed.checked<=now && now-feed.checked<=60000,
        reason:feed?.reason, failures:feed?.failures ?? 0, blockedSince:feed?.blockedSince,
        registrySize:state.entries.length, sweepStarted:feed?.sweep,
        lastSweepAt:feed?.reconciled, changesAt:feed?.checked ?? null, pendingDays:feed?.pending.length ?? 0, dispatch:'DISABLED' as const,
        plans:(state.plans ?? []).filter(p=>rows.some(e=>e.id===p.origin)).map(({origin,target,action,revision})=>
          ({origin,target,action,revision})).slice(0,600)
      };
      return {mode,ready,connection,confirmation:true,unresolved:rows.filter(e=>e.recovery).length,total:rows.length,checkedAt:day && !day.failed ? day.checked : null,entries,journal};
    },false);
  }
}
