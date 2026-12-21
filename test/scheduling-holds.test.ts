import * as assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Logger } from '@nestjs/common';
import type { RequestUser } from '../src/common/rbac/request-user.interface';
import type { ZavidovoSchedule, ZavidovoSnapshot } from '../src/integrations/viva/zavidovo-schedule';
import { prepareReviewDesk, ReviewDesk } from '../src/scheduling/review-desk';
import { ReviewDeskController } from '../src/scheduling/review-desk.controller';
import { MemorySchedulingStore } from '../src/scheduling/scheduling.store';
import { SchedulingService } from '../src/scheduling/scheduling.service';
import { SchedulingModule } from '../src/scheduling/scheduling.module';

const stationId = 'Zavidovo';
const actor = (id: string): RequestUser => ({
  id, authSource:'token', roles:[], permissions:['schedule:read','schedule:write'], stationIds:[stationId], connectorRoutes:[]
});
const a = actor('operator-one'), b = actor('operator-two');
const date = '2027-01-03';
const span = (startMinute:number,durationMinutes:number,courtId='court-1') => ({courtId,startMinute,durationMinutes});
const input = {stationId,date,...span(720,90)};
const fresh = ():ZavidovoSnapshot => ({slots:[], closures:[], checkedAt:new Date(Date.now()).toISOString(),
  unverifiedCourts:[],offers:[660,690,720,750,780,810,840].map(t=>span(t,960-t)).concat(span(720,180,'court-2'))});
const code = (expected:string) => (e:any) => e.getResponse().code === expected;
const dir = mkdtempSync(join(tmpdir(),'cup-hold-'));
const file = join(dir,'test.sqlite');
const original = Date.now;
let now = Date.parse(date+'T09:00:00+03:00');
Date.now = () => now;
let snapshot:ZavidovoSnapshot|null = fresh();
let reads = 0;
const viva = {day:async (_date:string,_actor:string,recheck:boolean) => {
  if (recheck) reads++;
  if (!snapshot) throw Error('offline');
  return snapshot;
}} as unknown as ZavidovoSchedule;
const store = new MemorySchedulingStore();
const open = () => {
  const svc = new SchedulingService(store,viva);
  svc.enableReviewDesk(file);
  return svc;
};
async function run() {
  Logger.overrideLogger(false);
  delete process.env.SCHEDULING_LUNDA_JSON;
  process.env.SCHEDULING_VIVA_ZAVIDOVO = 'review';
  assert.throws(()=>new ReviewDesk(file),/UNPREPARED/);
  prepareReviewDesk(file);
  prepareReviewDesk(file);
  assert(!Reflect.getMetadata('controllers',SchedulingModule).includes(ReviewDeskController));
  for (const fn of [ReviewDeskController.prototype.hold,ReviewDeskController.prototype.release]) {
    assert.equal(Reflect.getMetadata('current-admin-session',fn),true);
    assert.deepEqual(Reflect.getMetadata('permissions',fn),['schedule:read','schedule:write']);
  }
  const main = new SchedulingService(store,viva);
  assert.equal((await main.getDay(a,stationId,date)).desk,undefined);
  await assert.rejects(main.hold(a,input,randomUUID()),code('SCHEDULE_DESK_DISABLED'));
  process.env.SCHEDULING_VIVA_ZAVIDOVO = 'primary';
  assert.throws(()=>open(),/DESK_MODE/);
  process.env.SCHEDULING_VIVA_ZAVIDOVO = 'review';
  let first = open();
  const second = open();
  const view = async (user=a) => (await first.getDay(user,stationId,date)).desk!;
  const readOnly = {...a,permissions:['schedule:read']};
  assert.equal((await view(readOnly)).canHold,false);
  for(const u of [readOnly, {...a,stationIds:['Lyubertsy']},
    {...a,permissionStationScopes:{'schedule:read':[stationId],'schedule:write':['Lyubertsy']}}]) {
    await assert.rejects(first.hold(u,input,randomUUID()),code('SCHEDULE_STATION_FORBIDDEN'));
  }
  for(const u of [{...a,authSource:'headers' as const},{...a,storedRightsConfirmed:false}]) {
    await assert.rejects(view(u),code('SCHEDULE_DESK_SESSION'));
    await assert.rejects(first.hold(u,input,randomUUID()),code('SCHEDULE_DESK_SESSION'));
  }
  for(const bad of [{stationId:'Lyubertsy'},{startMinute:740},{durationMinutes:30},{courtId:'court-7'},
    {date:'2027-02-29'},{startMinute:1350},{customer:'unexpected'},{startMinute:'720'}]) {
    await assert.rejects(first.hold(a,{...input,...bad},randomUUID()));
  }
  await assert.rejects(first.hold(a,input),code('SCHEDULE_HOLD_KEY'));
  assert.equal(reads,0);
  assert.equal((await view()).journal.length,0);

  const k = randomUUID();
  const [one,two] = await Promise.all([first.hold(a,input,k),second.hold(b,{...input,startMinute:750},randomUUID())]);
  assert.equal(one.outcome,'HELD');
  assert.equal(two.outcome,'IN_USE');
  assert.equal(one.expiresAt,now+300000);
  assert.equal(reads,2);
  assert.deepEqual(await second.hold(a,input,k),one);
  assert.equal(reads,2);
  await assert.rejects(first.hold(a,{...input,durationMinutes:60},k),code('SCHEDULE_HOLD_KEY_REUSED'));
  const other = await view(b);
  assert.equal(other.holds.length,1);
  assert.equal(other.holds[0].mine,false);
  assert.equal(other.journal.length,2);
  assert.doesNotMatch(JSON.stringify(other),new RegExp([a.id,b.id,one.id!,k].join('|')));
  const grid = (await second.getDay(b,stationId,date)).viva!;
  assert.equal(grid.reviewStarts.find(s=>s.startMinute===660)?.durationMinutes,60);
  assert(!grid.reviewStarts.some(s=>s.courtId==='court-1'&&s.startMinute>=720&&s.startMinute<810));
  assert.equal((await second.checkInterval(b,stationId,date,'court-1','690','60')).status,'BUSY');
  assert.equal((await view()).journal[0].outcome,'IN_USE');
  assert.throws(()=>second.releaseHold(b,one.id!,randomUUID()),code('SCHEDULE_HOLD_OWNER'));
  assert.throws(()=>first.releaseHold(readOnly,one.id!,randomUUID()),code('SCHEDULE_STATION_FORBIDDEN'));
  assert.equal((await second.hold(b,{...input,startMinute:810},randomUUID())).outcome,'HELD');
  assert.equal((await second.hold(b,{...input,courtId:'court-2'},randomUUID())).outcome,'HELD');
  await first.onModuleDestroy();
  first=open();
  assert.equal((await view()).holds.length,3);
  const release = randomUUID();
  assert.equal(first.releaseHold(a,one.id!,release).outcome,'RELEASED');
  assert.equal(first.releaseHold(a,one.id!,release).outcome,'RELEASED');
  assert.equal((await first.hold(a,input,k)).outcome,'ENDED');
  assert.equal((await view()).journal.filter(r=>r.action==='RELEASE').length,1);
  const next = randomUUID();
  const [again,duplicate]=await Promise.all([first.hold(a,input,next),second.hold(a,input,next)]);
  assert.deepEqual(duplicate,again);
  assert.equal(again.outcome,'HELD');
  const old = randomUUID();
  assert.equal(first.releaseHold(a,one.id!,old).outcome,'ENDED');
  assert.equal(second.releaseHold(a,one.id!,old).outcome,'ENDED');
  assert.throws(()=>second.releaseHold(a,again.id!,old),code('SCHEDULE_HOLD_KEY_REUSED'));
  assert.equal((await second.hold(b,{...input,startMinute:660,durationMinutes:60},randomUUID())).outcome,'LIMIT');
  assert.equal((await view()).holds.length,3);
  const failedRead = new SchedulingService(new class extends MemorySchedulingStore {
    override async listByDay():Promise<never> { throw Error('test store offline'); }
  }(),viva);
  failedRead.enableReviewDesk(file);
  assert.equal((await failedRead.hold(a,{...input,startMinute:660,durationMinutes:60},randomUUID())).outcome,'UNAVAILABLE');
  assert.equal((await view()).journal[0].outcome,'UNAVAILABLE');
  await failedRead.onModuleDestroy();
  const lock = new (require('node:sqlite').DatabaseSync)(file);
  lock.exec('BEGIN IMMEDIATE');
  try {
    assert.throws(()=>first.releaseHold(a,again.id!,randomUUID()),code('SCHEDULE_DESK_OFFLINE'));
    await assert.rejects(first.checkInterval(a,stationId,date,'court-1','660','60'),code('SCHEDULE_DESK_OFFLINE'));
  } finally { lock.exec('ROLLBACK'); lock.close(); }
  const reader = new (require('node:sqlite').DatabaseSync)(file);
  reader.exec('BEGIN; SELECT id FROM desk;');
  try {
    assert.throws(()=>first.releaseHold(a,again.id!,randomUUID()),code('SCHEDULE_DESK_OFFLINE'));
  } finally { reader.exec('ROLLBACK'); reader.close(); }
  assert.equal((await view()).holds.length,3);
  now+=300000;
  const expiredKey = randomUUID();
  assert.equal(first.releaseHold(a,again.id!,expiredKey).outcome,'ENDED');
  assert.throws(()=>second.releaseHold(a,one.id!,expiredKey),code('SCHEDULE_HOLD_KEY_REUSED'));
  assert.equal((await view()).holds.length,0);
  for(const [data,expected] of [
    [null,'UNAVAILABLE'],[freshWith({unverifiedCourts:['court-1']}),'UNAVAILABLE'],
    [freshWith({checkedAt:new Date(now-61000).toISOString()}),'UNAVAILABLE'],
    [freshWith({closures:undefined}),'UNAVAILABLE'], [freshWith({closures:[{...span(780,30),kind:'closure'}]}),'CLOSED'],
    [freshWith({slots:[{...span(750,30),kind:'rental'}]}),'BUSY'],
    [freshWith({offers:[span(720,60)]}),'NOT_OFFERED']
  ] as const) {
    snapshot=data;
    assert.equal((await first.hold(a,input,randomUUID())).outcome,expected);
    assert.equal((await view()).holds.length,0);
  }
  now=Date.parse(date+'T11:58:00+03:00');
  snapshot=fresh();
  assert.equal((await first.hold(a,input,randomUUID())).expiresAt,now+120000);
  now+=120000;
  snapshot=fresh();
  assert.equal((await first.hold(a,input,randomUUID())).outcome,'UNAVAILABLE');
  assert.equal((await view()).holds.length,0);
  const readerCheck = () => first.checkInterval(readOnly,stationId,date,'court-1','840','60');
  for(let n=0;n<30;n++) await readerCheck();
  await assert.rejects(readerCheck(),code('SCHEDULE_DESK_RATE'));
  now+=60001;
  snapshot=fresh();
  for(let n=0;n<25;n++) await readerCheck();
  const recent = (await view()).journal;
  assert.equal(recent.filter(r=>r.action==='CHECK').length,50);
  assert.ok(recent.some(r=>r.outcome==='RELEASED'));
  assert.ok(recent.some(r=>r.outcome==='HELD'));
  assert.equal((await view()).journal[0].outcome,'OFFER');
  assert.equal((await store.listByDay(stationId,date)).length,0);
  now+=31*86400000;
  assert.equal((await view()).journal.length,0);
  await first.onModuleDestroy();
  await second.onModuleDestroy();
  await assert.rejects(view(),code('SCHEDULE_DESK_OFFLINE'));
  console.log('scheduling-holds: ok');
}
function freshWith(patch:Partial<ZavidovoSnapshot>) { return {...fresh(),...patch}; }
run().catch(e=>{console.error(e);process.exitCode=1;}).finally(()=>{
  Date.now=original;
  rmSync(dir,{recursive:true,force:true});
});
