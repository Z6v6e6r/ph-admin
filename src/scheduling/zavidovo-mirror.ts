import { isMirrorCourt, mirrorStations, type MirrorStation } from '../integrations/viva/mirror-stations';
import { createHmac, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import type { VivaAdminService } from '../integrations/viva/viva-admin.service';
import { VivaCircuitOpenError, VivaRequestGovernorService, VivaRequestTimeoutError } from '../integrations/viva/viva-request-governor.service';
import { closureSlots, vivaBreakKey, vivaCarryKey, type VivaObservation, LyubertsySchedule, PiterSchedule, scheduleFailure, type ScheduleFailure, type VivaSlot, VivaClosureReadError, type ZavidovoSchedule } from '../integrations/viva/zavidovo-schedule';
import { classifyLundaDayError, classifyLundaFeedError, LundaClub, type LundaDayTrace } from './lunda';
import { type Coverage, Link, heldScope, settledPlace, openMirrorJournal, prepareMirrorJournal } from './mirror-journal';
import { MongoSchedulingStore, type SchedulingStore } from './scheduling.store';
import { cursorValue, operationalDay, type ChangePage, type ObservedBooking } from './simulation/observed';
import { breakMarker, eligible as stationEligible, eligibleClosure, runningBreakChange, matchesBreak, MirrorSlot, prepareBreak, BreakChange } from './viva-break-command';
import { Interval, overlaps } from './viva-grid';

type Settings={mode:'ZAVIDOVO_MIRROR';file:string; apiKey:string; courts:readonly string[];deltaFile?:string};
type Dependencies={
  isolateErrors?:boolean;
  mirrorClosures?:boolean;
  runningBreaks?:boolean;
  rollingDateMoves?:boolean;
  viva:Pick<ZavidovoSchedule,'simulationDay'> & Partial<Pick<ZavidovoSchedule,'excludesExercise'|'station'>>;
  admin:ReturnType<typeof VivaAdminService.zavidovoBreakWorker>;
  store:Required<Pick<SchedulingStore,'governLunda'|'listByDay'|'withDayLocks'>>;
  transport:typeof fetch;
  // Server-side authorization is synchronous and rechecked immediately before
  // the journal fence. No implementation is installed by the API or reviewer.
  authorize:(operation:Readonly<{journalOnly?:true;target:'VIVA'|'LUNDA';action:BreakChange['action'];technical?:true;runningBreak?:true;
    previous?:Readonly<MirrorSlot>;desired?:Readonly<MirrorSlot>}>)=>boolean;
};
type Observation=Pick<Link,'pair'|'closure'|'source'|'key'|'slot'|'version'|'listed'>;
type State='STARTED_UNLINKED'|'COVERED'|'ACTIVE_GAP'|'CURRENT'|'SYNCED'|'CONFLICT'|'REVIEW'|'UNKNOWN'|'UNAVAILABLE'|'BUSY';
const same=(a:Interval,b:Interval)=>a.courtId===b.courtId && a.startMinute===b.startMinute && a.durationMinutes===b.durationMinutes;
const slot=(s:Interval,date:string):MirrorSlot=>({date,courtId:s.courtId,startMinute:s.startMinute,durationMinutes:s.durationMinutes});
function check(ok:unknown):asserts ok {if(!ok) throw Error('MIRROR_REVIEW');}
class FrameExpired extends Error {}
function fresh(at:number) {
  const age=Date.now()-at;
  if (age>=30000) throw new FrameExpired('MIRROR_REVIEW');
  check(age>=0);
}
function change(link:Link):BreakChange {
  const {origin,revision,previous,slot:desired}=link;
  return {origin,revision,previous,desired,action:!desired?'REMOVE':previous?'MOVE':'BLOCK'};
}

// Both sources have a local read start and a durable SENT fence. Only Lunda
// also supplies a provider modification time. Never log the link itself.
function reportSync(link:Link,started:number,sentAt:number,state:State) {
  try {
    const now=Date.now();
    const modified=link.source==='LUNDA' ? Date.parse(link.listed ?? link.version ?? '') : NaN;
    console.info('MIRROR_SYNC '+JSON.stringify({
      direction:link.source==='LUNDA'?'LUNDA_TO_VIVA':'VIVA_TO_LUNDA',
      action:change(link).action,state,elapsedMs:Math.max(0,now-started),afterSentMs:Math.max(0,now-sentAt),
      ...(state==='SYNCED' && modified<=now ? {sourceAgeMs:now-modified} : {})
    }));
  } catch { /* Logging must not alter command or recovery state. */ }
}

// Compare occupied minutes per court, including technical blocks and unmatched
// placeholders. Only aggregate counts leave the worker. Never drive writes from them.
function reportOccupancy(station:MirrorStation,date:string,viva:readonly Interval[],lunda:readonly Interval[],started:number) {
  try {
    fresh(started);
    const {open,close,rooms}=mirrorStations[station];
    const midnight=Date.parse(date+'T00:00:00+03:00');
    const first=Math.max(open,Math.floor((Date.now()-midnight)/60000));
    const grid=new Uint8Array(rooms.length*1440);
    function mark(slots:readonly Interval[],flag:number) {
      for(const s of slots) {
        check(isMirrorCourt(s.courtId,station) && Number.isInteger(s.startMinute) && Number.isInteger(s.durationMinutes));
        const base=(Number(s.courtId.slice(6))-1)*1440;
        const end=Math.min(close,s.startMinute+s.durationMinutes);
        for(let m=Math.max(first,s.startMinute);m<end;m++) grid[base+m]|=flag;
      }
    }
    mark(viva,1);mark(lunda,2);
    const counts=[0,0,0,0];
    for(const flags of grid) counts[flags]++;
    console.info('MIRROR_OCCUPANCY '+JSON.stringify({date,courts:rooms.length,vivaOnly:counts[1],lundaOnly:counts[2],both:counts[3]}));
  } catch { /* Diagnostics cannot change the reconciliation result. */ }
}

// Only a complete, validated pair of grids can prove a double booking.
// Report the intersection, never identities or the command planner's generic CONFLICT.
function reportGrid(date:string, slots:readonly VivaSlot[], bookings:readonly ObservedBooking[], started:number) {
  try {
    fresh(started);
    if(new Set(bookings.map(b=>b.key)).size!==bookings.length) return;
    for(const b of bookings) {
      if(!b.updatedAt || cursorValue(b.listedAt ?? b.updatedAt)<cursorValue(b.updatedAt)) return;
    }
    const midnight=Date.parse(date+'T00:00:00+03:00'), now=Date.now();
    const found=new Map<string,number[]>();
    // A multi-slot reservation can prove a clash even when it cannot be mirrored.
    // Unknown Viva occupancy remains an obstacle, never proof of a customer booking.
    const real=slots.filter(v=>v.kind!=='closure' && (v.kind!=='busy' || v.activity!==undefined));
    const originals=bookings.filter(b=>!b.cancelled && !b.outsideCourt).flatMap(b=>b.slots);
    for(const s of originals) {
      if(s.date!==date || s.technical!==false) continue;
      for(const v of real) {
        if(!overlaps(v,s)) continue;
        const end=Math.min(s.startMinute+s.durationMinutes,v.startMinute+v.durationMinutes);
        if(midnight+end*60000<=now) continue;
        const interval=[Number(s.courtId.slice(6)),Math.max(s.startMinute,v.startMinute),end];
        found.set(interval.join('/'),interval);
        // Never acknowledge a truncated grid. The bounded reader accepts
        // at most 1,000 bookings. An anomalous overlap fan-out stays local.
        if(found.size>1000) return warnRead('MIRROR_GRID_OVERFLOW',{date});
      }
    }
    const conflicts=[...found.values()].sort((a,b)=>a[0]-b[0] || a[1]-b[1] || a[2]-b[2]);
    console.info('MIRROR_GRID '+JSON.stringify({date,conflicts}));
  } catch { /* Reporting cannot authorize, retry or interrupt a provider command. */ }
}

type ReadPhase='JOURNAL'|'VIVA_DAY'|'VIVA_BREAKS'|'VIVA_DISCOVERY'|'VIVA_SINGLE'|'VIVA_PANORAMIC'|
  'LUNDA_DAY'|'CUP_DAY'|'VALIDATE'|'RECONCILE'|'PREWRITE'|'LOCK'|'COMMAND'|'RECOVERY';
type ReadTrace={phase:ReadPhase; lunda:LundaDayTrace; initial:boolean; partialViva?:boolean; rental?:ScheduleFailure};

function warnRead(event:string,data:object) {
  try { console.warn(event+' '+JSON.stringify(data)); }
  catch { /* Diagnostics cannot stop a retry or alter the journal. */ }
}

// Only closed adapter codes can leave this boundary. In particular a 502 may
// also mean a malformed Viva response, and a nested SERVER loses Retry-After.
function dayFailure(trace:ReadTrace,error:unknown) {
  const phase=trace.phase;
  if (error instanceof FrameExpired) return {phase,reason:'FRAME_EXPIRED',until:0,confirmed:false};
  if (phase==='VIVA_DAY' || phase==='VIVA_DISCOVERY' || phase==='VIVA_BREAKS' || trace.rental) {
    const closure=error instanceof VivaClosureReadError;
    const failure=trace.rental ?? (closure ? error.failure : scheduleFailure(error));
    const reason:ScheduleFailure=['TIMEOUT','NETWORK','SERVER','ACCESS','LIMIT','INVALID','BACKOFF','BUSY']
      .includes(failure) ? failure : 'FAILED';
    const {status:code,retryAfterMs:retryAfter}=(error??{}) as {status?:number;retryAfterMs?:number};
    const status=!closure && !trace.rental && typeof code==='number' && Number.isInteger(code) &&
      code>=400 && code<600 ? code : undefined;
    const until=error instanceof VivaCircuitOpenError ? error.openUntil :
      retryAfter && Number.isSafeInteger(retryAfter) && retryAfter>0 ? Date.now()+retryAfter : 0;
    const confirmed=trace.rental || closure ? reason==='TIMEOUT' || reason==='NETWORK' :
      (error instanceof VivaRequestTimeoutError && code===undefined) || (error instanceof Error && (
        (error.message==='VIVA_SCHEDULE_NETWORK' && status===503) ||
        (error.message==='VIVA_SCHEDULE_READ' && [408,500,503,504].includes(status??0))));
    return {phase:closure?'VIVA_CLOSURES':phase,reason,status,until,
      confirmed:confirmed && retryAfter===undefined && !until};
  }
  if (phase==='LUNDA_DAY') {
    const fault=classifyLundaDayError(error);
    return {phase:'LUNDA_'+trace.lunda.phase,reason:fault.reason,until:0,
      confirmed:fault.retryable && fault.reason!=='QUOTA_WAIT' && trace.lunda.phase!=='MAPPING'};
  }
  return {phase,reason:classifyLundaFeedError(error).reason,until:0,confirmed:false};
}

export function prepareZavidovoMirror(settings:Settings) {
  check(settings.mode==='ZAVIDOVO_MIRROR');
  const offline=async():Promise<never>=>{throw Error('OFFLINE');};
  const club=LundaClub.zavidovoMirror(settings.apiKey,settings.courts,offline,offline);
  prepareMirrorJournal(settings.file,club.binding);
}

// Single standalone owner. No API route, startup hook, simulation queue or user-supplied plan.
// Each pass rereads both providers and sends at most one command for the requested day.
export function openZavidovoMirror(settings:Settings, deps:Dependencies) {
  check(settings.mode==='ZAVIDOVO_MIRROR');
  check((deps.admin.station ?? 'Zavidovo')==='Zavidovo' && (deps.viva.station ?? 'Zavidovo')==='Zavidovo');
  return openMirror('Zavidovo',settings,deps);
}

type LyubertsySettings=Omit<Settings,'mode'|'deltaFile'> & {mode:'LYUBERTSY_MIRROR'};
type LyubertsyAdmin=ReturnType<typeof VivaAdminService.lyubertsyBreakWorker>;

export function prepareLyubertsyMirror(settings:LyubertsySettings) {
  check(settings.mode==='LYUBERTSY_MIRROR');
  const offline=async():Promise<never>=>{throw Error('OFFLINE');};
  const club=LundaClub.lyubertsyMirror(settings.apiKey,settings.courts,offline,offline);
  prepareMirrorJournal(settings.file,club.binding);
}

export function openLyubertsyMirror(settings:LyubertsySettings,
  deps:Omit<Dependencies,'admin'|'viva'|'rollingDateMoves'> & {admin:LyubertsyAdmin}) {
  check(settings.mode==='LYUBERTSY_MIRROR' && deps.admin.station==='Lyubertsy');
  const viva=new LyubertsySchedule(deps.admin,new VivaRequestGovernorService());
  return openMirror('Lyubertsy',{...settings,deltaFile:settings.file+'.inbox'},
    {...deps,rollingDateMoves:true,viva});
}

type PiterSettings=Omit<Settings,'mode'|'deltaFile'> & {mode:'PITER_MIRROR'};
type PiterAdmin=ReturnType<typeof VivaAdminService.piterBreakWorker>;

export function preparePiterMirror(settings:PiterSettings) {
  check(settings.mode==='PITER_MIRROR');
  const offline=async():Promise<never>=>{throw Error('OFFLINE');};
  const club=LundaClub.piterMirror(settings.apiKey,settings.courts,offline,offline);
  prepareMirrorJournal(settings.file,club.binding);
}

export function openPiterMirror(settings:PiterSettings,
  deps:Omit<Dependencies,'admin'|'viva'|'rollingDateMoves'> & {admin:PiterAdmin}) {
  check(settings.mode==='PITER_MIRROR' && deps.admin.station==='Piter');
  const viva=new PiterSchedule(deps.admin,new VivaRequestGovernorService());
  return openMirror('Piter',{...settings,deltaFile:settings.file+'.inbox'},
    {...deps,rollingDateMoves:true,viva});
}

function openMirror(station:MirrorStation,settings:Omit<Settings,'mode'>,
  deps:Omit<Dependencies,'admin'> & {admin:Dependencies['admin']|LyubertsyAdmin|PiterAdmin}) {
  check(typeof deps.authorize==='function' && deps.store instanceof MongoSchedulingStore);
  const {admin,store,viva}=deps;
  const mapped=(s:Interval)=>isMirrorCourt(s.courtId,station);
  const mirrorClosures=deps.mirrorClosures===true;
  check(!mirrorClosures || (deps.rollingDateMoves && deps.isolateErrors));
  const runningBreaks=deps.runningBreaks===true;
  check(!runningBreaks || mirrorClosures);
  const activeBreak=(l:Link,now=Date.now())=>runningBreaks && l.source==='VIVA' && l.closure==='BREAK' &&
    !!l.slot && !l.coverage && !l.pair && !('operatorResolution' in l) && runningBreakChange(l.slot,undefined,now,station);
  const ended=(date:string,s:Interval,at:number)=>Date.parse(date+'T00:00:00+03:00')+
    (s.startMinute+s.durationMinutes)*60000<=at;
  const eligible=(s:MirrorSlot,now:number,closure?:Link['closure'])=>closure
    ? mirrorClosures && eligibleClosure(s,now,station) : stationEligible(s,now,station);

  // The full Viva grid remains authoritative for obstacles. Only the source
  // interval can be clipped to the club's operating hours, never rounded up.
  function workingTime(s:VivaSlot) {
    const {open,close}=mirrorStations[station];
    const startMinute=Math.max(s.startMinute,open);
    const end=Math.min(s.startMinute+s.durationMinutes,close);
    return end>startMinute ? {...s,startMinute,durationMinutes:end-startMinute} : undefined;
  }
  function sourceKind(item:VivaObservation):Link['closure'] {
    return item.break ? 'BREAK' : item.carry ? 'CARRY' : item.technical ? 'EXERCISE' : undefined;
  }
  function sourceSlot(item:VivaObservation) {
    if (!item.slot) return;
    if (!sourceKind(item)) return item.slot.kind==='closure' ? undefined : item.slot;
    return mirrorClosures ? workingTime(item.slot) : undefined;
  }
  // A block first observed after opening can protect the remaining whole
  // half-hours. Pin the chosen start across retries, polls and restarts.
  function originalSlot(link:Link) {
    const s=link.slot;
    return s && link.closureStart!==undefined ? {...s,startMinute:link.closureStart,
      durationMinutes:s.startMinute+s.durationMinutes-link.closureStart} : s;
  }
  function cancelledBreak(l:Link,s:Interval) {
    return same(s,l.cancelledAt ?? originalSlot(l)!) ||
      (!l.cancelledAt && l.closureStart!==undefined && activeBreak(l) && same(s,l.slot!));
  }
  function technical(link:Pick<Link,'closure'>) {
    return link.closure ? {technical:true as const} : {};
  }
  const bucket='viva:'+station.toLowerCase()+':';
  const strict=station==='Lyubertsy' || station==='Piter';
  const createClub={Zavidovo:LundaClub.zavidovoMirror,Lyubertsy:LundaClub.lyubertsyMirror,Piter:LundaClub.piterMirror}[station];
  const club=createClub(settings.apiKey,settings.courts,store.governLunda.bind(store),deps.transport,settings.deltaFile);
  // The exception belongs only to Lunda placeholders. Viva break commands
  // retain their future-only eligibility check.
  function runningSlot(s:MirrorSlot,now:number) {
    const midnight=Date.parse(s.date+'T00:00:00+03:00');
    const start=midnight+s.startMinute*60000;
    return operationalDay(now)===s.date && eligible(s,midnight) &&
      start<=now && now<start+s.durationMinutes*60000;
  }
  function canMoveHold(previous:MirrorSlot,desired:MirrorSlot,now:number,closure?:Link['closure']) {
    if (closure) return eligible(previous,now,closure) && eligible(desired,now,closure);
    if (eligible(desired,now)) return eligible(previous,now);
    return runningSlot(desired,now) && (previous.date===desired.date
      ? eligible(previous,Date.parse(previous.date+'T00:00:00+03:00')) : eligible(previous,now));
  }
  const isolate=deps.isolateErrors===true;
  const journal=openMirrorJournal(settings.file,club.binding,station,isolate);
  // A local preflight failure gets a second pass over the complete grid.
  // Never create a smaller provider snapshot by dropping an obstacle.
  const isolated=new Map<string,{state:State; rows:Observation[]}>();
  let focus:Observation|undefined,scope:ReturnType<typeof heldScope>|undefined;
  let checkingLink=false;
  function defer(date:string,state:State) {
    if(!focus) return;
    const rows=isolated.get(date)?.rows??[];
    if(rows.length<256) rows.push(focus);
    isolated.set(date,{state,rows});
  }
  // An exception is attributable only inside an individual ownership
  // check following a complete snapshot, never inside a command.
  async function checkLink<T>(fn:()=>Promise<T>) {
    checkingLink=true;
    const result=await fn();
    checkingLink=false;
    return result;
  }
  const governor=new VivaRequestGovernorService();
  let running=false,closed=false,transientRead=false,quotaWait=false;
  // One trace per serial syncNext. Only the initial snapshot precedes every
  // lock, command, secondary check and recovery operation.
  let trace:ReadTrace;
  let fastRead=false,retryAt=0;
  let command:{link:Link;sentAt:number}|undefined;
  let recovering:Link|undefined;
  function markSent(seq:number,link:Link) {
    check(!scope?.touches(link));
    const position=journal.append(seq,'SENT',link);
    command={link,sentAt:Date.now()};
    return position;
  }
  async function readBreaks(date:string,includeCanceled=false) {
    const prior=new Date(Date.parse(date)-86400000).toISOString().slice(0,10);
    const checkedAt=Date.now();
    trace.phase='VIVA_BREAKS';
    const breaks=await governor.run({bucket:bucket+'breaks',key:randomUUID(),
      execute:signal=>admin.scheduleBreaks(prior,date,signal,includeCanceled)});
    const intervals=closureSlots(breaks,date,station);
    trace.phase='RECONCILE';
    return {checkedAt,date,breaks,intervals};
  }
  async function verify(link:Link,afterWrite=true) {
    if (link.source==='VIVA') return club.verify(link);
    const date=(link.slot ?? link.previous)!.date;
    const evidence=await readBreaks(date);
    const marker=breakMarker(link.origin,station);
    if (!link.remote) return false;
    if (link.slot) {
      if (!matchesBreak({...evidence,state:'ACKNOWLEDGED',id:link.remote,origin:link.origin,
        revision:link.revision},link.slot,marker,Date.now(),station)) return false;
    } else if (!Array.isArray(evidence.breaks) ||
      evidence.breaks.some(r=>r.id===link.remote || r.comment===marker)) return false;
    return !afterWrite || !link.previous || !evidence.intervals.some(s=>overlaps(s,link.previous!));
  }

  // The list of permitted sources omits foreign markers and non-working
  // hours. It cannot prove absence of a particular active break id.
  function present(raw:unknown,key:string) {
    check(Array.isArray(raw));
    return raw.some(row=>row.canceled===false && (vivaBreakKey(station,row.id)===key ||
      vivaBreakKey(station,row.id,true)===key));
  }
  const historyRetry=new Map<string,number>();
  async function stationDay(date:string) {
    const frame=await viva.simulationDay(date,mirrorClosures);
    // Older Zavidovo readers predate the station discriminator.
    check((frame.station ?? 'Zavidovo')===station);
    if (!mirrorClosures) return {...frame,historyFailed:false};
    // A lost/edited comment must not turn a Lunda-owned break into
    // an independent Viva source. Keep every such interval in closures.
    const {links,deferred}=journal.snapshot();
    const owned=new Set<string>();
    for (const l of [...links,...deferred]) if (l.source==='LUNDA' && l.remote) {
      owned.add(vivaBreakKey(station,l.remote));
      owned.add(vivaBreakKey(station,l.remote,true));
    }
    const observations=frame.observations.filter(item=>!item.break || (item.slot && !owned.has(item.key)));
    // Keep the active-only endpoint authoritative. Absence can trigger a
    // separate search for an explicit cancellation, never a release by itself.
    const missing=links.filter(l=>l.closure==='BREAK' && l.slot?.date===date &&
      (Date.parse(date+'T00:00:00+03:00')+l.slot.startMinute*60000>Date.now() || activeBreak(l)) &&
      !owned.has(l.key) && !observations.some(o=>o.key===l.key));
    let historyFailed=false;
    if (missing.length) {
      // Failure of the secondary lookup is local to the missing source.
      // Keep every obstacle in the separately verified active day.
      historyFailed=(historyRetry.get(date) ?? 0)>Date.now();
      if (!historyFailed) try {
        const rows:VivaObservation[]=[];
        const evidence=await readBreaks(date,true);
        closureSlots(evidence.breaks,date,station,rows);
        for (const item of rows) {
          const prior=missing.find(l=>l.key===item.key);
          if (prior && item.cancelledSlot && cancelledBreak(prior,item.cancelledSlot)) observations.push(item);
        }
        historyRetry.delete(date);
      } catch {
        historyFailed=true;
        for(const [key,until] of historyRetry) if (until<=Date.now()) historyRetry.delete(key);
        historyRetry.set(date,Date.now()+30000);
        warnRead('MIRROR_DAY',{date,state:'REVIEW',phase:'VIVA_BREAKS',reason:'HISTORY'});
      }
    }
    return {...frame,observations,historyFailed};
  }
  // Check for a concurrent manual edit independently of the initial grid.
  async function confirmBreak(key:string,previous?:MirrorSlot,desired?:MirrorSlot) {
    for (const date of new Set([previous?.date,desired?.date])) {
      if (!date) continue;
      const evidence=await readBreaks(date);
      const rows:VivaObservation[]=[];
      const intervals=closureSlots(evidence.breaks,date,station,rows);
      const current=rows.find(o=>o.key===key)?.slot;
      const touches=(s:Interval)=>!!((previous?.date===date && overlaps(s,previous)) ||
        (desired?.date===date && overlaps(s,desired)));
      if (desired?.date===date) {
        if (!current || !same(current,desired) || intervals.filter(touches).length!==1) return false;
      } else {
        if (intervals.some(touches)) return false;
        if (present(evidence.breaks,key)) {
          // A move to yesterday appears in the prior-day padding of this
          // query. Accept only the exact destination, never on a removal.
          if (!desired || Date.parse(desired.date)!==Date.parse(date)-86400000) return false;
          const padded:VivaObservation[]=[];
          check(Array.isArray(evidence.breaks));
          const matching=evidence.breaks.filter((r:{id:string})=>vivaBreakKey(station,r.id)===key);
          closureSlots(matching,desired.date,station,padded);
          if (!padded[0]?.slot || padded[0].key!==key || !same(padded[0].slot,desired)) return false;
        }
      }
      fresh(evidence.checkedAt);
    }
    return true;
  }
  async function read(date:string,page?:ChangePage,initial=false) {
    const started=Date.now();
    trace.phase='VALIDATE';
    check(date>=operationalDay(started) && date<=operationalDay(started,13) &&
      /^\d{4}-\d\d-\d\d$/.test(date) && new Date(date).toISOString().startsWith(date));
    trace.initial=initial;
    trace.phase='VIVA_DAY';
    const {snapshot,observations,historyFailed}=await stationDay(date);
    // Still read the complete Lunda day. A second fault cannot turn a
    // partial Viva snapshot (e.g. LIMIT) into a fast retry of both providers.
    trace.partialViva=!snapshot.closures || !!snapshot.rentalFailures?.panoramic ||
      snapshot.unverifiedCourts.some(id=>mapped({courtId:id,startMinute:0,durationMinutes:1}));
    trace.phase='LUNDA_DAY';
    const {bookings,beforeWrite,currentHold,holdVersion,compareAt}=await club.frame(date,page,trace.lunda,
      initial && !trace.partialViva && (station==='Piter' || (station==='Zavidovo' && !historyFailed)) ? started : undefined);
    trace.phase='CUP_DAY';
    const local=await store.listByDay(station,date);
    trace.phase='VALIDATE';
    fresh(Date.parse(snapshot.checkedAt));
    check(snapshot.closures);
    if (trace.partialViva) {
      const {panoramic,single}=snapshot.rentalFailures??{};
      if (panoramic || single) trace.phase=panoramic?'VIVA_PANORAMIC':'VIVA_SINGLE';
      trace.rental=panoramic??single??'FAILED';
      // Do not accelerate a mixed partial snapshot.
      if (panoramic && single) trace.initial=false;
      check(false);
    }
    trace.initial=false;
    const inputs:Observation[]=[];
    const occupied:Interval[]=[];
    for (const row of local) {
      check(row.stationId===station && row.date===date && ['CONFIRMED','CANCELLED'].includes(row.status));
      if (row.status==='CONFIRMED') occupied.push(row);
    }
    const vivaGrid=[...snapshot.slots,...snapshot.closures].map(s=>
      mirrorClosures && s.kind==='closure' ? workingTime(s) ?? s : s);
    for (const item of observations) {
      const current=sourceSlot(item),closure=sourceKind(item);
      if (closure && !mirrorClosures) continue;
      const source={source:'VIVA' as const,key:item.key,...(closure ? {closure} : {})};
      if (!item.slot) inputs.push(source);
      else if (current && mapped(current)) inputs.push({...source,slot:slot(current,date)});
    }
    if(isolate && initial) reportGrid(date,snapshot.slots,bookings,started);
    for (const b of bookings) {
      const version=b.updatedAt,listed=b.listedAt ?? version;
      check(version && listed && cursorValue(listed)>=cursorValue(version));
      if (b.cancelled) inputs.push({source:'LUNDA',key:b.key,version,listed});
      else {
        const [s]=b.slots;
        check(b.slots.length===1 && s.date===date && mapped(s));
        if (!s.technical) inputs.push({source:'LUNDA',key:b.key,slot:slot(s,date),version,listed});
      }
    }
    check(new Set(inputs.map(o=>o.source+o.key)).size===inputs.length);
    fresh(started);
    if(initial && runningBreaks && station!=='Zavidovo') reportOccupancy(station,date,vivaGrid,
      bookings.filter(b=>!b.cancelled).flatMap(b=>b.slots),started);
    trace.phase='RECONCILE';
    return {started,inputs,observations,snapshot,vivaGrid,historyFailed,occupied,bookings,beforeWrite,currentHold,holdVersion,compareAt,lunda:bookings.flatMap(b=>b.slots)};
  }

  // No day lock or write capability is needed for independent observations.
  // Allow one bounded retry for transient reads. Never issue another cancel.
  async function settleRemoval(seq:number,link:Link,ack:boolean):Promise<State> {
    const previous=link.previous!;
    const date=previous.date;
    const reason=ack?'ACK':journal.readbackReason(seq,link);
    for (let pass=0;pass<2;pass++) {
      if (pass) await new Promise(resolve=>setTimeout(resolve,350));
      try {
        const started=Date.now();
        if (!await club.verify(link)) continue;
        const frame=await read(date);
        const running=runningBreaks && link.closure==='BREAK' && runningBreakChange(previous,undefined,started,station);
        const observed=frame.inputs.find(i=>i.source==='VIVA' && i.key===link.key);
        const confirmed=link.endedBreak ? running && observed?.closure==='BREAK' && observed.slot &&
          same(observed.slot,link.endedBreak) && ended(date,link.endedBreak,started) : observed && !observed.slot;
        if (!confirmed ||
            [...frame.snapshot.slots,...frame.snapshot.closures!]
              .some(s=>overlaps(s,previous) && !(running && ended(date,s,started))) ||
            [...frame.lunda,...frame.occupied].some(s=>overlaps(s,previous))) return 'UNKNOWN';
        if (!await club.verify(link)) continue;
        fresh(started);
        fresh(Date.parse(frame.snapshot.checkedAt));
      } catch {continue;}
      check(!closed && deps.authorize(Object.freeze({target:'LUNDA',action:'REMOVE',...technical(link),
        ...(runningBreaks && link.closure==='BREAK' && runningBreakChange(previous,undefined,Date.now(),station)
          ? {runningBreak:true as const} : {}),
        previous:Object.freeze({...previous})}))===true);
      if (ack) journal.append(seq,'SYNCED',link);
      else journal.completeReadback(seq,link);
      console.info('MIRROR_REMOVE '+JSON.stringify({event:'verified',date,reason}));
      return 'SYNCED';
    }
    return 'UNKNOWN';
  }

  // Some Viva edits replace an exercise or extend it over a cancelled
  // neighbour. Keep the existing Lunda owners; never infer a transfer.
  async function coveredReplacements(date:string,links:Link[],frame:Awaited<ReturnType<typeof read>>,
    elapsed:(s:MirrorSlot)=>boolean) {
    const {inputs,bookings,snapshot,occupied}=frame;
    const sources=inputs.filter(i=>i.source==='VIVA' && !i.closure && !scope?.touches(i));
    // A replacement may have no link under its own key. If the destination
    // date is polled first, it must not be treated as a fresh booking.
    for (const item of sources) {
      focus=item;
      const {key,slot:current}=item;
      for (const {coverage} of links) {
        if (coverage?.key!==key) continue;
        const pinned=coverage.slot;
        if (pinned.date!==date) return;
        if (!current || same(current,pinned)) continue;
        // A consolidated booking may shrink back to its first hour. Once
        // both have ended, retain the original pins without blocking the day.
        if (current.courtId!==pinned.courtId || current.startMinute!==pinned.startMinute ||
            current.durationMinutes!==60 || pinned.durationMinutes!==120 ||
            !elapsed(pinned) || !elapsed(current)) return;
      }
    }
    const originals=links.filter(l=>l.source==='VIVA' && !l.closure && l.slot?.date===date && !scope?.touches(settledPlace(l)));
    const covered=new Set<string>();
    const pins:{link:Link;coverage:Coverage}[]=[];
    for (const item of sources) {
      focus=item;
      const {key,slot:desired}=item;
      if (!desired || elapsed(desired)) continue;
      const group=originals.filter(l=>overlaps(l.slot!,desired)).sort((a,b)=>a.slot!.startMinute-b.slot!.startMinute);
      if (!group.length || (group.length===1 && group[0].key===key && same(group[0].slot!,desired))) continue;
      // Leave real conflicts to the normal path. Only an exact replacement
      // or a pair of adjacent hours can qualify, independent of input order.
      if (group.length>2 || group[0].slot!.startMinute!==desired.startMinute ||
          group.some((l,i)=>l.slot!.startMinute+l.slot!.durationMinutes!==
            (group[i+1]?.slot?.startMinute ?? desired.startMinute+desired.durationMinutes))) continue;
      // Only check the supported shape here, including ongoing intervals.
      // Actual commands always check eligibility against the current clock.
      if (!/^[a-f0-9]{64}$/.test(key) || !eligible(desired,Date.parse(date+'T00:00:00+03:00')) ||
          links.some(l=>l.source==='VIVA' && l.key===key && !group.includes(l)) ||
          snapshot.slots.filter(s=>overlaps(s,desired)).length!==1 ||
          !snapshot.slots.some(s=>same(s,desired)) ||
          [...snapshot.closures!,...occupied].some(s=>overlaps(s,desired))) return;
      const coverage={key,slot:desired};
      for (const link of group) {
        const original=sources.find(i=>i.key===link.key);
        if (!original || (link.key!==key && original.slot) || !link.remote ||
            (link.coverage && (link.coverage.key!==key || !same(link.coverage.slot,desired)))) return;
        const matching=bookings.filter(b=>b.slots.some(s=>overlaps(s,link.slot!)));
        const expected=createHmac('sha256',club.binding).update(link.remote).digest('hex');
        if (matching.length!==1 || matching[0].cancelled || matching[0].key!==expected ||
            !matching[0].slots[0].technical || !same(matching[0].slots[0],link.slot!) ||
            !await checkLink(()=>verify(link,false))) return;
        if (!link.coverage) pins.push({link,coverage});
        covered.add(link.key);
      }
      covered.add(key);
    }
    // A missing, moved or cancelled successor is not authority to free
    // either piece. This also applies while only the second hour is active.
    for (const link of originals) {
      focus=settledPlace(link);
      if (link.coverage && !elapsed(link.coverage.slot) && !covered.has(link.key)) return;
    }
    focus=undefined;
    return {covered,pins};
  }

  // Only the standalone rolling host opts in. A missing source is never
  // cancellation proof. Discovery identifies a candidate, not permission to write.
  function sameWindow(start:number) {
    const now=Date.now();
    check(now>=start && now-start<90000 && operationalDay(start)===operationalDay(now));
  }
  async function discover(old:Link,start:number,excludeOnly=false,completed?:MirrorSlot) {
    const previous=old.slot!;
    if (old.pair || (!excludeOnly && old.closureStart!==undefined) || !deps.rollingDateMoves || old.source!=='VIVA' || old.coverage ||
        !old.remote || !old.proof || (!eligible(previous,Date.now(),old.closure) && !(excludeOnly && activeBreak(old)))) return;
    const carry=old.closure==='CARRY' && excludeOnly;
    // The original exercise, including a move without a midnight crossing,
    // is the authority for releasing a morning continuation.
    const sourceDay=carry ? new Date(Date.parse(previous.date)-86400000).toISOString().slice(0,10) : previous.date;
    const dates=mirrorDays(start).filter(d=>d!==sourceDay);
    if (carry && !viva.excludesExercise) return;
    if (excludeOnly && old.closure!=='BREAK' && viva.excludesExercise) {
      check(dates.length===13 || (carry && dates.length===14));
      for (let i=0;i<dates.length;i+=3) {
        trace.phase='VIVA_DISCOVERY';
        const clear=await viva.excludesExercise(dates.slice(i,i+3),old.key,carry);
        trace.phase='RECONCILE';
        sameWindow(start);
        if (clear!==true) return;
      }
      return null;
    }
    let desired:MirrorSlot|undefined;
    for (const date of dates) {
      trace.phase='VIVA_DISCOVERY';
      let observations:VivaObservation[]=[];
      if (old.closure==='BREAK') {
        const {breaks}=await readBreaks(date);
        if (excludeOnly && present(breaks,old.key)) {
          // The next day's padded query also contains the shortened break.
          // Accept that exact row only, never a continuation or a moved source.
          if (!completed || Date.parse(date)-Date.parse(sourceDay)!==86400000) return;
          const padded:VivaObservation[]=[];
          check(Array.isArray(breaks));
          const matches=breaks.filter(b=>vivaBreakKey(station,b.id)===old.key && b.canceled===false);
          closureSlots(matches,sourceDay,station,padded);
          if (matches.length!==1 || !padded[0]?.slot || !same(padded[0].slot,completed)) return;
        }
        closureSlots(breaks,date,station,observations);
      } else observations=(await stationDay(date)).observations;
      trace.phase='RECONCILE';
      sameWindow(start);
      for (const item of observations) {
        if (item.key!==old.key) continue;
        const current=sourceSlot(item);
        if (desired || !current || sourceKind(item)!==old.closure || current.courtId!==previous.courtId) return;
        desired=slot(current,date);
      }
    }
    return desired ?? null;
  }

  async function inspectMove(link:Link,after:boolean) {
    const {previous,slot:desired}=link;
    check(previous && desired && link.remote && link.proof && !link.coverage && link.source==='VIVA' &&
      previous.date!==desired.date && previous.courtId===desired.courtId);
    const from=await read(previous.date);
    const to=await read(desired.date);
    const key=createHmac('sha256',club.binding).update(link.remote).digest('hex');
    const original=to.inputs.find(i=>i.source==='VIVA' && i.key===link.key);
    if ((link.closure==='BREAK' && from.historyFailed) || from.observations.some(i=>i.key===link.key) ||
        !original?.slot || original.closure!==link.closure || !same(original.slot,desired)) return 'REVIEW';
    for (const [frame,s,owned] of [[from,previous,!after],[to,desired,after]] as const) {
      const touches=(i:Interval)=>overlaps(i,s);
      const sources=frame.vivaGrid.filter(touches);
      const holds=frame.bookings.filter(b=>b.slots.some(touches));
      if (frame.occupied.some(touches) ||
          (frame===from ? sources.length!==0 : sources.length!==1 || !same(sources[0],s)) ||
          holds.length>(owned?1:0)) return 'CONFLICT';
      if (owned ? holds.length!==1 || holds[0].key!==key || holds[0].cancelled ||
          !holds[0].slots[0].technical || !same(holds[0].slots[0],s) :
          frame.bookings.some(b=>b.key===key)) return 'REVIEW';
    }
    const held=after?link:{...link,slot:previous};
    const observedVersion=strict ? (after?to:from).holdVersion(held) : undefined;
    if ((strict && !observedVersion) || !await verify(held,false)) return 'REVIEW';
    const current=()=>{
      fresh(from.started);fresh(to.started);
      fresh(Date.parse(from.snapshot.checkedAt));fresh(Date.parse(to.snapshot.checkedAt));
    };
    current();
    return {current,observedVersion};
  }

  async function settleMove(seq:number,link:Link,sent:boolean):Promise<State> {
    if (!deps.rollingDateMoves || typeof await inspectMove(link,true)==='string') return 'UNKNOWN';
    if (sent) seq=journal.append(seq,'ACK',link);
    journal.append(seq,'SYNCED',link);
    return 'SYNCED';
  }

  async function moveDate(seq:number,old:Link,expected?:MirrorSlot):Promise<State> {
    const previous=old.slot!;
    const start=Date.now();
    focus={...settledPlace(old),slot:expected??previous};
    const desired=await checkLink(()=>discover(old,start));
    if (!desired || (expected && (expected.date!==desired.date || !same(expected,desired))) ||
        !eligible(previous,Date.now(),old.closure) || !eligible(desired,Date.parse(desired.date+'T00:00:00+03:00'),old.closure)) return 'REVIEW';
    // Resolution metadata belongs only to its original attempt.
    const retained=journal.retainedTarget(old);
    if (retained && retained.date===desired.date && same(retained,desired)) return 'REVIEW';
    const {source,key,origin,remote,proof}=old;
    const link:Link={source,key,origin,remote,proof,...(old.closure ? {closure:old.closure} : {}),slot:desired,previous,attempt:randomUUID(),revision:old.revision+1};
    focus=link;
    if(scope?.touches(link)) return 'REVIEW';
    const inspected=await checkLink(()=>inspectMove(link,false));
    if (typeof inspected==='string') return inspected;
    const {current,observedVersion}=inspected;
    if (!canMoveHold(previous,desired,Date.now(),link.closure)) return 'ACTIVE_GAP';
    if (link.closure==='BREAK' && !await checkLink(()=>confirmBreak(key,previous,desired))) return 'REVIEW';
    club.inbox?.invalidate();
    const lockStart=Date.now();
    const days=[previous,desired].sort((a,b)=>a.date.localeCompare(b.date));
    let position=seq;
    const blocked=await store.withDayLocks<State|undefined>(days.map(s=>station+':'+s.date),async()=>{
      for (const s of days) {
        for (const row of await store.listByDay(station,s.date)) {
          check(row.stationId===station && row.date===s.date && ['CONFIRMED','CANCELLED'].includes(row.status));
          if (row.status==='CONFIRMED' && overlaps(row,s)) return 'CONFLICT';
        }
      }
      let expired=false;
      const checkWindow=()=>{
        if (!canMoveHold(previous,desired,Date.now(),link.closure)) {
          expired=true;
          throw Error('MIRROR_EXPIRED');
        }
      };
      const result=await club.apply(link,()=>{
        current();sameWindow(start);
        checkWindow();
        check(!closed && position===seq && Date.now()>=lockStart && Date.now()-lockStart<7500 &&
          deps.authorize(Object.freeze({target:'LUNDA',action:'MOVE',...technical(link),previous:Object.freeze({...previous}),
            desired:Object.freeze({...desired})}))===true);
        checkWindow();
        position=markSent(position,link);
        check(Date.now()-lockStart<9000 && canMoveHold(previous,desired,Date.now(),link.closure));
      },observedVersion);
      if (expired && position===seq) return 'ACTIVE_GAP';
      if (position!==seq+1) return 'REVIEW';
      if (result.state!=='SYNCED' || result.uid!==old.remote || result.placeholderProof!==old.proof) return 'UNKNOWN';
      position=journal.append(position,'ACK',link);
    });
    return blocked ?? settleMove(position,link,false);
  }

  type Frame=Awaited<ReturnType<typeof read>>;
  // Only an advisory for an operator. Never turn a failed move into a
  // second POST or release either side of the journal fence. The first
  // signal needs no network. A later full pass can refine the assessment.
  function activeMove(link:Link,resolved=false,frame?:Frame) {
    try {
      const {previous,slot:target}=link;
      const now=Date.now();
      if (!isolate || link.source!=='VIVA' || link.closure || !previous || !target ||
          !runningSlot(target,now) || !mapped(previous)) return;
      const midnight=Date.parse(target.date+'T00:00:00+03:00');
      const end=target.startMinute+target.durationMinutes;
      const next=(Math.floor((now-midnight)/1800000)+1)*30;
      const until=Math.floor(end/30)*30;
      const remainder={...target,startMinute:next,durationMinutes:until-next};
      const event={
        date:target.date,previousDate:previous.date,
        fromCourt:Number(previous.courtId.slice(6)),toCourt:Number(target.courtId.slice(6)),
        fromStart:previous.startMinute,fromEnd:previous.startMinute+previous.durationMinutes,
        start:target.startMinute,end
      };
      const emit=(reason:string,ageMs?:number)=>warnRead('MIRROR_ACTIVE_MOVE',{...event,reason,ageMs,
        ...(reason==='CANDIDATE'?{remainingStart:next,remainingEnd:until}:{})});
      if(resolved) return emit('RESOLVED');
      if(!eligibleClosure(remainder,now,station)) return emit('NO_WINDOW');
      if(!frame || frame.historyFailed || previous.date!==target.date || link.pair || link.coverage)
        return emit('REVIEW');
      fresh(frame.started);
      fresh(Date.parse(frame.snapshot.checkedAt));
      const source=frame.inputs.find(i=>i.source==='VIVA' && i.key===link.key);
      if(!source?.slot || source.closure || !same(source.slot,target) ||
          !frame.holdVersion({...link,slot:previous})) return emit('REVIEW');
      const ageMs=Date.now()-Math.min(frame.started,Date.parse(frame.snapshot.checkedAt));
      if(ageMs<0 || ageMs>=30000) return emit('REVIEW');
      const touches=(s:Interval)=>overlaps(remainder,s);
      const current=frame.vivaGrid.filter(touches);
      if(current.length!==1 || !same(current[0],target) ||
          frame.lunda.some(touches) || frame.occupied.some(touches)) return emit('OCCUPIED',ageMs);
      emit('CANDIDATE',ageMs);
    } catch { /* An incomplete observation never establishes availability. */ }
  }

  type Checked={key:string;start:number;seq?:number;completed?:MirrorSlot};

  // A single previously protected interval may be replaced by two adjacent
  // one-hour rentals. Never shrink it between two separate provider calls.
  function joined(items:Observation[],frame:Frame) {
    if(items.length!==2 || items.some(i=>i.closure || i.slot?.durationMinutes!==60)) return;
    const [a,b]=items.map(i=>i.slot!).sort((x,y)=>x.startMinute-y.startMinute);
    if(a.courtId!==b.courtId || a.startMinute+60!==b.startMinute) return;
    const union={...a,durationMinutes:120};
    const grid=frame.vivaGrid.filter(s=>overlaps(s,union));
    if(grid.length===2 && [a,b].every(t=>grid.some(s=>s.kind!=='closure' && same(s,t)))) return union;
  }

  // Re-read the complete Viva view immediately before releasing any part of
  // a running block, including its cancellation evidence and unclassified slots.
  async function stableViva(date:string,frame:Frame,touches:(s:Interval)=>boolean) {
    const again=await checkLink(()=>stationDay(date));
    if(!again.snapshot.closures || again.snapshot.unverifiedCourts.length || again.historyFailed ||
        again.snapshot.rentalFailures?.panoramic || again.snapshot.rentalFailures?.single) return false;
    const fingerprint=(rows:VivaObservation[])=>rows.map(i=>JSON.stringify([i.key,sourceKind(i),i.slot && slot(i.slot,date),
      i.cancelledSlot])).sort().join('|');
    const grid=(slots:VivaSlot[])=>slots.filter(touches).map(s=>JSON.stringify([s.kind,slot(s,date)])).sort().join('|');
    fresh(Date.parse(again.snapshot.checkedAt));
    return fingerprint(frame.observations)===fingerprint(again.observations) &&
      grid([...frame.snapshot.slots,...frame.snapshot.closures!])===grid([...again.snapshot.slots,...again.snapshot.closures]);
  }

  // A handover is a journal-only operation. No free slot, matching time or
  // placeholder flag alone proves ownership. Re-read before any later command.
  async function reconcileOwned(date:string,seq:number,links:Link[],frame:Frame,checked?:Checked):Promise<State|undefined> {
    const {inputs,bookings,occupied,vivaGrid,snapshot,started}=frame;
    const sources=inputs.filter(i=>i.source==='VIVA');
    const get=(key:string)=>sources.find(i=>i.key===key);
    const owners=links.filter(l=>l.source==='VIVA');
    const lookup=(key:string)=>owners.find(l=>l.key===key);
    const here=owners.filter(l=>l.slot?.date===date && !scope?.touches(settledPlace(l)));
    const mutable=(l:Link)=>l.slot?.date===date && l.remote && l.proof && l.closureStart===undefined &&
      !('operatorResolution' in l) && !scope?.touches(settledPlace(l)) && eligible(l.slot,Date.now(),l.closure);
    // Keep both identities fenced on other days and while either is missing.
    for(const l of owners) if(l.pair && !scope?.touches(settledPlace(l))) {
      const first=get(l.key),second=get(l.pair);
      if(l.slot?.date!==date) {
        if(first || second) {focus=first ?? second;return 'REVIEW';}
        continue;
      }
      focus=settledPlace(l);
      if(!first || !second || first.closure || second.closure) return 'REVIEW';
      const union=joined([first,second],frame);
      if(!union) continue;
      // Preserve the raw snapshot for inbound conflict and cancellation checks.
      const one=vivaGrid.find(s=>same(s,first.slot!))!,two=vivaGrid.find(s=>same(s,second.slot!))!;
      vivaGrid.splice(vivaGrid.indexOf(two),1);
      vivaGrid[vivaGrid.indexOf(one)]={...one,...union};
      first.slot=union;
      first.pair=second.key;
      inputs.splice(inputs.indexOf(second),1);
    }
    for(const from of here) {
      const previous=from.slot!, original=get(from.key);
      if(checked && checked.seq===undefined || !original || original.pair || (checked?.seq!==undefined && checked.key!==from.key && checked.key!==from.pair)) continue;
      const running=activeBreak(from,started);
      // A completed game inside the original closure must not prevent
      // shrinking the rest. A live or upcoming game is still an obstacle.
      const relevant=(s:Interval)=>!running || !ended(date,s,started);
      const candidates=sources.filter(i=>i.slot && relevant(i.slot) && overlaps(i.slot,previous))
        .sort((a,b)=>a.slot!.startMinute-b.slot!.startMinute);
      if(running && (original.slot || !candidates.length)) continue;
      let target=candidates[0],pair:string|undefined,desired=target?.slot;
      let retired=!original.slot ? original : undefined;
      if(from.pair) {
        // A split is safe only when both sides were explicitly observed.
        const second=get(from.pair)!;
        focus=settledPlace(from);
        if(candidates.length>1) {
          desired=joined(candidates,frame);
          const survivor=candidates.find(i=>i===original || i===second);
          const replacement=candidates.find(i=>i!==original && i!==second);
          if(!desired || !survivor || !replacement || lookup(replacement.key)) return 'REVIEW';
          target=survivor;pair=replacement.key;
        } else {
          if(target && target!==original && target!==second) return 'REVIEW';
          target=target ?? (original.slot ? original : second);
          desired=target.slot;
        }
        const leaving=target===original ? second : original;
        retired=leaving.slot ? undefined : leaving;
      } else if(from.coverage) {
        // Old exact pins can be retired. Never infer ownership of either
        // part of a consolidated multi-hold booking.
        // An unchanged pin that has started belongs to coveredReplacements.
        // It verifies running holds and retires elapsed checks without a write.
        const c=from.coverage, successor=get(c.key);
        if(successor?.slot && same(previous,c.slot) && same(previous,successor.slot) &&
            !eligible(previous,Date.now())) continue;
        if(!same(previous,c.slot) || !successor || c.key===from.key || original.slot ||
            owners.filter(l=>l.coverage?.key===c.key).length!==1 || candidates.some(i=>i!==successor)) continue;
        target=successor;desired=target.slot;
      } else {
        if(!target || candidates.length===1 && target===original) continue;
        if(candidates.length>1) {
          desired=joined(candidates,frame);
          if(!desired || candidates.some(i=>i!==original && lookup(i.key))) continue;
          if(candidates.includes(original)) target=original;
          pair=candidates.find(i=>i!==target)!.key;
        }
      }
      focus=settledPlace(from);
      const other=target.key===from.key ? undefined : lookup(target.key);
      // A replacement may take over only an explicitly cancelled break, never
      // a customer's booking. Reassign the journal first, then reread for MOVE.
      const handover=(now:number)=>running && !other && !original.slot && original.closure==='BREAK' &&
        candidates.length===1 && target.closure==='BREAK' && !!desired && !!from.remote && !!from.proof &&
        runningBreakChange(previous,desired,now,station);
      if(!(mutable(from) || handover(Date.now())) || from.closure && from.closure!=='BREAK' || original.slot && original.closure!==from.closure ||
          target.closure && target.closure!=='BREAK' || scope?.touches(target) ||
          other && (!mutable(other) || other.coverage || other.pair || other.closure!==target.closure ||
            from.closure!==other.closure || !desired || overlaps(other.slot!,desired)) ||
          !(handover(Date.now()) || eligible(previous,Date.now(),target.closure))) return 'REVIEW';
      if(retired && checked?.key!==retired.key) {
        const start=Date.now();
        const prior={...from,key:retired.key,coverage:undefined,pair:undefined};
        if(checked || await checkLink(()=>discover(prior,start,true))!==null) return 'REVIEW';
        return step(date,false,{key:retired.key,start,seq});
      }
      const physical=other ? [from,other] : [from];
      const affected=[previous,...(other ? [other.slot!] : []),...(desired ? [desired] : []),
        ...(other && original.slot ? [original.slot] : [])];
      const touches=(s:Interval)=>affected.some(a=>overlaps(s,a));
      const active=sources.filter(i=>i.slot && relevant(i.slot) && touches(i.slot));
      const obstacles=vivaGrid.filter(s=>relevant(s) && touches(s));
      const holds=bookings.filter(b=>b.slots.some(touches));
      if(occupied.some(touches) || holds.length!==physical.length || active.length!==obstacles.length ||
          active.some(i=>scope?.touches(i) || (!(i===target && handover(Date.now())) && !eligible(i.slot!,Date.now(),i.closure)) ||
            obstacles.filter(s=>overlaps(s,i.slot!)).length!==1 ||
            !obstacles.some(s=>same(s,i.slot!) && (s.kind==='closure')===!!i.closure)) ||
          desired && !from.pair && !from.coverage && !overlaps(desired,previous)) return 'CONFLICT';
      // Do not exchange a proven booking for an unobserved, duplicated or
      // externally edited counterpart, even if the second court is empty.
      for(const l of physical) {
        const key=createHmac('sha256',club.binding).update(l.remote!).digest('hex');
        const version=frame.holdVersion(l);
        const matches=holds.filter(b=>b.slots.some(s=>overlaps(s,l.slot!)));
        if(matches.length!==1 || matches[0].cancelled || matches[0].key!==key ||
            matches[0].slots.length!==1 || !matches[0].slots[0].technical || !same(matches[0].slots[0],l.slot!) ||
            !version || !await checkLink(()=>club.verify(l,false,version))) return 'REVIEW';
      }
      if(target.closure==='BREAK' && !await checkLink(()=>confirmBreak(target.key,previous,desired))) return 'REVIEW';
      await frame.beforeWrite('JOURNAL');
      if(!await stableViva(date,frame,touches)) return 'REVIEW';
      const lockStart=Date.now();
      return store.withDayLocks<State>([station+':'+date],async()=>{
        for(const row of await store.listByDay(station,date)) {
          check(row.stationId===station && row.date===date && ['CONFIRMED','CANCELLED'].includes(row.status));
          if(row.status==='CONFIRMED' && touches(row)) return 'CONFLICT';
        }
        fresh(started);fresh(Date.parse(snapshot.checkedAt));
        if(checked) sameWindow(checked.start);
        const allowed=(l:Link,source:Observation,to?:MirrorSlot)=>
          (!to || handover(Date.now()) || eligible(to,Date.now(),source.closure)) &&
          deps.authorize(Object.freeze({target:'LUNDA',journalOnly:true,action:to?'MOVE':'REMOVE',
            ...(running ? {runningBreak:true as const} : {}),
            ...technical(source),previous:Object.freeze({...l.slot!}),desired:to && Object.freeze({...to})}))===true;
        if(closed || !allowed(from,target,desired) || other && !allowed(other,original,original.slot) ||
            !(running ? handover(Date.now()) : physical.every(mutable)) || Date.now()<lockStart || Date.now()-lockStart>=7500) return 'REVIEW';
        journal.reassign(seq,from,{key:target.key,closure:target.closure,pair},other,
          retired===original && from.closure==='BREAK' && other ? from.cancelledAt ?? previous : undefined);
        return 'SYNCED';
      });
    }
    if(checked?.seq!==undefined) return 'REVIEW';
    focus=undefined;
  }

  async function step(date:string,recoverOnly:boolean,checkedCancel?:Checked,page?:ChangePage):Promise<State> {
    let {seq,links,pending,deferred}=journal.snapshot();
    if (pending) {
      recovering=pending.link;
      trace.phase='RECOVERY';
      if ((pending.link.slot ?? pending.link.previous)?.date!==date) return 'UNKNOWN';
      if (pending.link.previous && pending.link.slot && pending.link.previous.date!==pending.link.slot.date)
        return settleMove(seq,pending.link,pending.phase==='SENT');
      if (pending.link.source==='VIVA' && pending.link.previous && !pending.link.slot)
        return settleRemoval(seq,pending.link,pending.phase==='ACK');
      // A move already has a verified owner. Creation without a receipt
      // and Viva break deletion without acknowledgement need operator review.
      if (pending.phase==='SENT') {
        if (!pending.link.previous || !pending.link.slot || !pending.link.remote ||
            !await verify(pending.link)) return 'UNKNOWN';
        seq=journal.append(seq,'ACK',pending.link);
      } else if (!await verify(pending.link)) return 'UNKNOWN';
      journal.append(seq,'SYNCED',pending.link);
      return 'SYNCED';
    }
    if (recoverOnly) return 'CURRENT';
    if (checkedCancel?.seq!==undefined && seq!==checkedCancel.seq) return 'REVIEW';
    focus=undefined;
    const frame=await read(date,page,!checkedCancel);
    for(const held of deferred) if(held.slot?.date===date) activeMove(held,false,frame);
    const {inputs,snapshot,vivaGrid,lunda,occupied,started,bookings}=frame;
    const targets={VIVA:lunda,LUNDA:[...snapshot.slots,...snapshot.closures!]};
    let issue:State='CURRENT';
    let startedUnlinked=false;
    const find=(a:Observation,b:Observation)=>a.source===b.source && a.key===b.key;
    const elapsed=(s:MirrorSlot)=>Date.parse(s.date+'T00:00:00+03:00')+(s.startMinute+s.durationMinutes)*60000<=Date.now();
    const skipped=isolated.get(date);
    const seeds:Observation[]=[...deferred];
    for(const group of isolated.values()) seeds.push(...group.rows);
    scope=seeds.length ? heldScope(club.binding,seeds,[...links.map(settledPlace),...inputs]) : undefined;
    const impacted=scope?.affects(date) || inputs.some(item=>scope?.touches(item));
    const missing=links.find(l=>l.slot?.date===date && !elapsed(l.slot) &&
      !inputs.some(o=>find(o,l)) && !scope?.touches(settledPlace(l)));
    // Complete the normal inbound watermark path before a journal-only
    // change can terminate this pass, even when the new source is disputed.
    const reassign=mirrorClosures && journal.canReassign();
    const startSeq=seq;
    const advance=reassign && inputs.some(i=>{
      if(i.source!=='LUNDA' || !i.slot || elapsed(i.slot) || scope?.touches(i)) return false;
      const l=links.find(l=>find(i,l));
      return l?.slot?.date===date && same(l.slot,i.slot) && (l.version!==i.version || l.listed!==i.listed);
    });
    if(reassign && !advance) {
      const handled=await reconcileOwned(date,seq,links,frame,checkedCancel);
      if(handled) return handled;
    }
    const replacements=missing || advance ? {covered:new Set<string>(),pins:[]} : await coveredReplacements(date,links,frame,elapsed);
    if (!replacements) return 'REVIEW';
    const {covered,pins}=replacements;
    if(pins.some(({link,coverage})=>scope?.touches({...settledPlace(link),coverage}))) return 'REVIEW';
    if (covered.size) {
      if (pins.length) await frame.beforeWrite('JOURNAL');
      fresh(started);
      fresh(Date.parse(snapshot.checkedAt));
      if (pins.length) seq=journal.pinCoverage(seq,pins);
      issue='COVERED';
    }
    // A dense day of technical holds can exhaust the freshness window by
    // verifying unchanged owners twice before the first actual command.
    // Keep the entire grid and all ownership checks. Visit no-ops last.
    const priority=new Map<Observation,number>();
    if (mirrorClosures) {
      const dense=inputs.some(i=>i.closure);
      for (const i of inputs) {
        const l=links.find(link=>find(i,link));
        if (!i.slot || l?.slot?.date!==date || !same(originalSlot(l)!,i.slot)) continue;
        // A newer detail/list watermark fences a later stale cancellation.
        // Persist it before another command can end this pass.
        if (i.source==='LUNDA' && (i.version!==l.version || i.listed!==l.listed)) priority.set(i,-1);
        else if (dense) priority.set(i,frame.compareAt(l));
      }
      inputs.sort((a,b)=>(priority.get(a) ?? 0)-(priority.get(b) ?? 0));
    }
    // Even when the last break has left this date, persist verified inbound
    // versions before discovery can dispatch a cross-date move and return.
    for (const input of missing || advance ? inputs.filter(i=>priority.get(i)===-1) : inputs) {
      const {source,key}=input;
      let desired=input.slot;
      check(/^[a-f0-9]{64}$/.test(key));
      if (scope?.touches(input) || (source==='VIVA' && covered.has(key))) continue;
      focus=input;
      const old=links.find(l=>find(input,l));
      if (!desired && !old?.slot) continue;
      const previous=old?.slot;
      // Cancelled exercises have no category in the reader. A known technical
      // source retains its original restrictions when Viva reports its cancellation.
      if (!desired && old?.closure==='EXERCISE') input.closure=old.closure;
      if (old && (old.closure!==input.closure || old.pair!==input.pair)) return 'REVIEW';
      const valid=(s:MirrorSlot,at:number)=>eligible(s,at,input.closure);
      // A cancellation from Lunda's padded query belongs only to its linked day.
      if (!desired && source==='LUNDA' && previous && previous.date!==date) continue;
      if (previous && desired && previous.date!==date) return moveDate(seq,old!,desired);
      if (!previous && old?.endedBreak && runningBreaks && desired &&
          old.endedBreak.date===date && same(desired,old.endedBreak) && ended(date,desired,started)) continue;
      if (old && (!previous || previous.date!==date)) return 'REVIEW';
      const sourceInterval=desired;
      // An earlier end explicitly set on the same break is a positive release
      // signal. Never backdate a move or treat an absent row as cancellation.
      const completed=old && previous && desired && activeBreak(old,started) &&
        desired.courtId===previous.courtId && desired.startMinute===originalSlot(old)!.startMinute &&
        ended(date,desired,started) && valid(desired,Date.parse(date+'T00:00:00+03:00')) ? desired : undefined;
      if (completed) desired=undefined;
      if (desired && old?.closureStart!==undefined) {
        if (same(desired,originalSlot(old)!)) desired=previous;
        else if (!activeBreak(old,started)) return 'REVIEW';
      }
      const unchanged=!!(desired && previous && same(desired,previous));
      if (old && source==='LUNDA') {
        const detail=cursorValue(input.version), listed=cursorValue(input.listed);
        const prior=cursorValue(old.version), high=cursorValue(old.listed);
        if (detail<prior || listed<high || (!unchanged && (detail===prior || listed===high))) return 'REVIEW';
      }
      if ((!desired || elapsed(desired)) && (!previous || elapsed(previous))) continue;
      // A late creation must never adopt an existing unlinked hold.
      const midnight=Date.parse(date+'T00:00:00+03:00');
      const createHold=source==='VIVA' && !old && !!desired;
      let closureStart:number|undefined;
      if (createHold && desired && input.closure==='BREAK' && valid(desired,midnight) &&
          desired.startMinute%30===0 && midnight+desired.startMinute*60000<=Date.now()) {
        const startMinute=(Math.floor((Date.now()-midnight)/1800000)+1)*30;
        const durationMinutes=desired.startMinute+desired.durationMinutes-startMinute;
        if (durationMinutes>=30) {
          closureStart=desired.startMinute;
          desired={...desired,startMinute,durationMinutes};
        }
      }
      const inProgress=desired && midnight+desired.startMinute*60000<=Date.now();
      const allowedTarget=(s:MirrorSlot,now:number)=>valid(s,now) ||
        (createHold && !input.closure && runningSlot(s,now));
      if (desired && inProgress && !previous && (!createHold || !valid(desired,midnight) ||
          lunda.some(s=>s.technical && same(s,desired)))) {
        if (station==='Piter') return 'ACTIVE_GAP';
        if (issue==='CURRENT' || issue==='COVERED') issue='ACTIVE_GAP';
        continue;
      }
      const conflicts=(s:Interval)=>occupied.some(o=>overlaps(o,s));
      const running=!!old && !unchanged && activeBreak(old,started);
      const liveChange=(at:number)=>running && !!previous && runningBreakChange(previous,desired,at,station);
      if(running && (!liveChange(Date.now()) || frame.historyFailed || !old?.proof || !old.remote ||
          (!desired && !completed && !frame.observations.some(o=>o.key===key && o.break && o.cancelledSlot &&
            cancelledBreak(old,o.cancelledSlot))))) return 'REVIEW';
      const checkDayHold=(strict || running) && source==='VIVA' && old && previous && !unchanged;
      const observedVersion=checkDayHold ? frame.holdVersion(old) : undefined;
      if (checkDayHold && !observedVersion) return 'REVIEW';
      // Inspect the union, even for disjoint times or a change of court.
      // Only the exact owned placeholder may occupy either interval.
      const moveHold=source==='VIVA' && !!previous && !!desired && !unchanged;
      if (moveHold && old && previous && desired) {
        if (old.coverage || !old.proof || !old.remote ||
            !valid(desired,midnight) || !valid(previous,midnight)) return 'REVIEW';
        const touches=(s:Interval)=>overlaps(s,previous) || overlaps(s,desired);
        const originals=vivaGrid.filter(s=>touches(s) && !(running && ended(date,s,started)));
        const holds=bookings.filter(b=>b.slots.some(touches));
        if (occupied.some(touches) ||
            originals.length!==1 || !same(originals[0],desired) || holds.length>1) return 'CONFLICT';
        if (holds.length!==1 || holds[0].cancelled || holds[0].slots.length!==1 ||
            !holds[0].slots[0].technical || !same(holds[0].slots[0],previous) ||
            holds[0].key!==createHmac('sha256',club.binding).update(old.remote).digest('hex') ||
            !await checkLink(()=>club.verify(old,false,observedVersion))) return 'REVIEW';
        fresh(started);
        fresh(Date.parse(snapshot.checkedAt));
        const retained=journal.retainedTarget(old);
        if ((retained && retained.date===date && same(retained,desired)) ||
            !(liveChange(Date.now()) || canMoveHold(previous,desired,Date.now(),input.closure))) {
          // A verified, operator-retained hold must not retry the same rejected target.
          // Never move into an elapsed slot or from a running slot into
          // the future. Keep the gap visible without starving other days.
          if (station==='Piter') return 'ACTIVE_GAP';
          if (issue==='CURRENT' || issue==='COVERED') issue='ACTIVE_GAP';
          continue;
        }
      } else {
        if (!(inProgress && unchanged) && !liveChange(Date.now()) && ((previous && !valid(previous,Date.now())) || (desired && !allowedTarget(desired,Date.now())))) {
          if (station==='Piter') return 'REVIEW';
          issue='REVIEW';continue;
        }
        if (source==='VIVA' && sourceInterval && !vivaGrid.some(s=>same(s,sourceInterval) &&
            (s.kind==='closure')===!!input.closure)) return 'REVIEW';
        if (desired && (conflicts(desired) ||
            (source==='VIVA' ? vivaGrid : lunda).filter(s=>overlaps(s,desired)).length!==1)) return 'CONFLICT';
        if (previous) {
          const matches=targets[source].filter(s=>overlaps(s,previous));
          if (matches.length!==1 || !same(matches[0],previous) ||
              (source==='VIVA' ? !('technical' in matches[0] && matches[0].technical) :
                !('kind' in matches[0] && matches[0].kind==='closure'))) return 'REVIEW';
          if (unchanged) {
            const current=await checkLink(async()=>source==='VIVA'
              ? (await frame.currentHold(old!)) ?? await club.verify(old!,true)
              : await verify(old!,false));
            if (!current) return 'REVIEW';
            if (old && source==='LUNDA' && (old.version!==input.version || old.listed!==input.listed)) {
              await frame.beforeWrite('JOURNAL');
              fresh(started);
              // Metadata can advance without a move. Retain both high-water marks
              // so that a later stale cancellation cannot pass the next poll.
              seq=journal.append(seq,'OBSERVED',{...old,...input,attempt:randomUUID()});
            }
            continue;
          }
          // Never release a former slot if another booking has appeared there.
          if (conflicts(previous) || (source==='VIVA' ? [...snapshot.slots,...snapshot.closures!] : lunda)
              .some(s=>overlaps(s,previous) && !(running && ended(date,s,started)))) return 'CONFLICT';
        }
        if (desired && (targets[source].some(s=>overlaps(s,desired)) ||
            (source==='LUNDA' && !snapshot.offers.some(o=>o.courtId===desired.courtId &&
              o.startMinute<=desired.startMinute && desired.startMinute<o.startMinute+30 &&
              o.startMinute+o.durationMinutes>=desired.startMinute+desired.durationMinutes)))) return 'CONFLICT';
      }
      // Piter rejects backdated creates. Only a new, uncontested Viva
      // observation may be left unlinked. Never adopt or ignore a foreign hold.
      const futureOnly=(station==='Piter' || !!input.closure) && createHold;
      const hasStarted=()=>!!desired && midnight+desired.startMinute*60000<=Date.now();
      if (futureOnly && hasStarted()) {
        if (station==='Piter') startedUnlinked=true;
        else issue='ACTIVE_GAP';
        continue;
      }
      // If the old day reports cancellation, a second appearance of the
      // same key must block removal too. Re-read the day after discovery.
      if (deps.rollingDateMoves && source==='VIVA' && !desired && old && checkedCancel?.key!==key) {
        const start=Date.now();
        if (checkedCancel || await checkLink(()=>discover(old,start,true,completed))!==null) return 'REVIEW';
        try {
          console.info('MIRROR_REMOVE '+JSON.stringify({event:'discovery',date,elapsedMs:Date.now()-start}));
        } catch { /* Diagnostics cannot decide whether to release a hold. */ }
        return step(date,false,{key,start,completed});
      }
      if (!desired && checkedCancel?.key===key && (completed || checkedCancel.completed) &&
          (!completed || !checkedCancel.completed || !same(completed,checkedCancel.completed))) return 'REVIEW';
      if (!desired && input.closure==='CARRY' &&
          frame.observations.some(o=>o.slot && !o.break && !o.carry && vivaCarryKey(o.key)===key)) return 'REVIEW';
      if (input.closure==='BREAK' && !await checkLink(()=>confirmBreak(key,previous,sourceInterval))) return 'REVIEW';
      trace.phase='PREWRITE';
      await frame.beforeWrite(source==='VIVA'?'LUNDA':'VIVA');
      if(running && previous && !await stableViva(date,frame,s=>overlaps(s,previous) ||
          (!!desired && overlaps(s,desired)))) return 'REVIEW';
      club.inbox?.invalidate();
      const link:Link={...input,...(closureStart===undefined ? {} : {slot:desired,closureStart}),
        ...(completed ? {slot:undefined,endedBreak:completed} : {}),previous,origin:old?.origin ?? randomUUID(),attempt:randomUUID(),
        revision:(old?.revision ?? 0)+1,remote:old?.remote,proof:old?.proof};
      const windowClosed=()=>running ? !liveChange(Date.now()) : moveHold && previous && desired ? !canMoveHold(previous,desired,Date.now(),link.closure) :
        createHold && desired && (elapsed(desired) || (futureOnly && hasStarted()));
      let position=seq,readbackOnly=false,expiredBeforeSend=false;
      const lockStart=Date.now();
      trace.phase='LOCK';
      const blocked=await store.withDayLocks<State|undefined>([station+':'+date],async()=>{
        const latest=await store.listByDay(station,date);
        for (const row of latest) {
          check(row.stationId===station && row.date===date && ['CONFIRMED','CANCELLED'].includes(row.status));
          if (row.status==='CONFIRMED' && ((desired && overlaps(row,desired)) ||
              (previous && overlaps(row,previous)))) return 'CONFLICT';
        }
        const sent=()=>{
          fresh(started);
          if (checkedCancel) sameWindow(checkedCancel.start);
          const now=Date.now();
          const checkExpiry=()=>{
            if (windowClosed()) {
              expiredBeforeSend=true;
              throw Error('MIRROR_EXPIRED');
            }
          };
          const checkRemoval=(lockBudget:number)=>{
            if (source!=='VIVA' || !previous || desired) return;
            fresh(started);
            fresh(Date.parse(snapshot.checkedAt));
            if (checkedCancel) sameWindow(checkedCancel.start);
            const at=Date.now();
            check(!closed && at>=lockStart && at-lockStart<lockBudget && (liveChange(at) || valid(previous,at)));
          };
          checkExpiry();
          check(!closed && position===seq && now>=lockStart && now-lockStart<7500 &&
            (moveHold || liveChange(now) || ((!previous || valid(previous,now)) && (!desired || allowedTarget(desired,now)))));
          check(deps.authorize(Object.freeze({target:source==='VIVA'?'LUNDA':'VIVA',action:change(link).action,...technical(link),
            ...(running ? {runningBreak:true as const} : {}),
            previous:previous && Object.freeze({...previous}),desired:desired && Object.freeze({...desired})}))===true);
          checkExpiry();
          checkRemoval(7500);
          position=markSent(position,link);
          // After SENT even an overrun during SQLite commit needs review.
          checkRemoval(9000);
          check(Date.now()-lockStart<9000 && !windowClosed());
        };
        if (source==='LUNDA') {
          const list=await checkLink(()=>readBreaks(date));
          check(Array.isArray(list.breaks));
          if (desired && list.intervals.some(s=>overlaps(desired,s))) return 'CONFLICT';
          if (!old && list.breaks.some(r=>r.comment===breakMarker(link.origin,station))) return 'REVIEW';
          const evidence=old ? {...list,state:'ACKNOWLEDGED' as const,id:old.remote!,origin:old.origin,
            revision:old.revision} : {state:'UNBOUND' as const};
          if (prepareBreak(change(link),Date.now(),evidence,station).state!=='PREVIEW') return 'REVIEW';
          trace.phase='COMMAND';
          link.remote=await governor.run({key:link.attempt,bucket:bucket+'write-break',priority:'command',timeoutMs:4000,
            execute:signal=>admin.commitScheduleBreak(change(link),evidence,link.attempt,signal,sent)});
        } else if (previous && !desired) {
          trace.phase='COMMAND';
          const reason=await club.remove(link,sent,observedVersion);
          console.info('MIRROR_REMOVE '+JSON.stringify({event:'receipt',date,reason}));
          if (position===seq) return 'REVIEW';
          if (reason==='REJECTED' || reason==='MISMATCH' || reason==='REVIEW') return 'UNKNOWN';
          if (reason!=='ACK') {
            journal.allowReadback(position,link,reason);
            readbackOnly=true;
            return undefined;
          }
        } else {
          trace.phase='COMMAND';
          const result=await club.apply(link,sent,observedVersion);
          if (expiredBeforeSend && position===seq) return;
          // A validated creation receipt survives a temporarily unavailable
          // readback. Recovery may only verify both identifiers, never resend.
          if (strict && position===seq+1 && !old && result.state==='PENDING' &&
              result.uid && result.placeholderProof) {
            journal.append(position,'ACK',{...link,remote:result.uid,proof:result.placeholderProof});
            return 'UNKNOWN';
          }
          if (result.state!=='SYNCED' || !result.uid || !result.placeholderProof || (old && result.uid!==old.remote))
            return position===seq?'REVIEW':'UNKNOWN';
          link.remote=result.uid;
          link.proof=result.placeholderProof;
        }
        check(position===seq+1);
        position=journal.append(position,'ACK',link);
        return undefined;
      });
      if (blocked) return blocked;
      if (expiredBeforeSend) {
        if (futureOnly && desired && !elapsed(desired)) {
          if (station==='Piter') startedUnlinked=true;
          else issue='ACTIVE_GAP';
        }
        if (previous && (!elapsed(previous) || (desired && !elapsed(desired))) &&
            (issue==='CURRENT' || issue==='COVERED')) {
          if (station==='Piter') return 'ACTIVE_GAP';
          issue='ACTIVE_GAP';
        }
        continue;
      }
      if (source==='VIVA' && previous && !desired) return settleRemoval(position,link,!readbackOnly);
      if (!await verify(link)) return 'UNKNOWN';
      journal.append(position,'SYNCED',link);
      return 'SYNCED';
    }
    if (advance) return seq>startSeq ? 'SYNCED' : 'REVIEW';
    if (missing) {
      focus=settledPlace(missing);
      if (missing.closure==='BREAK' && frame.historyFailed) return 'REVIEW';
      return moveDate(seq,missing);
    }
    fresh(started);
    focus=undefined;
    if(impacted) return skipped?.state ?? 'UNKNOWN';
    return startedUnlinked && (issue==='CURRENT' || issue==='COVERED') ? 'STARTED_UNLINKED' : issue;
  }
  return Object.freeze({
    inbox:club.inbox,
    probe:club.probe,
    readPauseUntil:club.pauseUntil,
    station,
    transientRead:()=>transientRead,
    quotaWait:()=>quotaWait,
    fastRead:()=>fastRead,
    retryAt:()=>retryAt,
    isolateErrors:isolate,
    heldCount:()=>journal.snapshot().deferred.length,
    holdPending(){
      check(isolate && !closed && !running);
      const {pending,seq}=journal.snapshot();
      check(pending);
      journal.hold(seq);
    },
    pendingDate() {
      const link=journal.snapshot().pending?.link;
      return link && (link.slot ?? link.previous)!.date;
    },
    async syncNext(date:string,recoverOnly=false,page?:ChangePage):Promise<State> {
      if (closed) return 'UNAVAILABLE';
      if (running) return 'BUSY';
      running=true;
      transientRead=false;
      quotaWait=false;fastRead=false;retryAt=0;
      trace={phase:'JOURNAL',lunda:{phase:'COURTS'},initial:false};
      const started=Date.now();
      let state:State='UNKNOWN';
      try {
        focus=undefined;scope=undefined;checkingLink=false;
        state=await step(date,recoverOnly,undefined,page);
        if(isolate && !recoverOnly){
          for(const d of isolated.keys())if(d<operationalDay(Date.now()))isolated.delete(d);
          if(focus && !command && ['REVIEW','CONFLICT','ACTIVE_GAP'].includes(state)){
            defer(date,state);
          }else if(!focus && state!=='SYNCED') isolated.delete(date);
        }
        return state;
      }
      catch (error) {
        try {
          const pending=!!journal.snapshot().pending;
          const fault=dayFailure(trace,error);
          const safe=!pending && !recoverOnly && !command;
          quotaWait=safe && !trace.partialViva && fault.reason==='QUOTA_WAIT';
          fastRead=safe && trace.initial && fault.confirmed && (!trace.partialViva || !!trace.rental);
          retryAt=fault.until;
          transientRead=!pending && (fastRead || classifyLundaFeedError(error).retryable);
          state=pending?'UNKNOWN':'UNAVAILABLE';
          if(isolate && checkingLink && safe && fault.reason!=='QUOTA_WAIT' && !fault.until &&
              club.pauseUntil()<=Date.now()) defer(date,state);
          warnRead('MIRROR_DAY',{date:/^\d{4}-\d\d-\d\d$/.test(date)?date:undefined,state,
            phase:fault.phase,reason:fault.reason,status:'status' in fault?fault.status:undefined,
            elapsedMs:Math.max(0,Date.now()-started),waitMs:Math.max(0,club.pauseUntil()-Date.now(),retryAt-Date.now()),
            partialViva:trace.partialViva,recovery:recoverOnly,pending,sent:!!command,fastEligible:fastRead || quotaWait});
          return state;
        }
        catch {return 'UNKNOWN';}
      } finally {
        if (command) reportSync(command.link,started,command.sentAt,state);
        if(command && state!=='SYNCED') activeMove(command.link);
        if(recovering) activeMove(recovering,state==='SYNCED');
        command=undefined;recovering=undefined;focus=undefined;scope=undefined;
        running=false;
      }
    },
    changes(cursor?:string,part?:LundaDayTrace):Promise<ChangePage> { return club.changes(cursor,part); },
    changeDates(bookings:readonly ObservedBooking[]):string[] {
      const links=journal.snapshot().links;
      const known=new Map<string,Link>();
      for(const link of links) {
        if(link.source==='LUNDA') known.set(link.key,link);
        else if(link.remote) known.set(createHmac('sha256',club.binding).update(link.remote).digest('hex'),link);
      }
      const dates=new Set<string>();
      for(const booking of bookings) {
        for(const slot of booking.slots) dates.add(slot.date);
        const link=known.get(booking.key);
        if(link?.slot) dates.add(link.slot.date);
        if(link?.previous) dates.add(link.previous.date);
      }
      return [...dates].sort();
    },
    close(){check(!running && !closed);closed=true;club.flushCounts();journal.close();}
  });
}

// A dedicated host must explicitly start and stop this loop. Bound the work to
// approved dates. An incident pauses the entire loop until the owner reconciles it.
export function runZavidovoMirror(worker:ReturnType<typeof openZavidovoMirror>, approvedDays:readonly string[],
  report:(date:string,state:State)=>void) {
  const days=[...new Set(approvedDays)];
  const now=Date.now();
  check(days.length>0 && days.length<=14 && days.every(day=>/^\d{4}-\d\d-\d\d$/.test(day) &&
    new Date(day).toISOString().startsWith(day) && day>=operationalDay(now) && day<=operationalDay(now,13)));
  let stopped=false, index=0, failures=0;
  let timer:ReturnType<typeof setTimeout>|undefined;
  let running:Promise<void>|undefined;
  const tick=async()=>{
    if (stopped) return;
    const date=days[index];
    if (date<operationalDay(Date.now())) {
      days.splice(index,1);
      if (!days.length) return;
      index%=days.length;
    } else {
      const state=await worker.syncNext(date);
      report(date,state);
      if (stopped || ['REVIEW','CONFLICT','UNKNOWN','BUSY'].includes(state)) return;
      failures=state==='UNAVAILABLE' ? failures+1 : 0;
      if (failures>=3) return;
      if (!failures && (state==='CURRENT' || state==='COVERED' || state==='STARTED_UNLINKED' || state==='ACTIVE_GAP')) index=(index+1)%days.length;
    }
    timer=setTimeout(run,15000*(2**failures));
  };
  function run(){running=tick().catch(()=>{stopped=true;});}
  run();
  return async()=>{
    stopped=true;
    if (timer) clearTimeout(timer);
    await running;
  };
}

export function mirrorDays(now:number) {
  return Array.from({length:14},(_,i)=>operationalDay(now,i));
}

type PriorityHint={date:string;source:'VIVA'|'LUNDA'|'BOTH';at:number};
type Sample=PriorityHint & {received:number;candidate?:number};
type CheckKind='SWEEP'|'FEED'|'RESERVED'|'RECOVERY';

// This observer of the loop has no worker, cursor, journal or provider handles.
// Compare starts of date checks, never infer an earlier SENT or a saved write.
export class MirrorPriorityShadow {
  private readonly since=Date.now();
  private readonly samples=new Map<string,Sample>();
  private readonly seen=new Map<string,number>();
  private readonly checked=new Map<string,{start:number;end:number;ok:boolean}>();
  private reading?:Promise<void>;
  private failed?:boolean;
  private reserveSweep=false;

  constructor(private readonly file:string) {}

  // Start concurrently with the normal feed read. A slow file can only delay
  // a sample until a later turn. There is no await in the scheduling loop.
  refresh() {
    if (!this.reading) this.reading=this.read().catch(()=>{
      if (!this.failed) warnRead('MIRROR_PRIORITY',{event:'READ_FAILED'});
      this.failed=true;
      this.samples.clear();
      this.reserveSweep=false;
    }).finally(()=>{this.reading=undefined;});
    return this.reading;
  }

  private async read() {
    const fd=await open(this.file,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
    let batch:PriorityHint[];
    try {
      const info=await fd.stat();
      check(info.isFile() && info.uid===process.getuid?.() && (info.mode&0o777)===0o600 &&
        info.nlink===1 && info.size>0 && info.size<=2048);
      const bytes=Buffer.alloc(info.size);
      check((await fd.read(bytes)).bytesRead===bytes.length);
      batch=JSON.parse(bytes.toString());
    } finally { await fd.close(); }
    const now=Date.now(),first=operationalDay(now),last=operationalDay(now,13);
    check(Array.isArray(batch) && batch.length<=14 && batch.every(h=>
      h && Object.keys(h).length===3 && typeof h.date==='string' && /^\d{4}-\d\d-\d\d$/.test(h.date) &&
      new Date(h.date).toISOString().startsWith(h.date) && ['VIVA','LUNDA','BOTH'].includes(h.source) &&
      Number.isSafeInteger(h.at) && h.at<=now) && new Set(batch.map(h=>h.date)).size===batch.length);
    if (this.failed!==false) warnRead('MIRROR_PRIORITY',{event:'READ_OK'});
    this.failed=false;
    if (!batch.length) { this.samples.clear(); this.reserveSweep=false; }
    for (const {date,source,at} of batch) {
      if (date<first || date>last || now-at>=180000 || at<=this.since || at<=(this.seen.get(date)??0)) continue;
      this.seen.set(date,at);
      const previous=this.checked.get(date);
      if (previous && at<=previous.end) {
        const event=previous.ok && at<=previous.start ? 'ALREADY_CHECKED' : 'INCONCLUSIVE';
        warnRead('MIRROR_PRIORITY',{event,date,source});
        continue;
      }
      // Never transfer a projected gain to a newer change on the same day.
      if (this.samples.has(date)) warnRead('MIRROR_PRIORITY',{event:'SUPERSEDED',date});
      this.samples.set(date,{date,source,at,received:now});
    }
  }

  record(date:string,start:number,kind:CheckKind,state:State) {
    try {
      const end=Date.now(),first=operationalDay(end),last=operationalDay(end,13);
      const ok=kind!=='RECOVERY' && ['CURRENT','COVERED','SYNCED'].includes(state);
      this.checked.set(date,{start,end,ok});
      for (const map of [this.checked,this.seen])
        for (const d of map.keys()) if (d<first || d>last) map.delete(d);
      for (const [d,h] of this.samples) {
        if (d<first || d>last || start-h.at>=180000 || end<start || end<h.received || (h.candidate??0)>start) {
          this.samples.delete(d);
          warnRead('MIRROR_PRIORITY',{event:'EXPIRED',date:d,source:h.source});
        }
      }
      const hit=this.samples.get(date);
      if (hit) {
        this.samples.delete(date);
        const context={date,source:hit.source,kind,state};
        if (hit.at>start || hit.received>start || !ok) {
          warnRead('MIRROR_PRIORITY',{...context,event:'INCONCLUSIVE'});
        } else {
          const candidate=hit.candidate??start;
          warnRead('MIRROR_PRIORITY',{...context,event:'COMPARED',waitMs:start-hit.at,
            priorityMs:candidate-hit.at,leadMs:start-candidate});
        }
      }
      // Only a completed routine slot is interchangeable. Preserve a regular
      // turn after each proposed priority and never displace a retry or write.
      if (kind!=='SWEEP' || (state!=='CURRENT' && state!=='COVERED')) return;
      if (this.reserveSweep) { this.reserveSweep=false; return; }
      if (hit) return; // A slot already checking a hinted date cannot also serve a second date.
      const next=[...this.samples.values()].filter(h=>h.received<=start && h.candidate===undefined)
        .sort((a,b)=>a.at-b.at)[0];
      if (!next) return;
      next.candidate=start;
      this.reserveSweep=true;
      warnRead('MIRROR_PRIORITY',{event:'CANDIDATE',date:next.date,source:next.source,
        scheduled:date,priorityMs:start-next.at});
    } catch { /* The actual date and result are independent of diagnostics. */ }
  }
}

export type MirrorFeedOptions = {
  priorityShadow?:MirrorPriorityShadow;
  rolling14?:boolean;
  pollMs?:number;
  cursor?:string;
  onCursor?:(cursor:string)=>void;
  onFeedError?:(error:unknown,willStop:boolean,transient?:boolean)=>void;
  onHalt?:()=>void;
  stopOnActiveGap?:boolean;
};

// Event-driven companion for the same worker. /bookings/changes names the changed
// booking; a fresh sync then reconciles only that date. The ordinary approved-day
// sweep remains the fallback. A change-feed failure never authorizes a write.
export function runZavidovoMirrorFeed(worker:ReturnType<typeof openZavidovoMirror>,approvedDays:readonly string[],
  report:(date:string,state:State,transient?:boolean)=>void,options:MirrorFeedOptions={}) {
  const days=[...new Set(approvedDays)];
  const now=Date.now();
  check(days.length>0 && days.length<=14 && days.every(day=>/^\d{4}-\d\d-\d\d$/.test(day) &&
    new Date(day).toISOString().startsWith(day) && day>=operationalDay(now) && day<=operationalDay(now,13)));
  // A fixed approval must never silently become a rolling window.
  const rolling=options.rolling14===true;
  if(rolling) check(days.length===14 && mirrorDays(now).every((day,i)=>days[i]===day));
  const pollMs=Math.max(100,Math.floor(options.pollMs??5000));
  const shadow=rolling && worker.inbox ? options.priorityShadow : undefined;
  let reserved=false;
  // Avoid increasing 14-day sweeps by 60% when enabling the 5s change poll.
  const sweepMs=worker.inbox && pollMs===5000 ? 8000 : pollMs;
  let sweepDue=0;
  const allowed=new Set(days);
  const pending:string[]=[];
  const expedited=new Set<string>();
  const continuous=worker.isolateErrors===true && rolling && !!worker.inbox;
  const due=new Map<string,number>();
  let preferSweep=false;
  let stopped=false,cursor=options.cursor,index=0,failures=0,pageSignature='';
  let feedFailures=0,transientOnly=true,quotaOnly=true;
  let timer:ReturnType<typeof setTimeout>|undefined;
  let running:Promise<void>|undefined;
  const stop=(requested=false)=>{
    if (stopped) return;
    stopped=true;
    if (timer) clearTimeout(timer);
    if (!requested) options.onHalt?.();
  };
  const terminal=(state:State)=>['REVIEW','CONFLICT','UNKNOWN','BUSY'].includes(state) ||
    (state==='ACTIVE_GAP' && options.stopOnActiveGap===true);
  const add=(dates:readonly string[])=>{for(const date of dates) if(allowed.has(date)&&
    date>=operationalDay(Date.now())&&!pending.includes(date)) pending.push(date);};
  if (worker.inbox) add(worker.inbox.restore());
  // Midnight can occur inside an awaited feed page or a pending-day sync.
  // Never splice an expired day out of a rolling window without replacing it.
  const refreshWindow=(at:number)=>{
    if(!rolling || days[0]===operationalDay(at)) return;
    days.splice(0,days.length,...mirrorDays(at));
    allowed.clear();
    for(const day of days) allowed.add(day);
    for(const d of due.keys()) if(!allowed.has(d)) due.delete(d);
    for (const day of expedited) if (!allowed.has(day)) expedited.delete(day);
    index=0;
  };
  // A shared provider pause is one incident, not a series of failed polls.
  // Never run a reconciliation, consume a retry or advance the cursor inside it.
  const delay=(ms:number)=>{
    const until=Math.max(worker.readPauseUntil?.()??0,worker.retryAt?.()??0);
    return Math.min(2147483647,Math.max(ms,until-Date.now()));
  };
  // Re-enter through the feed and shared governor. Keep the date/index and
  // the existing failure limits, including backoff on a second denial.
  const retryDay=(date:string)=>{
    failures++;
    // A successful priority date must not renew this date's early retry.
    const quota=worker.quotaWait?.()===true;
    const fast=failures===1 && !expedited.has(date) && (quota || worker.fastRead?.()===true);
    const willStop=failures>=3;
    const base=fast?(quota?500:1000):15000*(2**failures);
    const retryMs=willStop?0:delay(base);
    warnRead('MIRROR_DAY_RETRY',{date,attempt:failures,fast,retryMs,willStop});
    if(willStop){stop();return;}
    if(fast) {
      expedited.add(date);
      if (quota) warnRead('MIRROR_QUOTA_RETRY',{retryMs});
    }
    timer=setTimeout(run,retryMs);
  };
  const tick=async()=>{
    if(stopped)return;
    const started=Date.now();
    try {
      const wait=delay(0);
      if (wait>0) {
        // Keep the host watchdog alive during a long shared Retry-After.
        // Waking only rechecks the deadline. No provider or cursor access.
        if(continuous) warnRead('MIRROR_PAUSE',{retryMs:wait});
        timer=setTimeout(run,continuous?Math.min(wait,60000):wait);
        return;
      }
      refreshWindow(started);
      void shadow?.refresh();
      const recovery=worker.pendingDate?.();
      if(recovery) {
        if(!allowed.has(recovery) && !continuous) {report(recovery,'UNKNOWN');stop();return;}
        const state=allowed.has(recovery) ? await worker.syncNext(recovery,true) : 'UNKNOWN';
        shadow?.record(recovery,started,'RECOVERY',state);
        report(recovery,state);
        if(stopped)return;
        if(state!=='SYNCED' && state!=='CURRENT') {
          if(!continuous || state!=='UNKNOWN'){stop();return;}
          worker.holdPending();
        }
      }
      if(continuous) warnRead('MIRROR_HELD',{count:worker.heldCount()});
      let lastPage:ChangePage|undefined;
      for(;;) {
        if(stopped)return;
        let page;
        const readStarted=Date.now();
        const part:LundaDayTrace={phase:'COURTS'};
        try {
          if (cursor && !pending.length && !feedFailures && !failures && !recovery &&
              started<sweepDue && worker.inbox) {
            page=await worker.probe(cursor,part);
            if (stopped) return;
            if (!page) {
              timer=setTimeout(run,Math.max(0,sweepDue-Date.now()));
              sweepDue=0;
              return;
            }
          } else page=await worker.changes(cursor,part);
          sweepDue=0;
        }
        catch(error) {
          if(stopped)return;
          feedFailures++;
          // Only repeat the GET from the last accepted cursor. No day sync or command
          // while the feed is unavailable. A failed page never advances the cursor.
          const {reason,retryable}=classifyLundaFeedError(error);
          transientOnly=transientOnly && retryable;
          const willStop=!continuous && feedFailures>=(transientOnly?12:3);
          quotaOnly=quotaOnly && reason==='QUOTA_WAIT';
          // The feed's retryable flag also covers 429 and unclassified transport failures.
          // Use the stricter GET checks from day reads for one early retry per page.
          const fastRead=feedFailures===1 && !quotaOnly && part.phase!=='MAPPING' &&
            classifyLundaDayError(error).retryable;
          let backoff=Math.min(60000,pollMs*2**feedFailures);
          if(quotaOnly && feedFailures===1) backoff=500;
          else if(fastRead || (quotaOnly && feedFailures===2)) backoff=Math.min(backoff,1000);
          const retryMs=willStop?0:delay(backoff);
          warnRead('MIRROR_READ',{phase:'LUNDA_CHANGES',part:part.phase,reason,attempt:feedFailures,quotaOnly,fastRead,
            elapsedMs:Math.max(0,Date.now()-readStarted),retryMs,willStop});
          options.onFeedError?.(error,willStop,transientOnly && !willStop);
          if(willStop){stop();return;}
          timer=setTimeout(run,continuous?Math.min(retryMs,60000):retryMs);
          return;
        }
        if(stopped)return;
        feedFailures=0;transientOnly=true;quotaOnly=true;
        refreshWindow(Date.now());
        const signature=JSON.stringify([page.next,page.more,page.bookings.map(b=>[
          b.key,b.updatedAt??null,b.listedAt??null,b.cancelled,b.outsideCourt??false,b.slots])]);
        if(signature!==pageSignature){pageSignature=signature;add(worker.changeDates(page.bookings));}
        worker.inbox?.accept(page,pending);
        if(page.next!==cursor){cursor=page.next;options.onCursor?.(cursor);}
        if(!page.more) {lastPage=page;break;}
      }
      if(continuous){
        // Keep failed days in the signed inbox. Alternate queued work with
        // ordinary sweeps so a hot/failing day cannot starve the window.
        const at=Date.now();
        refreshWindow(at);
        for(let i=pending.length-1;i>=0;i--)if(!allowed.has(pending[i]))pending.splice(i,1);
        const ready=(date:string)=>(due.get(date)??0)<=at;
        const queued=pending.find(ready);
        const fromFeed=!!queued && !preferSweep;
        const date=fromFeed ? queued : [...days.slice(index),...days.slice(0,index)].find(ready);
        if(date){
          if(!fromFeed)index=(days.indexOf(date)+1)%days.length;
          preferSweep=fromFeed;
          const state=await worker.syncNext(date,false,lastPage);
          if(stopped)return;
          shadow?.record(date,at,fromFeed?'FEED':'SWEEP',state);
          report(date,state,state==='UNAVAILABLE' && worker.transientRead());
          if(stopped)return;
          if(state==='BUSY'){stop();return;}
          const finished=['CURRENT','COVERED','STARTED_UNLINKED'].includes(state);
          const i=pending.indexOf(date);
          if(i>=0)pending.splice(i,1);
          if(finished){due.delete(date);expedited.delete(date);}
          else {
            if(!pending.includes(date))pending.push(date);
            const quick=!expedited.has(date) && state==='UNAVAILABLE' && worker.fastRead();
            if(state!=='SYNCED') expedited.add(date);
            // The first fast GET retry is still subject to the station quota.
            const wait=state==='SYNCED'?0:quick?1000:state==='UNAVAILABLE'?30000:15000;
            due.set(date,Date.now()+wait);
          }
          worker.inbox!.finish(pending);
        }
      } else {
        while(!stopped&&pending.length) {
          const date=pending[0], at=Date.now();
          refreshWindow(at);
          if(!allowed.has(date)||date<operationalDay(at)){pending.shift();continue;}
          const state=await worker.syncNext(date,false,lastPage);
          shadow?.record(date,at,'FEED',state);
          lastPage=undefined;
          report(date,state,state==='UNAVAILABLE' && failures<2 && worker.transientRead?.()===true);
          if(stopped)return;
          if(terminal(state)){stop();return;}
          if(state==='UNAVAILABLE') return retryDay(date);
          expedited.delete(date);
          failures=0;
          if(state==='CURRENT' || state==='COVERED' || state==='STARTED_UNLINKED' || state==='ACTIVE_GAP') {
            pending.shift();
            worker.inbox?.finish(pending);
          }
        }
        if(stopped)return;
        if(!pending.length) {
          const at=Date.now();
          refreshWindow(at);
          while(!rolling && days[index]<operationalDay(at)) {
            days.splice(index,1);
            if(!days.length){stop();return;}
            index%=days.length;
          }
          const date=days[index];
          const state=await worker.syncNext(date,false,lastPage);
          shadow?.record(date,at,reserved || recovery ? 'RESERVED' : 'SWEEP',state);
          reserved=state==='SYNCED' || state==='UNAVAILABLE';
          report(date,state,state==='UNAVAILABLE' && failures<2 && worker.transientRead?.()===true);
          if(stopped)return;
          if(terminal(state)){stop();return;}
          if(state==='UNAVAILABLE') return retryDay(date);
          expedited.delete(date);
          failures=0;
          if(state==='CURRENT' || state==='COVERED' || state==='STARTED_UNLINKED' || state==='ACTIVE_GAP') {
            worker.inbox?.finish(pending);
            index=(index+1)%days.length;
          }
        }
      }
      const end=Date.now();
      sweepDue=started+sweepMs;
      const early=sweepMs>pollMs && end<=started+pollMs && cursor && worker.inbox?.takeProbe();
      const next=early ? started+pollMs : sweepDue;
      if (!early) sweepDue=0;
      timer=setTimeout(run,Math.max(0,next-end));
    } catch(error) {
      stop();
      options.onFeedError?.(error,true);
    }
  };
  function run(){if(stopped||running)return;running=tick().catch(()=>{stop();}).finally(()=>{running=undefined;});}
  run();
  return async()=>{
    stop(true);
    await running;
  };
}
