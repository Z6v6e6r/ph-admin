import * as assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { chmodSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Logger } from '@nestjs/common';
import type { RequestUser } from '../src/common/rbac/request-user.interface';
import type { ZavidovoSchedule } from '../src/integrations/viva/zavidovo-schedule';
import { prepareBookingCards, prepareReviewDesk, ReviewDesk } from '../src/scheduling/review-desk';
import { ReviewDeskController } from '../src/scheduling/review-desk.controller';
import { SchedulingService } from '../src/scheduling/scheduling.service';
import { MemorySchedulingStore } from '../src/scheduling/scheduling.store';
import { prepareSimulation, SimulationRegistry, parseSimulationCommand } from '../src/scheduling/simulation/registry';
import { SimulationMonitor } from '../src/scheduling/simulation/monitor';

const root=mkdtempSync(join(tmpdir(),'desk-confirm-'));
const date='2027-01-03';
const realNow=Date.now;
let now=Date.parse(date+'T09:00:00+03:00');
const slot={date,courtId:'court-1',startMinute:720,durationMinutes:60};
const stationId='Zavidovo';
const user:RequestUser={id:'test-owner',roles:[],authSource:'token',stationIds:[stationId],
  permissions:['schedule:read','schedule:write'],connectorRoutes:[]};
const peer={...user,id:'other'};
const card={version:0,customer:'Private example',phone:'0000000000',coach:'Private coach',
  note:'Private note',participants:2,activity:'COURT_RENTAL',priceKopecks:580000,payment:'UNPAID'};
const is=(code:string)=>(err:any)=>err.getResponse?.().code===code;
function frame(busy=false) {
  return {observations:[],snapshot:{checkedAt:new Date(++now).toISOString(),slots:[],unverifiedCourts:[],
    offers:[slot,{...slot,startMinute:840}],closures:busy?[{...slot,kind:'closure' as const}]:[]}};
}

async function confirm() {
  const file=join(root,'desk.sqlite'), sim=join(root,'simulation.sqlite');
  prepareReviewDesk(file);prepareBookingCards(file);chmodSync(file,0o600);prepareSimulation(sim);
  const desk=new ReviewDesk(file),registry=new SimulationRegistry(sim);
  const store=new MemorySchedulingStore();
  let mutate:()=>void=()=>{},busy=false,down=false,reads=0;
  const reader={simulationDay:async()=>{
    reads++;mutate();if(down)throw Error('offline');return frame(busy);
  }} as unknown as ZavidovoSchedule;
  const svc=new SchedulingService(store,reader);
  const api=new ReviewDeskController(svc);
  const hold=async()=> (await desk.acquire(user,slot,randomUUID(),async()=>({
    outcome:'OFFER' as const,checkedAt:new Date(now).toISOString()
  }))).id!;
  try {
    svc.enableReviewDesk(file);svc.enableSimulation(sim);
    await new Promise(resolve=>setImmediate(resolve));
    const holdId=await hold();
    const cmd={stationId,action:'CONFIRM',source:'CUP',date,holdId,cardVersion:1,fault:'LUNDA_DOWN'};
    const send=(patch:object={},key=randomUUID())=>api.simulate(user,{...cmd,...patch},key);
    await assert.rejects(send(),is('SCHEDULE_CARD_VERSION'));
    desk.saveCard(user,holdId,card,randomUUID());
    const prior=reads;
    for(const bad of [{...user,storedRightsConfirmed:false},{...user,permissions:['schedule:read']},
      {...user,stationIds:['other']}]) {
      await assert.rejects(api.simulate(bad,cmd,randomUUID()),e=>(e as any).getStatus()===403);
    }
    await assert.rejects(send({date:'2027-01-04'}),is('SCHEDULE_CARD_VERSION'));
    await assert.rejects(send({cardVersion:2}),is('SCHEDULE_CARD_VERSION'));
    await assert.rejects(api.simulate(peer,cmd,randomUUID()),is('SCHEDULE_CARD_FORBIDDEN'));
    await assert.rejects(send({courtId:'court-2'}),is('SIMULATION_INVALID'));
    await assert.rejects(send({fault:'UNKNOWN'}),is('SIMULATION_INVALID'));
    await assert.rejects(send({source:'LUNDA'}),is('SIMULATION_INVALID'));
    assert.equal(reads,prior);
    now+=61000;
    down=true;
    await assert.rejects(send(),is('SIMULATION_UNAVAILABLE'));
    down=false; now+=61000;
    busy=true;
    await assert.rejects(send(),is('SIMULATION_BUSY'));
    assert.equal(desk.card(user,holdId).fields?.customer,card.customer);
    assert.equal(registry.view(date,user.id).total,0);
    busy=false;
    mutate=()=>desk.saveCard(user,holdId,{...card,version:1},randomUUID());
    await assert.rejects(send(),is('SCHEDULE_CARD_VERSION'));
    mutate=()=>{};
    const key=randomUUID();
    const parsed=parseSimulationCommand({...cmd,cardVersion:2});
    const rival=new ReviewDesk(file);
    try {
      rival.identity.dev+=BigInt(1);
      assert.throws(()=>registry.confirm(user.id,key,parsed,rival),is('SIMULATION_STORAGE_MODE'));
      chmodSync(file,0o644);
      assert.throws(()=>registry.confirm(user.id,key,parsed,desk),is('SIMULATION_STORAGE_MODE'));
      chmodSync(file,0o600);
    } finally {rival.close();}
    now+=61000;
    // Force the last write of the combined transaction to fail.
    const db=new (require('node:sqlite').DatabaseSync)(sim);
    db.exec("CREATE TRIGGER reject_receipt BEFORE INSERT ON receipts BEGIN SELECT raise(ABORT,'receipt fault'); END");
    await assert.rejects(send({cardVersion:2},key),/receipt fault/);
    db.exec('DROP TRIGGER reject_receipt');db.close();
    assert.equal(registry.view(date,user.id).total,0);
    assert.equal(desk.card(user,holdId).version,2);
    const [a,b]=await Promise.all([send({cardVersion:2},key),send({cardVersion:2},key)]);
    assert.deepEqual(a,b);assert.equal(a.status,'PARTIAL');
    const before=reads;
    assert.deepEqual(await send({cardVersion:2},key),a);
    assert.equal(reads,before);
    const reopened=new SimulationRegistry(sim);
    assert.deepEqual(reopened.reserve(user.id,key,parsed),a);
    reopened.close();
    await assert.rejects(send({cardVersion:2}),is('SCHEDULE_CARD_FORBIDDEN'));
    assert.equal(reads,before);
    await assert.rejects(send({cardVersion:2,fault:'VIVA_DOWN'},key),is('SIMULATION_KEY_REUSED'));
    assert.throws(()=>desk.card(user,holdId),is('SCHEDULE_CARD_FORBIDDEN'));
    assert.equal(desk.view(user,date,true).holds.length,0);
    assert.equal(desk.view(user,date,true).journal.filter(j=>j.outcome==='CONFIRMED').length,1);
    const saved=registry.view(date,user.id);
    assert.equal(saved.total,1);
    assert(saved.entries[0].fromCard && saved.entries[0].recovery?.canRetry);
    assert.equal(registry.view(date,peer.id).entries[0].recovery?.canRetry,false);
    for(const text of [user.id,holdId,card.customer,card.coach,card.note,card.phone]){
      assert(!JSON.stringify(saved).includes(text));
      assert(!readFileSync(sim).includes(text));
    }
    assert.equal((await store.listByDay(stationId,date)).length,0);
    now+=61000;
    const second=await hold();
    desk.saveCard(user,second,card,randomUUID());
    mutate=()=>{now+=300001;};
    await assert.rejects(send({holdId:second}),is('SCHEDULE_CARD_FORBIDDEN'));
    assert.equal(registry.view(date,user.id).total,1);
    mutate=()=>{};
    const third=await hold();
    desk.saveCard(user,third,card,randomUUID());
    desk.release(user,third,randomUUID());
    const callCount=reads;
    await assert.rejects(send({holdId:third}),is('SCHEDULE_CARD_FORBIDDEN'));
    assert.equal(reads,callCount);
    const seed={action:'CREATE',source:'CUP',stationId,...slot,startMinute:840};
    const live=await api.simulate(user,seed,randomUUID());
    const cancel={action:'CANCEL',source:'CUP',stationId,date,id:live.id,revision:1,fault:'LUNDA_STOP'};
    const pending=await api.simulate(user,cancel,randomUUID());
    assert.equal(pending.status,'PARTIAL');
    down=true;
    const retry={action:'RETRY',source:'CUP',stationId,date,id:live.id,revision:2};
    const initial=reads;
    await assert.rejects(api.simulate(peer,retry,randomUUID()),is('SIMULATION_OWNER'));
    await assert.rejects(api.simulate(user,{...retry,source:'LUNDA'},randomUUID()),is('SIMULATION_OWNER'));
    assert.equal((await api.simulate(user,retry,randomUUID())).status,'CANCELLED');
    assert.equal(reads,initial);
  } finally {await svc.onModuleDestroy();desk.close();registry.close();}
}

async function recovery() {
  const file=join(root,'retry.sqlite');prepareSimulation(file);
  let reg=new SimulationRegistry(file);
  const execute=(body:object,actor=user.id)=>reg.execute(actor,randomUUID(),parseSimulationCommand({
    stationId,source:'CUP',date,...body
  }),[]);
  const view=()=>reg.view(date,user.id);
  reg.ingest(date,frame(),[]);
  const first=execute({...slot,action:'CREATE',fault:'VIVA_LOST'});
  const ref={id:first.id,revision:1};
  assert.equal(first.status,'VERIFY');
  assert.equal(view().entries[0].copies.length,2);
  assert.throws(()=>execute({action:'RETRY',...ref},peer.id),is('SIMULATION_OWNER'));
  assert.throws(()=>execute({...slot,action:'MOVE',...ref,startMinute:840}),is('SIMULATION_UNRESOLVED'));
  reg.close();reg=new SimulationRegistry(file);
  const monitor=new SimulationMonitor(reg,{simulationDay:async()=>frame()} as unknown as ZavidovoSchedule,async()=>[]);
  try {
    now+=11000;
    assert.equal(reg.dueRecovery(date),date);
    await monitor.poll();
    assert.equal(view().entries[0].status,'SIMULATED');
    assert.equal(view().journal.filter(e=>e.action==='BLOCK').length,2);
    assert.equal(view().unresolved,0);
    const moved=execute({...slot,action:'MOVE',...ref,startMinute:840,fault:'LUNDA_STOP'});
    assert.equal(moved.status,'PARTIAL');
    assert.equal(view().entries[0].copies.filter(c=>c.current).length,1);
    assert.throws(()=>execute({...slot,action:'CREATE'}),is('SIMULATION_BUSY'));
    assert.throws(()=>execute({...slot,action:'CREATE',startMinute:840}),is('SIMULATION_BUSY'));
    now+=11000; reg.ingest(date,frame(),[]);
    now+=31000; reg.ingest(date,frame(),[]);
    assert.equal(view().entries[0].status,'MANUAL');
    assert.equal(reg.dueRecovery(date),undefined);
    assert.equal(view().entries[0].recovery?.attempts,3);
    const retry={action:'RETRY',id:first.id,revision:2};
    assert.throws(()=>execute({...retry,revision:1}),is('SIMULATION_VERSION'));
    assert.equal(execute(retry).status,'SIMULATED');
    assert(view().entries[0].copies.every(c=>c.current && c.startMinute===840));
    assert.equal(view().journal.filter(l=>l.action==='MOVE'&&l.target==='VIVA').length,1);
    const cancelled=execute({...retry,action:'CANCEL',fault:'VIVA_DOWN'});
    assert.equal(cancelled.status,'PARTIAL');
    assert(view().entries[0].recovery?.removing);
    assert.throws(()=>execute({...slot,action:'CREATE',startMinute:840}),is('SIMULATION_BUSY'));
    now+=11000;
    reg.unavailable(date,now);
    reg.retryRemovals();
    reg.ingest(date,frame(),[]);
    assert.equal(view().entries[0].status,'CANCELLED');
    assert.equal(view().entries[0].copies.length,0);
    assert.equal(view().journal.filter(l=>l.action==='REMOVE').length,2);
    const x=execute({...slot,action:'CREATE',fault:'LUNDA_DOWN'});
    now+=11000; reg.ingest(date,frame(true),[]);
    assert.equal(view().entries.find(e=>e.id===x.id)?.status,'CONFLICT');
    assert.equal(view().entries.find(e=>e.id===x.id)?.copies.length,1);
    assert.equal(view().entries.find(e=>e.id===x.id)?.recovery?.nextAt,null);
    reg.ingest(date,frame(),[]);
    assert.equal(view().entries.find(e=>e.id===x.id)?.status,'MANUAL');
    assert.equal(execute({action:'RETRY',id:x.id,revision:1}).status,'SIMULATED');
    execute({id:x.id,action:'CANCEL',revision:1});
    const y=execute({...slot,action:'CREATE',fault:'LUNDA_LOST'});
    now+=11000; reg.ingest(date,frame(true),[]);
    assert.equal(view().entries.find(e=>e.id===y.id)?.status,'CONFLICT');
    assert.equal(view().entries.find(e=>e.id===y.id)?.recovery,undefined);
    execute({id:y.id,action:'CANCEL',revision:1});
    now+=61000; reg.ingest(date,frame(),[]);
    assert(view().entries.every(e=>!e.copies.length));
  } finally {await monitor.close();}
}

async function storage() {
  const file=join(root,'isolated-desk.sqlite'),sim=join(root,'isolated-registry.sqlite');
  prepareReviewDesk(file);prepareBookingCards(file);chmodSync(file,0o600);prepareSimulation(sim);
  const desk=new ReviewDesk(file);
  const holdId=(await desk.acquire(user,slot,randomUUID(),async()=>({
    outcome:'OFFER' as const,checkedAt:new Date(now).toISOString()
  }))).id!;
  desk.saveCard(user,holdId,card,randomUUID());
  const cmd=parseSimulationCommand({action:'CONFIRM',source:'CUP',stationId,date,holdId,cardVersion:1});
  const sqlite=require('node:sqlite');
  const db=new sqlite.DatabaseSync(sim);
  db.exec('PRAGMA journal_mode=WAL');db.close();
  const reg=new SimulationRegistry(sim);
  assert.throws(()=>reg.confirm(user.id,randomUUID(),cmd,desk),is('SIMULATION_STORAGE_MODE'));
  reg.close();desk.close();
  // Crash after both files have been modified inside an uncommitted transaction.
  const child=require('node:child_process').spawnSync(process.execPath,['-e',`
    const db=new (require('node:sqlite').DatabaseSync)(process.argv[1]);
    db.exec('PRAGMA journal_mode=DELETE');
    db.prepare('ATTACH DATABASE ? AS held').run(process.argv[2]);
    db.exec("BEGIN IMMEDIATE; DELETE FROM held.desk_details; DELETE FROM zavidovo_sim");
    process.exit(23);
  `,sim,file]);
  assert.equal(child.status,23);
  const reopened=new SimulationRegistry(sim), retained=new ReviewDesk(file);
  assert.equal(retained.card(user,holdId).version,1);assert.equal(reopened.view(date,user.id).total,0);
  reopened.ingest(date,frame(),[]);
  assert.equal(reopened.confirm(user.id,randomUUID(),cmd,retained).status,'SIMULATED');
  assert.throws(()=>reopened.confirm(user.id,randomUUID(),cmd,retained),is('SCHEDULE_CARD_FORBIDDEN'));
  reopened.close();retained.close();
}

(async()=>{
  process.env.SCHEDULING_VIVA_ZAVIDOVO='review';
  delete process.env.SCHEDULING_LUNDA_JSON;
  Logger.overrideLogger(false);
  global.fetch=async()=>{throw Error('NO_EXTERNAL_CALLS')};
  Date.now=()=>now;
  await confirm();await recovery();await storage();
  console.log('scheduling-confirmation: ok');
})().catch(err=>{console.error(err);process.exitCode=1;}).finally(()=>{
  Date.now=realNow;rmSync(root,{recursive:true,force:true});
});
