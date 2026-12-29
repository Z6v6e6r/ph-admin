import { LundaClub, LundaError, ChangeReadError, classifyLundaFeedError, classifyLundaDayError, type LundaDayTrace } from '../lunda';
import { ConflictException } from '@nestjs/common';
import { reportRecheck, RecheckReason } from '../recheck-diagnostics';
import { scheduleFailure, VivaClosureReadError, ZavidovoSchedule } from '../../integrations/viva/zavidovo-schedule';
import type { ScheduleOccurrence } from '../scheduling.types';
import { SimulationRegistry, simulationDate } from './registry';
import { type ChangePage, type ChangeState, operationalDay } from './observed';

// A single reader serializes change pages with the full-day reconciliation.
// Neither mode installs an outbound booking transport.
export class SimulationMonitor {
  private timer?: NodeJS.Timeout;
  private running?: Promise<unknown>;
  private reading?: {date:string;control:boolean};
  private cursor=0;
  private recoveryTurn=true;
  private future=0;
  private stopped=false;
  private nextChanges=0;
  private changeFailures=0;
  private priority=true;
  private failures=0;
  private next=0;
  private pauseUntil=0;
  private retryDate?:string;
  private verified=new Set<string>();

  private readFailure(reason:'LUNDA_READ'|'LUNDA_CHANGES',started:number,error:unknown,date?:string) {
    this.verified.delete(date??'feed');
    const feed=classifyLundaFeedError(error);
    const paused=error instanceof LundaError && error.retryAt>Date.now();
    if (paused) this.pauseUntil=Math.max(this.pauseUntil,error.retryAt);
    // The shared pause may expire between receiving the error and logging
    // it. Keep the bounded priority retry without retrying inside the pause.
    const transient=reason==='LUNDA_READ' ? classifyLundaDayError(error).retryable || paused ||
      feed.reason==='COOLDOWN' : feed.retryable;
    if (!transient) {
      reportRecheck('simulation',reason,started);
      return false;
    }
    process.stderr.write(JSON.stringify({event:'SCHEDULE_RECHECK_FAILURE',monitor:'simulation',reason,
      elapsedMs:Math.max(0,Date.now()-started),transient:true,date,
      cause:feed.reason,waitMs:Math.max(0,this.pauseUntil-Date.now())})+'\n');
    return true;
  }

  private recovered(date?:string) {
    const key=date??'feed';
    if (!this.club || this.verified.has(key)) return;
    const today=operationalDay(Date.now());
    for (const old of this.verified) if (old!=='feed' && old<today) this.verified.delete(old);
    // Also emit the first proof after restart. A running PID is insufficient.
    this.verified.add(key);
    process.stderr.write(JSON.stringify({event:'SCHEDULE_LUNDA_OK',monitor:'simulation',date})+'\n');
  }

  constructor(readonly registry:SimulationRegistry,private readonly viva:Pick<ZavidovoSchedule,'simulationDay'>,
    private readonly local:(date:string)=>Promise<ScheduleOccurrence[]>,
    private readonly club?:Pick<LundaClub,'observedDay'|'changes'|'observationBinding'> & Partial<Pick<LundaClub,'flushCounts'>>) {
    if (registry.feedState()?.binding!==club?.observationBinding) throw Error('SIMULATION_BINDING');
  }

  start() {
    if (this.timer || this.stopped) throw Error('SIMULATION_STATE');
    const tick=()=>{
      const started=Date.now();
      void this.poll().catch(error=>{
        // Refresh already reports read failures. This covers the registry operations in poll itself.
        if (!(error instanceof ConflictException)) reportRecheck('simulation','REGISTRY',started);
      });
    };
    this.timer=setInterval(tick,10000);
    this.timer.unref();
    tick();
  }

  async poll() {
    if (this.stopped) return;
    this.registry.retryRemovals();
    if (this.running) return;
    if (Date.now()<this.pauseUntil) throw new ConflictException({code:'SIMULATION_RETRY'});
    let page:ChangePage|undefined;
    if (this.club && Date.now()>=this.nextChanges) {
      page=await this.pollFeed();
    }
    if (this.stopped || this.running) return;
    if (Date.now()<this.pauseUntil) throw new ConflictException({code:'SIMULATION_UNAVAILABLE'});
    if (Date.now()<this.next) return;
    const now=Date.now();
    const day=(offset:number)=>operationalDay(now,offset);
    // Give an incomplete snapshot one priority turn, then resume fair rotation.
    const retryDate=this.retryDate;
    this.retryDate=undefined;
    if (retryDate && retryDate>=day(0)) {await this.pollDay(retryDate,false);return;}
    // Keep at least every other turn for normal coverage, even under failures.
    const retry=this.recoveryTurn && this.registry.dueRecovery(day(0));
    this.recoveryTurn=!retry;
    if (retry) { await this.pollDay(retry); return; }
    const priority=this.priority && this.registry.feedState()?.pending.find(d=>d>=day(0));
    this.priority=!priority;
    if (priority) { await this.pollDay(priority,true,page); return; }
    const offset=this.cursor++%5;
    let date=day(offset);
    if (offset===4) {
      // Keep rechecking every tracked future date, even after the operator closes the UI.
      const dates=[...new Set([...Array.from({length:10},(_,i)=>day(i+4)),
        ...this.registry.trackedDates(day(4)).filter(d=>d<day(this.registry.horizon))])];
      date=dates[this.future++%dates.length];
    }
    await this.pollDay(date,true,page,true);
  }

  private pollFeed() {
    const read=this.advance().finally(()=>{ this.running=undefined; });
    this.running=read;
    return read;
  }

  private async pollDay(date:string,allowPriority=true,page?:ChangePage,control=false) {
    const started=Date.now();
    const quotaRetry=await this.refreshDay(date,allowPriority,page,control);
    // A repeated day can span several ticks. Catch up only a feed poll
    // that fell due during this read. Manual callers wait for the day only.
    if (quotaRetry && this.registry.horizon===183 && !this.stopped && !this.running && !this.changeFailures &&
        this.nextChanges>started && Date.now()>=Math.max(this.nextChanges,this.pauseUntil)) {
      await this.pollFeed();
    }
  }

  private async readChanges(feed:ChangeState,started:number) {
    try {
      return await this.club!.changes(feed.cursor);
    } catch (error) {
      // Only a local admission refusal can leave this attempt open. Keep the
      // previous checkpoint (including its age) until a whole page commits.
      const eligible=()=>{
        const now=Date.now();
        return !this.stopped && now>=this.pauseUntil && now>=started && now-started<12000 &&
          feed.checked && feed.checked<=started && now-feed.checked<=60000 &&
          feed.sweep && operationalDay(feed.sweep)===operationalDay(now);
      };
      if (this.registry.horizon!==183 || this.changeFailures || !feed.cursor || feed.failed ||
          classifyLundaFeedError(error).reason!=='QUOTA_WAIT' || !eligible()) throw error;
      await new Promise(resolve=>setTimeout(resolve,500));
      if (!eligible()) throw error;
      this.readFailure('LUNDA_CHANGES',started,error);
      this.changeFailures++;
      return this.club!.changes(feed.cursor);
    }
  }

  private async advance() {
    const started=Date.now();
    const feed=this.registry.feedState()!;
    try {
      const page=await this.readChanges(feed,started);
      if (this.stopped) return;
      this.registry.applyChanges(page);
      this.recovered();
      this.changeFailures=0;
      this.nextChanges=page.more ? 0 : Date.now()+30000;
      return page;
    } catch (error) {
      if (this.stopped) return;
      // Permit the next normal poll even if admission consumed part of this tick.
      const attempt=this.changeFailures++;
      const fast=attempt===0 && classifyLundaFeedError(error).reason==='QUOTA_WAIT';
      this.nextChanges=Date.now()+(fast?500:Math.min(300000,10000*2**Math.min(5,attempt)));
      this.registry.feedFailure(error instanceof ChangeReadError ? error.reason :
        error instanceof LundaError && error.status===429 ? 'LIMIT' : 'PROVIDER');
      this.readFailure('LUNDA_CHANGES',started,error);
    }
  }

  private async readObservedDay(date:string,started:number,page?:ChangePage) {
    let quotaRetry=false;
    if (!this.club) return {observed:undefined,quotaRetry};
    // The full-day reader already has a 22s budget. Leave room for a
    // complete second snapshot and the downstream checks within 60s.
    const withinBudget=()=>{
      const now=Date.now();
      return !this.stopped && now>=started && now-started<12000 && operationalDay(now)===operationalDay(started);
    };
    for (const attempt of [1,2]) {
      const trace:LundaDayTrace={phase:'COURTS'};
      const log=(outcome:'RETRY'|'FAILED'|'RECOVERED',reason?:string)=>{
        process.stderr.write(JSON.stringify({event:'SCHEDULE_LUNDA_DAY',monitor:'simulation',date,
          outcome,attempt,elapsedMs:Math.max(0,Date.now()-started),
          ...(reason ? {phase:trace.phase,reason} : {})})+'\n');
      };
      try {
        const feed=attempt===1 && this.reading?.control && this.registry.feedState();
        const observed=await this.club.observedDay(date,trace,attempt===1 ? page : undefined,
          feed && !feed.more && !feed.failed && !feed.pending.includes(date) ? feed.cursor : undefined);
        if (attempt===2 && !this.stopped) log('RECOVERED');
        return {observed,quotaRetry};
      } catch (error) {
        const {reason,retryable}=classifyLundaDayError(error);
        if (attempt===1 && retryable && withinBudget()) {
          log('RETRY',reason);
          await new Promise(resolve=>setTimeout(resolve,500));
          if (withinBudget()) {
            quotaRetry=reason==='QUOTA_WAIT';
            continue;
          }
        }
        if (!this.stopped) log('FAILED',reason);
        throw error;
      }
    }
    throw Error('LUNDA_READ');
  }

  async refresh(date:string,allowPriority=true,page?:ChangePage) {
    await this.refreshDay(date,allowPriority,page);
  }

  private async refreshDay(date:string,allowPriority:boolean,page?:ChangePage,control=false) {
    simulationDate(date);
    const now=Date.now();
    if (date<operationalDay(now) || date>=operationalDay(now,this.registry.horizon))
      throw new ConflictException({code:'SIMULATION_DATE'});
    if (this.stopped || Date.now()<Math.max(this.next,this.pauseUntil)) throw new ConflictException({code:'SIMULATION_RETRY'});
    if (this.running) {
      if (this.reading?.date===date) { await this.running; return; }
      throw new ConflictException({code:'SIMULATION_BUSY_READING'});
    }
    const started=Date.now();
    this.reading={date,control};
    const read=(async()=>{
      let stage: 'CUP_READ'|'REGISTRY'|'LUNDA_READ'|undefined;
      try {
        stage=this.club ? 'LUNDA_READ' : undefined;
        const result=await this.readObservedDay(date,started,page);
        if (this.stopped) return;
        stage=undefined;
        const frame=await this.viva.simulationDay(date);
        stage='CUP_READ';
        const local=await this.local(date);
        stage='REGISTRY';
        if (!this.stopped) {
          if (this.club && Date.now()-started>60000) throw Error('STALE');
          if (!this.registry.ingest(date,frame,local,result.observed) && this.club) throw Error('STALE');
          this.recovered(date);
          const failures=frame.snapshot.rentalFailures;
          if (failures?.panoramic) reportRecheck('simulation',`PANORAMIC_${failures.panoramic}`,started);
          if (failures?.single) reportRecheck('simulation',`SINGLE_${failures.single}`,started);
        }
        this.failures=0;
        return result.quotaRetry;
      } catch (error) {
        const reason: RecheckReason = stage ?? (error instanceof VivaClosureReadError
          ? `CLOSURES_${error.failure}` : `VIVA_${scheduleFailure(error)}`);
        if (!this.stopped) {
          if (reason==='LUNDA_READ') {
            if (this.readFailure(reason,started,error,date) && allowPriority) this.retryDate=date;
          } else reportRecheck('simulation',reason,started);
          this.registry.unavailable(date,started);
        }
        this.next=Date.now()+Math.min(60000,5000*2**Math.min(4,this.failures++));
        throw new ConflictException({code:'SIMULATION_UNAVAILABLE'});
      }
    })().finally(()=>{ this.running=undefined; this.reading=undefined; });
    this.running=read;
    return read;
  }

  async close() {
    this.stopped=true;
    clearInterval(this.timer);
    await this.running?.catch(()=>undefined);
    this.club?.flushCounts?.();
    this.registry.close();
  }
}
