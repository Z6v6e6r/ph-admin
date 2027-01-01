import { lyubertsyCourtName, pinnedLyubertsyCourts } from './lyubertsy-catalog';
import { pinnedPiterCourts } from './piter-catalog';
import { matchesUnpaidObservation } from '../integrations/lunda-observation';
import { ChangePage, cursorValue, ObservedBooking, operationalDay } from './simulation/observed';
import { isDeepStrictEqual } from 'node:util';
import { createHmac, randomUUID } from 'node:crypto';
import { closeSync, constants, fstatSync, fsyncSync, lstatSync, openSync, readFileSync, realpathSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute } from 'node:path';
import { ConflictException, ServiceUnavailableException } from '@nestjs/common';
import type { ScheduleOccurrence } from './scheduling.types';

import type { Link } from './mirror-journal';
import { lundaReference, lundaProof } from './lunda-reference';

export type Slot = { courtUid: string; begin: string; duration: number };
export type LundaJob = {
  binding: string;
  previous?: Slot;
  target?: Slot;
  attempts: number;
  due: number;
  sent?: boolean;
  lease?: string;
  verifyOnly?: boolean;
  placeholderProof?: string;
};
export type Claim = {
  id: string;
  stationId: string;
  version: number;
  lundaJob: LundaJob;
  lundaSync: 'PENDING' | 'REVIEW' | 'CONFLICT';
  lundaUid?: string;
};
export type Resolution = {
  state: 'SYNCED' | 'CONFLICT' | 'REVIEW' | 'PENDING';
  uid?: string;
  due?: number;
  placeholderProof?: string;
};
export type Block = { technical?: boolean; courtId: string; startMinute: number; durationMinutes: number };
type Reservation = {
  uid: string;
  externalId?: string;
  status: string;
  placeholder?: boolean;
  payedSum?: number;
  updatedAt?: string;
  listedAt?: string;
  displayClosure: boolean;
  technical: boolean;
  placeholderProof?: string;
  cancelled: boolean;
  slots: Slot[];
};

// Only decoded scheduling fields cross from a feed page into its first day read.
// Never persist provider responses, customers or evidence of placeholder ownership.
type FeedCard = { item: Reservation; begin: string; end: string; totalPrice: number; at: number };
type DayRead = { initialStarted?:number; compareOnly?:boolean; cards?: Map<string, FeedCard>; reused: Reservation[]; probes?: ReadProbe[];
  heartbeat?:number; control?:Map<string,CardStamp>; stamps:CardStamp[];
  paddingControl?:Map<string,CardStamp>; padding:Array<()=>Promise<void>>;
  verified:Map<string,{item:Reservation;at:number;dual:boolean}> };

// Compare scheduling inputs only. These fingerprints cannot supply a booking,
// a customer, a placeholder proof or any evidence for a command.
// The list revision is part of summary. Compare the detail revision independently.
type ShadowCard = { technicalEnd?:number; detailVersion:string; lagged:boolean; summary:string; shape:string; at:number };
type ReadProbe = {
  key:string; at:number; summary?:string; previous?:ShadowCard; fresh?:ShadowCard; technical?:boolean;
  failed?:boolean; shared?:boolean;
};

// Local to a single list page. Grants and dispatches have separate clocks.
// Failure closes admission immediately, including requests waiting on Mongo.
class DetailPage {
  static readonly grantGapMs=129;
  admission=Promise.resolve();
  turn=Promise.resolve();
  grantedAt=0;
  failure?:{error:unknown};
  constructor(readonly deadline:number) {}
  stop(error:unknown) {
    // A concurrent denial must veto a fast retry even when the transient
    // failure reached the caller first.
    if (!this.failure || (classifyLundaDayError(this.failure.error).retryable &&
        !classifyLundaDayError(error).retryable)) this.failure={error};
  }
  check() {
    if (this.failure) throw this.failure.error;
    if (Date.now()>=this.deadline) throw new LundaWindowExpired();
  }
}

function sameSummary(row: any, card: FeedCard) {
  const { item } = card;
  return row.uid === item.uid && row.updatedAt === item.updatedAt && row.status === item.status &&
    row.placeholder === false && row.externalId == null && row.begin === card.begin && row.end === card.end &&
    row.payedSum === item.payedSum && row.totalPrice === card.totalPrice;
}

function emptyCounts() {
  return {courts:0,changes:0,bookings:0,load:0,create:0,update:0,cancel:0,courtHits:0,detailHits:0,
    shadowNew:0,shadowChanged:0,shadowExpired:0,shadowForced:0,shadowMatch:0,shadowMismatch:0,
    shadowTechnicalMatch:0,shadowLagMatch:0,shadowLagMismatch:0,
    shadowDays:0,shadowDifferentDays:0,shadowAborted:0,
    currentHoldHits:0,currentExternalHits:0,sharedPages:0,sharedFallbacks:0,deltaHits:0};
}

// The standalone writer owns this sidecar. It is not the command journal:
// only opaque booking keys, validated schedule fields and pending dates leave
// the adapter. The reader cannot authorize or acknowledge a command.
type CardStamp = { summary:string; shape:string; version:string; at:number; booking:ObservedBooking };
type InboxState = {
  cursor?:string;
  pending:string[];
  feed?:{at:number;page:ChangePage};
  days:Record<string,CardStamp[]>;
};

class LundaInbox {
  private state:InboxState={pending:[],days:{}};
  private staged?:{source:ChangePage;feed:NonNullable<InboxState['feed']>};
  private readonly max=4*1024*1024;
  constructor(private readonly file:string,private readonly secret:string,private readonly reader=false) {
    if (reader) return;
    const dir=dirname(file), stat=lstatSync(dir);
    ensure(isAbsolute(file) && realpathSync(dir)===dir && stat.isDirectory() &&
      stat.uid===process.getuid?.() && !(stat.mode&0o077));
    this.state=this.read() ?? this.state;
  }

  private sign(body:string) {return createHmac('sha256',this.secret).update(body).digest('hex');}
  private read():InboxState|undefined {
    let fd:number;
    try { fd=openSync(this.file,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK); }
    catch(error) { if ((error as NodeJS.ErrnoException).code==='ENOENT') return; throw error; }
    try {
      const st=fstatSync(fd);
      ensure(st.isFile() && st.nlink===1 && st.uid===process.getuid?.() &&
        (st.mode&0o777)===0o600 && st.size<=this.max);
      const data=readFileSync(fd,'utf8'), body=data.slice(64);
      ensure(data.slice(0,64)===this.sign(body));
      return JSON.parse(body);
    } finally { closeSync(fd); }
  }

  private store() {
    ensure(!this.reader);
    const body=JSON.stringify(this.state);
    ensure(Buffer.byteLength(body)+64<=this.max);
    const tmp=this.file+'.'+randomUUID();
    writeFileSync(tmp,this.sign(body)+body,{flag:'wx',mode:0o600,flush:true});
    renameSync(tmp,this.file);
    const fd=openSync(dirname(this.file),'r');
    try { fsyncSync(fd); } finally { closeSync(fd); }
  }

  // The host exports its legacy cursor only AFTER this durable enqueue.
  // On interrupted export the older cursor may replay a page. Dates deduplicate.
  restore() { return [...this.state.pending]; }
  cursor() { return this.state.cursor; }
  stage(source:ChangePage,bookings:ObservedBooking[],at:number) {
    this.staged={source,feed:{at,page:{...source,bookings}}};
  }
  accept(source:ChangePage,pending:string[],saveCursor:boolean) {
    ensure(this.staged?.source===source);
    const {feed}=this.staged;
    this.staged=undefined;
    this.state.feed=feed;
    if (saveCursor) this.state.cursor=feed.page.next;
    this.state.pending=[...pending];
    const dirty=new Set(feed.page.bookings.map(b=>b.key));
    for (const [date,cards] of Object.entries(this.state.days)) {
      // Terminal pages can repeat one unchanged key on every poll. Evict
      // that key across all dates without extending any other sample's age.
      const keep=cards.filter(c=>!dirty.has(c.booking.key));
      if (!keep.length) delete this.state.days[date];
      else if (keep.length!==cards.length) this.state.days[date]=keep;
    }
    this.store();
  }
  finish(pending:string[]) {
    this.state.pending=[...pending];
    this.store();
  }
  remember(date:string,cards:CardStamp[]) {
    // All versions are from one completed snapshot. Omission is not a cancellation.
    delete this.state.days[date];
    if (cards.length) this.state.days[date]=cards;
    for (const day of Object.keys(this.state.days).slice(0,-14)) delete this.state.days[day];
  }
  invalidate() {
    this.state.days={};
    delete this.state.feed;
    this.store();
  }
  evidence() {
    try {
      const state=this.read(), now=Date.now();
      if (state?.feed && !state.feed.page.more && !state.pending.length &&
          now>=state.feed.at && now-state.feed.at<8000) return state;
    } catch { /* Missing, replaced or malformed evidence always costs a direct read. */ }
    return undefined;
  }
}

export class ChangeReadError extends Error {
  constructor(readonly reason:'CURSOR'|'DETAIL') { super('LUNDA_CHANGE_INVALID'); }
}

export class LundaError extends Error {
  constructor(readonly status = 0, readonly retryAt = 0) { super('LUNDA_UNAVAILABLE'); }
}

class LundaTransportError extends LundaError {
  constructor(readonly reason: 'TIMEOUT'|'TRANSPORT'|'JSON', readonly networkCode?:string) { super(); }
}
class LundaWindowExpired extends LundaError {}
class LundaPacingError extends LundaError {}
class LundaCooldown extends LundaError {}
class LundaQueueBusy extends LundaError {}
class LundaHttpError extends LundaError {
  constructor(status:number,readonly retryAfter:boolean,until=0) {super(status,until);}
}

export type LundaDayTrace={phase:'COURTS'|'LIST'|'DETAIL'|'MAPPING'};
const transientCodes=new Set(['ECONNRESET','ECONNREFUSED','ETIMEDOUT','EAI_AGAIN','EPIPE',
  'UND_ERR_CONNECT_TIMEOUT','UND_ERR_HEADERS_TIMEOUT','UND_ERR_BODY_TIMEOUT','UND_ERR_SOCKET']);
function transientNetwork(error:unknown) {
  const e=error as {code?:unknown;cause?:{code?:unknown}}|undefined;
  const code=e?.cause?.code ?? e?.code;
  return typeof code==='string' && transientCodes.has(code) ? code : undefined;
}

// The simulation reader may repeat a complete day. Do not retry an
// individual request here, or inherit the change feed's cooldown policy.
export function classifyLundaDayError(error:unknown) {
  const {reason}=classifyLundaFeedError(error);
  if (error instanceof LundaQueueBusy) return {reason,retryable:true};
  if (error instanceof ServiceUnavailableException) return {reason:'LOCAL_UNAVAILABLE',retryable:false};
  if (error instanceof LundaTransportError) {
    if (error.reason==='TRANSPORT' && error.networkCode) return {reason:error.networkCode,retryable:true};
    return {reason,retryable:error.reason==='TIMEOUT'};
  }
  return {reason,retryable:error instanceof LundaHttpError && !error.retryAfter &&
    [408,500,502,503,504].includes(error.status)};
}

// This classification is only for the read-only changes loop. Never retry a command here.
export function classifyLundaFeedError(error: unknown) {
  if (error instanceof LundaTransportError)
    return {reason: error.reason, retryable: error.reason !== 'JSON'};
  if (error instanceof LundaWindowExpired) return {reason:'READ_WINDOW',retryable:false};
  if (error instanceof LundaPacingError) return {reason:'PACING',retryable:false};
  if (error instanceof LundaQueueBusy) return {reason: 'QUOTA_WAIT', retryable: true};
  if (error instanceof LundaCooldown) return {reason: 'COOLDOWN', retryable: true};
  if (error instanceof ChangeReadError) return {reason: error.reason === 'CURSOR' ? 'CURSOR' : 'DETAIL', retryable: false};
  if (error instanceof LundaError) {
    const status = error.status;
    if (Number.isInteger(status) && status >= 400 && status < 600)
      return {reason: 'HTTP_' + status, retryable: status === 408 || status === 429 || status >= 500};
    return {reason: 'RESPONSE', retryable: false};
  }
  return {reason: 'INTERNAL', retryable: false};
}

// Log only closed categories. A parsed update response is not a confirmed move.
function reportMove(phase:'UPDATE'|'READBACK'|'VERIFY',reason:string,started:number) {
  try {
    console.info('MIRROR_MOVE '+JSON.stringify({phase,reason,elapsedMs:Math.max(0,Date.now()-started)}));
  } catch { /* Diagnostics cannot change the outcome of an irreversible request. */ }
}

function ensure(condition: unknown): asserts condition {
  if (!condition) throw new LundaError();
}

function identifier(value: unknown): value is string {
  return typeof value === 'string' && /^[a-zA-Z0-9_-]{1,128}$/.test(value);
}

function slot(raw: any, exactMinute=false): Slot {
  ensure(identifier(raw?.courtUid) && typeof raw.begin === 'string' &&
    /^\d{4}-\d\d-\d\dT(?:[01]\d|2[0-3]):[0-5]\d(?::00(?:\.0+)?)?$/.test(raw.begin) &&
    (exactMinute || ['00','30'].includes(raw.begin.slice(14,16))) &&
    Number.isInteger(raw.duration) && raw.duration > 0 && raw.duration <= 1440 && raw.duration % 30 === 0);
  const begin = raw.begin.slice(0, 16) + ':00';
  const instant = Date.parse(begin + 'Z');
  ensure(Number.isFinite(instant) && new Date(instant).toISOString().startsWith(begin));
  return { courtUid: raw.courtUid, begin, duration: raw.duration };
}

function reservation(raw: any, exactMinute=false): Reservation {
  ensure(identifier(raw?.uid) && ['NOT_PAID','PAID','DEPOSIT','OVERPAYMENT','CANCELLED'].includes(raw.status));
  const cancelled = raw.status === 'CANCELLED';
  ensure(cancelled || (Array.isArray(raw.slots) && raw.slots.length));
  return {
    uid: raw.uid, status: raw.status, placeholder: raw.placeholder,
    payedSum: raw.payedSum, updatedAt: raw.updatedAt,
    externalId: typeof raw.externalId === 'string' ? raw.externalId : undefined,
    // Only classify occupied minutes in the schedule. Never use this for ownership or writes.
    displayClosure: raw.placeholder === true && raw.status === 'NOT_PAID' && raw.customer == null &&
      !raw.forSplitGame && !raw.cancellation && (raw.payedSum ?? 0) === 0 &&
      [raw.payments, raw.extraServices].every(x => x == null || (Array.isArray(x) && !x.length)),
    // Missing payment or participant fields are not evidence of an empty technical block.
    technical: raw.placeholder === true && raw.customer === null && raw.forSplitGame === false &&
      (cancelled || (raw.status === 'NOT_PAID' && raw.cancellation === null)) && raw.payedSum === 0 &&
      [raw.payments, raw.extraServices].every(x => Array.isArray(x) && !x.length),
    cancelled, slots: cancelled ? [] : raw.slots.map((s:unknown)=>slot(s,exactMinute))
  };
}

// Compare the entire span of unordered slots in local wall time, including midnight.
function sameInterval(row: { begin?: unknown; end?: unknown }, slots: Slot[]) {
  if (!slots.length) return false;
  const start = slots.reduce((min,s) => s.begin < min ? s.begin : min,slots[0].begin);
  const last = slots.reduce((max,s) => Math.max(max,Date.parse(s.begin + 'Z') + s.duration * 60000),-Infinity);
  const end = new Date(last).toISOString().slice(0,19);
  const agrees = (value: unknown, expected: string) => value === undefined ||
    (typeof value === 'string' && (value === expected.slice(0,16) || value.replace(/\.0+$/, '') === expected));
  return agrees(row.begin,start) && agrees(row.end,end);
}

function matches(item: Reservation, expected?: Slot) {
  const actual = item.slots[0];
  return expected && item.slots.length === 1 && actual.begin === expected.begin &&
    actual.courtUid === expected.courtUid && actual.duration === expected.duration;
}

export function unavailable() {
  return new ServiceUnavailableException({
    code: 'LUNDA_UNAVAILABLE', message: 'Не удалось проверить Лунду. Обновите расписание перед записью.'
  });
}

export function blocked(): never {
  throw new ConflictException({
    code: 'LUNDA_CONFLICT', message: 'Корт занят или нужна сверка с Лундой. Обновите расписание.'
  });
}

const base = 'https://partner-api.lundapadel.app/v1/';
type DedicatedStation = 'Lyubertsy'|'Piter';
function dedicated(station:string):station is DedicatedStation {
  return station==='Lyubertsy' || station==='Piter';
}
function courtName(station:string, number:number) {
  if (station==='Lyubertsy') return lyubertsyCourtName(number);
  return station==='Zavidovo' && number===6 ? 'Сингл корт №1' : 'Корт №'+number;
}
function pinned(station:DedicatedStation, uids:readonly string[]) {
  return station==='Piter' ? pinnedPiterCourts(uids) : pinnedLyubertsyCourts(uids);
}
type Governor = (station: string, pauseUntil?: number) => Promise<void>;

function transportError(error:unknown,classifyNetwork:boolean) {
  return error instanceof LundaError ? error :
        new LundaTransportError(error instanceof SyntaxError ? 'JSON' :
          error instanceof Error && error.name === 'TimeoutError' ? 'TIMEOUT' : 'TRANSPORT',
          classifyNetwork ? transientNetwork(error) : undefined);
}

async function boundedJson(response: Response, maxBytes: number, page?:DetailPage) {
  const reader = response.body?.getReader();
  ensure(reader);
  try {
    ensure(response.headers.get('content-type')?.toLowerCase().includes('application/json'));
    ensure(Number(response.headers.get('content-length') ?? 0) <= maxBytes);
    let total = 0;
    const chunks: Uint8Array[] = [];
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) return JSON.parse(Buffer.concat(chunks).toString('utf8'));
      total += chunk.value.length;
      ensure(total <= maxBytes);
      chunks.push(chunk.value);
    }
  } catch (error) {
    page?.stop(transportError(error,true));
    throw error;
  } finally { await reader.cancel().catch(() => undefined); }
}

// Classify a small, untrusted error envelope in memory. Never emit its values,
// identifiers, free text, URLs, credentials or arbitrary provider error codes.
function problemKind(data:unknown) {
  const hints:string[]=[];
  function collect(value:unknown) {
    if(typeof value==='string') hints.push(value.slice(0,512));
    else if(value && typeof value==='object') {
      const row=value as Record<string,unknown>;
      for(const field of ['errorType','userErrorMessage','developerErrorMessage','message','code','text','field']) {
        const part=row[field];
        if(typeof part==='string') hints.push(part.slice(0,512));
      }
    }
  }
  collect(data);
  const items=(data as {messages?:unknown})?.messages;
  if(Array.isArray(items)) items.slice(0,8).forEach(collect);
  const text=hints.join(' ').toLowerCase().replace(/[_-]/g,' ');
  if(/в прошлом|прошедш|уже нача|in (?:the )?past|past (time|date|slot)|already started|start.{0,30}before now/.test(text)) return 'PAST_START';
  if(/кратн|шаг времени|multiple of|time step|slot step/.test(text)) return 'TIME_STEP';
  if(/глубин|горизонт|booking horizon|booking depth/.test(text)) return 'HORIZON';
  if(/(?:^|[^а-яё])занят(?:а|о|ы)?(?:$|[^а-яё])|пересеч|overlap|occupied|already booked/.test(text)) return 'OCCUPIED';
  if(/корт|court/.test(text)) return 'COURT';
  if(/врем|длительн|слот|slot|duration|begin|start time/.test(text)) return 'SLOT';
  if(/цен|стоимост|оплат|корректиров|price|payment|adjustment/.test(text)) return 'PRICE_OR_PAYMENT';
  return 'UNCLASSIFIED';
}

async function problemBody(response:Response,drain:boolean) {
  // A slow or malformed error must not consume the command's recovery budget.
  const reader=response.body?.getReader();
  if(!reader) return 'NO_BODY';
  let timer:ReturnType<typeof setTimeout>|undefined;
  try {
    if(!response.headers.get('content-type')?.toLowerCase().includes('application/json')) return 'NON_JSON';
    const limit=8192,buffer=Buffer.alloc(limit);
    const read=async()=>{
      let length=0;
      for(let chunks=0;chunks<128;chunks++){
        const item=await reader.read();
        if(item.done) return problemKind(JSON.parse(buffer.subarray(0,length).toString('utf8')));
        if(length+item.value.length>limit) return 'TOO_LARGE';
        buffer.set(item.value,length);
        length+=item.value.length;
      }
      return 'TOO_LARGE';
    };
    return await Promise.race([read(),new Promise<string>(resolve=>{
      timer=setTimeout(()=>resolve('BODY_TIMEOUT'),150);
    })]);
  } finally {
    clearTimeout(timer);
    // Concurrent detail reads must finish draining before a failed page returns.
    const cancelled=reader.cancel().catch(()=>undefined);
    if(drain) await cancelled;
  }
}

function reportProblem(path:string,status:number,reason:string) {
  const phase=path==='bookings/update'?'UPDATE':path==='bookings/create'?'CREATE':
    path==='bookings/cancel'?'CANCEL':'READ';
  try { console.info('LUNDA_ERROR '+JSON.stringify({phase,status,reason})); }
  catch { /* Observability cannot change a provider outcome. */ }
}

// One client per club. Never forward provider payloads, errors, or identifiers to the browser.
export class LundaClub {
  private readonly binding: string;
  private singleCourtPilot = false;
  private pinnedMirror = false;
  private authorizeSend?:()=>void;

  // Separate worker. Neither configuredClubs nor the read-only review creates it.
  static zavidovoMirror(key:string, uids:readonly string[], govern:Governor, transport:typeof fetch,
    deltaFile?:string) {
    return LundaClub.mirror('Zavidovo',key,uids,govern,transport,deltaFile);
  }

  static async lyubertsyCourts(key:string, govern:Governor, transport:typeof fetch) {
    return LundaClub.discover('Lyubertsy',key,govern,transport);
  }

  static async piterCourts(key:string, govern:Governor, transport:typeof fetch) {
    return LundaClub.discover('Piter',key,govern,transport);
  }

  private static async discover(station:DedicatedStation,key:string,govern:Governor,transport:typeof fetch) {
    ensure(typeof key==='string' && /^[!-~]{1,2048}$/.test(key) && typeof govern==='function' &&
      typeof transport==='function');
    const reader=new LundaClub('observe',key,new Map(),station,govern,transport);
    const list=await reader.request('courts');
    ensure(Array.isArray(list) && list.every(c=>identifier(c?.uid) && typeof c.active==='boolean') &&
      new Set(list.map(c=>c.uid)).size===list.length);
    const active=list.filter(c=>c.active).sort((a,b)=>a.number-b.number);
    ensure(active.every((c,i)=>c.number===i+1 && c.name===courtName(station,i+1)));
    const uids:string[]=active.map(c=>c.uid);
    ensure(pinned(station,uids));
    return Object.freeze(uids);
  }

  static lyubertsyMirror(key:string, uids:readonly string[], govern:Governor, transport:typeof fetch,
    deltaFile?:string) {
    return LundaClub.mirror('Lyubertsy',key,uids,govern,transport,deltaFile);
  }

  static piterMirror(key:string, uids:readonly string[], govern:Governor, transport:typeof fetch,
    deltaFile?:string) {
    return LundaClub.mirror('Piter',key,uids,govern,transport,deltaFile);
  }

  private static mirror(station:'Zavidovo'|DedicatedStation,key:string,uids:readonly string[],govern:Governor,
    transport:typeof fetch,deltaFile?:string) {
    ensure(typeof key==='string' && /^[!-~]{1,2048}$/.test(key) && Array.isArray(uids) &&
      uids.every(identifier) && new Set(uids).size===uids.length &&
      (dedicated(station) ? pinned(station,uids) : station==='Zavidovo' && uids.length===6) &&
      typeof govern==='function' && typeof transport==='function');
    const club=new LundaClub('mirror',key,new Map(uids.map((uid,i)=>['court-'+(i+1),uid])),
      station,govern,transport);
    club.pinnedMirror=true;
    if (dedicated(station)) {
      const pin=station==='Piter' ? process.env.SCHEDULING_LUNDA_PITER_CONTACT_PROOF :
        process.env.SCHEDULING_LUNDA_LYUBERTSY_CONTACT_PROOF;
      ensure(pin===undefined || /^[a-f0-9]{64}$/.test(pin));
      club.mirrorContact=pin;
    }
    const inbox=deltaFile ? new LundaInbox(deltaFile,club.inboxKey()) : undefined;
    club.writer=inbox;
    const target=(s:NonNullable<Link['slot']>)=>club.target(s);
    return Object.freeze({
      binding:club.observationBinding,
      inbox:inbox && Object.freeze({
        restore:()=>inbox.restore(),
        cursor:()=>inbox.cursor(),
        accept:(page:ChangePage,pending:string[])=>inbox.accept(page,pending,dedicated(station)),
        finish:(pending:string[])=>inbox.finish(pending),
        invalidate:()=>inbox.invalidate(),
        takeProbe:()=>{
          // Spend at most one extra GET per two already eliminated. An idle
          // station with no savings must never double its poll traffic.
          if (club.saved<2) return false;
          club.saved-=2;
          return true;
        }
      }),
      probe:(cursor:string,trace:LundaDayTrace)=>club.readChanges(cursor,trace,true),
      pauseUntil:()=>club.readPauseUntil,
      flushCounts:()=>club.flushCounts(),
      read:(date:string)=>club.observedDay(date),
      frame:(date:string,page?:ChangePage,trace?:LundaDayTrace,initialStarted?:number)=>
        club.observedFrame(date,trace,page,undefined,initialStarted),
      changes:(cursor?:string,trace?:LundaDayTrace)=>club.changes(cursor,trace),
      async remove(link:Link, sent:()=>void, observedVersion?:string) {
        ensure(link.source==='VIVA' && link.previous && !link.slot && identifier(link.origin) &&
          identifier(link.remote) && link.proof && !club.authorizeSend);
        await club.verifyCourts(true);
        const before=await club.load('externalId='+link.origin);
        const previous=target(link.previous);
        if (!before || before.uid!==link.remote || before.externalId!==link.origin ||
            !club.isTechnical(before,link.proof) || !matches(before,previous)) return 'REVIEW' as const;
        // Dedicated workers and live break edits also recheck the UID targeted by cancel
        // inside the lock. A stale externalId lookup cannot release a changed hold.
        if ((dedicated(station) || observedVersion!==undefined) && (!observedVersion || before.updatedAt!==observedVersion ||
            !isDeepStrictEqual(before,await club.load('uid='+link.remote))))
          return 'REVIEW' as const;
        let dispatched=false;
        club.authorizeSend=()=>{sent();dispatched=true;};
        club.details.clear();
        try {
          const reply=await club.request('bookings/cancel',{uid:link.remote});
          if (reply==null || (typeof reply==='object' && !Array.isArray(reply) && !Object.keys(reply).length))
            return 'EMPTY' as const;
          if (!club.compatibleRemoval(reply,link,previous)) return 'MISMATCH' as const;
          if (reply.status==='CANCELLED') return 'CANCELLED' as const;
          try {
            const item=club.decode(reply);
            if (club.isTechnical(item,link.proof) && matches(item,previous)) return 'ACK' as const;
          } catch { /* An incomplete receipt still needs independent reads. */ }
          return 'PARTIAL' as const;
        } catch (error) {
          if (!dispatched) throw error;
          if (error instanceof LundaError && error.status>=400 && error.status<500 && error.status!==404)
            return 'REJECTED' as const;
          return 'NO_RECEIPT' as const;
        } finally {club.authorizeSend=undefined;}
      },
      async apply(link:Link, sent:()=>void, observedVersion?:string) {
        ensure(link.source==='VIVA' && link.slot && (!link.previous || identifier(link.remote)));
        const job:LundaJob={binding:club.binding,attempts:0,due:Date.now(),
          previous:link.previous && target(link.previous),target:link.slot && target(link.slot),
          placeholderProof:link.proof};
        ensure(!club.authorizeSend);
        club.authorizeSend=sent;
        try {
          return await club.reconcile({id:link.origin,stationId:station,version:link.revision,
            lundaJob:job,lundaSync:'PENDING',lundaUid:link.remote},async()=>true,observedVersion);
        } finally {club.authorizeSend=undefined;}
      },
      async verify(link:Link,current=false,expectedVersion?:string) {
        ensure(link.source==='VIVA' && identifier(link.remote) && identifier(link.origin));
        const started=Date.now();
        try {
          await club.verifyCourts(true,current && !!link.slot);
          // Only no-op comparisons use the same GET pacing as the original day
          // details. Keep both reads and the longer spacing for command checks.
          const dayDetail=dedicated(station) && current && !!link.slot;
          const byExternal=await club.load('externalId='+link.origin,dayDetail);
          const byUid=await club.load('uid='+link.remote,dayDetail);
          if (!link.slot) return !!(!byExternal && !byUid && link.previous && link.proof) &&
            club.absentFromDay(target(link.previous!),link.remote,link.origin);
          const matched=[byExternal,byUid].every(r=>r && r.uid===link.remote && r.externalId===link.origin &&
            (!expectedVersion || r.updatedAt===expectedVersion) && club.isTechnical(r,link.proof) && !!link.slot && !r.cancelled && matches(r,target(link.slot)));
          if (link.previous && !matched) reportMove('VERIFY','MISMATCH',started);
          return matched;
        } catch (error) {
          if (link.previous && link.slot) reportMove('VERIFY',classifyLundaFeedError(error).reason,started);
          throw error;
        }
      }
    });
  }

  // Separate, narrow capability for the standalone reader. Never pass a one-court
  // map to the six-court desk or expose resolve()/job() to this caller.
  static courtOneReader(key: string, uid: string, govern: Governor, transport: typeof fetch,
    otherCourts?: readonly string[]) {
    ensure(typeof key === 'string' && /^[!-~]{1,2048}$/.test(key) && identifier(uid) &&
      typeof govern === 'function' && typeof transport === 'function');
    // Expanded four-court and six-court catalogues require a separately pinned server-side binding.
    ensure(otherCourts===undefined || (Array.isArray(otherCourts) && (otherCourts.length===3 || otherCourts.length===5)));
    const uids = [uid,...(otherCourts ?? [])];
    ensure(uids.every(identifier) && new Set(uids).size===uids.length);
    const courts = new Map(uids.map((value,i)=>['court-'+(i+1),value]));
    const club = new LundaClub('observe', key, courts, 'Zavidovo', govern, transport);
    club.singleCourtPilot = true;
    return Object.freeze({
      observationBinding: club.observationBinding,
      changes: (cursor?: string) => club.changes(cursor),
      observedDay: (date: string, trace?: LundaDayTrace, page?:ChangePage) => club.observedDay(date,trace,page),
      flushCounts:()=>club.flushCounts()
    });
  }
  get readPauseUntil() { return this.pauseUntil; }

  private next = 0;
  private lastDispatch = 0;
  private pauseUntil = 0;
  private failures = 0;
  private catalogAt?: number;
  private handoff?: {page:ChangePage;cards:Map<string,FeedCard>};
  private countStart = Date.now();
  private counts = emptyCounts();
  private readonly shadow = new Map<string,ShadowCard>();
  private mirrorContact?:string;
  private writer?:LundaInbox;
  private saved=0;
  private shared?:LundaInbox;
  private directAt?:number;
  private readonly details = new Map<string, { revision: string; item: Reservation; until: number }>();
  private readonly reads = new Map<string, Promise<Reservation[]>>();

  constructor(
    readonly mode: 'observe' | 'mirror',
    private readonly key: string,
    readonly courts: Map<string, string>,
    private readonly station: string,
    private readonly govern?: Governor,
    private readonly transport: typeof fetch = fetch,
    reviewFile?:string
  ) {
    this.binding = createHmac('sha256', key).update(JSON.stringify([station, base, [...courts].sort()])).digest('hex');
    if (reviewFile && this.standalone && mode==='observe')
      this.shared=new LundaInbox(reviewFile,this.inboxKey(),true);
  }

  private inboxKey() {
    return createHmac('sha256',this.key).update(this.station+'/inbox/v1/'+this.binding).digest('hex');
  }

  private get standalone() {
    return this.pinnedMirror || (this.station==='Zavidovo' && this.courts.size===6 && this.mode==='observe');
  }

  flushCounts() {
    if (!Object.values(this.counts).some(Boolean)) return;
    const now=Date.now();
    try {
      console.info('LUNDA_REQUESTS '+JSON.stringify({role:this.pinnedMirror?'mirror':'review',
        windowMs:Math.max(0,now-this.countStart),...this.counts}));
    } catch { /* Telemetry cannot decide whether to dispatch or retry. */ }
    this.counts=emptyCounts();
    this.countStart=now;
  }

  private countRequest(path:string) {
    if (!this.standalone) return;
    if (Date.now()-this.countStart>=60000) this.flushCounts();
    // Closed labels only. Never log URLs, query values or correlation IDs.
    const name=path.split('?',1)[0].replace(/^bookings\//,'');
    switch (name) {
      case 'courts': case 'changes': case 'bookings': case 'load':
      case 'create': case 'update': case 'cancel': this.counts[name]++;
    }
  }

  private async reserve() {
    try {
      await this.govern?.(this.station);
    } catch (error) {
      if (error instanceof ServiceUnavailableException && 'lundaQueueBusy' in error &&
          error.lundaQueueBusy===true) throw new LundaQueueBusy();
      // Only a positively identified shared pause is transient. A Mongo
      // outage is not an invitation to bypass the governor.
      if (error instanceof ServiceUnavailableException && 'lundaPauseUntil' in error &&
          typeof error.lundaPauseUntil==='number' && Number.isSafeInteger(error.lundaPauseUntil)) {
        this.pauseUntil=Math.max(this.pauseUntil,error.lundaPauseUntil);
        throw new LundaCooldown(0,this.pauseUntil);
      }
      throw error;
    }
  }

  // A timer may wake just before the wall-clock boundary. Wait only for
  // the remainder, never acquire a second quota grant or replay a request.
  private async waitForGap(until:number,page?:DetailPage) {
    for (let attempt=0;;attempt++) {
      page?.check();
      const left=until-Date.now();
      if (left<=0) return;
      if (left>1500 || attempt>=4) throw new LundaPacingError();
      await new Promise(resolve=>setTimeout(resolve,left+1));
    }
  }

  private async admitDetail(page:DetailPage) {
    // At most two readers. Even if the second quota reply arrives first,
    // release in order and space the actual GETs independently of the grants.
    const previous=page.turn;
    const priorGrant=page.admission;
    let admitNext!:()=>void;
    page.admission=new Promise<void>(resolve=>{admitNext=resolve;});
    let done!:()=>void;
    page.turn=new Promise<void>(resolve=>{done=resolve;});
    try {
      // Two readers can wake in the same interval. Take turns choosing
      // the grant time, but let the quota round trips overlap. Allow 4 ms
      // for the store to look up its collection before dating a 125 ms lease.
      await priorGrant;
      await this.waitForGap(page.grantedAt+DetailPage.grantGapMs,page);
      page.check();
      if (Date.now()<this.pauseUntil) throw new LundaCooldown(0,this.pauseUntil);
      const now=Date.now();
      if (now-page.grantedAt<125) throw new LundaPacingError();
      page.grantedAt=now;
      admitNext();
      await this.reserve();
      await previous;
      page.check();
      await this.waitForGap(this.lastDispatch+125,page);
      page.check();
      const at=Date.now();
      if (at<this.pauseUntil) throw new LundaCooldown(0,this.pauseUntil);
      if (at-this.lastDispatch<125) throw new LundaPacingError();
      return done;
    } catch (error) {
      page.stop(error);
      admitNext();
      done();
      throw error;
    }
  }

  private async request(path: string, parameters?: object, deadline?:number, dayDetail:boolean|DetailPage=false): Promise<any> {
    if (parameters && (this.mode !== 'mirror' || (this.station==='Piter' && !this.pinnedMirror) ||
        (dedicated(this.station) && !this.pinnedMirror && path!=='bookings/create'))) blocked();
    const now = Date.now();
    const pinned=this.pinnedMirror && dedicated(this.station);
    const card=pinned && dayDetail && !parameters && path.startsWith('bookings/load?');
    const start = Math.max(now, this.next, pinned && !card ? this.lastDispatch+200 : 0);
    if (this.pauseUntil > now) throw new LundaCooldown(0,this.pauseUntil);
    if (start - now > 1500) throw new LundaError();
    this.next = start + 125;
    if (start > now) {
      await new Promise(resolve => setTimeout(resolve, start - now));
      if (pinned && Date.now()<start) await this.waitForGap(start);
    }
    if (Date.now() < this.pauseUntil) throw new LundaCooldown(0,this.pauseUntil);
    const page=typeof dayDetail==='object' ? dayDetail : undefined;
    let release:(()=>void)|undefined;
    if (page) {
      ensure(card);
      release=await this.admitDetail(page);
    } else {
      // A late timer must not shorten the following serial quota interval.
      if (card) this.next=Math.max(this.next,Date.now()+DetailPage.grantGapMs);
      await this.reserve();
    }
    if (pinned && !page) {
      // The quota round trip can use the time between sequential card GETs.
      // Independently bound dispatch after admission, including a late grant.
      // All other traffic keeps the longer gap on both sides of the request.
      const gap=card ? 125 : 200;
      await this.waitForGap(this.lastDispatch+gap);
      const at=Date.now();
      if (at<this.pauseUntil) throw new LundaCooldown(0,this.pauseUntil);
      ensure(at-this.lastDispatch>=gap);
      this.lastDispatch=at;
      if (!card) this.next=Math.max(this.next,at+200);
    }
    if (parameters && this.pinnedMirror) {
      ensure(this.authorizeSend);
      this.authorizeSend();
      this.authorizeSend=undefined;
    }
    if (parameters) {
      this.handoff=undefined;
      this.boundary=undefined;
      this.shadow.clear();
    }
    const move=this.pinnedMirror && path==='bookings/update';
    const started=Date.now();
    let businessError=false;
    try {
      this.countRequest(path);
      page?.check();
      if (page && Date.now()<this.pauseUntil) throw new LundaCooldown(0,this.pauseUntil);
      const sending = this.transport(base + path, {
        method: parameters ? 'POST' : 'GET',
        headers: { 'X-Api-Key': this.key, 'X-Correlation-ID': randomUUID(), 'Content-Type': 'application/json' },
        body: parameters ? JSON.stringify({ parameters }) : undefined,
        signal: AbortSignal.timeout(deadline===undefined ? 3500 : Math.max(1,Math.min(3500,deadline-Date.now()))), redirect: 'error'
      });
      if (release) {
        this.lastDispatch=Date.now();
        release();
      }
      const response=await sending;
      if (this.pinnedMirror && path==='bookings/cancel')
        console.info('MIRROR_REMOVE '+JSON.stringify({event:'response',status:response.status}));
      if (!response.ok || response.status !== 200) {
        // Block additional requests before waiting on a shared pause or a
        // slow body cancellation. Already dispatched replies still drain.
        let publishPause=false;
        // A server-directed pause also applies to the mirror's other transient
        // GET statuses. Publish the absolute deadline to the shared governor.
        if (response.status === 429 || ((this.station==='Zavidovo' || this.pinnedMirror) && !parameters &&
            response.headers.has('retry-after') && (response.status===503 ||
              (this.pinnedMirror && [408,500,502,504].includes(response.status))))) {
          const value = response.headers.get('retry-after') || '60';
          const wait = /^\d+$/.test(value) ? Number(value) * 1000 : Date.parse(value) - Date.now();
          const until = Date.now() + Math.max(1000,wait);
          this.pauseUntil = Math.max(this.pauseUntil,Number.isSafeInteger(until) &&
            until<=8640000000000000 ? until : Date.now()+60000);
          publishPause=true;
        }
        if (page) page.stop(response.status===404 ? new LundaError(404,this.pauseUntil) :
          new LundaHttpError(response.status,response.headers.has('retry-after'),this.pauseUntil));
        if (publishPause) await this.govern?.(this.station, this.pauseUntil);
        if(this.pinnedMirror && response.status===404 && parameters) reportProblem(path,404,'NOT_FOUND');
        if(this.pinnedMirror && response.status!==404) {
          let reason='UNREADABLE';
          try {reason=await problemBody(response,!parameters);} catch { /* Preserve original HTTP status. */ }
          reportProblem(path,response.status,reason);
          if(!parameters) throw new LundaHttpError(response.status,response.headers.has('retry-after'),this.pauseUntil);
          throw new LundaError(response.status,this.pauseUntil);
        }
        // A 404 can contribute to absence evidence in the mirror. Keep its
        // strict body handling, including failures while discarding that body.
        if (this.mode==='observe') {
          // A failure discarding an error body must not mask a denial or a server backoff.
          await response.body?.cancel().catch(()=>undefined);
          throw new LundaHttpError(response.status,response.headers.has('retry-after'),this.pauseUntil);
        }
        await response.body?.cancel();
        throw new LundaError(response.status,this.pauseUntil);
      }
      const payload = await boundedJson(response, path === 'courts' ? 1048576 : 262144,page);
      if(this.pinnedMirror && payload?.errorType) reportProblem(path,200,problemKind(payload));
      if (this.pinnedMirror && path==='bookings/cancel' && payload?.errorType) throw new LundaError(400);
      businessError=!!payload?.errorType;
      ensure(payload && typeof payload === 'object' && !businessError);
      if (move) reportMove('UPDATE','RESPONSE_OK',started);
      this.failures = 0;
      return 'result' in payload ? payload.result : payload;
    } catch (error) {
      const safe = transportError(error,this.mode==='observe' || (this.pinnedMirror && !parameters));
      if (move) reportMove('UPDATE',businessError ? 'PROVIDER_ERROR' : classifyLundaFeedError(safe).reason,started);
      if (page) page.stop(safe);
      release?.();
      if (![404,409,400].includes(safe.status) && ++this.failures >= 3) {
        this.pauseUntil = Math.max(this.pauseUntil, Date.now() + 30000);
      }
      throw safe;
    }
  }

  private async verifyCourts(joint = false, reuse = false) {
    const now=Date.now();
    if (reuse && this.standalone && this.catalogAt!==undefined &&
        now>=this.catalogAt && now-this.catalogAt<3600000) {
      this.counts.courtHits++;
      return;
    }
    this.catalogAt=undefined;
    const list = await this.request('courts');
    ensure(Array.isArray(list));
    if (joint || this.pinnedMirror) {
      ensure(list.every(c => identifier(c?.uid) && typeof c.active === 'boolean'));
      ensure(new Set(list.map(c => c.uid)).size === list.length);
      ensure(list.filter(c => c.active).length === this.courts.size);
      if (this.singleCourtPilot || this.pinnedMirror) {
        for (let number=1; number<=this.courts.size; number++) {
          const court = list.find(c=>c.active && c.uid===this.courts.get('court-'+number));
          const name=courtName(this.station,number);
          ensure(court?.number===number && court.name===name);
        }
      }
    }
    for (const uid of this.courts.values()) ensure(list.some(c => c?.uid === uid && c.active === true));
    if (joint && this.standalone) this.catalogAt=now;
  }

  // A station may have its own contact attached to an empty placeholder.
  // Only an acknowledged create can bind it. A lookup alone never adopts it.
  private decode(raw: any): Reservation {
    // A technical block may follow a Viva booking starting between grid ticks.
    const item = reservation(raw,this.station==='Zavidovo' || this.pinnedMirror);
    const customer = raw.customer;
    const pinnedContact=this.pinnedMirror && this.mirrorContact && customer &&
      typeof customer==='object' && typeof customer.name==='string' && typeof customer.phone==='string' &&
      this.mirrorContact===createHmac('sha256',this.key).update(JSON.stringify([
        this.station+'/mirror/contact/v1',customer.name,customer.phone
      ])).digest('hex');
    if ((this.station === 'Zavidovo' || (this.pinnedMirror && item.technical) || pinnedContact) &&
        item.placeholder === true && identifier(item.externalId) &&
        item.status === 'NOT_PAID' && item.slots.length === 1 && raw.totalPrice === 0 &&
        raw.forSplitGame === false && raw.cancellation == null && raw.payedSum === 0 &&
        (raw.slotsPriceAdjustment === undefined || raw.slotsPriceAdjustment === 0) &&
        [raw.payments, raw.extraServices].every(v => Array.isArray(v) && !v.length) &&
        (item.placeholderProof=this.customerProof(item.uid,item.externalId,customer))) {
      item.displayClosure = true;
    }
    return item;
  }

  private customerProof(uid:string,externalId:string,customer:any) {
    if ((this.pinnedMirror && customer===null) ||
        (customer && typeof customer === 'object' && !Array.isArray(customer) &&
         Object.keys(customer).sort().join(',') === 'name,phone' &&
         [customer.name, customer.phone].every(v => typeof v === 'string' && v.trim() && v.length <= 256)))
      return createHmac('sha256', this.key).update(JSON.stringify([
        this.station.toLowerCase()+'-placeholder-v1', this.binding, uid, externalId, customer?.name, customer?.phone
      ])).digest('hex');
    return undefined;
  }

  // The list and the detail have distinct clocks. Accept only the observed
  // millisecond skew on a fully matched slot. This does not confer ownership.
  private async matchesListLag(row: any, item: Reservation, raw: any, dayDetail:boolean|DetailPage=false) {
    // In dedicated workers only a technical block with a validated proof may use
    // different clocks. Require both identifiers even for a 1 ms difference.
    const strict=dedicated(this.station) && this.pinnedMirror && !!item.placeholderProof;
    if ((this.station !== 'Zavidovo' && !strict) || !raw || item.uid !== row.uid) return false;
    const known = (uid: string) => [...this.courts.values()].includes(uid);
    if (!item.placeholderProof) return matchesUnpaidObservation(row, raw, known);
    // Whole seconds may omit .000. Never round a sub-millisecond version into the lag window.
    const ms = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{3})?Z$/;
    if (typeof row.updatedAt !== 'string' || typeof item.updatedAt !== 'string' ||
        !ms.test(row.updatedAt) || !ms.test(item.updatedAt)) return false;
    cursorValue(row.updatedAt);
    cursorValue(item.updatedAt);
    const lag = Date.parse(row.updatedAt) - Date.parse(item.updatedAt);
    if (lag < 1 || lag > 50 || row.placeholder !== true || row.status !== 'NOT_PAID' ||
        row.externalId !== item.externalId || row.payedSum !== 0 ||
        typeof row.begin !== 'string' || typeof row.end !== 'string' ||
        !sameInterval(row, item.slots) || !known(item.slots[0].courtUid)) return false;
    if (!strict && lag <= 5) return true;
    // Some empty placeholders have a later list timestamp even after a fresh
    // load. A wider skew requires two identical complete, zero-price reads.
    // The isolated observer permits uid only. The writer cross-checks both IDs.
    if (row.totalPrice !== 0 || !identifier(item.externalId)) return false;
    const second = await this.loadRaw(this.pinnedMirror ? 'externalId='+item.externalId : 'uid='+item.uid,dayDetail);
    return isDeepStrictEqual(second,raw);
  }

  // A sparse cancel reply can signal deletion, never establish it. Any
  // contradictory identity, slot, customer or financial field requires review.
  private compatibleRemoval(raw:any, link:Link, previous:Slot) {
    if (!raw || typeof raw!=='object' || Array.isArray(raw) || !link.proof ||
        (raw.uid!==undefined && raw.uid!==link.remote) ||
        (raw.externalId!==undefined && raw.externalId!==link.origin) ||
        (raw.status!==undefined && !['NOT_PAID','CANCELLED'].includes(raw.status)) ||
        (raw.placeholder!==undefined && raw.placeholder!==true) ||
        (raw.forSplitGame!==undefined && raw.forSplitGame!==false) ||
        [raw.totalPrice,raw.payedSum,raw.slotsPriceAdjustment].some(n=>n!==undefined && n!==0) ||
        [raw.payments,raw.extraServices].some(v=>v!==undefined && (!Array.isArray(v) || v.length))) return false;
    if (raw.slots!==undefined) {
      if (!Array.isArray(raw.slots) || raw.slots.length>1) return false;
      if (raw.slots.length) {
        try { if (!isDeepStrictEqual(slot(raw.slots[0],this.pinnedMirror),previous)) return false; }
        catch {return false;}
      }
    }
    return raw.customer===undefined || this.customerProof(link.remote!,link.origin,raw.customer)===link.proof;
  }

  private isTechnical(item: Reservation, proof?: string) {
    if (this.pinnedMirror && proof===undefined) return false;
    return proof === undefined ? item.technical :
      (this.station === 'Zavidovo' || this.pinnedMirror) && /^[a-f0-9]{64}$/.test(proof) && item.placeholderProof === proof;
  }

  private async load(query: string, dayDetail=false) {
    const raw = await this.loadRaw(query,dayDetail);
    return raw === null ? null : this.decode(raw);
  }

  private async loadRaw(query: string, dayDetail:boolean|DetailPage=false) {
    try {
      const raw = await this.request('bookings/load?' + query,undefined,undefined,dayDetail);
      ensure(raw && typeof raw === 'object');
      return raw;
    } catch (e) {
      if (e instanceof LundaError && e.status === 404) return null;
      throw e;
    }
  }

  // Read two independent rows at a time. Each row still resolves the UID
  // before the external ID. No partial result may escape into a command.
  private async denseDetails(items:any[],pass:DayRead,deadline:number,trace?:LundaDayTrace) {
    const page=new DetailPage(deadline);
    const results=new Map<string,{detail:Reservation;probe?:ReadProbe;at:number}>();
    let index=0;
    const worker=async()=>{
      try {
        while (index<items.length) {
          page.check();
          const row=items[index++];
          const at=Date.now();
          const probe=pass.probes && this.predictRead(row,pass);
          const detail=await this.observedDetail(row,trace,probe,page);
          page.check();
          results.set(row.uid,{detail,probe,at});
        }
      } catch (error) {page.stop(error);}
    };
    await Promise.all([worker(),worker()]);
    // The final grant can be later than the slot originally reserved in next.
    // Carry its spacing into the first serial lookup, including after a denial.
    this.next=Math.max(this.next,page.grantedAt+DetailPage.grantGapMs);
    page.check();
    ensure(results.size===items.length);
    return results;
  }

  private async fetchDay(date: string, joint?: { fresh: boolean }, cancelled?: Reservation[],
    trace?: LundaDayTrace, pass?: DayRead, span=1): Promise<Reservation[]> {
    if (span!==1) ensure(Number.isInteger(span) && span>=2 && span<=4 && this.shared &&
      this.mode==='observe' && this.standalone && !this.singleCourtPilot && joint?.fresh && cancelled && !pass);
    const started=Date.now();
    let deadline = started + 22000;
    await this.verifyCourts(!!joint,!!pass && (!this.pinnedMirror || !!pass.cards));
    const day = Date.parse(date + 'T00:00:00Z');
    // Include the previous operational day for slots crossing midnight.
    const from = new Date(day - 86400000).toISOString().slice(0,19);
    const to = new Date(day + span * 86400000).toISOString().slice(0,19);
    const found = new Map<string, Reservation>();
    const listed = new Set<string>();
    for (let offset = 0; offset < 1000;) {
      if (trace) trace.phase='LIST';
      if (Date.now()>=deadline) throw new LundaWindowExpired();
      const query = new URLSearchParams({ dateFrom: from, dateTo: to, offset: String(offset), limit: '100' });
      const page = await this.request('bookings?' + query);
      ensure(Array.isArray(page?.items) && typeof page.hasNext === 'boolean' && page.items.length <= 100);
      ensure(offset === 0 || page.items.length > 0);
      const dense=cancelled && pass && this.pinnedMirror && dedicated(this.station) &&
        page.items.length>=40 && !pass.cards && !pass.control && !this.shared;
      // Zavidovo reads cards serially under a shared quota. At 40+ rows
      // two lookups per hold can take as long as 80+ rows in parallel in Piter.
      // Keep a second for reconciliation. Never renew on pagination or revive a late list.
      const serialSweep=this.station==='Zavidovo' && this.pinnedMirror && cancelled &&
        pass?.initialStarted!==undefined && !pass.control && !this.shared;
      if (offset===0 && pass?.initialStarted!==undefined && pass.initialStarted<=started &&
          ((dense && this.station==='Piter' && page.items.length>=80) ||
           (serialSweep && !page.hasNext && page.items.length>=40))) {
        if (Date.now()>=deadline) throw new LundaWindowExpired();
        deadline=Math.min(started+26000,pass.initialStarted+29000);
      }
      if (dense) {
        if (trace) trace.phase='DETAIL';
        const ids=new Set<string>();
        for (const row of page.items) {
          ensure(identifier(row?.uid) && !listed.has(row.uid) && !ids.has(row.uid));
          ids.add(row.uid);
        }
      }
      // Fetch previous-day padding first, so current holds are still fresh
      // when the entire page is validated. Hints never filter rows or change
      // the list order used to build the grid and check both identifiers.
      const current=(row:any)=>{
        if (typeof row.begin!=='string' || row.begin.slice(0,10)!==date) return 0;
        // Already elapsed rows still get both checks. Read them before live
        // Piter holds so their details do not displace the latter from the 8 s window.
        if (this.station==='Piter' && (row.status==='CANCELLED' ||
            (typeof row.end==='string' && Date.parse(row.end+'+03:00')<=started))) return 1;
        return 2;
      };
      const checked=dense ? await this.denseDetails(
        [...page.items].sort((a,b)=>current(a)-current(b)),pass,deadline,trace) : undefined;
      for (const row of page.items) {
        ensure(identifier(row?.uid));
        if (Date.now()>=deadline) throw new LundaWindowExpired();
        if (cancelled) {
          // A stale summary (including yesterday's slot or a cancellation) must not
          // conceal a later move. Resolve every listed booking before trusting the day.
          ensure(!listed.has(row.uid));
          listed.add(row.uid);
          if (trace) trace.phase='DETAIL';
          const hit=pass?.cards?.get(row.uid);
          const age=hit ? Date.now()-hit.at : -1;
          let detail:Reservation;
          if (hit && age>=0 && age<8000 && sameSummary(row,hit)) {
            detail=hit.item;
            pass!.reused.push(detail);
            this.counts.detailHits++;
          } else {
            const direct=checked?.get(row.uid);
            const probe=direct ? direct.probe : pass?.probes && this.predictRead(row,pass);
            const at=direct ? direct.at : Date.now();
            const own=probe && pass?.control?.get(probe.key);
            // The same placeholder appears again in the following day's
            // midnight padding. Skip only a previously verified single slot
            // wholly before this day, on the first frame after a terminal page.
            // No cached detail or ownership evidence enters the frame.
            const prior=probe?.previous;
            if (this.writer && pass?.cards && !this.writer.restore().length && probe && prior?.technicalEnd && prior.technicalEnd<=day &&
                probe.summary===prior.summary && at>=prior.at && at-prior.at<110000) {
              probe.shared=true;
              pass.padding.push(async()=>{
                const check:ReadProbe={key:probe.key,summary:probe.summary,at:Date.now()};
                await this.observedDetail(row,undefined,check);
                ensure(check.fresh?.technicalEnd===prior.technicalEnd && check.fresh &&
                  check.fresh.detailVersion===prior.detailVersion && check.fresh.shape===prior.shape);
              });
              this.counts.deltaHits++;
              continue;
            }
            // Read-only control, never a writer or the one-court pilot. Both
            // independent direct observations must agree, including the actual
            // court. Neither clock is refreshed by a hit. Check the heartbeat
            // again here because the list and earlier rows may have taken time.
            const stamp=own ?? (probe && prior?.technicalEnd && prior.technicalEnd<=day
              ? pass?.paddingControl?.get(probe.key) : undefined);
            if (stamp && probe?.previous && row.placeholder===true &&
                probe.summary===stamp.summary && probe.previous.summary===stamp.summary &&
                probe.previous.shape===stamp.shape && probe.previous.detailVersion===stamp.version &&
                at>=stamp.at && at>=probe.previous.at && at-probe.previous.at<110000 &&
                ((stamp.at>probe.previous.at && at-stamp.at<8000) ||
                 (probe.previous.technicalEnd && probe.previous.technicalEnd<=day && at-stamp.at<110000)) &&
                pass?.heartbeat!==undefined && at>=pass.heartbeat && at-pass.heartbeat<8000 &&
                stamp.booking.slots.length===1 && stamp.booking.slots[0].technical) {
              probe.shared=true;
              pass!.stamps.push(stamp);
              this.counts.deltaHits++;
              continue;
            }
            detail=direct ? direct.detail : await this.observedDetail(row,trace,probe,!!pass);
            if (this.writer && pass && probe?.fresh) {
              const {summary,shape,detailVersion:version}=probe.fresh;
              pass.stamps.push({summary,shape,version,at,booking:this.observed(detail,this.binding)});
            }
            if (pass && this.pinnedMirror && detail.placeholderProof && !detail.cancelled) {
              const dual=!!detail.listedAt && (dedicated(this.station) ||
                Date.parse(detail.listedAt)-Date.parse(detail.updatedAt!)>5);
              pass.verified.set(detail.uid,{item:detail,at,dual});
            }
          }
          if (trace) trace.phase='LIST';
          if (span>1) {
            // Validate original starts before splitting overnight slots. Only
            // the tail of the final night may lie on the exclusive end date.
            ensure(cursorValue(row.updatedAt)===cursorValue(detail.listedAt ?? detail.updatedAt));
            cursorValue(detail.updatedAt);
            ensure(detail.slots.every(s=>s.begin>=from && s.begin<to));
          }
          if (detail.cancelled) cancelled.push(detail);
          else found.set(detail.uid, detail);
          continue;
        }
        if (row.status === 'CANCELLED' || listed.has(row.uid)) this.details.delete(row.uid);
        ensure(!listed.has(row.uid));
        listed.add(row.uid);
        if (dedicated(this.station) && row.status === 'CANCELLED') {
          const detail = await this.load('uid=' + row.uid);
          ensure(detail?.cancelled && detail.uid === row.uid && typeof row.updatedAt === 'string' &&
            row.updatedAt.endsWith('Z') && Number.isFinite(Date.parse(row.updatedAt)) && row.updatedAt === detail.updatedAt);
        }
        if (joint) ensure(['NOT_PAID','PAID','DEPOSIT','OVERPAYMENT','CANCELLED'].includes(row.status));
        if (row.status === 'CANCELLED') {
          continue;
        }
        // A previous-day summary may be stale after a move. Dedicated workers must check the detail.
        if (!dedicated(this.station) && typeof row.end === 'string' && /^\d{4}-\d\d-\d\dT/.test(row.end) && row.end.slice(0,10) < date) continue;
        if (dedicated(this.station) && typeof row.end === 'string' && row.end.slice(0,10) < date) {
          this.details.delete(row.uid);
          ensure(typeof row.begin === 'string' && row.begin < row.end);
        }
        const cached = joint?.fresh ? undefined : this.details.get(row.uid);
        const hit = cached && cached.revision === row.updatedAt && cached.until > Date.now() &&
          !cached.item.placeholderProof ? cached.item : undefined;
        const raw = hit ? null : await this.loadRaw('uid=' + row.uid);
        const item = hit ?? (raw === null ? null : this.decode(raw));
        // A list revision is not proof of the revision returned by load, even on a cache hit.
        if (!item || item.uid !== row.uid || item.status !== row.status ||
            (row.placeholder !== undefined && item.placeholder !== row.placeholder) ||
            (row.payedSum !== undefined && item.payedSum !== row.payedSum) ||
            (row.externalId !== undefined && (row.externalId ?? undefined) !== item.externalId) ||
            (row.updatedAt !== undefined && item.updatedAt !== undefined && item.updatedAt !== row.updatedAt &&
              !await this.matchesListLag(row, item, raw)) ||
            (item.placeholderProof && (row.externalId !== item.externalId || row.placeholder !== true ||
              row.payedSum !== 0 || !row.updatedAt || !item.updatedAt || !row.begin || !row.end ||
              !sameInterval(row, item.slots))) ||
            (dedicated(this.station) && (typeof row.placeholder !== 'boolean' ||
              typeof row.updatedAt !== 'string' || !row.updatedAt.endsWith('Z') || !Number.isFinite(Date.parse(row.updatedAt)) ||
              row.updatedAt !== item.updatedAt ||
              !sameInterval(row, item.slots)))) {
          this.details.delete(row.uid);
          throw new LundaError();
        }
        if (!item.cancelled) {
          found.set(item.uid, item);
          if (!item.placeholder && typeof row.updatedAt === 'string' && row.updatedAt && item.updatedAt === row.updatedAt && cached?.item !== item) {
            if (this.details.size >= 500) this.details.delete(this.details.keys().next().value!);
            this.details.set(row.uid, { revision: row.updatedAt, item, until: Date.now() + 60000 });
          }
        }
      }
      if (!page.hasNext) {
        if (this.pinnedMirror && cancelled && pass) {
          // The last serial GET can finish after the deadline on a short page.
          const finished=Date.now();
          if (finished>=deadline) throw new LundaWindowExpired();
          // A slow Zavidovo comparison must not trigger a write that its
          // 22 s control read cannot confirm. Wait for a normal full pass.
          if (serialSweep && finished-started>=22000) pass.compareOnly=true;
          if ((dedicated(this.station) || serialSweep) && /^\d{4}-\d\d-\d\d$/.test(date)) {
            try { console.info('LUNDA_DAY_READ '+JSON.stringify({date,count:listed.size,elapsedMs:finished-started})); }
            catch { /* Diagnostics cannot affect a day read. */ }
          }
        }
        return [...found.values()];
      }
      ensure(page.items.length);
      offset += page.items.length;
    }
    throw new LundaError();
  }

  // Key rotation or a different mapping requires a fresh, explicitly prepared registry.
  get observationBinding() {
    if (this.pinnedMirror) return createHmac('sha256',this.binding).update(this.station+'/mirror/'+this.courts.size).digest('hex');
    if (this.singleCourtPilot) return createHmac('sha256', this.binding).update('court-1/read/14').digest('hex');
    ensure(this.station==='Zavidovo' && this.mode==='observe' && this.courts.size===6);
    return this.binding;
  }

  private fingerprint(value:string) {
    return createHmac('sha256',this.binding).update(value).digest('hex');
  }

  // Decide before /load, using only the list and an earlier complete pass.
  // A feed handoff already saved that call, so it never enters this comparison.
  private predictRead(row:any,pass:DayRead):ReadProbe|undefined {
    try {
      const key=this.fingerprint(row.uid);
      const probe:ReadProbe={key,at:Date.now(),previous:this.shadow.get(key)};
      const ordinary=row.placeholder===false && row.externalId==null;
      const technical=row.placeholder===true && identifier(row.externalId) &&
        row.status==='NOT_PAID' && row.totalPrice===0 && row.payedSum===0;
      if ((ordinary || technical) && ['NOT_PAID','PAID','DEPOSIT','OVERPAYMENT'].includes(row.status) &&
          typeof row.updatedAt==='string' && typeof row.begin==='string' && typeof row.end==='string' &&
          Number.isFinite(row.totalPrice) && row.totalPrice>=0 && Number.isFinite(row.payedSum) && row.payedSum>=0) {
        probe.summary=this.fingerprint(JSON.stringify([row.updatedAt,row.begin,row.end,row.status,
          row.placeholder,row.externalId,row.totalPrice,row.payedSum]));
      }
      pass.probes!.push(probe);
      return probe;
    } catch { this.abortComparison(pass); }
  }

  private abortComparison(pass:DayRead) {
    if (pass.probes) this.counts.shadowAborted++;
    pass.probes=undefined;
    this.shadow.clear();
  }

  private compareDay(pass:DayRead) {
    if (!pass.probes) return;
    try {
      if (pass.probes.some(p=>p.failed)) return this.abortComparison(pass);
      let compared=false,different=false;
      for (const {key,at,summary,previous,fresh,technical,shared} of pass.probes) {
        if (shared) continue;
        if (!summary) this.counts.shadowForced++;
        else if (!previous) this.counts.shadowNew++;
        else if (at<previous.at || at-previous.at>=900000) this.counts.shadowExpired++;
        else if (summary!==previous.summary) this.counts.shadowChanged++;
        else {
          compared=true;
          if (fresh && fresh.detailVersion===previous.detailVersion && fresh.shape===previous.shape) {
            this.counts.shadowMatch++;
            if (technical) this.counts.shadowTechnicalMatch++;
            if (previous.lagged) this.counts.shadowLagMatch++;
            // Only independent direct audits can renew a review sample.
            if (this.shared || this.writer) this.shadow.set(key,fresh);
            // A simulated hit cannot extend the lifetime of the earlier read.
            continue;
          }
          different=true;
          this.counts.shadowMismatch++;
          if (previous.lagged) this.counts.shadowLagMismatch++;
          this.shadow.delete(key);
          continue;
        }
        this.shadow.delete(key);
        if (fresh) {
          if (this.shadow.size>=2048) this.shadow.delete(this.shadow.keys().next().value!);
          this.shadow.set(key,fresh);
        }
      }
      if (compared) this.counts.shadowDays++;
      if (different) this.counts.shadowDifferentDays++;
    } catch { this.abortComparison(pass); }
  }

  private async observedDetail(row: any,trace?:LundaDayTrace,probe?:ReadProbe,dayDetail:boolean|DetailPage=false): Promise<Reservation> {
    ensure(identifier(row?.uid));
    const raw = await this.loadRaw('uid=' + row.uid,dayDetail);
    const current = raw === null ? null : this.decode(raw);
    if (!current && !dedicated(this.station) && row.status === 'CANCELLED') {
      cursorValue(row.updatedAt);
      return reservation(row);
    }
    if (trace && !current) throw new LundaError(404);
    ensure(current && current.uid === row.uid);
    if (this.singleCourtPilot || this.pinnedMirror || (row.updatedAt !== undefined && current.updatedAt !== undefined)) {
      const version = cursorValue(current.updatedAt);
      const listed = cursorValue(row.updatedAt);
      if (dedicated(this.station)) {
        ensure((current.cancelled || typeof row.placeholder==='boolean') &&
          ((version===listed && row.updatedAt===current.updatedAt) ||
           (version<listed && this.pinnedMirror && current.placeholderProof)));
        if (this.pinnedMirror && current.placeholder && !current.cancelled) {
          // Never let two stale details overrule a different court on the list.
          ensure((row.courtUid===undefined || row.courtUid===current.slots[0].courtUid) &&
            (row.slots===undefined || (Array.isArray(row.slots) && row.slots.length===1 &&
              isDeepStrictEqual([slot(row.slots[0],true)],current.slots))) &&
            (row.customer===undefined || isDeepStrictEqual(row.customer,raw.customer)) &&
            (row.cancellation===undefined || row.cancellation===null) &&
            (row.forSplitGame===undefined || row.forSplitGame===false) &&
            [row.extraServices,row.payments].every(v=>v===undefined || (Array.isArray(v) && !v.length)) &&
            (row.slotsPriceAdjustment===undefined || row.slotsPriceAdjustment===0));
        }
      }
      if (this.pinnedMirror && current.placeholder && !current.cancelled && version <= listed &&
          row.totalPrice !== undefined) ensure(row.totalPrice === raw.totalPrice);
      ensure(version >= listed || await this.matchesListLag(row, current, raw, dayDetail));
      if (version < listed) current.listedAt = row.updatedAt;
      if (version === listed) {
        ensure(current.status === row.status &&
          (row.placeholder === undefined || row.placeholder === current.placeholder) &&
          (row.externalId === undefined || (row.externalId ?? undefined) === current.externalId) &&
          (row.payedSum === undefined || row.payedSum === current.payedSum) &&
          (current.cancelled || sameInterval(row, current.slots)));
      }
    }
    // listedAt is set only after matchesListLag validated the pair above.
    // A detail newer than the list still cannot seed a prediction.
    if (probe?.summary && current.updatedAt && (current.listedAt ?? current.updatedAt)===row.updatedAt &&
        !current.cancelled && current.slots.length===1 && raw.totalPrice===row.totalPrice &&
        (current.placeholder===false ? raw.externalId==null : !!current.placeholderProof)) {
      try {
        probe.technical=current.placeholder;
        probe.fresh={at:probe.at,summary:probe.summary,detailVersion:current.updatedAt,lagged:current.listedAt!==undefined,
          shape:this.fingerprint(JSON.stringify(current.slots))};
        if (current.placeholderProof && current.placeholder && row.placeholder===true &&
            row.externalId===current.externalId && sameInterval(row,current.slots)) {
          const slot=current.slots[0];
          probe.fresh.technicalEnd=Date.parse(slot.begin+'Z')+slot.duration*60000;
        }
      } catch { probe.failed=true; }
    }
    return current;
  }

  private observed(item:Reservation,binding=this.observationBinding):ObservedBooking {
    const key=createHmac('sha256',binding).update(item.uid).digest('hex');
    ensure(item.slots.length<=100);
    if ((this.singleCourtPilot || this.pinnedMirror) && !item.cancelled) ensure(typeof item.placeholder === 'boolean');
    const slots=item.slots.flatMap(s=>{
      const courtId=[...this.courts].find(([,uid])=>uid===s.courtUid)?.[0];
      ensure(courtId);
      const startMinute=Number(s.begin.slice(11,13))*60+Number(s.begin.slice(14,16));
      const date=s.begin.slice(0,10);
      const durationMinutes=Math.min(1440-startMinute,s.duration);
      // Never mirror a placeholder or someone else's ambiguous external copy.
      const technical=item.placeholder === true || !!item.externalId;
      const first={courtId,date,startMinute,durationMinutes,technical};
      return durationMinutes===s.duration ? [first] : [first,{courtId,
        date:new Date(Date.parse(date)+86400000).toISOString().slice(0,10),
        startMinute:0,durationMinutes:s.duration-durationMinutes,technical}];
    });
    slots.sort((a,b)=>a.date.localeCompare(b.date)||a.courtId.localeCompare(b.courtId)||a.startMinute-b.startMinute);
    // Keep an explicit departure when a booking moves away. Never translate
    // a move to a neighbouring court into a cancellation or mirror its hours.
    const outside = this.singleCourtPilot && slots.some(s=>s.courtId!=='court-1');
    if (outside) ensure(slots.every(s=>s.courtId!=='court-1'));
    return {key,cancelled:item.cancelled,slots:outside ? [] : slots,
      ...(outside ? {outsideCourt:true as const} : {}),
      ...(item.listedAt !== undefined ? {listedAt:item.listedAt} : {}),
      ...(item.updatedAt !== undefined ? {updatedAt:item.updatedAt} : {})};
  }

  // Compare a simultaneous range with independent controls. No registry update,
  // feed handoff, shadow cache, or payload usable as authority for a write.
  // This is not scheduled. The isolated observer's network policy stays intact.
  async compareControlRange(samples:readonly {date:string; bookings:readonly ObservedBooking[]}[]) {
    ensure(this.shared && this.mode==='observe' && this.standalone && !this.singleCourtPilot);
    ensure(samples.length>=2 && samples.length<=4);
    const started=Date.now();
    const first=samples[0].date;
    const offset=Array.from({length:14},(_,i)=>operationalDay(started,i)).indexOf(first);
    ensure(offset>=0 && offset+samples.length<=14);
    const ordered=(rows:readonly ObservedBooking[])=>[...rows].sort((a,b)=>a.key.localeCompare(b.key));
    const baseline=Array.from(samples,({date,bookings},i)=>{
      ensure(date===operationalDay(started,offset+i));
      ensure(bookings.every(b=>!b.cancelled && !b.outsideCourt && /^[a-f0-9]{64}$/.test(b.key) &&
        b.slots.some(s=>s.date===date)));
      for (const b of bookings) {
        const version=cursorValue(b.updatedAt);
        if (b.listedAt!==undefined) ensure(cursorValue(b.listedAt)>version);
      }
      ensure(new Set(bookings.map(b=>b.key)).size===bookings.length);
      return {date,bookings:structuredClone(ordered(bookings))};
    });
    const cancelled:Reservation[]=[];
    const rows=await this.fetchDay(first,{fresh:true},cancelled,{phase:'COURTS'},undefined,baseline.length);
    // A partial answer or ambiguous departure must not count as a match.
    ensure(!cancelled.length);
    const observations=rows.map(item=>this.observed(item));
    ensure(observations.every(b=>b.slots.length));
    const mismatches=baseline.filter(({date,bookings})=>{
      const actual=observations.filter(b=>b.slots.some(s=>s.date===date));
      return !isDeepStrictEqual(ordered(actual),bookings);
    }).length;
    const finished=Date.now();
    ensure(finished>=started && finished-started<22000 && operationalDay(started)===operationalDay(finished));
    return {days:baseline.length,mismatches};
  }

  async observedDay(date:string,trace?:LundaDayTrace,page?:ChangePage,controlCursor?:string) {
    return (await this.observedFrame(date,trace,page,controlCursor)).bookings;
  }

  private async observedFrame(date:string,trace?:LundaDayTrace,page?:ChangePage,controlCursor?:string,
    initialStarted?:number) {
    ensure(this.observationBinding);
    const evidence=controlCursor ? this.shared?.evidence() : undefined;
    const days=evidence && evidence.feed?.page.next===controlCursor ? evidence.days : undefined;
    // The writer omits already checked padding from its next snapshot.
    // Reuse a single unambiguous stamp on the original day, never a mixed
    // history or a slot crossing midnight. The caller still lists this day.
    const paddingControl=new Map<string,CardStamp>();
    if (days) {
      const previous=new Date(Date.parse(date+'T00:00:00Z')-86400000).toISOString().slice(0,10);
      const others=new Set(Object.entries(days).filter(([d])=>d!==previous)
        .flatMap(([,items])=>items.map(s=>s.booking.key)));
      for (const stamp of days[previous] ?? []) {
        const {key,slots}=stamp.booking;
        if (!others.has(key) && slots.length===1 && slots[0].technical && slots[0].date===previous)
          paddingControl.set(key,stamp);
      }
    }
    const pass:DayRead={initialStarted,reused:[],padding:[],heartbeat:evidence?.feed?.at,verified:new Map(),stamps:[],
      paddingControl,control:days && new Map(days[date]?.map(s=>[s.booking.key,s])),
      // A dedicated worker requires a new detail even for yesterday's padding.
      cards:this.station==='Zavidovo' && page && this.handoff?.page===page ? this.handoff.cards : undefined,
      probes:this.standalone ? [] : undefined};
    this.handoff=undefined;
    const cancelled:Reservation[]=[];
    if (trace) trace.phase='COURTS';
    try {
      const rows=await this.fetchDay(date,{fresh:true},cancelled,trace,pass);
      if (trace) trace.phase='MAPPING';
      const bookings=[...rows,...cancelled].map(item=>this.observed(item))
        .concat(this.shared ? pass.stamps.map(s=>s.booking) : [])
        .filter(b=>b.cancelled || b.outsideCourt || b.slots.some(s=>s.date===date));
      this.compareDay(pass);
      this.writer?.remember(date,pass.stamps);
      // Reused details are sufficient for comparison only. Revalidate before
      // changing either system, even for an apparently unrelated court.
      let checkedJournal=false;
      const compared:Reservation[]=[];
      const beforeWrite=async (target:'VIVA'|'LUNDA'|'JOURNAL')=>{
        if (pass.compareOnly) throw new LundaWindowExpired();
        for (const prior of compared) {
          const valid=(r:Reservation|null)=>r && isDeepStrictEqual({...prior,listedAt:undefined},{...r,listedAt:undefined});
          ensure(valid(await this.load('externalId='+prior.externalId)) && valid(await this.load('uid='+prior.uid)));
        }
        for (const recheck of pass.padding) await recheck();
        if (target==='JOURNAL' && checkedJournal) return;
        if (target!=='LUNDA' && pass.cards) await this.verifyCourts(true);
        for (const prior of pass.reused) ensure(isDeepStrictEqual(prior,await this.load('uid='+prior.uid)));
        // The metadata check may precede an unrelated command on the same day.
        // That command must still obtain its own fresh evidence.
        if (target==='JOURNAL') checkedJournal=true;
      };
      // Only a no-op comparison may use this frame. Never hand this evidence
      // to prewrite, receipt, removal, move or crash recovery checks.
      const currentHold=async(link:Link):Promise<boolean|undefined>=>{
        if (!this.writer || !link.slot || !link.remote || !link.proof || !identifier(link.origin)) return;
        const hit=pass.verified.get(link.remote);
        if (!hit || Date.now()<hit.at || Date.now()-hit.at>=8000) return;
        pass.verified.delete(link.remote);
        const valid=(r:Reservation|null)=>!!r && r.uid===link.remote && r.externalId===link.origin &&
          !r.cancelled && this.isTechnical(r,link.proof) && matches(r,this.target(link.slot!));
        if (!valid(hit.item)) return false;
        compared.push(hit.item);
        this.counts.currentHoldHits++;
        if (hit.dual) this.counts.currentExternalHits++;
        else if (!valid(await this.load('externalId='+link.origin))) return false;
        this.saved=Math.min(28,this.saved+(hit.dual ? 2 : 1));
        return true;
      };
      // A contradictory day detail vetoes a later stale lookup. The version
      // never replaces either of the fresh reads under the day lock.
      const holdVersion=(link:Link)=>{
        if (!link.remote || !link.slot || !link.proof) return;
        const item=pass.verified.get(link.remote)?.item;
        if (item && item.externalId===link.origin && this.isTechnical(item,link.proof) &&
            matches(item,this.target(link.slot))) return item.updatedAt;
      };
      // Scheduling hint only. Use expiring details first for no-op comparisons.
      // currentHold still enforces the original eight-second window on every use.
      const compareAt=(link:Link)=>{
        const at=link.remote ? pass.verified.get(link.remote)?.at : undefined;
        return at!==undefined && Date.now()-at<8000 ? at : Number.MAX_SAFE_INTEGER;
      };
      return {bookings,beforeWrite,currentHold,holdVersion,compareAt};
    } catch (error) {
      this.abortComparison(pass);
      this.catalogAt=undefined;
      throw error;
    }
  }

  // One bounded page per pass. Fetch the latest detail, never apply a stale summary
  // over a newer move or turn an absent /load response into a cancellation.
  async changes(cursor?:string,trace?:LundaDayTrace):Promise<ChangePage> {
    this.handoff=undefined;
    try {
      if (this.shared && cursor && this.directAt!==undefined && Date.now()>=this.directAt &&
          Date.now()-this.directAt<300000 && !this.singleCourtPilot && Date.now()>=this.pauseUntil) {
        const page=this.shared.evidence()?.feed?.page;
        if (page && page.cursor===cursor && !page.more && page.bookings.length<10) {
          for (const b of page.bookings) this.shadow.delete(b.key);
          this.counts.sharedPages++;
          return page;
        }
        this.counts.sharedFallbacks++;
      }
      const page=await this.readChanges(cursor,trace);
      if (this.shared) this.directAt=page.more ? undefined : Date.now();
      return page;
    }
    catch (error) {
      this.directAt=undefined;
      this.shadow.clear();
      this.catalogAt=undefined;
      throw error;
    }
  }

  private boundary?:string;
  private readChanges(cursor?:string,trace?:LundaDayTrace):Promise<ChangePage>;
  private readChanges(cursor:string,trace:LundaDayTrace,probe:true):Promise<ChangePage|undefined>;
  private async readChanges(cursor?:string,trace?:LundaDayTrace,probe=false):Promise<ChangePage|undefined> {
    ensure(this.observationBinding);
    if (cursor!==undefined) cursorValue(cursor);
    if (trace) trace.phase='COURTS';
    await this.verifyCourts(true,true);
    if (trace) trace.phase='LIST';
    const readAt=Date.now();
    const limit=this.writer && this.expandPage ? 20 : 10;
    const query=new URLSearchParams({limit:String(limit)});
    if (cursor) query.set('cursor',cursor);
    let page;
    this.expandPage=false;
    try { page=await this.request('bookings/changes?'+query,undefined,probe ? readAt+2500 : undefined); }
    catch(error) {
      if (limit!==20 || !(error instanceof LundaHttpError) || error.status!==400 || error.retryAfter) throw error;
      this.smallPages=true;
      query.set('limit','10');
      page=await this.request('bookings/changes?'+query);
    }
    ensure(Array.isArray(page?.items) && page.items.length<=Number(query.get('limit')) && typeof page.hasNext==='boolean');
    try {
      const next=cursorValue(page.nextCursor);
      // Zavidovo repeats the boundary row on a terminal page. Validate its
      // detail again, including tied rows. Never synthesize a later cursor.
      const terminal=(this.station==='Zavidovo' || this.pinnedMirror) && (this.mode==='observe'||this.mode==='mirror') && page.items.length<10 &&
        new Set(page.items.map((row:any)=>row?.uid)).size===page.items.length;
      ensure(!cursor || next>cursorValue(cursor) ||
        (next===cursorValue(cursor) && !page.hasNext && (!page.items.length || terminal)));
      ensure(!page.hasNext || page.items.length);
    } catch { throw new ChangeReadError('CURSOR'); }
    // An EXTRA poll between two normal checks may suppress a byte-identical
    // boundary. It cannot authorize sync, move the cursor or delay a full check.
    const boundary=this.writer && !page.hasNext && page.nextCursor===cursor
      ? this.fingerprint(JSON.stringify([cursor,page.items])) : undefined;
    if (probe && boundary && boundary===this.boundary) {
      this.counts.deltaHits+=page.items.length;
      return;
    }
    this.boundary=undefined;
    const bookings:ObservedBooking[]=[];
    const rows = new Map<string, any>();
    for (const row of page.items) {
      ensure(identifier(row?.uid));
      try {
        const version = cursorValue(row.updatedAt);
        ensure(version <= cursorValue(page.nextCursor) && (!cursor || version >= cursorValue(cursor)));
        const prior = rows.get(row.uid);
        if (prior && cursorValue(prior.updatedAt) === version) {
          ensure(prior.status === row.status && prior.placeholder === row.placeholder);
        }
        if (!prior || cursorValue(prior.updatedAt) < version) rows.set(row.uid, row);
      } catch { throw new ChangeReadError('CURSOR'); }
    }
    const deadline=Date.now()+22000;
    const cards=new Map<string,FeedCard>();
    const review:ObservedBooking[]=[];
    for (const row of rows.values()) {
      if (trace) trace.phase='DETAIL';
      ensure(Date.now()<deadline);
      if (this.shadow.size) {
        try { this.shadow.delete(this.fingerprint(row.uid)); }
        catch { this.shadow.clear(); this.counts.shadowAborted++; }
      }
      try {
        const item=await this.observedDetail(row);
        if (trace) trace.phase='MAPPING';
        bookings.push(this.observed(item));
        if (this.writer) review.push(this.observed(item,this.binding));
        if (this.standalone && !item.cancelled && item.placeholder===false && !item.externalId &&
            !item.listedAt && typeof row.begin==='string' && typeof row.end==='string' &&
            Number.isFinite(row.totalPrice) && Number.isFinite(row.payedSum)) {
          const card={item,begin:row.begin,end:row.end,totalPrice:row.totalPrice,at:Date.now()};
          if (sameSummary(row,card)) cards.set(row.uid,card);
        }
      } catch (error) {
        if (error instanceof LundaTransportError || error instanceof LundaCooldown || error instanceof LundaQueueBusy || (error instanceof LundaError && error.status)) throw error;
        throw new ChangeReadError('DETAIL');
      }
    }
    const result={cursor,next:page.nextCursor,more:page.hasNext,bookings};
    this.expandPage=!this.smallPages && page.hasNext && page.items.length>=10;
    this.writer?.stage(result,review,readAt);
    this.boundary=boundary;
    if (this.standalone && !page.hasNext) this.handoff={page:result,cards};
    return result;
  }

  private expandPage=false;
  private smallPages=false;

  private target(item: Pick<ScheduleOccurrence,'date'|'courtId'|'startMinute'|'durationMinutes'>): Slot {
    const courtUid = this.courts.get(item.courtId);
    ensure(courtUid);
    const minute = item.startMinute;
    const time = [Math.floor(minute / 60), minute % 60].map(n => String(n).padStart(2, '0')).join(':');
    return slot({ courtUid, begin: item.date + 'T' + time + ':00', duration: item.durationMinutes },this.pinnedMirror);
  }

  async day(date: string, local: ScheduleOccurrence[], start: number, end: number,
    joint?: { fresh: boolean }) {
    const fresh = joint?.fresh ?? false;
    const key = fresh ? 'check:' + date : date;
    if (joint) {
      const distance = Date.parse(date + 'T00:00:00+03:00') - Date.now();
      ensure(distance >= -32 * 86400000 && distance < 183 * 86400000);
      ensure(this.reads.has(key) || this.reads.size < 2);
    }
    const read = this.reads.get(key) ?? this.fetchDay(date, joint).finally(() => this.reads.delete(key));
    this.reads.set(key, read);
    const reservations = await read;
    const busy: Block[] = [];
    const verified = new Set<string>();
    const references = new Map<string, number>();
    for (const r of reservations) {
      if (r.externalId) references.set(r.externalId, (references.get(r.externalId) ?? 0) + 1);
    }
    for (const item of reservations) {
      const own = local.find(o => o.lundaSync && o.status === 'CONFIRMED' && o.id === item.externalId);
      if (own && own.stationId === this.station && own.lundaSync === 'SYNCED' &&
          references.get(own.id) === 1 && lundaReference(own) === item.uid &&
          this.isTechnical(item, lundaProof(own)) && matches(item, this.target(own))) {
        verified.add(own.id);
        continue;
      }
      for (const s of item.slots) {
        const courtId = [...this.courts].find(([,uid]) => uid === s.courtUid)?.[0];
        if (joint) ensure(courtId);
        if (!courtId) continue;
        const minute = (Date.parse(s.begin + 'Z') - Date.parse(date + 'T00:00:00Z')) / 60000;
        const left = Math.max(start, minute);
        const right = Math.min(end, minute + s.duration);
        if (right > left) busy.push({ courtId, startMinute: left, durationMinutes: right - left, technical: item.displayClosure });
      }
    }
    if (joint) {
      busy.sort((a,b) => a.courtId.localeCompare(b.courtId) || a.startMinute - b.startMinute);
      for (let i = 1; i < busy.length; i++) {
        const previous = busy[i - 1];
        ensure(previous.courtId !== busy[i].courtId ||
          previous.startMinute + previous.durationMinutes <= busy[i].startMinute);
      }
    }
    return { busy, verified };
  }

  job(next: ScheduleOccurrence, previous?: ScheduleOccurrence): LundaJob {
    if (this.mode !== 'mirror' || (previous && previous.lundaSync !== 'SYNCED')) blocked();
    // For these clubs the partner contract does not yet establish atomic placeholder moves.
    if (dedicated(this.station) && previous && next.status !== 'CANCELLED') blocked();
    const proof = previous && lundaProof(previous);
    return {
      binding: this.binding, attempts: 0, due: Date.now(),
      ...(previous ? { previous: this.target(previous) } : {}),
      ...(proof !== undefined ? { placeholderProof: proof } : {}),
      ...(next.status === 'CONFIRMED' ? { target: this.target(next) } : {})
    };
  }

  // Deleted placeholders return 404. Require the exact cancel acknowledgement,
  // both absent lookups and a complete list without either identifier.
  private async absentFromDay(previous: Slot, uid: string, externalId: string) {
    const start = Date.parse(previous.begin.slice(0, 10) + 'T00:00:00Z');
    const dateFrom = new Date(start - 86400000).toISOString().slice(0, 19);
    const dateTo = new Date(start + 86400000).toISOString().slice(0, 19);
    const seen = new Set<string>();
    const started = Date.now();
    let boundary:string|undefined;
    for (let pages=0;pages<10;pages++) {
      // Re-read one boundary UID. A shifted page is not proof of absence.
      const offset=boundary ? seen.size-1 : 0;
      const query = new URLSearchParams({ dateFrom, dateTo, offset: String(offset), limit: '100' });
      const page = await this.request('bookings?' + query);
      const age = Date.now()-started;
      if (age<0 || age>=22000 || typeof page?.hasNext!=='boolean' || !Array.isArray(page.items) ||
          page.items.length>100 || (!page.items.length && (pages>0 || page.hasNext))) return false;
      if (boundary && (page.items.length<2 || page.items[0]?.uid!==boundary)) return false;
      for (const [index,row] of page.items.entries()) {
        if (!identifier(row?.uid) || row.uid===uid || row.externalId===externalId ||
            (row.externalId!=null && typeof row.externalId!=='string')) return false;
        if (boundary && !index) continue;
        if (seen.has(row.uid)) return false;
        seen.add(row.uid);
      }
      if (!page.hasNext) return true;
      boundary=page.items[page.items.length-1].uid;
    }
    return false;
  }

  // Persist dispatch before POST. Expired claims and uncertain responses may only read back.
  async reconcile(claim: Claim, markSent: () => Promise<boolean>, observedVersion?:string): Promise<Resolution> {
    const job = claim.lundaJob;
    const externalId = claim.id;
    const review = { state: 'REVIEW' } as const;
    if ((!job.previous && !job.target) || this.mode !== 'mirror' || claim.stationId !== this.station || job.binding !== this.binding || !identifier(externalId)) return review;
    // Only the standalone worker has the signed court binding, journal and
    // synchronous send fence. The local CUP queue retains its existing policy.
    if (dedicated(this.station) && !this.pinnedMirror && job.previous && job.target && !job.sent) return review;
    const requireCreateUid = (this.pinnedMirror || dedicated(this.station)) && !job.previous && !!job.target;
    let proof = job.placeholderProof;
    let createdUid = (requireCreateUid || proof !== undefined) && job.sent && !job.previous ? claim.lundaUid : undefined;
    if (proof !== undefined && (!identifier(claim.lundaUid) || (!job.previous && !job.sent))) return review;
    // A replay without an acknowledged create identity is not proof of ownership.
    if (requireCreateUid && (job.sent || job.verifyOnly) && !identifier(createdUid)) return review;
    const read = () => this.load('externalId=' + externalId);
    const readAfterUpdate = async () => {
      const started=Date.now();
      try {
        const current=await read();
        reportMove('READBACK',confirmed(current) ? 'MATCH' : 'MISMATCH',started);
        return current;
      } catch (error) {
        reportMove('READBACK',classifyLundaFeedError(error).reason,started);
        throw error;
      }
    };
    const afterCommand=this.pinnedMirror && job.previous && job.target ? readAfterUpdate : read;
    const owned = (r: Reservation) => r.externalId === externalId && this.isTechnical(r, proof) &&
      (!job.previous || r.uid === claim.lundaUid) &&
      (!!job.previous || (!requireCreateUid && proof === undefined) || r.uid === createdUid);
    // A missing lookup (including HTTP 404) cannot establish successful cancellation.
    const confirmed = (r: Reservation | null) => r && owned(r) && (job.target
      ? !r.cancelled && matches(r, job.target)
      : r.cancelled);
    const identity = (uid?: string) => ({ uid, ...(proof ? { placeholderProof: proof } : {}) });
    const success = (r: Reservation | null): Resolution => ({ state: 'SYNCED', ...identity(r?.uid) });
    const retry = (): Resolution => job.verifyOnly || job.attempts >= 5 ? review : {
      state: 'PENDING', due: Math.max(this.pauseUntil, Date.now() + 2000 * (2 ** job.attempts))
    };
    try {
      await this.verifyCourts();
      const before = await read();
      if (!job.previous && !job.sent && before) return review;
      if (confirmed(before)) return success(before);
      if (job.verifyOnly) return { state: claim.lundaSync === 'CONFLICT' ? 'CONFLICT' : 'REVIEW' };
      if (job.sent) return retry();
      if (job.previous ? !before || before.cancelled || !owned(before) || !matches(before, job.previous) : before) return review;
      // The public cancel command cannot atomically require an unchanged, unpaid placeholder.
      // Keep the hold for manual verification. Previously sent operations remain readback-only.
      if (dedicated(this.station) && !job.target) return review;
      if ((dedicated(this.station) || observedVersion!==undefined) && this.pinnedMirror && job.previous &&
          (!observedVersion || before?.updatedAt!==observedVersion ||
            !isDeepStrictEqual(before,await this.load('uid='+claim.lundaUid)))) return review;
      if (!await markSent()) return review;
      this.details.clear();
      let deletionAcknowledged = false;
      try {
        if (!job.target) {
          const reply = await this.request('bookings/cancel', { uid: before!.uid });
          // Only the acknowledged customer-bound variant supports physical deletion.
          // Anonymous holds still require a CANCELLED readback. A changed or paid
          // booking in the acknowledgement must never release the local hold.
          if (proof === undefined && reply && Object.keys(reply).length) {
            // Legacy servers may return {}. A populated reply must not
            // contradict the subsequent CANCELLED readback.
            let acknowledged: Reservation;
            try { acknowledged = this.decode(reply); } catch { return review; }
            if (!owned(acknowledged) || (!acknowledged.cancelled && !matches(acknowledged, job.previous)) ||
                (reply.totalPrice !== undefined && reply.totalPrice !== 0) ||
                (reply.slotsPriceAdjustment !== undefined && reply.slotsPriceAdjustment !== 0)) return review;
          }
          if (proof !== undefined) {
            let removed: Reservation;
            try { removed = this.decode(reply); } catch { return review; }
            if (!owned(removed) || !matches(removed, job.previous)) return review;
            deletionAcknowledged = true;
          }
        }
        else if (before) await this.request('bookings/update', {
          uid: before.uid, slots: [job.target]
        });
        else {
          const reply = await this.request('bookings/create', {
            externalId, placeholder: true, slots: [job.target], extraServices: [], payments: []
          });
          if (requireCreateUid || reply?.customer != null) {
            let created: Reservation;
            try { created = this.decode(reply); } catch { return review; }
            if (created.cancelled || created.externalId !== externalId || !matches(created, job.target) ||
                ((this.pinnedMirror || !created.technical) && !created.placeholderProof)) return review;
            proof = created.placeholderProof;
            createdUid = created.uid;
          }
        }
      } catch (e) {
        if (this.pinnedMirror && this.authorizeSend && classifyLundaFeedError(e).retryable) throw e;
        if (requireCreateUid) return review;
        if (e instanceof LundaError && e.status === 409) {
          const latest = await afterCommand();
          return confirmed(latest) ? success(latest) : { state: 'CONFLICT' };
        }
        if (e instanceof LundaError && [400,401,403].includes(e.status)) return review;
      }
      const after = await afterCommand();
      if (confirmed(after)) return success(after);
      if (deletionAcknowledged && !after && before && job.previous &&
          !await this.load('uid=' + before.uid) &&
          await this.absentFromDay(job.previous, before.uid, externalId)) return success(before);
      if (createdUid) return { ...(after ? review : retry()), ...identity(createdUid) };
      return retry();
    } catch (error) {
      // authorizeSend is consumed before SENT. Only a pre-dispatch failure
      // may return to the outer scheduler for a fresh read of both grids.
      if (this.pinnedMirror && this.authorizeSend && classifyLundaFeedError(error).retryable) throw error;
      return createdUid ? { ...retry(), ...identity(createdUid) } : retry();
    }
  }
}

export function configuredClubs(env = process.env, govern?: Governor) {
  const clubs = new Map<string, LundaClub>();
  const keys = new Set<string>();
  const raw = env.SCHEDULING_LUNDA_JSON;
  if (!raw?.trim()) return clubs;
  try {
    const config = JSON.parse(raw);
    ensure(config && typeof config === 'object' && !Array.isArray(config));
    for (const [station, value] of Object.entries<any>(config)) {
      ensure(['Zavidovo', 'Lyubertsy'].includes(station) && ['observe','mirror'].includes(value.mode));
      const key = env['SCHEDULING_LUNDA_KEY_' + station.toUpperCase()]?.trim();
      ensure(key && !keys.has(key));
      keys.add(key);
      const courts = new Map<string,string>(Object.entries(value.courts));
      ensure(courts.size && new Set(courts.values()).size === courts.size && !Array.isArray(value.courts));
      for (const [id, uid] of courts) ensure(identifier(id) && identifier(uid));
      clubs.set(station, new LundaClub(value.mode, key, courts, station, govern,fetch,
        env.ZAVIDOVO_REVIEW_DELTA==='1' ? '/var/lib/phab-zavidovo-mirror/lunda-inbox.json' : undefined));
    }
    return clubs;
  } catch { throw new Error('SCHEDULING_LUNDA_CONFIG_INVALID'); }
}

// Produce disjoint visible intervals. Local entries stay visible when two systems disagree.
export function freeOfLocal(busy: Block[], active: Block[]) {
  const result: Block[] = [];
  for (const block of busy) {
    let parts = [block];
    for (const other of [...active, ...result]) {
      if (other.courtId !== block.courtId) continue;
      const left = other.startMinute;
      const right = left + other.durationMinutes;
      parts = parts.flatMap(part => {
        const begin = part.startMinute;
        const end = begin + part.durationMinutes;
        if (begin >= right || end <= left) return [part];
        return [
          ...(begin < left ? [{ ...part, durationMinutes: left - begin }] : []),
          ...(end > right ? [{ ...part, startMinute: right, durationMinutes: end - right }] : [])
        ];
      });
    }
    result.push(...parts);
  }
  return result;
}
