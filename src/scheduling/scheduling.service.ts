import { openCourtOneReview } from './simulation/court-one-review';
import { SimulationMonitor } from './simulation/monitor';
import { parseSimulationCommand, SimulationRegistry } from './simulation/registry';
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Inject,
  Injectable,
  NotFoundException,
  Optional,
  Logger,
  OnModuleDestroy
} from '@nestjs/common';
import { createHash, randomUUID } from 'node:crypto';
import { rememberLunda, lundaReference, lundaProof } from './lunda-reference';
import { hasAdminPermission, getStationScopeForPermission } from '../common/rbac/permissions';
import { RequestUser } from '../common/rbac/request-user.interface';
import { reportRecheck, RecheckReason } from './recheck-diagnostics';
import { scheduleFailure, zavidovoCourts, ZavidovoSchedule, ZavidovoSnapshot } from '../integrations/viva/zavidovo-schedule';
import { assessHold } from './booking-card';
import { ReviewDesk } from './review-desk';
import { PreblockedDesk } from './preblocked-desk';
import { reviewIssues } from './schedule-review';
import { overlaps, vivaGrid } from './viva-grid';
import { blocked, configuredClubs, freeOfLocal, unavailable, Block } from './lunda';
import { MongoSchedulingStore, SCHEDULING_STORE, ScheduleCommitResult, SchedulingStore } from './scheduling.store';
import {
  SCHEDULE_OCCURRENCE_TYPES,
  SCHEDULE_PAYMENT_STATUSES,
  ScheduleCancelInput,
  ScheduleDaySummary,
  ScheduleDayView,
  ScheduleEvent,
  ScheduleEventType,
  ScheduleIdempotencyRecord,
  ScheduleOccurrence,
  ScheduleOccurrenceType,
  ScheduleOccurrenceView,
  SchedulePaymentStatus,
  ScheduleResource,
  ScheduleStation,
  ScheduleUpdateInput,
  ScheduleWriteInput
} from './scheduling.types';

const DEFAULT_STATIONS: ScheduleStation[] = [
  { id: 'Terehovo', name: 'Терехово' },
  { id: 'Lyubertsy', name: 'Люберцы' },
  { id: 'Yasenevo', name: 'Ясенево' },
  { id: 'Nagatinskaya', name: 'Нагатинская' },
  { id: 'NagatinskayaP', name: 'Нагатинская Премиум' },
  { id: 'Skolkovo', name: 'Сколково' },
  { id: 'Sochi', name: 'Сочи' },
  { id: 'seleger', name: 'Селигерская' }
];

const DEFAULT_RESOURCES: ScheduleResource[] = [
  { id: 'court-1', name: 'Корт №1', number: 1 },
  { id: 'court-2', name: 'Корт №2', number: 2 },
  { id: 'court-3', name: 'Корт №3', number: 3 },
  { id: 'court-4', name: 'Корт №4', number: 4 },
  { id: 'court-5', name: 'Открытый корт №5', number: 5 },
  { id: 'court-6', name: 'Открытый корт №6', number: 6 }
];

interface ScheduleConfig {
  stations: ScheduleStation[];
  defaultResources: ScheduleResource[];
  resourcesByStation: Record<string, ScheduleResource[]>;
  workdayStartMinute: number;
  workdayEndMinute: number;
  slotMinutes: number;
  defaultStationId: string;
}

function readBoolean(value: string | undefined): boolean {
  return ['1', 'true', 'yes', 'on'].includes(String(value ?? '').trim().toLowerCase());
}

function readJson<T>(name: string): T | null {
  const raw = String(process.env[name] ?? '').trim();
  if (!raw) return null;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

function normalizeResources(raw: unknown): ScheduleResource[] | null {
  if (!Array.isArray(raw)) return null;
  const result: ScheduleResource[] = [];
  for (let index = 0; index < raw.length; index += 1) {
    const item = raw[index] as Record<string, unknown>;
    if (!item || typeof item !== 'object') continue;
    const id = String(item.id ?? '').trim();
    const name = String(item.name ?? '').trim();
    if (!id || !name) continue;
    result.push({ id, name, number: Number.isFinite(Number(item.number)) ? Number(item.number) : index + 1 });
  }
  return result.length ? result : null;
}

function readConfig(): ScheduleConfig {
  const rawStations = readJson<unknown>('SCHEDULING_STATIONS_JSON');
  const stations: ScheduleStation[] = [];
  if (Array.isArray(rawStations)) {
    for (const item of rawStations) {
      const record = item as Record<string, unknown>;
      const id = String(record?.id ?? '').trim();
      const name = String(record?.name ?? '').trim();
      if (id && name) stations.push({ id, name });
    }
  }
  const defaultResources = normalizeResources(readJson<unknown>('SCHEDULING_COURTS_JSON')) ?? DEFAULT_RESOURCES;
  const rawByStation = readJson<Record<string, unknown>>('SCHEDULING_COURTS_BY_STATION_JSON');
  const resourcesByStation: Record<string, ScheduleResource[]> = {};
  if (rawByStation && typeof rawByStation === 'object' && !Array.isArray(rawByStation)) {
    for (const [stationId, value] of Object.entries(rawByStation)) {
      const resources = normalizeResources(value);
      if (resources) resourcesByStation[stationId] = resources;
    }
  }
  const startHour = Number(process.env.SCHEDULING_WORKDAY_START_HOUR ?? 8);
  const endHour = Number(process.env.SCHEDULING_WORKDAY_END_HOUR ?? 23);
  const startMinute = Number.isFinite(startHour) && startHour >= 0 && startHour < 24 ? Math.round(startHour * 60) : 8 * 60;
  const endMinute = Number.isFinite(endHour) && endHour > 0 && endHour <= 24 ? Math.round(endHour * 60) : 23 * 60;
  return {
    stations: stations.length ? stations : DEFAULT_STATIONS,
    defaultResources,
    resourcesByStation,
    workdayStartMinute: startMinute < endMinute ? startMinute : 8 * 60,
    workdayEndMinute: endMinute > startMinute ? endMinute : 23 * 60,
    slotMinutes: 30,
    defaultStationId: String(process.env.SCHEDULING_DEFAULT_STATION ?? '').trim() || 'Terehovo'
  };
}

function moscowDateString(now = new Date()): string {
  return new Date(now.getTime() + 3 * 60 * 60 * 1000).toISOString().slice(0, 10);
}

function assertDate(value: string): string {
  const date = String(value ?? '').trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) {
    throw new BadRequestException({ code: 'SCHEDULE_DATE_INVALID', message: 'Дата должна быть в формате YYYY-MM-DD' });
  }
  const parsed = new Date(date + 'T00:00:00Z');
  if (Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== date) {
    throw new BadRequestException({ code: 'SCHEDULE_DATE_INVALID', message: 'Некорректная дата' });
  }
  return date;
}

function formatMinutes(value: number): string {
  const hours = Math.floor(value / 60);
  const minutes = value % 60;
  return String(hours).padStart(2, '0') + ':' + String(minutes).padStart(2, '0');
}

function stableStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return '[' + value.map(stableStringify).join(',') + ']';
  const record = value as Record<string, unknown>;
  return '{' + Object.keys(record).sort().map((key) => JSON.stringify(key) + ':' + stableStringify(record[key])).join(',') + '}';
}

function hashRequest(operation: string, payload: unknown): string {
  return createHash('sha256').update(operation + ':' + stableStringify(payload)).digest('hex');
}

// The local cancellation is final for the customer, but the partner may still
// own the interval. A missing row on the daily list does not acknowledge it.
function cancellationHeld(item: ScheduleOccurrence) {
  return item.status === 'CANCELLED' && !!item.lundaSync && item.lundaSync !== 'SYNCED';
}

function occurrenceIssue(occurrence: ScheduleOccurrence): { issue: string | null; issueType: 'payment' | 'roster' | null } {
  if (occurrence.status !== 'CONFIRMED') return { issue: null, issueType: null };
  if (occurrence.type === 'TECHNICAL_CLOSURE') return { issue: null, issueType: null };
  if (
    occurrence.capacity !== null &&
    occurrence.capacity > 0 &&
    occurrence.participants < occurrence.capacity &&
    ['OPEN_GAME', 'GROUP_TRAINING', 'PERSONAL_TRAINING', 'TOURNAMENT'].includes(occurrence.type)
  ) {
    const need = occurrence.capacity - occurrence.participants;
    return { issue: 'Не хватает ' + need + ' уч. из ' + occurrence.capacity, issueType: 'roster' };
  }
  if (occurrence.paymentStatus === 'UNPAID') return { issue: 'Не оплачено', issueType: 'payment' };
  if (occurrence.paymentStatus === 'PARTIAL') return { issue: 'Частичная оплата', issueType: 'payment' };
  return { issue: null, issueType: null };
}

function toView(occurrence: ScheduleOccurrence): ScheduleOccurrenceView {
  return rememberLunda({ ...occurrence, ...occurrenceIssue(occurrence) }, lundaReference(occurrence), lundaProof(occurrence));
}

@Injectable()
export class SchedulingService implements OnModuleDestroy {
  private readonly config = readConfig();
  private mutationQueue: Promise<void> = Promise.resolve();

  private readonly clubs: ReturnType<typeof configuredClubs>;
  private timer?: NodeJS.Timeout;
  private running = false;
  private readonly logger = new Logger('SchedulingService');

  // This in-flight warning is separate from the durable, explicitly requested desk holds.
  private readonly checking = new Set<Block & { date: string; concurrent: boolean }>();
  private readonly vivaPilot: boolean;
  private readonly vivaPrimary: boolean;
  private readonly vivaPublic: boolean;

  constructor(
    @Inject(SCHEDULING_STORE) private readonly store: SchedulingStore,
    @Inject(ZavidovoSchedule) private readonly viva?: ZavidovoSchedule,
    @Optional() @Inject(PreblockedDesk) private readonly preblocked?: PreblockedDesk
  ) {
    const mode = process.env.SCHEDULING_VIVA_ZAVIDOVO?.trim() || 'off';
    if (!['off', 'public', 'review', 'primary'].includes(mode)) throw new Error('SCHEDULE_VIVA_MODE_INVALID');
    this.vivaPilot = mode !== 'off';
    this.vivaPrimary = mode === 'primary';
    this.vivaPublic = mode === 'public';
    this.clubs = configuredClubs(process.env, store.governLunda?.bind(store));
    this.preblocked?.validate(slot => {
      const normalized = this.normalizeOccurrence(slot.stationId, { ...slot, type: 'COURT_RENTAL', title: 'Резерв ЛК2' }, null);
      if (this.clubs.has(slot.stationId) || !this.config.stations.some(item => item.id === slot.stationId) ||
          normalized.date !== slot.date || normalized.courtId !== slot.courtId ||
          normalized.startMinute !== slot.startMinute || normalized.durationMinutes !== slot.durationMinutes) {
        throw new Error('SCHEDULE_DESK_BINDING_INVALID');
      }
    });
    if (this.vivaPilot) {
      const club = this.clubs.get('Zavidovo');
      if (club && (mode !== 'review' || club.mode !== 'observe')) {
        throw new Error('SCHEDULE_ZAVIDOVO_MULTIPLE_OWNERS');
      }
      this.config.resourcesByStation.Zavidovo = zavidovoCourts;
    }
    if (this.vivaPilot || this.clubs.has('Zavidovo')) {
      if (!this.config.stations.some(item => item.id === 'Zavidovo')) {
        this.config.stations = [...this.config.stations, { id: 'Zavidovo', name: 'Завидово' }];
      }
      this.config.resourcesByStation.Zavidovo ??= [DEFAULT_RESOURCES[0]];
    }
    for (const [station, club] of this.clubs) {
      const resources = this.resourcesFor(station);
      if (resources.length !== club.courts.size || resources.some(r => !club.courts.has(r.id)) ||
          new Set(resources.map(r => r.id)).size !== resources.length) {
        throw new Error('SCHEDULING_LUNDA_COURTS_INVALID');
      }
    }
  }

  private simulation?: SimulationMonitor;
  private courtOne?: ReturnType<typeof openCourtOneReview>;

  // Explicit server-side opt-in for the isolated process. Never mounted on an HTTP route.
  enableCourtOneReview(settings: Parameters<typeof openCourtOneReview>[0], transport: typeof fetch) {
    if (this.courtOne || this.stopping || this.desk || this.simulation || this.clubs.size ||
        !this.vivaPilot || this.vivaPrimary || this.vivaPublic || !this.viva || !this.store.governLunda)
      throw Error('COURT_ONE_MODE');
    this.courtOne=openCourtOneReview(settings, {
      viva:this.viva, transport,
      store:{listByDay:this.store.listByDay.bind(this.store), governLunda:this.store.governLunda.bind(this.store)}
    });
    this.courtOne.start();
    return this.courtOne.report;
  }

  // Explicit opt-in only from the isolated review launcher, never from SchedulingModule.
  enableSimulation(file:string) {
    if (!this.desk?.cardsEnabled || this.simulation || !this.viva || this.clubs.size ||
        !this.vivaPilot || this.vivaPrimary || this.vivaPublic || this.stopping) throw Error('SIMULATION_MODE');
    this.simulation=new SimulationMonitor(new SimulationRegistry(file),this.viva,
      date=>this.store.listByDay('Zavidovo',date));
    this.simulation.start();
  }

  // Explicit opt-in from the isolated launcher only. Never reuse the training DB.
  enableObservedReview(deskFile:string, registryFile:string) {
    const club=this.clubs.get('Zavidovo');
    if (!club || this.clubs.size!==1 || club.mode!=='observe' || !this.vivaPilot || this.vivaPrimary ||
      this.vivaPublic || !this.viva || this.stopping || this.desk || this.simulation) throw Error('OBSERVATION_MODE');
    const registry=new SimulationRegistry(registryFile,club.observationBinding);
    try {
      registry.checkDeskFile(deskFile);
      this.startDesk(deskFile,true);
      this.simulation=new SimulationMonitor(registry,this.viva,date=>this.store.listByDay('Zavidovo',date),club);
      this.simulation.start();
    } catch (error) { registry.close(); throw error; }
  }

  async simulate(user:RequestUser,body:unknown,key?:string) {
    const desk=this.deskWriter(user);
    const monitor=this.simulation;
    if (!monitor) throw new NotFoundException({code:'SIMULATION_DISABLED'});
    const command=parseSimulationCommand(body);
    if (this.clubs.size && command.source==='LUNDA') throw new ConflictException({code:'SIMULATION_OBSERVED'});
    const replay=monitor.registry.reserve(user.id,key,command);
    if (replay) return replay;
    if (command.action==='CONFIRM') {
      desk.assertConfirmable(user,command.holdId!,command.cardVersion!,command.date);
      await monitor.refresh(command.date);
      return monitor.registry.confirm(user.id,key,command,desk);
    }
    const removing=command.action==='RETRY' && monitor.registry.removalRetry(user.id,command);
    if (command.action!=='CANCEL' && !removing) {
      try { await monitor.refresh(command.date); }
      catch (error) {
        // A sale in another channel already happened. Retain the fact while Viva is unavailable.
        if (command.action==='RETRY' || command.source!=='LUNDA' || !(error instanceof ConflictException) || this.stopping ||
          (error.getResponse() as {code?:string}).code!=='SIMULATION_UNAVAILABLE') throw error;
      }
    }
    return desk.withHoldSnapshot(command.date,holds=>monitor.registry.execute(user.id,key,command,holds));
  }

  private desk?: ReviewDesk;
  private deskTimer?: NodeJS.Timeout;
  private pendingReview?: Promise<void>;
  private stopping = false;

  enableReviewDesk(file: string) {
    if (this.courtOne || this.desk || !this.vivaPilot || this.vivaPrimary || this.vivaPublic || this.clubs.size || !this.viva)
      throw Error('SCHEDULE_DESK_MODE');
    this.startDesk(file,false);
  }

  private startDesk(file:string,requireCards:boolean) {
    this.desk = new ReviewDesk(file);
    if (requireCards && !this.desk.cardsEnabled) {
      this.desk.close(); this.desk=undefined;
      throw Error('OBSERVATION_CARDS');
    }
    if (this.desk.cardsEnabled) {
      this.deskTimer = setInterval(()=>void this.reviewHeldCourts(),5000);
      this.deskTimer.unref();
    }
  }

  // One bounded, fresh Viva read for all active holds on the oldest due day.
  // This runs independently of the UI, including after an isolated process restart.
  private reviewHeldCourts(priorityDate?: string) {
    if (this.stopping || !this.desk?.cardsEnabled) return;
    if (this.pendingReview) return this.pendingReview;
    const desk = this.desk;
    const monitorStarted = Date.now();
    this.pendingReview = (async()=>{
      const rows = desk.due(priorityDate);
      if (!rows.length) return;
      const date = rows[0].date;
      const started = Date.now();
      let snapshot: ZavidovoSnapshot | undefined;
      let local: ScheduleOccurrenceView[];
      const club=this.clubs.get('Zavidovo');
      let lunda:{available:boolean;busy:Block[]}|undefined;
      let reason:RecheckReason|undefined;
      try {
        snapshot = await this.viva!.day(date,'zavidovo-desk-monitor',true);
        if (club) {
          reason='LUNDA_READ';
          const observed=await club.day(date,[],0,1440,{fresh:true});
          lunda={available:true,busy:observed.busy};
          reason=undefined;
        }
        local = (await this.store.listByDay('Zavidovo',date)).filter(x=>x.status==='CONFIRMED').map(toView);
      } catch (error) {
        if (this.stopping) return;
        const failure: RecheckReason = reason ?? (snapshot ? 'CUP_READ' : `VIVA_${scheduleFailure(error)}`);
        for (const code of desk.reconcile(rows,started,()=> 'UNAVAILABLE',()=>failure)) reportRecheck('hold',code,started);
        return;
      }
      if (this.stopping) return;
      const grid = vivaGrid(zavidovoCourts,local,snapshot,[],false,false,date,lunda);
      const reasons = desk.reconcile(rows,started,s=>assessHold(s,grid,local,lunda),s=>{
        if (grid.stale) return 'STALE';
        if (!grid.closuresVerified) return `CLOSURES_${snapshot.closureFailure ?? 'FAILED'}`;
        return s.courtId==='court-6' ? `SINGLE_${snapshot.rentalFailures?.single ?? 'FAILED'}` :
          `PANORAMIC_${snapshot.rentalFailures?.panoramic ?? 'FAILED'}`;
      });
      for (const reason of reasons) reportRecheck('hold',reason,started);
    })().catch(()=>reportRecheck('hold','DESK',monitorStarted)).finally(()=>{ this.pendingReview=undefined; });
    return this.pendingReview;
  }

  onModuleInit() {
    if (![...this.clubs.values()].some(club => club.mode === 'mirror')) return;
    if (!(this.store instanceof MongoSchedulingStore)) throw new Error('LUNDA_DURABLE_STORE_REQUIRED');
    this.timer = setInterval(() => {
      if (this.running) return;
      this.running = true;
      this.processLunda().catch(() => this.logger.error('LUNDA_STORE_UNAVAILABLE'))
        .finally(() => { this.running = false; });
    }, 2000);
    this.timer.unref();
  }

  async processLunda() {
    const stations = [...this.clubs].filter(([,club]) => club.mode === 'mirror').map(([id]) => id);
    if (!stations.length) return;
    const claim = await this.store.claim(stations, Date.now());
    if (!claim) return;
    const result = await this.clubs.get(claim.stationId)!.reconcile(claim, () => this.store.markSent(claim));
    if (['REVIEW', 'CONFLICT'].includes(result.state) && claim.lundaJob.attempts < 24) {
      // Reconcile delayed responses without ever repeating the write.
      result.due = Date.now() + 300000;
    }
    await this.store.resolveJob(claim, result);
    const message = { station: claim.stationId, occurrence: claim.id, version: claim.version,
      attempt: claim.lundaJob.attempts, status: result.state };
    if (result.state === 'SYNCED') this.logger.log(message);
    else this.logger.warn(message);
  }

  private async checkLunda(input: Block & { date: string; stationId: string }, previous?: ScheduleOccurrence) {
    const club = this.clubs.get(input.stationId);
    if (!club && !previous?.lundaSync) return;
    if (!club || club.mode !== 'mirror' || (previous?.lundaSync && previous.lundaSync !== 'SYNCED')) blocked();
    const snapshot = await club.day(input.date, previous ? [previous] : [],
      this.config.workdayStartMinute, this.config.workdayEndMinute).catch(() => { throw unavailable(); });
    if (snapshot.busy.some(b => b.courtId === input.courtId &&
      b.startMinute < input.startMinute + input.durationMinutes &&
      input.startMinute < b.startMinute + b.durationMinutes)) blocked();
    if (previous?.lundaSync && previous.date === input.date && !snapshot.verified.has(previous.id)) blocked();
  }

  async onModuleDestroy(): Promise<void> {
    clearInterval(this.timer);
    this.stopping = true;
    clearInterval(this.deskTimer);
    await this.courtOne?.close();
    await this.simulation?.close();
    await this.pendingReview;
    this.desk?.close();
    await this.store.close?.();
  }

  private async exclusive<T>(fn: () => Promise<T>): Promise<T> {
    const previous = this.mutationQueue;
    let release!: () => void;
    this.mutationQueue = new Promise<void>((resolve) => {
      release = resolve;
    });
    await previous;
    try {
      return await fn();
    } finally {
      release();
    }
  }

  private resourcesFor(stationId: string): ScheduleResource[] {
    return this.config.resourcesByStation[stationId] ?? this.config.defaultResources;
  }

  private stationName(stationId: string): string {
    return this.config.stations.find((item) => item.id === stationId)?.name ?? stationId;
  }

  private stationAllowed(user: RequestUser | undefined, stationId: string, permission: string): boolean {
    if (!user || !hasAdminPermission(user.permissions, permission)) return false;
    const scope = getStationScopeForPermission(user, permission);
    return scope === null || scope.includes(stationId);
  }

  private assertStationPermission(
    user: RequestUser | undefined,
    stationId: string,
    permission: string
  ): void {
    if (!user) throw new ForbiddenException({ code: 'SCHEDULE_FORBIDDEN', message: 'Нет доступа к расписанию' });
    if (!this.stationAllowed(user, stationId, permission)) {
      throw new ForbiddenException({
        code: 'SCHEDULE_STATION_FORBIDDEN',
        message: 'Нет доступа к расписанию этой станции'
      });
    }
  }

  private stationsFor(user: RequestUser | undefined): ScheduleStation[] {
    if (!user) return [];
    const scope = getStationScopeForPermission(user, 'schedule:read');
    if (scope === null) return this.config.stations.slice();
    const known = new Map(this.config.stations.map((item) => [item.id, item.name]));
    return scope.map((id) => ({ id, name: known.get(id) ?? id }));
  }

  private resolveStationId(user: RequestUser | undefined, requested?: string): string {
    const raw = String(requested ?? '').trim();
    const allowed = new Set(this.stationsFor(user).map((item) => item.id));
    const fallback = this.config.defaultStationId;
    const stationId = raw || (allowed.has(fallback) ? fallback : Array.from(allowed)[0] || fallback);
    if (!stationId) {
      throw new BadRequestException({ code: 'SCHEDULE_STATION_REQUIRED', message: 'Выберите станцию' });
    }
    if (this.vivaPilot && stationId.toLowerCase() === 'zavidovo' && stationId !== 'Zavidovo') {
      throw new BadRequestException({ code: 'SCHEDULE_STATION_INVALID', message: 'Выберите Завидово из списка станций' });
    }
    if (this.preblocked && stationId.toLowerCase() === 'yasenevo' && stationId !== 'Yasenevo') {
      throw new BadRequestException({ code: 'SCHEDULE_STATION_INVALID', message: 'Выберите Ясенево из списка станций' });
    }
    if (!this.stationAllowed(user, stationId, 'schedule:read')) {
      throw new ForbiddenException({
        code: 'SCHEDULE_STATION_FORBIDDEN',
        message: 'Нет доступа к расписанию этой станции'
      });
    }
    return stationId;
  }

  private assertCupWriter(stationId: string) {
    if (!this.vivaPilot) return;
    if (stationId.trim().toLowerCase() === 'zavidovo') {
      throw new ConflictException({
        code: 'SCHEDULE_VIVA_PRIMARY', message: 'Запись и изменения в Завидово подтверждает только Viva.'
      });
    }
  }

  private assertDeskSession(user: RequestUser | undefined) {
    if (!user?.id?.trim() || user.id === 'anonymous' || user.authSource !== 'token' || user.storedRightsConfirmed === false)
      throw new ForbiddenException({code:'SCHEDULE_DESK_SESSION',message:'Требуется активная сессия ЦУП'});
  }

  private deskWriter(user: RequestUser) {
    if (!this.desk) throw new NotFoundException({code:'SCHEDULE_DESK_DISABLED'});
    this.assertDeskSession(user);
    this.assertStationPermission(user,'Zavidovo','schedule:read');
    this.assertStationPermission(user,'Zavidovo','schedule:write');
    return this.desk;
  }

  async hold(user: RequestUser, input: unknown, key?: string) {
    const desk = this.deskWriter(user);
    const dto = input as Record<string,unknown>;
    if (!dto || typeof dto !== 'object' || Object.keys(dto).length !== 5 || dto.stationId !== 'Zavidovo' ||
        typeof dto.date !== 'string' || typeof dto.courtId !== 'string' ||
        typeof dto.startMinute !== 'number' || typeof dto.durationMinutes !== 'number' ||
        ![60,90,120].includes(dto.durationMinutes))
      throw new BadRequestException({code:'SCHEDULE_HOLD_INVALID',message:'Выберите корт и 60, 90 или 120 минут'});
    const s = this.checkedSlot(user,dto.stationId,dto.date,dto.courtId,String(dto.startMinute),String(dto.durationMinutes));
    return desk.acquire(user,s,key, async () => {
      const result = await this.inspectSlot(user,s,false);
      return {outcome:result.outcome,checkedAt:result.reply.checkedAt};
    });
  }

  card(user: RequestUser, id: string) {
    return this.deskWriter(user).card(user,id);
  }

  saveCard(user: RequestUser, id: string, input: unknown, key?: string) {
    return this.deskWriter(user).saveCard(user,id,input,key);
  }

  releaseHold(user: RequestUser, id: string, key?: string) {
    const desk = this.deskWriter(user);
    if (!/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(id)) throw new BadRequestException({code:'SCHEDULE_HOLD_INVALID'});
    return desk.release(user,id,key);
  }

  private checkedSlot(user: RequestUser | undefined, stationId: string, date: string,
    courtId: string, start: string, duration: string) {
    this.assertStationPermission(user, stationId, 'schedule:read');
    if (!this.vivaPilot || stationId !== 'Zavidovo') {
      throw new NotFoundException({ code: 'SCHEDULE_VIVA_DISABLED', message: 'Сверка недоступна' });
    }
    if (typeof date !== 'string' || !date || !zavidovoCourts.some(r => r.id === courtId) ||
        ![start, duration].every(v => typeof v === 'string' && /^\d{1,4}$/.test(v))) {
      throw new BadRequestException({ code: 'SCHEDULE_INTERVAL_INVALID', message: 'Укажите дату, корт и время' });
    }
    const interval = { courtId, startMinute: Number(start), durationMinutes: Number(duration) };
    const { startMinute, durationMinutes } = interval;
    if (startMinute % 30 || durationMinutes % 30 || durationMinutes < 30 ||
        startMinute < 660 || startMinute + durationMinutes > 1380) {
      throw new BadRequestException({ code: 'SCHEDULE_INTERVAL_INVALID', message: 'Выберите время с 11:00 до 23:00 по Москве с шагом 30 минут' });
    }
    if (this.desk) this.assertDeskSession(user);
    return {...interval,date:assertDate(date)};
  }

  async checkInterval(
    user: RequestUser | undefined, stationId: string, date: string, courtId: string,
    start: string, duration: string
  ) {
    const slot = this.checkedSlot(user,stationId,date,courtId,start,duration);
    const {reply,outcome} = await this.inspectSlot(user!,slot,true);
    if (this.desk?.check(user!,slot,outcome)) {
      return {...reply,status:'BUSY',offered:false,reason:undefined,held:true,
        sources:Array.from(new Set([...reply.sources,'CUP']))};
    }
    return reply;
  }

  private async inspectSlot(user: RequestUser, interval: Block & { date:string }, advisory: boolean) {
    const {courtId,startMinute,durationMinutes} = interval;
    const check = { ...interval, concurrent: false };
    if (advisory && !this.vivaPrimary && !this.vivaPublic) {
      for (const other of this.checking) {
        if (check.date === other.date && overlaps(other, check)) other.concurrent = check.concurrent = true;
      }
      // Never retain an unbounded queue during a slow provider call.
      if (this.checking.size < 128) this.checking.add(check);
      else check.concurrent = true;
    }
    let result: ScheduleDayView;
    try {
      result = await this.getDay(user, 'Zavidovo', check.date, true);
    } catch (error) {
      if (advisory) this.desk?.check(user,interval,'UNAVAILABLE');
      throw error;
    } finally {
      this.checking.delete(check);
    }
    const grid = result.viva!;
    const sources: string[] = [];
    if (result.occurrences.some(item => overlaps(item, interval))) sources.push('CUP');
    if ([...grid.busy, ...grid.conflicts].some(item => overlaps(item, interval))) sources.push('VIVA');
    const remote = result.lunda?.busy.filter(item => overlaps(item, interval)) ?? [];
    if (remote.length) sources.push('LUNDA');
    const closed = remote.some(item => item.technical) ||
      result.occurrences.some(item => item.type === 'TECHNICAL_CLOSURE' && overlaps(item, interval)) ||
      grid.conflicts.some(item => item.closed && overlaps(item, interval)) ||
      grid.busy.some(item => item.kind === 'closure' && overlaps(item, interval));
    const offered = !check.concurrent && [...grid.rentalStarts, ...grid.reviewStarts].some(item => item.courtId === courtId && item.startMinute === startMinute &&
      item.durationMinutes >= durationMinutes);
    const status = sources.length ? 'BUSY' : grid.mode === 'primary' && grid.available && offered ? 'NO_OVERLAP' : 'UNVERIFIED';
    const reason = status !== 'UNVERIFIED' ? undefined :
      check.concurrent || !grid.available || !grid.closuresVerified || grid.unverifiedCourts.includes(courtId) ||
      Date.parse(check.date + 'T00:00:00+03:00') + startMinute * 60000 <= Date.now() ? 'UNAVAILABLE' :
      offered ? 'REVIEW' : 'NOT_OFFERED';
    const outcome = closed ? 'CLOSED' : sources.length ? 'BUSY' : check.concurrent ? 'CONCURRENT' :
      reason === 'REVIEW' && offered ? 'OFFER' : reason === 'NOT_OFFERED' ? 'NOT_OFFERED' : 'UNAVAILABLE';
    const reply = { status, sources, checkedAt: grid.checkedAt, reserved: false, reason, closed,
      ...(result.reviewIssues ? { lundaCoverage: !result.lunda ? 'NOT_CONNECTED' :
        result.lunda.available ? 'OBSERVED' : 'UNAVAILABLE' } : {}),
      ...(check.concurrent ? { concurrentCheck: true } : {}), offered: !sources.length && offered };
    return {reply,outcome} as const;
  }

  async getDay(
    user: RequestUser | undefined,
    stationIdInput?: string,
    dateInput?: string,
    fresh = false,
    deskStaff?: () => Promise<RequestUser>
  ): Promise<ScheduleDayView> {
    const stationId = this.resolveStationId(user, stationIdInput);
    const date = assertDate(dateInput || moscowDateString());
    const resources = this.resourcesFor(stationId);
    const pilot = this.vivaPilot && stationId === 'Zavidovo';
    if (pilot && this.desk) this.assertDeskSession(user);
    const club = this.clubs.get(stationId);
    // Compare independent snapshots. Never infer ownership from a matching time or externalId.
    const [initial, upcomingDays, external, observed] = await Promise.all([
      pilot && fresh ? null : this.store.listByDay(stationId, date),
      pilot ? this.store.upcomingDays(stationId, moscowDateString()) : [],
      pilot && this.viva ? this.viva.day(date, user!.id, fresh, this.vivaPublic).catch(() => {
        this.logger.warn('VIVA_SCHEDULE_UNAVAILABLE');
        return null;
      }) : null,
      pilot && club ? club.day(date, [], 0, 1440, { fresh }).catch(() => {
        this.logger.warn('LUNDA_SCHEDULE_UNAVAILABLE');
        return null;
      }) : null
    ]);
    // A local booking may arrive while the providers are reading. A check is still not a hold.
    const stored = initial ?? await this.store.listByDay(stationId, date);
    const active = stored
      .filter((item) => item.status === 'CONFIRMED')
      .map(toView)
      .sort((a, b) => {
        const courtA = resources.findIndex((resource) => resource.id === a.courtId);
        const courtB = resources.findIndex((resource) => resource.id === b.courtId);
        return courtA - courtB || a.startMinute - b.startMinute;
      });
    let lunda: ScheduleDayView['lunda'];
    if (pilot && club) {
      const busy = observed?.busy ?? [];
      const intersections: NonNullable<ScheduleDayView['lunda']>['intersections'] = [];
      for (const [source, items] of [
        ['CUP', active], ['VIVA', [...(external?.slots ?? []), ...(external?.closures ?? [])]]
      ] as const) {
        for (const block of busy) for (const item of items) {
          if (!overlaps(block, item)) continue;
          const startMinute = Math.max(block.startMinute, item.startMinute);
          const end = Math.min(block.startMinute + block.durationMinutes, item.startMinute + item.durationMinutes);
          intersections.push({ source, courtId: block.courtId, startMinute, durationMinutes: end - startMinute });
        }
      }
      lunda = { mode: 'observe', available: !!observed, pending: 0, review: intersections.length, busy, intersections };
    } else if (club) {
      const snapshot = await club.day(date, active, this.config.workdayStartMinute,
        this.config.workdayEndMinute).catch(() => null);
      for (const item of active) {
        if (snapshot && item.lundaSync === 'SYNCED' && !snapshot.verified.has(item.id)) item.lundaSync = 'REVIEW';
        if (snapshot?.busy.some(b => b.courtId === item.courtId &&
          b.startMinute < item.startMinute + item.durationMinutes &&
          item.startMinute < b.startMinute + b.durationMinutes)) item.lundaSync = 'CONFLICT';
      }
      const held = stored.filter(cancellationHeld).map(({ courtId, startMinute, durationMinutes }) =>
        ({ courtId, startMinute, durationMinutes, technical: true }));
      lunda = {
        mode: club.mode, available: Boolean(snapshot),
        pending: stored.filter(item => item.lundaSync === 'PENDING').length,
        review: [...active, ...stored.filter(o => o.status === 'CANCELLED' && o.lundaSync)]
          .filter(o => !o.lundaSync || ['REVIEW','CONFLICT'].includes(o.lundaSync)).length,
        busy: freeOfLocal([...(snapshot?.busy ?? []), ...held], active)
      };
    }
    const viva = pilot ? vivaGrid(resources, active, external, upcomingDays, this.vivaPrimary, this.vivaPublic, date, lunda) : undefined;
    const writable = !pilot && (!lunda || (lunda.mode === 'mirror' && lunda.available));
    const busy = viva ? viva.busy.map(item => ({ ...item, technical: item.kind === 'closure' })) : lunda?.busy;
    if (viva && lunda && busy) {
      // Only the summary needs disjoint minutes. Keep both full cards for inspection and checks.
      busy.push(...freeOfLocal(lunda.busy, [...active, ...busy]));
    }
    const start = pilot ? 660 : this.config.workdayStartMinute;
    const end = pilot ? 1380 : this.config.workdayEndMinute;
    // A disconnected mirror cannot certify the release of pending cancellations.
    if (!club && stored.some(cancellationHeld)) throw unavailable();
    let operator: RequestUser | undefined;
    if (this.preblocked && stationId === 'Yasenevo' && deskStaff) {
      operator = await deskStaff();
      this.assertStationPermission(operator, stationId, 'schedule:read');
    }
    const deskDay = this.preblocked?.day(stationId, date, active, operator);
    const deskWindows = deskDay?.windows ?? [];
    const deskBusy = deskWindows.filter(w => w.state !== 'AVAILABLE').map(w =>
      ({ ...w, technical: w.state === 'CLOSED' || w.state === 'CONFLICT' }));
    const summary = this.buildSummary(date, resources, active, [...(busy ?? []), ...deskBusy], start, end);
    summary.attentionCount += deskDay?.conflicts ?? 0;
    if (lunda && !lunda.available) summary.freeWindowCount = 0;
    if (viva) {
      const last = new Map<string, number>();
      summary.freeWindowCount = 0;
      for (const start of viva.rentalStarts) {
        if (start.durationMinutes < 60) continue;
        if (last.get(start.courtId) !== start.startMinute - 30) summary.freeWindowCount++;
        last.set(start.courtId, start.startMinute);
      }
    }
    if (viva && lunda) summary.attentionCount += lunda.review + (lunda.available ? 0 : 1);
    if (viva) summary.attentionCount += viva.offerConflicts.length +
      (viva.coverage === 'admin' && !viva.closuresVerified ? 1 : 0) +
      active.filter(i => i.vivaOverlap && !i.issue).length +
      viva.conflicts.filter(i => i.sources[0] === 'VIVA').length;
    const intervals = [...active, ...(busy ?? [])];
    // Fresh checks and hold commands arbitrate again under the desk transaction.
    const desk = pilot && this.desk && !fresh
      ? this.desk.view(user!,date,this.stationAllowed(user,stationId,'schedule:write')) : undefined;
    if (desk && viva) {
      let changed = false;
      for (const h of desk.holds) {
        if (!h.availability) continue;
        const observed = assessHold(h,viva,active,lunda);
        if (observed !== h.availability) {
          changed = true;
          // A tentative change may remove availability, never clear a warning.
          if (observed !== 'OFFER') {
            h.availability = observed;
            h.checkedAt = 0;
          }
        }
      }
      if (changed) void this.reviewHeldCourts(date);
      for (const offer of viva.reviewStarts) {
        for (const h of desk.holds) {
          if (overlaps(offer,h)) offer.durationMinutes = Math.max(0,h.startMinute-offer.startMinute);
        }
      }
      viva.reviewStarts = viva.reviewStarts.filter(r => r.durationMinutes >= 30);
    }
    const issues = viva?.mode==='review' && viva.coverage==='admin' ? reviewIssues(viva,active,lunda) : undefined;
    for (const h of desk?.holds ?? []) {
      if (h.availability && h.availability!=='OFFER') issues?.push({kind:'hold',availability:h.availability,
        courtId:h.courtId,startMinute:h.startMinute,durationMinutes:h.durationMinutes});
    }
    const stations = this.stationsFor(user);
    if (!stations.some((item) => item.id === stationId)) {
      stations.push({ id: stationId, name: this.stationName(stationId) });
    }
    return {
      stationId,
      stationName: this.stationName(stationId),
      stations,
      date,
      timezone: 'Europe/Moscow',
      workday: {
        startMinute: pilot ? Math.min(start, ...intervals.map(i => Math.floor(i.startMinute / 60) * 60)) : start,
        endMinute: pilot ? Math.max(end, ...intervals.map(i => Math.ceil((i.startMinute + i.durationMinutes) / 60) * 60)) : end,
        slotMinutes: this.config.slotMinutes
      },
      resources,
      occurrences: active,
      ...(deskWindows.length ? { deskWindows } : {}),
      ...(desk ? {desk} : {}),
      ...(desk?.canHold && this.simulation ? {simulation:this.simulation.registry.view(date,user!.id)} : {}),
      ...(lunda ? { lunda } : {}),
      ...(viva ? { viva } : {}),
      ...(issues ? {reviewIssues:issues} : {}),
      summary,
      permissions: {
        read: this.stationAllowed(user, stationId, 'schedule:read'),
        write: writable && this.stationAllowed(user, stationId, 'schedule:write'),
        cancel: writable && this.stationAllowed(user, stationId, 'schedule:cancel')
      },
      serverTime: new Date().toISOString()
    };
  }

  private buildSummary(
    date: string,
    resources: ScheduleResource[],
    occurrences: ScheduleOccurrenceView[],
    busy: Block[] = [],
    startOfDay = this.config.workdayStartMinute,
    endOfDay = this.config.workdayEndMinute
  ): ScheduleDaySummary {
    const dayMinutes = Math.max(0, endOfDay - startOfDay);
    const minutes = (item: Block) => Math.max(0, Math.min(endOfDay, item.startMinute + item.durationMinutes)
      - Math.max(startOfDay, item.startMinute));
    let closureMinutes = 0;
    let occupiedMinutes = 0;
    for (const block of busy) {
      if (block.technical) closureMinutes += minutes(block);
      else occupiedMinutes += minutes(block);
    }
    let payment = 0;
    let roster = 0;
    for (const occurrence of occurrences) {
      if (occurrence.type === 'TECHNICAL_CLOSURE') {
        closureMinutes += minutes(occurrence);
      } else {
        occupiedMinutes += minutes(occurrence);
      }
      if (occurrence.issueType === 'payment') payment += 1;
      if (occurrence.issueType === 'roster') roster += 1;
    }
    const sellableMinutes = Math.max(0, resources.length * dayMinutes - closureMinutes);
    let freeWindowCount = 0;
    for (const resource of resources) {
      const items = [...occurrences, ...busy]
        .filter((item) => item.courtId === resource.id)
        .map((item) => [item.startMinute, item.startMinute + item.durationMinutes] as [number, number])
        .sort((a, b) => a[0] - b[0]);
      let cursor = startOfDay;
      for (const [start, end] of items) {
        if (start >= endOfDay) break;
        if (start - cursor >= 60) freeWindowCount += 1;
        cursor = Math.max(cursor, end);
      }
      if (endOfDay - cursor >= 60) freeWindowCount += 1;
    }
    return {
      date,
      loadPercent: sellableMinutes > 0 ? Math.round((occupiedMinutes / sellableMinutes) * 100) : 0,
      occupiedMinutes,
      sellableMinutes,
      freeWindowCount,
      attentionCount: payment + roster,
      attention: { payment, roster },
      occurrenceCount: occurrences.length
    };
  }

  private async requireIdempotency(
    user: RequestUser,
    idempotencyKey: string | undefined,
    operation: string,
    payload: unknown
  ): Promise<{ hash: string; key: string } | { replay: unknown }> {
    const key = String(idempotencyKey ?? '').trim();
    if (!key || key.length > 200 || key.startsWith('lk2desk.')) {
      throw new BadRequestException({
        code: 'IDEMPOTENCY_KEY_REQUIRED',
        message: 'Требуется заголовок Idempotency-Key'
      });
    }
    const hash = hashRequest(operation, payload);
    const existing = await this.store.findIdempotency(user.id, key);
    if (existing) {
      if (existing.requestHash !== hash) {
        throw new ConflictException({
          code: 'IDEMPOTENCY_KEY_REUSED',
          message: 'Idempotency-Key уже использован для другой команды'
        });
      }
      const replay = existing.result as ScheduleOccurrence;
      this.assertStationPermission(user, replay.stationId, operation.startsWith('cancel:') ? 'schedule:cancel' : 'schedule:write');
      return { replay: existing.result };
    }
    return { hash, key };
  }

  private idempotencyReplay(existing: ScheduleIdempotencyRecord, hash: string): unknown {
    if (existing.requestHash !== hash) {
      throw new ConflictException({
        code: 'IDEMPOTENCY_KEY_REUSED',
        message: 'Idempotency-Key уже использован для другой команды'
      });
    }
    return existing.result;
  }

  private buildIdempotencyRecord(
    actorId: string,
    key: string,
    hash: string,
    result: unknown,
    createdAt: string
  ): ScheduleIdempotencyRecord {
    return { actorId, key, requestHash: hash, result, createdAt };
  }

  private async finishCommit(
    outcome: ScheduleCommitResult,
    hash: string
  ): Promise<ScheduleOccurrenceView> {
    if (outcome.status === 'version_conflict') {
      throw new ConflictException({
        code: 'SCHEDULE_VERSION_CONFLICT',
        message: 'Событие уже изменено другим сотрудником'
      });
    }
    if (outcome.status === 'replayed') {
      return this.idempotencyReplay(outcome.existing, hash) as ScheduleOccurrenceView;
    }
    return outcome.result as ScheduleOccurrenceView;
  }

  private normalizeOccurrence(
    stationId: string,
    input: ScheduleWriteInput | (ScheduleUpdateInput & { stationId?: string }),
    base: ScheduleOccurrence | null
  ): Omit<ScheduleOccurrence, 'id' | 'version' | 'createdAt' | 'updatedAt' | 'createdBy' | 'updatedBy' | 'source' | 'status' | 'cancellationReason'> {
    const type = (input.type ?? base?.type) as ScheduleOccurrenceType | undefined;
    if (!type || !SCHEDULE_OCCURRENCE_TYPES.includes(type)) {
      throw new BadRequestException({ code: 'SCHEDULE_TYPE_INVALID', message: 'Неизвестный тип события' });
    }
    const title = String(input.title ?? base?.title ?? '').trim();
    if (!title || title.length > 200) {
      throw new BadRequestException({ code: 'SCHEDULE_TITLE_INVALID', message: 'Укажите название события (до 200 символов)' });
    }
    const date = assertDate(String(input.date ?? base?.date ?? ''));
    const courtId = String(input.courtId ?? base?.courtId ?? '').trim();
    const resources = this.resourcesFor(stationId);
    if (!resources.some((resource) => resource.id === courtId)) {
      throw new BadRequestException({ code: 'SCHEDULE_COURT_UNKNOWN', message: 'Корт не найден на станции' });
    }
    const startMinute = Number(input.startMinute ?? base?.startMinute);
    const durationMinutes = Number(input.durationMinutes ?? base?.durationMinutes);
    if (!Number.isInteger(startMinute) || !Number.isInteger(durationMinutes)) {
      throw new BadRequestException({ code: 'SCHEDULE_TIME_INVALID', message: 'Время должно быть указано в минутах' });
    }
    if (startMinute % this.config.slotMinutes !== 0 || durationMinutes % this.config.slotMinutes !== 0) {
      throw new BadRequestException({ code: 'SCHEDULE_TIME_GRID_INVALID', message: 'Время и длительность должны быть кратны 30 минутам' });
    }
    if (durationMinutes < this.config.slotMinutes || durationMinutes > 12 * 60) {
      throw new BadRequestException({ code: 'SCHEDULE_DURATION_INVALID', message: 'Некорректная длительность события' });
    }
    if (
      startMinute < this.config.workdayStartMinute ||
      startMinute + durationMinutes > this.config.workdayEndMinute
    ) {
      throw new BadRequestException({ code: 'SCHEDULE_OUTSIDE_WORKDAY', message: 'Событие выходит за пределы рабочего дня' });
    }
    const meta = input.meta !== undefined ? input.meta : base?.meta ?? null;
    const notes = input.notes !== undefined ? input.notes : base?.notes ?? null;
    if (meta !== null && (typeof meta !== 'string' || meta.trim().length > 240)) {
      throw new BadRequestException({ code: 'SCHEDULE_META_INVALID', message: 'Краткое описание должно быть до 240 символов' });
    }
    if (notes !== null && (typeof notes !== 'string' || notes.length > 2000)) {
      throw new BadRequestException({ code: 'SCHEDULE_NOTES_INVALID', message: 'Комментарий должен быть до 2000 символов' });
    }
    const rawPayment = input.paymentStatus !== undefined ? input.paymentStatus : base?.paymentStatus ?? 'UNPAID';
    if (!SCHEDULE_PAYMENT_STATUSES.includes(rawPayment as SchedulePaymentStatus)) {
      throw new BadRequestException({ code: 'SCHEDULE_PAYMENT_STATUS_INVALID', message: 'Неизвестный статус оплаты' });
    }
    let paymentStatus = rawPayment as SchedulePaymentStatus;
    let capacity = input.capacity !== undefined ? input.capacity : base?.capacity ?? null;
    let participants = input.participants !== undefined ? Number(input.participants) : base?.participants ?? 0;
    if (type === 'TECHNICAL_CLOSURE') {
      paymentStatus = 'FREE';
      capacity = null;
      participants = 0;
    } else {
      if (paymentStatus === 'FREE') {
        throw new BadRequestException({ code: 'SCHEDULE_PAYMENT_STATUS_INVALID', message: 'Бесплатный статус доступен только техническому закрытию' });
      }
      if (capacity !== null) {
        if (!Number.isInteger(capacity) || capacity < 0 || capacity > 200) {
          throw new BadRequestException({ code: 'SCHEDULE_CAPACITY_INVALID', message: 'Вместимость должна быть от 0 до 200' });
        }
      }
      if (!Number.isInteger(participants) || participants < 0 || participants > 200) {
        throw new BadRequestException({ code: 'SCHEDULE_PARTICIPANTS_INVALID', message: 'Число участников должно быть от 0 до 200' });
      }
      if (capacity !== null && participants > capacity) {
        throw new BadRequestException({ code: 'SCHEDULE_CAPACITY_EXCEEDED', message: 'Участников больше вместимости' });
      }
    }
    return {
      stationId,
      date,
      courtId,
      startMinute,
      durationMinutes,
      type,
      title,
      meta: meta === null ? null : String(meta).trim() || null,
      paymentStatus,
      capacity,
      participants,
      notes: notes === null ? null : String(notes).trim() || null
    };
  }

  private async assertNoConflict(
    stationId: string,
    date: string,
    courtId: string,
    startMinute: number,
    durationMinutes: number,
    excludeId?: string
  ): Promise<void> {
    const day = await this.store.listByDay(stationId, date);
    const end = startMinute + durationMinutes;
    const conflict = day.find(
      (item) =>
        item.id !== excludeId &&
        (item.status === 'CONFIRMED' || cancellationHeld(item)) &&
        item.courtId === courtId &&
        item.startMinute < end &&
        item.startMinute + item.durationMinutes > startMinute
    );
    if (conflict) {
      if (cancellationHeld(conflict)) blocked();
      throw new ConflictException({
        code: 'SCHEDULE_RESOURCE_CONFLICT',
        message:
          'Слот уже занят: ' +
          conflict.title +
          ' (' +
          formatMinutes(conflict.startMinute) +
          '–' +
          formatMinutes(conflict.startMinute + conflict.durationMinutes) +
          ')',
        conflict: {
          id: conflict.id,
          title: conflict.title,
          courtId: conflict.courtId,
          startMinute: conflict.startMinute,
          durationMinutes: conflict.durationMinutes
        }
      });
    }
  }

  async holdPreblocked(input: ScheduleWriteInput, poolVersion: number, user?: RequestUser, key?: string,
    deskStaff?: () => Promise<RequestUser>) {
    if (!user) throw new ForbiddenException({ code: 'SCHEDULE_FORBIDDEN', message: 'Нет доступа к расписанию' });
    this.assertStationPermission(user, input.stationId, 'schedule:write');
    if (!this.preblocked || input.stationId !== 'Yasenevo') {
      throw new ConflictException({ code: 'SCHEDULE_DESK_CONFLICT', message: 'Окно ЛК2 недоступно' });
    }
    const slot = this.normalizeOccurrence(input.stationId, input, null);
    // Legacy orders can veto the handoff. Only LK2 arbitrates capacity and replays.
    const refresh = async () => {
      if (!deskStaff) {
        throw new ForbiddenException({ code: 'SCHEDULE_DESK_FORBIDDEN', message: 'Не подтверждены права сотрудника' });
      }
      const current = await deskStaff();
      this.assertStationPermission(current, input.stationId, 'schedule:write');
      return current;
    };
    return this.preblocked.hold(input, poolVersion, await refresh(), key, () =>
      this.assertNoConflict(slot.stationId, slot.date, slot.courtId, slot.startMinute, slot.durationMinutes), refresh);
  }

  async create(
    input: ScheduleWriteInput,
    user: RequestUser | undefined,
    idempotencyKey?: string
  ): Promise<ScheduleOccurrenceView> {
    if (!user) throw new ForbiddenException({ code: 'SCHEDULE_FORBIDDEN', message: 'Нет доступа к расписанию' });
    const idem = await this.requireIdempotency(user, idempotencyKey, 'create', input);
    if ('replay' in idem) return idem.replay as ScheduleOccurrenceView;
    const stationId = String(input.stationId ?? '').trim();
    if (!stationId) {
      throw new BadRequestException({ code: 'SCHEDULE_STATION_REQUIRED', message: 'Выберите станцию' });
    }
    this.assertStationPermission(user, stationId, 'schedule:write');
    this.assertCupWriter(stationId);
    const normalized = this.normalizeOccurrence(stationId, input, null);
    this.preblocked?.assertLocal(normalized);
    await this.checkLunda(normalized);
    return this.exclusive(async () => {
      return this.store.withDayLocks([stationId + ':' + normalized.date], async () => {
        const existing = await this.store.findIdempotency(user.id, idem.key);
        if (existing) return this.idempotencyReplay(existing, idem.hash) as ScheduleOccurrenceView;
        await this.assertNoConflict(
          stationId,
          normalized.date,
          normalized.courtId,
          normalized.startMinute,
          normalized.durationMinutes
        );
        const now = new Date().toISOString();
        const occurrence: ScheduleOccurrence = {
          ...normalized,
          id: randomUUID(),
          status: 'CONFIRMED',
          cancellationReason: null,
          source: 'CUP',
          version: 1,
          createdAt: now,
          updatedAt: now,
          createdBy: user.id,
          updatedBy: user.id
        };
        const job = this.clubs.get(stationId)?.job(occurrence);
        if (job) occurrence.lundaSync = 'PENDING';
        const view = toView(occurrence);
        const event = this.buildEvent(
          occurrence,
          'CREATED',
          user.id,
          now,
          'Создано событие',
          null,
          occurrence
        );
        const outcome = await this.store.commit({
          actorId: user.id,
          key: idem.key,
          requestHash: idem.hash,
          write: { kind: 'insert', occurrence },
          event,
          job,
          idempotency: this.buildIdempotencyRecord(user.id, idem.key, idem.hash, view, now)
        });
        return this.finishCommit(outcome, idem.hash);
      });
    });
  }

  async update(
    id: string,
    input: ScheduleUpdateInput,
    user: RequestUser | undefined,
    idempotencyKey?: string
  ): Promise<ScheduleOccurrenceView> {
    if (!user) throw new ForbiddenException({ code: 'SCHEDULE_FORBIDDEN', message: 'Нет доступа к расписанию' });
    const idem = await this.requireIdempotency(user, idempotencyKey, 'update:' + id, { id, input });
    if ('replay' in idem) return idem.replay as ScheduleOccurrenceView;
    const initial = await this.store.getById(id);
    if (!initial) throw new NotFoundException({ code: 'SCHEDULE_OCCURRENCE_NOT_FOUND', message: 'Событие не найдено' });
    this.assertStationPermission(user, initial.stationId, 'schedule:write');
    this.assertCupWriter(initial.stationId);
    if (initial.status === 'CANCELLED') {
      throw new ConflictException({ code: 'SCHEDULE_OCCURRENCE_CANCELLED', message: 'Отменённое событие нельзя изменить' });
    }
    const targetDate = input.date !== undefined ? assertDate(String(input.date)) : initial.date;
    const lockKeys = [initial.stationId + ':' + initial.date];
    if (targetDate !== initial.date) lockKeys.push(initial.stationId + ':' + targetDate);
    if (this.clubs.has(initial.stationId) || initial.lundaSync) {
      if (input.expectedVersion !== initial.version) {
        throw new ConflictException({ code: 'SCHEDULE_VERSION_CONFLICT', message: 'Событие уже изменено' });
      }
      await this.checkLunda(this.normalizeOccurrence(initial.stationId, input, initial), initial);
    }
    return this.exclusive(async () => {
      return this.store.withDayLocks(lockKeys, async () => {
        const existing = await this.store.findIdempotency(user.id, idem.key);
        if (existing) return this.idempotencyReplay(existing, idem.hash) as ScheduleOccurrenceView;
        const current = await this.store.getById(id);
        if (!current) throw new NotFoundException({ code: 'SCHEDULE_OCCURRENCE_NOT_FOUND', message: 'Событие не найдено' });
        this.assertStationPermission(user, current.stationId, 'schedule:write');
        this.assertCupWriter(current.stationId);
        if (current.status === 'CANCELLED') {
          throw new ConflictException({ code: 'SCHEDULE_OCCURRENCE_CANCELLED', message: 'Отменённое событие нельзя изменить' });
        }
        if (!Number.isInteger(input.expectedVersion) || input.expectedVersion !== current.version) {
          throw new ConflictException({
            code: 'SCHEDULE_VERSION_CONFLICT',
            message: 'Событие уже изменено другим сотрудником',
            currentVersion: current.version
          });
        }
        const normalized = this.normalizeOccurrence(current.stationId, input, current);
        this.preblocked?.assertLocal(current);
        this.preblocked?.assertLocal(normalized);
        await this.assertNoConflict(
          current.stationId,
          normalized.date,
          normalized.courtId,
          normalized.startMinute,
          normalized.durationMinutes,
          current.id
        );
        const now = new Date().toISOString();
        const next: ScheduleOccurrence = {
          ...current,
          ...normalized,
          version: current.version + 1,
          updatedAt: now,
          updatedBy: user.id
        };
        const moved =
          current.date !== next.date ||
          current.courtId !== next.courtId ||
          current.startMinute !== next.startMinute ||
          current.durationMinutes !== next.durationMinutes;
        const eventType: ScheduleEventType = moved ? 'MOVED' : 'UPDATED';
        const job = moved || !current.lundaSync
          ? this.clubs.get(current.stationId)?.job(next, current.lundaSync ? current : undefined)
          : undefined;
        if (job) next.lundaSync = 'PENDING';
        const view = toView(next);
        const event = this.buildEvent(
          next,
          eventType,
          user.id,
          now,
          moved ? 'Событие перенесено' : 'Событие изменено',
          current,
          next
        );
        const outcome = await this.store.commit({
          actorId: user.id,
          key: idem.key,
          requestHash: idem.hash,
          write: {
            kind: 'replace',
            id: current.id,
            expectedVersion: current.version,
            next
          },
          event,
          job,
          idempotency: this.buildIdempotencyRecord(user.id, idem.key, idem.hash, view, now)
        });
        return this.finishCommit(outcome, idem.hash);
      });
    });
  }

  async cancel(
    id: string,
    input: ScheduleCancelInput,
    user: RequestUser | undefined,
    idempotencyKey?: string
  ): Promise<ScheduleOccurrenceView> {
    if (!user) throw new ForbiddenException({ code: 'SCHEDULE_FORBIDDEN', message: 'Нет доступа к расписанию' });
    return this.exclusive(async () => {
      const idem = await this.requireIdempotency(user, idempotencyKey, 'cancel:' + id, { id, input });
      if ('replay' in idem) return idem.replay as ScheduleOccurrenceView;
      const initial = await this.store.getById(id);
      if (!initial) throw new NotFoundException({ code: 'SCHEDULE_OCCURRENCE_NOT_FOUND', message: 'Событие не найдено' });
      this.assertStationPermission(user, initial.stationId, 'schedule:cancel');
      this.assertCupWriter(initial.stationId);
      return this.store.withDayLocks([initial.stationId + ':' + initial.date], async () => {
        const existing = await this.store.findIdempotency(user.id, idem.key);
        if (existing) return this.idempotencyReplay(existing, idem.hash) as ScheduleOccurrenceView;
        const current = await this.store.getById(id);
        if (!current) throw new NotFoundException({ code: 'SCHEDULE_OCCURRENCE_NOT_FOUND', message: 'Событие не найдено' });
        this.assertStationPermission(user, current.stationId, 'schedule:cancel');
        this.assertCupWriter(current.stationId);
        if (current.type === 'TECHNICAL_CLOSURE') this.preblocked?.assertLocal(current);
        if (!Number.isInteger(input.expectedVersion) || input.expectedVersion !== current.version) {
          throw new ConflictException({
            code: 'SCHEDULE_VERSION_CONFLICT',
            message: 'Событие уже изменено другим сотрудником',
            currentVersion: current.version
          });
        }
        const now = new Date().toISOString();
        if (current.status === 'CANCELLED') {
          const view = toView(current);
          const outcome = await this.store.commit({
            actorId: user.id,
            key: idem.key,
            requestHash: idem.hash,
            write: { kind: 'none' },
            event: null,
            idempotency: this.buildIdempotencyRecord(user.id, idem.key, idem.hash, view, now)
          });
          return this.finishCommit(outcome, idem.hash);
        }
        const club = this.clubs.get(current.stationId);
        if ((current.lundaSync && !club) || club?.mode === 'observe') blocked();
        const reason = String(input.reason ?? '').trim();
        const next: ScheduleOccurrence = {
          ...current,
          status: 'CANCELLED',
          cancellationReason: reason ? reason.slice(0, 500) : null,
          version: current.version + 1,
          updatedAt: now,
          updatedBy: user.id
        };
        const job = current.lundaSync ? club?.job(next, current) : undefined;
        if (job) next.lundaSync = 'PENDING';
        const view = toView(next);
        const event = this.buildEvent(
          next,
          'CANCELLED',
          user.id,
          now,
          'Событие отменено',
          current,
          next
        );
        const outcome = await this.store.commit({
          actorId: user.id,
          key: idem.key,
          requestHash: idem.hash,
          write: {
            kind: 'replace',
            id: current.id,
            expectedVersion: current.version,
            next
          },
          event,
          job,
          idempotency: this.buildIdempotencyRecord(user.id, idem.key, idem.hash, view, now)
        });
        return this.finishCommit(outcome, idem.hash);
      });
    });
  }

  async listEvents(id: string, user: RequestUser | undefined): Promise<ScheduleEvent[]> {
    if (!user) throw new ForbiddenException({ code: 'SCHEDULE_FORBIDDEN', message: 'Нет доступа к расписанию' });
    const occurrence = await this.store.getById(id);
    if (!occurrence) throw new NotFoundException({ code: 'SCHEDULE_OCCURRENCE_NOT_FOUND', message: 'Событие не найдено' });
    this.assertStationPermission(user, occurrence.stationId, 'schedule:read');
    return this.store.listEvents(id);
  }

  private buildEvent(
    occurrence: ScheduleOccurrence,
    type: ScheduleEventType,
    actorId: string,
    at: string,
    summary: string,
    before: ScheduleOccurrence | null,
    after: ScheduleOccurrence
  ): ScheduleEvent {
    return {
      id: randomUUID(),
      occurrenceId: occurrence.id,
      stationId: occurrence.stationId,
      date: occurrence.date,
      type,
      actorId,
      at,
      summary,
      before: before ? { ...before } : null,
      after: { ...after }
    };
  }
}
