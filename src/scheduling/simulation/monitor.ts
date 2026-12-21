import { ConflictException } from '@nestjs/common';
import { reportRecheck, RecheckReason } from '../recheck-diagnostics';
import { scheduleFailure, VivaClosureReadError, ZavidovoSchedule } from '../../integrations/viva/zavidovo-schedule';
import type { ScheduleOccurrence } from '../scheduling.types';
import { SimulationRegistry, simulationDate } from './registry';

// One bounded read at a time. Never start a second writer or poll Lunda in this mode.
export class SimulationMonitor {
  private timer?: NodeJS.Timeout;
  private running?: Promise<void>;
  private reading?: string;
  private cursor=0;
  private recoveryTurn=true;
  private future=0;
  private stopped=false;
  private failures=0;
  private next=0;

  constructor(readonly registry:SimulationRegistry,private readonly viva:Pick<ZavidovoSchedule,'simulationDay'>,
    private readonly local:(date:string)=>Promise<ScheduleOccurrence[]>) {}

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
    if (this.running || Date.now()<this.next) return;
    const now=Date.now();
    const day=(offset:number)=>new Date(now+10800000+offset*86400000).toISOString().slice(0,10);
    // Keep at least every other turn for normal coverage, even under failures.
    const retry=this.recoveryTurn && this.registry.dueRecovery(day(0));
    this.recoveryTurn=!retry;
    if (retry) { await this.refresh(retry); return; }
    const offset=this.cursor++%5;
    let date=day(offset);
    if (offset===4) {
      // Keep rechecking every tracked future date, even after the operator closes the UI.
      const dates=[...new Set([...Array.from({length:10},(_,i)=>day(i+4)),
        ...this.registry.trackedDates(day(4))])];
      date=dates[this.future++%dates.length];
    }
    await this.refresh(date);
  }

  async refresh(date:string) {
    simulationDate(date);
    const distance=Date.parse(date+'T00:00:00+03:00')-Date.now();
    if (distance< -86400000 || distance>=183*86400000) throw new ConflictException({code:'SIMULATION_DATE'});
    if (this.stopped || Date.now()<this.next) throw new ConflictException({code:'SIMULATION_RETRY'});
    if (this.running) {
      if (this.reading===date) return this.running;
      throw new ConflictException({code:'SIMULATION_BUSY_READING'});
    }
    const started=Date.now();
    this.reading=date;
    this.running=(async()=>{
      let stage: 'CUP_READ'|'REGISTRY'|undefined;
      try {
        const frame=await this.viva.simulationDay(date);
        stage='CUP_READ';
        const local=await this.local(date);
        stage='REGISTRY';
        if (!this.stopped) {
          this.registry.ingest(date,frame,local);
          const failures=frame.snapshot.rentalFailures;
          if (failures?.panoramic) reportRecheck('simulation',`PANORAMIC_${failures.panoramic}`,started);
          if (failures?.single) reportRecheck('simulation',`SINGLE_${failures.single}`,started);
        }
        this.failures=0;
      } catch (error) {
        const reason: RecheckReason = stage ?? (error instanceof VivaClosureReadError
          ? `CLOSURES_${error.failure}` : `VIVA_${scheduleFailure(error)}`);
        if (!this.stopped) {
          reportRecheck('simulation',reason,started);
          this.registry.unavailable(date,started);
        }
        this.next=Date.now()+Math.min(60000,5000*2**Math.min(4,this.failures++));
        throw new ConflictException({code:'SIMULATION_UNAVAILABLE'});
      }
    })().finally(()=>{ this.running=undefined; this.reading=undefined; });
    return this.running;
  }

  async close() {
    this.stopped=true;
    clearInterval(this.timer);
    await this.running?.catch(()=>undefined);
    this.registry.close();
  }
}
