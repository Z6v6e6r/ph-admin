import * as assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { safeReason } from '../src/scheduling/recheck-diagnostics';
import { Logger } from '@nestjs/common';
import type { RequestUser } from '../src/common/rbac/request-user.interface';
import type { ZavidovoSchedule, ZavidovoSnapshot } from '../src/integrations/viva/zavidovo-schedule';
import { ReviewDeskController } from '../src/scheduling/review-desk.controller';
import { prepareBookingCards, prepareReviewDesk, ReviewDesk } from '../src/scheduling/review-desk';
import { MemorySchedulingStore } from '../src/scheduling/scheduling.store';
import { SchedulingService } from '../src/scheduling/scheduling.service';

const root = mkdtempSync(join(tmpdir(),'cup-card-'));
const file = join(root,'review.sqlite');
const now = Date.now;
let clock = now();
Date.now = () => clock;
const date = new Date(clock+3*86400000).toISOString().slice(0,10);
const staff = (id:string):RequestUser => ({id,stationIds:['Zavidovo'],authSource:'token',roles:[],
  permissions:['schedule:read','schedule:write'],connectorRoutes:[]});
const a=staff('first'), b=staff('second');
const input = {stationId:'Zavidovo',date,courtId:'court-1',startMinute:780,durationMinutes:90};
const body = {customer:'Тестовый игрок',phone:'0000000000',activity:'PERSONAL_TRAINING',coach:'Тренер А',
  participants:2,priceKopecks:450050,payment:'PARTIAL',note:'Тестовый комментарий',version:0};
const code = (c:string)=>(err:any)=>err.getResponse().code===c;
const offers = ['court-1','court-2'].map(courtId=>({courtId,startMinute:780,durationMinutes:120}));
let snapshot:Partial<ZavidovoSnapshot> = {};
let reads=0, down=false;
let delayed:Promise<void> | undefined;
const viva = {day:async (d:string,user:string,fresh:boolean) => {
  assert.equal(d,date);
  if(user==='zavidovo-desk-monitor') {
    assert.equal(fresh,true);
    reads++;
    await delayed;
  }
  if (down) throw Object.assign(Error('Sensitive provider details'),{status:429});
  return {checkedAt:new Date(clock).toISOString(),offers,slots:[],closures:[],unverifiedCourts:[],...snapshot};
}} as unknown as ZavidovoSchedule;
const store = new MemorySchedulingStore();
const open = () => {
  const svc = new SchedulingService(store,viva);
  svc.enableReviewDesk(file);
  return svc;
};
const due = (svc:SchedulingService) => svc['reviewHeldCourts']();
const detailCount = () => {
  const db=new (require('node:sqlite').DatabaseSync)(file,{readOnly:true});
  try {return db.prepare('select count(*) as n from desk_details where payload is not null').get().n;}
  finally {db.close();}
};

async function run() {
  Logger.overrideLogger(false);
  delete process.env.SCHEDULING_LUNDA_JSON;
  process.env.SCHEDULING_VIVA_ZAVIDOVO='review';
  for(const handler of [ReviewDeskController.prototype.card,ReviewDeskController.prototype.saveCard]) {
    assert.deepEqual(Reflect.getMetadata('permissions',handler),['schedule:read','schedule:write']);
    assert.equal(Reflect.getMetadata('current-admin-session',handler),true);
  }
  assert.throws(()=>prepareBookingCards(file),/UNPREPARED/);
  prepareReviewDesk(file);
  const old = open();
  const id = (await old.hold(a,input,randomUUID())).id!;
  assert(id);
  assert.throws(()=>old.card(a,id),code('SCHEDULE_CARD_FORBIDDEN'));
  prepareBookingCards(file);
  prepareBookingCards(file);
  const late=(await old.hold(a,{...input,courtId:'court-2'},randomUUID())).id!;
  await old.onModuleDestroy();
  let svc=open();
  const view=(user=a)=>svc.getDay(user,'Zavidovo',date);
  // Advance exactly one monitor interval to keep the delayed release within the 5-minute hold.
  const check=async()=>{clock+=20000;await due(svc);};
  await due(svc);
  assert.equal(svc.card(a,id).fields,null);
  assert.equal(svc.card(a,late).fields,null);
  assert.equal(svc.releaseHold(a,late,randomUUID()).outcome,'RELEASED');
  for(const user of [b,{...a,permissions:['schedule:read']},{...a,stationIds:['Lyubertsy']},
      {...a,permissionStationScopes:{'schedule:read':null,'schedule:write':['Lyubertsy']}},
      {...a,authSource:'headers' as const},{...a,storedRightsConfirmed:false}]) {
    assert.throws(()=>svc.card(user,id),(e:any)=>e.getStatus()===403);
    assert.throws(()=>svc.saveCard(user,id,body,randomUUID()),(e:any)=>e.getStatus()===403);
  }
  for(const bad of [{version:-1},{customer:' '},{note:'<script>'},{coach:'a'.repeat(81)},{participants:0},
    {participants:1.2},{priceKopecks:-1},{priceKopecks:1.2},{priceKopecks:0},{phone:'test'},
    {payment:'FREE'},{payment:'CONFIRMED'},{activity:'TECHNICAL_CLOSURE'},{stationId:'Lyubertsy'},{unexpected:true}]) {
    assert.throws(()=>svc.saveCard(a,id,{...body,...bad},randomUUID()),code('SCHEDULE_CARD_INVALID'));
  }
  assert.throws(()=>svc.saveCard(a,id,body),code('SCHEDULE_HOLD_KEY'));
  const key=randomUUID();
  const save=svc.saveCard(a,id,body,key);
  assert.deepEqual(save,{version:1,outcome:'SAVED'});
  assert.deepEqual(svc.saveCard(a,id,body,key),save);
  assert.throws(()=>svc.saveCard(a,id,{...body,note:'changed'},key),code('SCHEDULE_HOLD_KEY_REUSED'));
  assert.throws(()=>svc.saveCard(a,id,body,randomUUID()),code('SCHEDULE_CARD_VERSION'));
  assert.equal(detailCount(),1);
  await svc.onModuleDestroy();
  prepareBookingCards(file);
  svc=open();
  const stored = svc.card(a,id);
  assert.equal(stored.fields?.priceKopecks,450050);
  assert.equal(stored.fields?.note,body.note);
  assert.equal(stored.expiresAt,clock+300000);
  const otherId=(await svc.hold(a,{...input,courtId:'court-2'},randomUUID())).id!;
  assert.equal(svc.card(a,otherId).suggestion?.customer,body.customer);
  const changed=svc.saveCard(a,id,{...body,version:1,priceKopecks:0,payment:'FREE'},randomUUID());
  assert.equal(changed.version,2);
  for(const user of [a,b]) {
    const d=await view(user);
    for(const text of [body.customer,body.phone,body.note,body.coach]) assert(!JSON.stringify(d).includes(text));
    if(user===b) assert(!JSON.stringify(d).includes(id) && !JSON.stringify(d).includes('cardVersion'));
  }
  assert.equal((await view()).desk!.journal.filter(r=>r.action==='CARD').length,2);
  const before=reads;
  snapshot={slots:[{courtId:'court-1',startMinute:840,durationMinutes:30,kind:'rental'}]};
  clock+=6000;
  const changedDay=await view();
  assert(changedDay.reviewIssues?.some(i=>i.kind==='hold' && i.availability==='BUSY'));
  await due(svc);
  assert.equal(reads,before+1);
  const state=async()=> (await view()).desk!.holds.find(h=>h.id===id)!.availability;
  assert.equal(await state(),'BUSY');
  const log=async()=> (await view()).desk!.journal.filter(r=>r.action==='RECHECK' && r.courtId==='court-1');
  const count=(await log()).length;
  await check();
  assert.equal((await log()).length,count);
  assert.equal(reads,before+2);
  snapshot={closures:[{courtId:'court-1',startMinute:750,durationMinutes:60,kind:'closure'}]};
  await check();
  assert.equal(await state(),'CLOSED');
  snapshot={offers:[{courtId:'court-1',startMinute:780,durationMinutes:60},offers[1]]};
  await check();
  assert.equal(await state(),'NOT_OFFERED');
  down=true;
  await check();
  assert.equal(await state(),'UNAVAILABLE');
  assert.equal((await log())[0].reason,'VIVA_LIMIT');
  assert.ok(!JSON.stringify(await log()).includes('Sensitive'));
  assert.equal(safeReason('VIVA_LIMIT private'),undefined);
  assert.equal(safeReason(body.phone),undefined);
  down=false;
  snapshot={};
  await check();
  assert.equal(await state(),'OFFER');
  snapshot={unverifiedCourts:['court-1'],rentalFailures:{panoramic:'TIMEOUT'}};
  await check();
  assert.equal(await state(),'UNAVAILABLE');
  assert.equal((await log())[0].reason,'PANORAMIC_TIMEOUT');
  const beforeRetry=(await log()).length;
  await check();
  assert.equal((await log()).length,beforeRetry);
  snapshot={...snapshot,rentalFailures:{panoramic:'BACKOFF'}};
  await check();
  assert.equal((await log()).length,beforeRetry+1);
  assert.equal((await log())[0].reason,'PANORAMIC_BACKOFF');
  assert.equal(await state(),'UNAVAILABLE');
  assert.equal((await svc.hold(b,input,randomUUID())).outcome,'IN_USE');
  snapshot={};
  await check();
  snapshot={closures:null,closureFailure:'INVALID'};
  await check();
  assert.equal((await log())[0].reason,'CLOSURES_INVALID');
  snapshot={};
  await check();
  snapshot={checkedAt:new Date(clock-90000).toISOString()};
  await check();
  assert.equal(await state(),'UNAVAILABLE');
  assert.equal((await log())[0].reason,'STALE');
  snapshot={};
  await check();
  assert.equal(await state(),'OFFER');
  assert.equal((await log())[0].outcome,'OFFER');
  assert.equal((await log())[0].reason,undefined);
  assert.equal(svc.card(a,id).version,2);
  let finish!:()=>void;
  delayed=new Promise(resolve=>{finish=resolve;});
  snapshot={slots:[{courtId:'court-1',startMinute:780,durationMinutes:60,kind:'training'}]};
  clock+=21000;
  const pending=due(svc);
  const duplicate=due(svc);
  assert.equal(pending,duplicate);
  assert.equal(svc.releaseHold(a,id,randomUUID()).outcome,'RELEASED');
  assert.equal(detailCount(),0);
  finish();
  await pending;
  assert.equal((await log())[0].outcome,'OFFER');
  assert.throws(()=>svc.card(a,id),code('SCHEDULE_CARD_FORBIDDEN'));
  assert.throws(()=>svc.saveCard(a,id,body,randomUUID()),code('SCHEDULE_CARD_FORBIDDEN'));
  assert.deepEqual(svc.saveCard(a,id,body,key),save);
  assert.throws(()=>svc.saveCard(a,otherId,body,key),code('SCHEDULE_HOLD_KEY_REUSED'));
  assert.throws(()=>svc.saveCard(b,id,body,key),code('SCHEDULE_CARD_FORBIDDEN'));
  const lastKey=randomUUID();
  svc.saveCard(a,otherId,body,lastKey);
  assert.equal(detailCount(),1);
  clock+=300000;
  await due(svc);
  assert.equal(detailCount(),0);
  assert.throws(()=>svc.card(a,otherId),code('SCHEDULE_CARD_FORBIDDEN'));
  assert.deepEqual(svc.saveCard(a,otherId,body,lastKey),save);
  assert.equal(detailCount(),0);
  assert.equal((await store.listByDay('Zavidovo',date)).length,0);
  await svc.onModuleDestroy();
  const reopened=new ReviewDesk(file);
  assert.equal(reopened.view(a,date,true).holds.length,0);
  reopened.close();
  console.log('scheduling-card: ok');
}
run().catch(e=>{console.error(e);process.exitCode=1;}).finally(()=>{
  Date.now=now;
  rmSync(root,{recursive:true,force:true});
});
