import * as assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { chmodSync, mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Logger } from '@nestjs/common';
import type { RequestUser } from '../src/common/rbac/request-user.interface';
import { VivaClosureReadError, ZavidovoSchedule, VivaObservation, VivaSlot } from '../src/integrations/viva/zavidovo-schedule';
import { VivaRequestGovernorService } from '../src/integrations/viva/viva-request-governor.service';
import type { VivaAdminService } from '../src/integrations/viva/viva-admin.service';
import { prepareBookingCards, prepareReviewDesk, ReviewDesk } from '../src/scheduling/review-desk';
import { ReviewDeskController } from '../src/scheduling/review-desk.controller';
import { MemorySchedulingStore } from '../src/scheduling/scheduling.store';
import { SchedulingService } from '../src/scheduling/scheduling.service';
import { prepareSimulation, SimulationRegistry, parseSimulationCommand } from '../src/scheduling/simulation/registry';
import { SimulationMonitor } from '../src/scheduling/simulation/monitor';

const root=mkdtempSync(join(tmpdir(),'cup-sim-'));
const file=join(root,'sync.sqlite');
const date='2027-01-03', tomorrow='2027-01-04';
const realNow=Date.now;
let now=Date.parse(date+'T09:00:00+03:00');
const span=(startMinute:number,courtId='court-1')=>({startMinute,courtId,durationMinutes:60});
const key='a'.repeat(64);
const row=(start:number):VivaObservation=>({key,slot:{...span(start),kind:'rental'}});
function frame(observations:VivaObservation[]=[],closures:VivaSlot[]=[]) {
  return {observations,snapshot:{checkedAt:new Date(++now).toISOString(),
    slots:observations.flatMap(r=>r.slot?[r.slot]:[]),closures,unverifiedCourts:[] as string[],
    offers:[660,720,780,840,900,960].map(s=>span(s))}};
}
const code=(name:string)=>(e:any)=>e.getResponse?.().code===name;
const input={stationId:'Zavidovo',action:'CREATE',source:'CUP',date,...span(720)};
const cmd=(patch:object={})=>parseSimulationCommand({...input,...patch});
const actor=(id:string):RequestUser=>({id,roles:[],authSource:'token',stationIds:['Zavidovo'],
  permissions:['schedule:read','schedule:write'],connectorRoutes:[]});

async function registry() {
  prepareSimulation(file); prepareSimulation(file);
  assert.equal(statSync(file).mode&0o777,0o600);
  const a=new SimulationRegistry(file);
  const b=new SimulationRegistry(file);
  const view=()=>a.view(date,'staff');
  try {
    assert.throws(()=>a.execute('staff',randomUUID(),cmd(),[]),code('SIMULATION_STALE'));
    const first=frame([row(660)]);
    assert(a.ingest(date,first,[]));
    const origin=view().entries[0];
    assert.equal(origin.source,'VIVA');
    assert.equal(origin.registeredIn,'CUP');
    assert(view().journal.some(l=>l.source==='VIVA' && l.action==='IMPORT' && l.target==='CUP'));
    assert.deepEqual(origin.copies.map(c=>c.target),['LUNDA']);
    assert(!JSON.stringify(view()).includes(key));
    assert(!b.ingest(date,first,[]));
    b.ingest(date,frame([row(660)]),[]);
    assert.equal(view().journal.filter(l=>l.action==='BLOCK').length,1);
    a.ingest(date,frame([]),[]);
    assert.equal(view().entries[0].status,'MISSING');
    assert.equal(view().entries[0].copies.length,1);
    a.ingest(date,frame([row(780)]),[]);
    assert.equal(view().entries[0].id,origin.id);
    assert.equal(view().entries[0].copies[0].startMinute,780);
    assert(!b.ingest(date,first,[]));
    assert.throws(()=>a.ingest(date,frame([row(720),row(660)]),[]),code('SIMULATION_INVALID'));
    assert.equal(view().entries[0].startMinute,780);
    a.ingest(date,frame([{key,slot:null}]),[]);
    assert.equal(view().entries[0].copies.length,0);
    assert.equal(view().entries[0].status,'CANCELLED');
    const k=randomUUID();
    const cup=a.execute('staff',k,cmd(),[]);
    assert.deepEqual(b.execute('staff',k,cmd(),[]),cup);
    assert.equal(cup.status,'SIMULATED');
    assert.throws(()=>b.execute('other',k,cmd(),[]),code('SIMULATION_BUSY'));
    assert.throws(()=>b.execute('staff',k,cmd({startMinute:780}),[]),code('SIMULATION_KEY_REUSED'));
    const own=()=>view().entries.find(s=>s.id===cup.id)!;
    assert.deepEqual(own().copies.map(c=>c.target),['VIVA','LUNDA']);
    const unchanged=view().journal.length;
    assert.throws(()=>a.execute('staff',randomUUID(),cmd({action:'MOVE',id:cup.id,revision:1}),[]),code('SIMULATION_NO_CHANGE'));
    assert.equal(view().journal.length,unchanged);
    const move=cmd({action:'MOVE',id:cup.id,revision:1,startMinute:840});
    assert.throws(()=>a.execute('other',randomUUID(),move,[]),code('SIMULATION_OWNER'));
    a.execute('staff',randomUUID(),move,[]);
    assert(own().copies.every(c=>c.startMinute===840 && c.current));
    assert.throws(()=>a.execute('staff',randomUUID(),move,[]),code('SIMULATION_VERSION'));
    const lunda=a.execute('staff',randomUUID(),cmd({source:'LUNDA'}),[]);
    const remote=()=>view().entries.find(e=>e.id===lunda.id)!;
    assert.equal(remote().registeredIn,'CUP');
    assert(view().journal.some(l=>l.source==='LUNDA' && l.action==='CREATE' && l.target==='CUP'));
    assert.deepEqual(remote().copies.map(c=>c.target),['VIVA']);
    assert.equal(view().entries.length,3);
    b.ingest(date,frame([row(720)]),[]);
    assert.equal(remote().status,'CONFLICT');
    assert.equal(view().entries.find(s=>s.id===origin.id)!.status,'CONFLICT');
    assert.equal(remote().copies.length,1);
    assert.equal(view().entries.find(s=>s.id===origin.id)!.copies.length,0);
    b.ingest(date,frame([{key,slot:null}]),[]);
    assert.equal(remote().status,'SIMULATED');
    const cancel=parseSimulationCommand({action:'CANCEL',source:'CUP',id:cup.id,date,revision:2,stationId:'Zavidovo'});
    a.execute('staff',randomUUID(),cancel,[]);
    assert.equal(own().copies.length,0);
    assert.equal(view().journal.filter(l=>l.origin===cup.id && l.action==='REMOVE').length,2);
    assert.throws(()=>a.execute('staff',randomUUID(),cmd({startMinute:840}),[span(840)]),code('SIMULATION_BUSY'));
    a.ingest(date,frame([],[{...span(840),kind:'closure'}]),[]);
    assert.throws(()=>a.execute('staff',randomUUID(),cmd({startMinute:840}),[]),code('SIMULATION_BUSY'));
    const partial=frame(); partial.snapshot.unverifiedCourts.push('court-1');
    b.ingest(date,partial,[]);
    assert.equal(remote().status,'REVIEW');
    assert.throws(()=>a.execute('staff',randomUUID(),cmd({startMinute:900}),[]),code('SIMULATION_NO_OFFER'));
    const restored=new SimulationRegistry(file);
    try { assert.deepEqual(restored.view(date,'staff'),view()); }
    finally { restored.close(); }
    assert(!a.view(date,'other').entries.some(e=>e.editable));
    a.ingest(date,frame([row(660)]),[]);
    a.ingest(tomorrow,frame([row(900)]),[]);
    assert.equal(a.view(tomorrow,'staff').entries[0].id,origin.id);
    assert(!view().entries.some(e=>e.id===origin.id));
    const limit=cmd({source:'LUNDA',date:tomorrow});
    for (let i=0;i<100;i++) b.execute('staff',randomUUID(),limit,[]);
    assert.throws(()=>a.execute('other',randomUUID(),limit,[]),code('SIMULATION_LIMIT'));
    now+=61000;
    assert(!view().ready);
    assert.throws(()=>a.execute('staff',randomUUID(),cmd({startMinute:900}),[]),code('SIMULATION_STALE'));
    for (const patch of [{date:'2027-02-31'},{source:'VIVA'},{stationId:'other'},{id:'invalid'},{courtId:'court-7'},
      {phone:'sensitive'},{startMinute:715},{durationMinutes:0},{action:'POST'}]) assert.throws(()=>cmd(patch));
  } finally { a.close(); b.close(); }
}

async function adapter() {
  const item={id:'private-exercise',date,studioId:'35a83a42-cf68-4c1c-ba1a-7fb5f1c744e9',
    roomId:'82bae79d-8df6-4690-a8af-41264f0b7117',timeFrom:'11:00',timeTo:'12:00',status:'ACTIVE',customer:'sensitive'};
  const api={scheduleExercisesReader:async(_:unknown,publicOnly:boolean)=>async(day:string)=>
    day===date && !publicOnly?[item]:[],scheduleBreaks:async()=>[],
    scheduleRentalTimes:async()=>({byTrainer:{NO_TRAINER:{slots:[]}}})} as unknown as VivaAdminService;
  const reader=new ZavidovoSchedule(api,new VivaRequestGovernorService());
  // All reads are injected. Keep real request pacing for the reader.
  Date.now=realNow;
  const when=new Date(realNow()+86400000).toISOString().slice(0,10);
  item.date=when;
  api.scheduleExercisesReader=async (_signal,publicOnly)=>async day=>!publicOnly && day===when?[item]:[];
  const result=await reader.simulationDay(when);
  assert.equal(result.observations.length,1);
  assert(!JSON.stringify(result).includes(item.id) && !JSON.stringify(result).includes(item.customer));
  assert(!JSON.stringify(await reader.day(when,'other')).includes(result.observations[0].key));
  item.status='CANCELLED';
  const cancelled=await reader.simulationDay(when);
  assert.deepEqual(cancelled.observations,[{key:result.observations[0].key,slot:null}]);
  api.scheduleBreaks=async()=>{ throw Object.assign(Error('sensitive'),{status:429}); };
  await assert.rejects(reader.simulationDay(when),e=>
    e instanceof VivaClosureReadError && e.failure==='LIMIT' && !JSON.stringify(e).includes('sensitive'));
  Date.now=()=>now;
}

async function integrated() {
  const desk=join(root,'desk.sqlite'), db=join(root,'other.sqlite');
  prepareReviewDesk(desk);prepareBookingCards(desk);prepareSimulation(db);
  chmodSync(desk,0o600);
  assert.throws(()=>prepareSimulation(desk),/SIMULATION_SCHEMA/);
  let broken=false, calls=0;
  const reader={simulationDay:async()=>{calls++; if (broken) throw new VivaClosureReadError('TIMEOUT');return frame();},
    day:async()=>frame().snapshot} as unknown as ZavidovoSchedule;
  const corrupt=join(root,'damaged.sqlite');
  prepareSimulation(corrupt);
  const damaged=new (require('node:sqlite').DatabaseSync)(corrupt);
  damaged.exec("UPDATE zavidovo_sim SET body='{}'");
  damaged.close();
  assert.throws(()=>new SimulationRegistry(corrupt),/SIMULATION_STATE/);
  const monitor=new SimulationMonitor(new SimulationRegistry(db),reader,async()=>[]);
  broken=true;
  await assert.rejects(monitor.poll(),code('SIMULATION_UNAVAILABLE'));
  assert(!monitor.registry.view(date,'staff').ready);
  await monitor.poll(); assert.equal(calls,1);
  broken=false; now+=61000;
  await Promise.all([monitor.refresh(date),monitor.refresh(date)]);
  assert.equal(calls,2); assert(monitor.registry.view(date,'staff').ready);
  await monitor.close();
  const store=new MemorySchedulingStore();
  const service=new SchedulingService(store,reader);
  const controller=new ReviewDeskController(service);
  const a=actor('one'),b=actor('two');
  try {
    assert.throws(()=>service.enableSimulation(db));
    service.enableReviewDesk(desk);
    await assert.rejects(controller.simulate(a,input,randomUUID()),code('SIMULATION_DISABLED'));
    service.enableSimulation(db);
    await new Promise(resolve=>setImmediate(resolve));
    const readOnly={...a,permissions:['schedule:read']};
    for (const bad of [readOnly,{...a,stationIds:['other']},{...a,storedRightsConfirmed:false}]) {
      await assert.rejects(controller.simulate(bad,input,randomUUID()),e=>(e as any).getStatus()===403);
    }
    await assert.rejects(controller.simulate(a,input),code('SIMULATION_INVALID'));
    const external=actor('external');
    broken=true;
    const inbound=await controller.simulate(external,{...input,source:'LUNDA',startMinute:960},randomUUID());
    assert.equal(inbound.status,'PENDING');
    broken=false;
    now+=61000;
    const peerDesk=new ReviewDesk(desk);
    const held=await peerDesk.acquire(external,{date,...span(840)},randomUUID(),async()=>({
      outcome:'OFFER' as const,checkedAt:new Date(now).toISOString()
    }));
    assert.equal(held.outcome,'HELD');
    await assert.rejects(controller.simulate(external,{...input,startMinute:840},randomUUID()),code('SIMULATION_BUSY'));
    assert.equal(peerDesk.release(external,held.id!,randomUUID()).outcome,'RELEASED');
    peerDesk.close();
    const recovered=(await service.getDay(a,'Zavidovo',date)).simulation?.entries.find(e=>e.id===inbound.id);
    assert.equal(recovered?.status,'SIMULATED');
    assert.equal(recovered?.copies[0].target,'VIVA');
    const race=await Promise.allSettled([controller.simulate(a,input,randomUUID()),controller.simulate(b,input,randomUUID())]);
    assert.equal(race.filter(r=>r.status==='fulfilled').length,1);
    assert.equal((await service.getDay(a,'Zavidovo',date)).simulation?.entries.length,2);
    assert.equal((await service.getDay(readOnly,'Zavidovo',date)).simulation,undefined);
    assert.equal((await store.listByDay('Zavidovo',date)).length,0);
    for(let i=0;i<11;i++) await assert.rejects(controller.simulate(a,input,randomUUID()),code('SIMULATION_BUSY'));
    const before=calls;
    await assert.rejects(controller.simulate(a,input,randomUUID()),code('SIMULATION_LIMIT'));
    assert.equal(calls,before);
    await assert.rejects(service.create({...input,type:'COURT_RENTAL',title:'Test',paymentStatus:'UNPAID'},a,randomUUID()),code('SCHEDULE_VIVA_PRIMARY'));
  } finally { await service.onModuleDestroy(); }
}

(async()=>{
  process.env.SCHEDULING_VIVA_ZAVIDOVO='review';
  delete process.env.SCHEDULING_LUNDA_JSON;
  Logger.overrideLogger(false);
  global.fetch=async()=>{throw Error('NO_EXTERNAL_CALLS')};
  Date.now=()=>now;
  await registry(); await integrated(); await adapter();
  console.log('scheduling-simulation: ok');
})().catch(err=>{console.error(err);process.exitCode=1;}).finally(()=>{
  Date.now=realNow; rmSync(root,{recursive:true,force:true});
});
