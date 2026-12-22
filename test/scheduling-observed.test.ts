import * as assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { chmodSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Logger } from '@nestjs/common';
import type { RequestUser } from '../src/common/rbac/request-user.interface';
import type { ZavidovoSchedule } from '../src/integrations/viva/zavidovo-schedule';
import { prepareBookingCards, prepareReviewDesk } from '../src/scheduling/review-desk';
import { SchedulingService } from '../src/scheduling/scheduling.service';
import { MemorySchedulingStore } from '../src/scheduling/scheduling.store';
import { LundaClub } from '../src/scheduling/lunda';
import { prepareSimulation, SimulationRegistry } from '../src/scheduling/simulation/registry';
import { SimulationMonitor } from '../src/scheduling/simulation/monitor';
import { allowsLundaRead, observationConfig, prepareObservedRegistry } from '../src/scheduling/simulation/observation-gate';
import { cursorValue } from '../src/scheduling/simulation/observed';

const root=mkdtempSync(join(tmpdir(),'cup-observe-'));
const date='2027-01-03', tomorrow='2027-01-04', stationId='Zavidovo';
const original={fetch:global.fetch,now:Date.now};
let now=Date.parse(date+'T09:00:00+03:00');
const slot={date,courtId:'court-1',startMinute:720,durationMinutes:60};
const courts=Array.from({length:6},(_,i)=>({uid:'foreign-'+i,active:true}));
const map=new Map(courts.map((c,i)=>['court-'+(i+1),c.uid]));
const user:RequestUser={id:'staff',roles:[],authSource:'token',stationIds:[stationId],
  permissions:['schedule:read','schedule:write'],connectorRoutes:[]};
const vivaKey='d'.repeat(64);
function frame() {
  const rental={...slot,startMinute:960,kind:'rental' as const};
  return {observations:[{key:vivaKey,slot:rental}],snapshot:{checkedAt:new Date(++now).toISOString(),
    slots:[rental],unverifiedCourts:[],offers:[slot,{...slot,startMinute:840}],closures:[]}};
}
const viva={simulationDay:async()=>frame(),day:async()=>frame().snapshot} as unknown as ZavidovoSchedule;
const secret='synthetic-club-only';
const uid='provider-private';
const cursor='2027-01-03T06:00:00.000001Z', next='2027-01-03T06:00:00.000002Z';
let desired=cursor, more=false, affected=true, offline=false, malformed=false, cancelled=false, visible=true;
let detailCancelled=false;
let begin=date+'T12:00:00', placeholder=false, courtUid='foreign-0', missing=false;
const reads:string[]=[];
let writes=0, limited=false;
const transport:typeof fetch=async (target,init)=>{
  now+=200;
  if (init?.method!=='GET'||init.body) writes++;
  assert.equal(init?.redirect,'error');
  assert(allowsLundaRead(target,init));
  const url=new URL(String(target));
  assert.equal(url.origin,'https://partner-api.lundapadel.app');
  assert.equal(new Headers(init.headers).get('X-Api-Key'),secret);
  reads.push(url.pathname);
  const reply=(result:unknown)=>Response.json({result});
  if (offline) throw Error('private-error');
  const status=cancelled?'CANCELLED':'PAID';
  switch(url.pathname) {
    case '/v1/courts':return reply(courts);
    case '/v1/bookings/changes':
      assert.equal(url.searchParams.get('limit'),'10');
      if (limited) return new Response(null,{status:429,headers:{'retry-after':'90'}});
      return reply({items:affected?[{uid,status,updatedAt:desired},{uid,status,updatedAt:desired}]:[],hasNext:more,nextCursor:desired});
    case '/v1/bookings':return reply({items:visible?[{uid,status}]:[],hasNext:false});
    case '/v1/bookings/load':
      assert.equal(url.searchParams.get('uid'),uid);
      if (missing) return new Response(null,{status:404});
      return reply({uid,updatedAt:begin.endsWith('T16:00:00') && desired==='2027-01-03T06:00:03Z' ? '2027-01-03T06:00:03.5Z' : desired,status:detailCancelled?'CANCELLED':status,placeholder,customer:placeholder?null:{name:'not-in-registry'},
        slots:[{courtUid:malformed?'unmapped':courtUid,begin,duration:60}]});
    default:throw Error('unexpected path');
  }
};
const makeClub=()=>new LundaClub('observe',secret,map,stationId,undefined,transport);

async function changes() {
  const club=makeClub(), binding=club.observationBinding;
  const file=join(root,'read.sqlite');
  prepareSimulation(file,binding);
  assert.throws(()=>new SimulationRegistry(file),/SCHEMA/);
  assert.throws(()=>new SimulationRegistry(file,'1'.repeat(64)),/BINDING/);
  const mock=join(root,'training.sqlite');
  prepareSimulation(mock);
  assert.throws(()=>prepareSimulation(mock,binding),/SCHEMA/);
  let r=new SimulationRegistry(file,binding);
  let monitor=new SimulationMonitor(r,viva,async()=>[],club);
  const view=()=>r.view(date,user.id);
  const incoming=()=>view().entries.find(e=>e.source==='LUNDA')!;
  try {
    assert.throws(()=>cursorValue('2027-02-31T12:00:00Z'));
    assert.throws(()=>cursorValue('2027-01-03T12:00:00+03:00'));
    more=true;
    await Promise.all([monitor.poll(),monitor.poll()]);
    assert.equal(reads.filter(x=>x.endsWith('/changes')).length,1);
    assert.equal(view().connection.lunda,'CATCHING_UP');
    assert.equal(r.feedState()?.cursor,cursor);
    assert.equal(incoming().status,'SIMULATED');
    assert(!incoming().editable);
    const id=incoming().id;
    assert.deepEqual(view().connection.plans.map(q=>q.target).sort(),['LUNDA','VIVA']);
    assert.equal(view().journal.filter(q=>q.action==='IMPORT'&&q.source==='LUNDA').length,1);
    await monitor.close();
    r=new SimulationRegistry(file,binding);
    monitor=new SimulationMonitor(r,viva,async()=>[],club);
    const baseline=r.feedState()!.pending;
    assert.equal(baseline.length,182);
    for(const offset of [14,30,182]) assert(baseline.includes(new Date(Date.parse(date)+offset*86400000).toISOString().slice(0,10)));
    assert.equal(r.feedState()?.cursor,cursor);
    more=false;desired=next;
    const page=await club.changes(cursor);
    r.applyChanges(page);
    assert.throws(()=>r.applyChanges(page));
    assert.equal(incoming().id,id);
    assert.equal(incoming().revision,1);
    assert.equal(r.feedState()?.cursor,next);
    desired=cursor;
    await assert.rejects(club.changes(next));
    desired=next;more=true;
    await assert.rejects(club.changes(next));
    more=false;desired='2027-01-03T06:00:01Z'; malformed=true;
    await assert.rejects(club.changes(next));
    malformed=false; missing=true;
    await assert.rejects(club.changes(next));
    assert.equal(r.feedState()?.cursor,next);
    missing=false;begin=date+'T14:00:00';
    r.applyChanges(await club.changes(next));
    assert(!view().ready);
    await monitor.refresh(date);
    assert.equal(incoming().id,id);
    assert.equal(incoming().revision,2);
    assert.equal(incoming().startMinute,840);
    assert.equal(view().connection.plans.find(p=>p.origin===id)?.action,'MOVE');
    visible=false;
    await monitor.refresh(date);
    assert.equal(incoming().status,'MISSING');
    assert.equal(incoming().copies.length,1);
    visible=true;cancelled=true;missing=true;desired='2027-01-03T06:00:02Z';
    r.applyChanges(await club.changes(r.feedState()!.cursor));
    assert.equal(incoming().status,'CANCELLED');
    assert.equal(incoming().copies.length,0);
    assert.equal(view().connection.plans.find(p=>p.origin===id)?.action,'REMOVE');
    missing=false;cancelled=false;placeholder=true;
    desired='2027-01-03T06:00:03Z';
    r.applyChanges(await club.changes(r.feedState()!.cursor));
    await monitor.refresh(date);
    assert.equal(incoming().status,'REVIEW');
    assert.equal(incoming().copies.length,0);
    placeholder=false;begin=date+'T23:30:00';
    // A cancellation can land between the listing and the fresh detail request.
    detailCancelled=true;
    const updated=await club.observedDay(date);
    assert.equal(updated.length,1);
    assert.equal(updated[0].cancelled,true);
    assert.deepEqual(updated[0].slots,[]);
    detailCancelled=false;
    const split=await club.observedDay(date);
    assert.deepEqual(split[0].slots.map(s=>[s.date,s.durationMinutes]),[[date,30],[tomorrow,30]]);
    begin=date+'T16:00:00';
    await monitor.refresh(date);
    assert.equal(incoming().status,'CONFLICT');
    assert.equal(view().connection.plans.length,0);
    offline=true;
    await assert.rejects(monitor.poll());
    assert.equal(view().connection.lunda,'FAILED');
    assert.equal(r.feedState()?.cursor,desired);
    offline=false;now+=61000;affected=false;
    await monitor.poll();
    assert.equal(view().connection.lunda,'OBSERVED');
    assert(r.feedState()!.pending.length>=180);
    // Pause on malformed detail, but continue authoritative full reads and resume from
    // the same cursor once the provider repairs it.
    now+=61000;affected=true;malformed=true;desired='2027-01-03T06:00:04Z';
    await assert.rejects(monitor.poll());
    assert.equal(view().connection.reason,'DETAIL');
    assert.equal(view().connection.failures,1);
    assert.notEqual(r.feedState()?.cursor,desired);
    now+=61000;malformed=false;
    await monitor.poll();
    assert.equal(r.feedState()?.cursor,desired);
    assert.equal(view().connection.failures,0);
    now+=61000;limited=true;
    await assert.rejects(monitor.poll());
    assert.equal(view().connection.reason,'LIMIT');
    const before=reads.length;
    now+=61000;
    await assert.rejects(monitor.poll());
    assert.equal(reads.length,before);
    now+=91000;limited=false;affected=false;
    await monitor.poll();
    assert.equal(view().connection.lunda,'OBSERVED');
    for(const text of [uid,secret,'not-in-registry','private-error',courtUid,cursor]) {
      assert(!JSON.stringify(view()).includes(text));
      if (text!==cursor) assert(!readFileSync(file).includes(text));
    }
  } finally { await monitor.close(); }
}

async function horizon() {
  const file=join(root,'baseline.sqlite');
  const binding=makeClub().observationBinding;
  prepareSimulation(file,binding);
  let registry=new SimulationRegistry(file,binding);
  try {
    registry.applyChanges({next:cursor,more:false,bookings:[]});
    const dates=registry.feedState()!.pending;
    assert.equal(dates.length,183);
    assert(!registry.view(date,user.id).connection.complete);
    // Cold start with an empty incremental feed, including bookings outside two weeks.
    for (const [i,d] of dates.entries()) {
      if (i===15) {
        registry.close();
        registry=new SimulationRegistry(file,binding);
        assert.equal(registry.feedState()!.pending.length,168);
      }
      const remote=[14,30,182].includes(i)?[{
        key:String(i).padStart(64,'0'),cancelled:false,slots:[{...slot,date:d,technical:false}]
      }]:[];
      registry.ingest(d,{observations:[],snapshot:{...frame().snapshot,slots:[]}},[],remote);
      if (remote.length) assert.equal(registry.view(d,user.id).entries[0].copies[0]?.target,'VIVA');
    }
    assert(registry.view(date,user.id).connection.complete);
    now+=86400000;
    registry.applyChanges({cursor,next,more:false,bookings:[]});
    assert.equal(registry.feedState()!.pending.length,183);
    assert(!registry.view(tomorrow,user.id).connection.complete);
    now-=86400000;
  } finally { registry.close(); }
}

async function desk() {
  begin=date+'T14:00:00';visible=true;affected=true;desired=next;
  process.env.SCHEDULING_LUNDA_JSON=JSON.stringify({Zavidovo:{mode:'observe',courts:Object.fromEntries(map)}});
  process.env.SCHEDULING_LUNDA_KEY_ZAVIDOVO=secret;
  process.env.SCHEDULING_VIVA_ZAVIDOVO='review';
  const file=join(root,'desk.sqlite'), reg=join(root,'observed.sqlite');
  prepareReviewDesk(file);prepareBookingCards(file);chmodSync(file,0o600);
  const svc=new SchedulingService(new MemorySchedulingStore(),viva);
  try {
    assert.throws(()=>svc.enableReviewDesk(file));
    assert.throws(()=>svc.enableObservedReview(file,reg));
    const env={SCHEDULING_LUNDA_JSON:process.env.SCHEDULING_LUNDA_JSON,
      SCHEDULING_LUNDA_KEY_ZAVIDOVO:secret,SCHEDULING_VIVA_ZAVIDOVO:'review'};
    assert.throws(()=>observationConfig({...env,SCHEDULING_VIVA_ZAVIDOVO:'primary'}));
    assert.throws(()=>observationConfig({...env,SCHEDULING_LUNDA_KEY_LYUBERTSY:'synthetic'}));
    assert.throws(()=>observationConfig({...env,SCHEDULING_LUNDA_JSON:env.SCHEDULING_LUNDA_JSON.replace('observe','mirror')}));
    prepareObservedRegistry(reg,env);
    chmodSync(file,0o644);
    assert.throws(()=>svc.enableObservedReview(file,reg));
    chmodSync(file,0o600);
    svc.enableObservedReview(file,reg);
    const monitor=(svc as any).simulation as SimulationMonitor;
    while ((monitor as any).running) await new Promise(resolve=>setImmediate(resolve));
    const day=async()=>svc.getDay(user,stationId,date);
    const simulation=async()=> (await day()).simulation!;
    const cmd={stationId,source:'LUNDA',action:'CREATE',...slot};
    await assert.rejects(svc.simulate(user,cmd,randomUUID()),(e:any)=>e.getResponse().code==='SIMULATION_OBSERVED');
    assert.equal((await svc.getDay({...user,permissions:['schedule:read']},stationId,date)).simulation,undefined);
    assert.equal((await svc.hold(user,{stationId,...slot,startMinute:840},randomUUID())).outcome,'BUSY');
    const hold=await svc.hold(user,{stationId,...slot},randomUUID());
    assert.equal(hold.outcome,'HELD');
    const holdId=hold.id!;
    svc.saveCard(user,holdId,{version:0,customer:'Private example',phone:'',coach:'',note:'',
      participants:2,activity:'COURT_RENTAL',priceKopecks:0,payment:'FREE'},randomUUID());
    const confirm={stationId,source:'CUP',action:'CONFIRM',holdId,cardVersion:1,date};
    begin=date+'T12:00:00';desired='2027-01-03T06:00:22Z';now+=21000;
    await (svc as any).reviewHeldCourts();
    assert.equal((await day()).desk?.holds[0].availability,'BUSY');
    await assert.rejects(svc.simulate(user,confirm,randomUUID()),(e:any)=>{assert.equal(e.getResponse().code,'SIMULATION_BUSY');return true;});
    assert.equal(svc.card(user,holdId).version,1);
    offline=true;now+=21000;
    await (svc as any).reviewHeldCourts();
    const unavailable=await day();
    assert(!unavailable.lunda?.available && !unavailable.viva?.reviewStarts.length);
    assert(unavailable.desk?.journal.some(j=>j.reason==='LUNDA_READ'));
    await assert.rejects(svc.simulate(user,confirm,randomUUID()));
    offline=false;now+=61000;begin=date+'T14:00:00';desired='2027-01-03T06:01:23Z';
    const key=randomUUID();
    const outcome=await svc.simulate(user,confirm,key);
    assert.equal(outcome.status,'SIMULATED');
    assert.deepEqual(await svc.simulate(user,confirm,key),outcome);
    const result=await simulation();
    assert.equal(result.connection.dispatch,'DISABLED');
    assert.deepEqual(result.connection.plans.filter(p=>p.origin===outcome.id).map(p=>p.target),['VIVA','LUNDA']);
    assert(!JSON.stringify(result).includes('Private example'));
    assert(!readFileSync(reg).includes('Private example'));
  } finally {await svc.onModuleDestroy();}
}
async function plainObserveListLag() {
  const uid='lagging-cancelled';
  const detailAt='2027-01-03T06:00:01.000Z', listAt='2027-01-03T06:00:01.001Z';
  const detail={uid,status:'CANCELLED',placeholder:false,payedSum:0,forSplitGame:false,payments:[],
    slots:[{courtUid:courts[0].uid,begin:date+'T15:00:00',duration:60}],updatedAt:detailAt};
  const row={uid,status:'CANCELLED',placeholder:false,payedSum:0,updatedAt:listAt,
    begin:date+'T15:00:00',end:date+'T16:00:00'};
  const t:typeof fetch=async (target)=>{
    const u=new URL(String(target));
    if(u.pathname==='/v1/courts') return Response.json({result:courts});
    if(u.pathname==='/v1/bookings') return Response.json({result:{items:[row],hasNext:false}});
    if(u.pathname==='/v1/bookings/load') return Response.json({result:detail});
    throw Error('unexpected-path');
  };
  const club=new LundaClub('observe',secret,map,stationId,undefined,t);
  const rows=await club.observedDay(date);
  assert.equal(rows.length,1);
  assert.equal(rows[0].cancelled,true);
  assert.equal(rows[0].listedAt,listAt);
  assert.equal(rows[0].slots.length,0);
  const regFile=join(root,'plain-observe-lag.sqlite');
  prepareSimulation(regFile,club.observationBinding);
  const registry=new SimulationRegistry(regFile,club.observationBinding);
  try { assert.equal(registry.ingest(date,frame(),[],rows),true); }
  finally { registry.close(); }
}
async function plainObserveBoundary() {
  const uid='boundary-observed';
  const at='2027-01-03T06:00:01.000Z';
  const detail={uid,status:'NOT_PAID',placeholder:false,payedSum:0,forSplitGame:false,payments:[],totalPrice:0,
    slots:[{courtUid:courts[0].uid,begin:date+'T15:00:00',duration:60}],updatedAt:at};
  const row={uid,status:'NOT_PAID',placeholder:false,payedSum:0,updatedAt:at,
    begin:date+'T15:00:00',end:date+'T16:00:00'};
  const t:typeof fetch=async (target)=>{
    const u=new URL(String(target));
    if(u.pathname==='/v1/courts') return Response.json({result:courts});
    if(u.pathname==='/v1/bookings/changes') {
      const cur=u.searchParams.get('cursor');
      assert(!cur || cur===at);
      return Response.json({result:{items:[row],hasNext:false,nextCursor:at}});
    }
    if(u.pathname==='/v1/bookings/load') return Response.json({result:detail});
    throw Error('unexpected-path');
  };
  const club=new LundaClub('observe',secret,map,stationId,undefined,t);
  const page0=await club.changes();
  assert.equal(page0.next,at);
  const page1=await club.changes(page0.next!);
  assert.equal(page1.next,at);
  const file=join(root,'plain-observe-boundary.sqlite');
  prepareSimulation(file,club.observationBinding);
  const registry=new SimulationRegistry(file,club.observationBinding);
  try {
    registry.applyChanges(page0);
    registry.applyChanges(page1);
    assert.equal(registry.feedState()?.cursor,at);
  } finally { registry.close(); }
}
async function run() {
  Logger.overrideLogger(false);
  global.fetch=transport;
  Date.now=()=>now;
  try {
    const init:RequestInit={method:'GET',headers:{'X-Api-Key':secret},redirect:'error',signal:AbortSignal.timeout(1000)};
    const base='https://partner-api.lundapadel.app/v1/';
    for (const suffix of ['bookings/create','bookings/cancel','bookings/update','bookings/changes?limit=10&limit=10',
      'bookings/load?uid=valid&other=x','bookings/load?externalId=x','courts?test=1']) {
      assert(!allowsLundaRead(base+suffix,init));
    }
    assert(!allowsLundaRead(base+'courts',{...init,method:'POST'}));
    assert(!allowsLundaRead(base+'courts',{...init,redirect:'follow'}));
    assert(!allowsLundaRead(base.replace('.app','.app.example')+'courts',init));
    await changes();await horizon();await desk();
    await plainObserveListLag();
    await plainObserveBoundary();
    assert.equal(writes,0);
    console.log('scheduling-observed: ok');
  } finally {
    Date.now=original.now;global.fetch=original.fetch;
    rmSync(root,{recursive:true,force:true});
  }
}
run().catch(e=>{console.error(e);process.exitCode=1;});