import * as assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { openCourtOneReview, prepareCourtOneReview } from '../src/scheduling/simulation/court-one-review';
import { prepareSimulation, SimulationRegistry } from '../src/scheduling/simulation/registry';
import { operationalDay } from '../src/scheduling/simulation/observed';
import { SchedulingService } from '../src/scheduling/scheduling.service';
import { MemorySchedulingStore } from '../src/scheduling/scheduling.store';
import type { ZavidovoSchedule } from '../src/integrations/viva/zavidovo-schedule';
import { LundaClub } from '../src/scheduling/lunda';
import { allowsLundaRead } from '../src/scheduling/simulation/observation-gate';
import type { ScheduleOccurrence } from '../src/scheduling/scheduling.types';

const dir = mkdtempSync(join(tmpdir(), 'cup-one-review-'));
const settings = { apiKey:'synthetic-reader', courtUid:'fixture-court', file:join(dir,'reading.sqlite') };
const now = Date.now;
let clock = Date.parse('2030-12-24T06:00:00Z');
const date = operationalDay(clock);
const days = Array.from({length:14}, (_,i)=>operationalDay(clock,i));
const uid = 'fixture-customer-order';
const courtId = 'court-1';
const active = { uid:settings.courtUid, active:true, number:1, name:'Корт №1' };
let catalogue = [active];
const v1 = '2030-12-24T05:10:01.000001Z', v2 = '2030-12-24T05:10:01.000002Z';
const v3 = '2030-12-24T05:10:02Z';
let version = v1, summary = v1, next = v1, cancelled = false, hidden = false;
let begin = date+'T12:00:00', cursor: string|null = null;
let failure = '', quota = 0, requests = 0;
const datesRead = new Set<string>();
const sources: Parameters<typeof openCourtOneReview>[1] = {
  store: {
    async governLunda(station) { assert.equal(station,'Zavidovo'); quota++; },
    async listByDay(station,d) {
      assert.equal(station,'Zavidovo');
      return [{courtId:'court-2'}, ...(d===date ? [{
        courtId, date, stationId:station, id:'local-private', source:'CUP', status:'CONFIRMED',
        type:'COURT_RENTAL', startMinute:960, durationMinutes:60
      }] : [])] as ScheduleOccurrence[];
    }
  },
  viva: { async simulationDay(d) {
    datesRead.add(d);
    const rental={courtId:'court-2',startMinute:780,durationMinutes:60,kind:'rental' as const};
    const slot = {...rental,courtId,startMinute:660};
    return {observations:[{key:'a'.repeat(64),slot:rental}, ...(d===date ? [{key:'b'.repeat(64),slot}] : [])],
      snapshot:{checkedAt:new Date(++clock).toISOString(),closures:[{...slot,startMinute:1200,kind:'closure' as const}],slots:[rental,...(d===date?[slot]:[])],
        unverifiedCourts:failure==='viva'?[courtId]:['court-2'],
        offers:[720,840,960].map(startMinute=>({courtId,startMinute,durationMinutes:90}))}};
  }},
  transport: async (target,init) => {
    assert(init && allowsLundaRead(target,init));
    requests++; clock+=150;
    const url=new URL(String(target)), q=url.searchParams;
    const ok=(result:unknown)=>Response.json({result});
    const row={uid,updatedAt:summary,placeholder:false,status:cancelled?'CANCELLED':'PAID'};
    if (url.pathname==='/v1/courts') return ok(catalogue);
    if (url.pathname==='/v1/bookings/changes') {
      cursor=q.get('cursor');
      if(failure==='network') throw Error('private-error');
      const items=cursor===next ? [] : [row];
      return ok({items,nextCursor:next,hasNext:false});
    }
    if (url.pathname==='/v1/bookings') {
      const shown=!hidden && q.get('dateFrom')!<=begin && q.get('dateTo')!>begin;
      return ok({items:shown?[row]:[],hasNext:false});
    }
    assert.equal(url.pathname,'/v1/bookings/load');
    assert.equal(q.get('uid'),uid);
    if(failure==='missing')return new Response(null,{status:404});
    return ok({...row,updatedAt:version,customer:{name:'private-name'},slots:[{courtUid:active.uid,begin,duration:90}]});
  }
};

function outsideVersions() {
  const file=join(dir,'departed.sqlite'), binding='d'.repeat(64), key='b'.repeat(64);
  prepareSimulation(file,binding);
  let registry=new SimulationRegistry(file,binding,14);
  const event=(revision:number, offset:number|null)=>{
    const stamp=(n:number)=>new Date(clock-60000+n*1000).toISOString();
    const previous=registry.feedState()?.cursor;
    const next=previous ? new Date(Date.parse(previous)+1000).toISOString() : stamp(20);
    const slots=offset===null?[]:[{date:operationalDay(clock,offset),courtId,startMinute:720,durationMinutes:60,technical:false}];
    registry.applyChanges({cursor:previous,next,more:false,bookings:[{key,slots,cancelled:offset===null,updatedAt:stamp(revision)}]});
  };
  try {
    event(2,30);
    registry.close();
    registry=new SimulationRegistry(file,binding,14);
    const before=registry.feedState()?.cursor;
    assert.throws(()=>event(1,0));
    assert.equal(registry.feedState()?.cursor,before);
    event(2,30);
    event(4,31);
    assert.throws(()=>event(3,0));
    assert.throws(()=>event(4,0));
    event(6,null);
    assert.throws(()=>event(5,0));
    assert(registry.courtOneReport().every(d=>!d.intervals.length));
    event(7,0);
    assert.equal(registry.courtOneReport()[0].intervals.length,1);
  } finally { registry.close(); }
}

async function listDetailLag() {
  const row={uid,updatedAt:'2030-12-24T05:10:01.003Z',placeholder:false,status:'NOT_PAID',payedSum:0,
    begin:date+'T12:00:00',end:date+'T13:00:00'};
  const slot={courtUid:active.uid,begin:row.begin,duration:60};
  const item={...row,updatedAt:'2030-12-24T05:10:01.000Z',slots:[slot],forSplitGame:false,payments:[]};
  let patch:Record<string,unknown>={};
  let more=false, size=1, boundary=row.updatedAt;
  const club=LundaClub.courtOneReader(settings.apiKey,active.uid,async()=>{},async (target,init)=>{
    assert(init && allowsLundaRead(target,init));
    clock+=150;
    const path=new URL(String(target)).pathname;
    return Response.json({result:path==='/v1/courts' ? [active] : path.endsWith('/load') ? {...item,...patch} :
      {items:Array(size).fill(row),hasNext:more,nextCursor:boundary}});
  });
  const trace:import('../src/scheduling/lunda').LundaDayTrace={phase:'COURTS'};
  assert.equal((await club.observedDay(date,trace))[0].updatedAt,item.updatedAt);
  assert.equal(trace.phase,'MAPPING');
  const event=await club.changes();
  assert.equal(event.bookings[0].updatedAt,item.updatedAt);
  assert.equal(event.next,row.updatedAt);
  assert.equal(event.bookings[0].listedAt,row.updatedAt);
  const file=join(dir,'lag.sqlite');
  prepareSimulation(file,club.observationBinding);
  let registry=new SimulationRegistry(file,club.observationBinding,14);
  registry.applyChanges(event);
  registry.close();
  registry=new SimulationRegistry(file,club.observationBinding,14);
  try {
    const before=registry.courtOneReport();
    // Lunda returns the last summary again at the inclusive cursor, even after restart.
    const repeated=await club.changes(event.next);
    assert.deepEqual(repeated.bookings,event.bookings);
    registry.applyChanges(repeated);
    assert.equal(registry.feedState()?.cursor,event.next);
    assert.deepEqual(registry.courtOneReport(),before);
    assert.throws(()=>registry.applyChanges({...repeated,more:true}));
    assert.throws(()=>registry.applyChanges({...repeated,bookings:[{...event.bookings[0],listedAt:undefined}]}));
    const prior=event.bookings[0];
    const changed={...prior,slots:[{...prior.slots[0],startMinute:900}]};
    assert.throws(()=>registry.applyChanges({...repeated,bookings:[changed]}));
    assert.deepEqual(registry.courtOneReport(),before);
    more=true;
    await assert.rejects(club.changes(event.next),/CHANGE_INVALID/);
    more=false;size=10;
    await assert.rejects(club.changes(event.next),/CHANGE_INVALID/);
    size=1;boundary=v1;
    await assert.rejects(club.changes(event.next),/CHANGE_INVALID/);
    boundary=event.next;
    const tied={...prior,key:'e'.repeat(64),slots:[{...prior.slots[0],startMinute:960}]};
    registry.applyChanges({...repeated,bookings:[prior,tied]});
    registry.applyChanges({...repeated,bookings:[tied,prior]});
    assert.equal(registry.courtOneReport()[0].intervals.length,2);
    assert.equal(registry.feedState()?.cursor,event.next);
    const withTie=registry.courtOneReport();
    const moved={...event.bookings[0],slots:[{...event.bookings[0].slots[0],startMinute:900}]};
    for (const [listedAt,updatedAt] of [
      ['2030-12-24T05:10:01.002Z','2030-12-24T05:10:01.001Z'],
      ['2030-12-24T05:10:01.003Z','2030-12-24T05:10:01.002Z']
    ]) {
      assert.throws(()=>registry.applyChanges({cursor:event.next,next:v3,more:false,bookings:[{...moved,listedAt,updatedAt}]}));
      assert.equal(registry.feedState()?.cursor,event.next);
      assert.deepEqual(registry.courtOneReport(),withTie);
    }
    registry.applyChanges({cursor:event.next,next:v3,more:false,bookings:[{...moved,listedAt:undefined,updatedAt:v3}]});
    assert.equal(registry.courtOneReport()[0].intervals[0].startMinute,900);
  } finally {registry.close();}
  for(patch of [
    {updatedAt:'2030-12-24T05:10:00.999Z'}, {updatedAt:'2030-12-24T05:10:01.002999Z'},
    {status:'CANCELLED'}, {externalId:'another'}, {payedSum:10}, {payments:[{}]}, {payments:undefined},
    {placeholder:true}, {forSplitGame:true}, {slots:[slot,slot]}, {slots:[{...slot,duration:90}]},
    {slots:[{...slot,begin:date+'T13:00:00'}]}, {slots:[{...slot,courtUid:'foreign'}]}
  ]) await assert.rejects(club.observedDay(date), /LUNDA_UNAVAILABLE/);
  patch={};
  row.status=item.status='PAID';
  await assert.rejects(club.changes(),/LUNDA_CHANGE_INVALID/);
  row.status=item.status='CANCELLED';
  assert.equal((await club.observedDay(date))[0].cancelled,true);
  patch={slots:[{...slot,courtUid:'foreign'}]};
  await assert.rejects(club.observedDay(date));
}

async function expandedCatalogue() {
  const otherCourts=['second','third','fourth'] as const;
  const four=[active,...otherCourts.map((uid,i)=>({uid,name:'Корт №'+(i+2),number:i+2,active:true}))];
  const options={...settings,otherCourts,file:join(dir,'four.sqlite')};
  prepareCourtOneReview(options);
  assert.throws(()=>openCourtOneReview({...options,otherCourts:undefined},sources),/BINDING/);
  assert.throws(()=>openCourtOneReview({...options,otherCourts:['third','second','fourth']},sources),/BINDING/);
  assert.throws(()=>prepareCourtOneReview({...options,otherCourts:[active.uid,'third','fourth']}),/LUNDA/);
  let roster=four.slice().reverse(), courts=[active.uid], stamp=v1;
  const club=LundaClub.courtOneReader(settings.apiKey,active.uid,async()=>{},async (target,init)=>{
    assert(init && allowsLundaRead(target,init));
    clock+=150;
    const path=new URL(String(target)).pathname;
    const row={uid,updatedAt:stamp,status:'PAID',placeholder:false};
    const slots=courts.map(courtUid=>({courtUid,begin,duration:90}));
    return Response.json({result:path==='/v1/courts' ? roster : path.endsWith('/load') ? {...row,slots} :
      {items:[row],hasNext:false,nextCursor:stamp}});
  },otherCourts);
  let registry=new SimulationRegistry(options.file,club.observationBinding,14);
  try {
    const first=await club.changes();
    registry.applyChanges(first);
    assert.equal(registry.courtOneReport()[0].intervals.length,1);
    courts=['second']; stamp=v2;
    const away=await club.changes(v1);
    assert.deepEqual(away.bookings[0],{key:first.bookings[0].key,cancelled:false,slots:[],outsideCourt:true,updatedAt:v2});
    assert.deepEqual(await club.observedDay(date),away.bookings);
    registry.applyChanges(away);
    registry.close();
    registry=new SimulationRegistry(options.file,club.observationBinding,14);
    assert(registry.courtOneReport().every(d=>!d.intervals.length));
    assert.throws(()=>registry.applyChanges({...first,cursor:v2,next:v3}));
    assert.throws(()=>registry.applyChanges({cursor:v2,next:v3,more:false,bookings:[{...away.bookings[0],cancelled:true}]}));
    assert.equal(registry.feedState()?.cursor,v2);
    courts=[active.uid,'second']; stamp=v3;
    await assert.rejects(club.changes(v2),/CHANGE_INVALID/);
    courts=['foreign'];
    await assert.rejects(club.observedDay(date),/UNAVAILABLE/);
    courts=[active.uid];
    registry.applyChanges(await club.changes(v2));
    assert.equal(registry.courtOneReport()[0].intervals.length,1);
    for(const delta of [{name:'Сингл №1'},{uid:'unknown'},{number:3},{active:false},{uid:active.uid}]) {
      roster=four.map((c,i)=>i===1 ? {...c,...delta} : c);
      await assert.rejects(club.observedDay(date),/UNAVAILABLE/);
    }
    roster=four.slice(0,3);
    await assert.rejects(club.changes(),/UNAVAILABLE/);
    for(const raw of [uid,active.uid,...otherCourts]) assert(!readFileSync(options.file).includes(raw));
  } finally { registry.close(); }
}

async function sixCourtCatalogueReader() {
  const extra=['second','third','fourth','fifth','sixth'];
  const roster=[active,...extra.map((uid,i)=>({uid,name:i===4?'Сингл корт №1':'Корт №'+(i+2),number:i+2,active:true}))];
  let calls=0;
  const club=LundaClub.courtOneReader(settings.apiKey,settings.courtUid,async()=>{},async (target,init)=>{
    assert(init && allowsLundaRead(target,init)); calls++;
    const path=new URL(String(target)).pathname;
    if(path==='/v1/courts') return Response.json({result:roster});
    assert.equal(path,'/v1/bookings/changes');
    return Response.json({result:{items:[],hasNext:false,nextCursor:v1}});
  },extra);
  const page=await club.changes();
  assert.equal(page.bookings.length,0);
  assert.equal(calls,2);
  assert.throws(()=>LundaClub.courtOneReader(settings.apiKey,settings.courtUid,async()=>{},async()=>new Response('{}'),['second','third','fourth','fifth']));
}

async function run(){
  Date.now=()=>clock;
  await listDetailLag();
  await expandedCatalogue();
  await sixCourtCatalogueReader();
  outsideVersions();
  prepareCourtOneReview(settings);
  assert.throws(()=>openCourtOneReview({...settings,courtUid:'wrong'},sources),/BINDING/);
  assert.throws(()=>new LundaClub('observe','key',new Map([[courtId,active.uid]]),'Zavidovo').observationBinding);
  let reader=openCourtOneReview(settings,sources);
  const day=()=>reader.report()[0];
  const remote=()=>day().intervals.find(e=>e.source==='LUNDA')!;
  const restart=async()=>{await reader.close();reader=openCourtOneReview(settings,sources);};
  try{
    assert.equal(requests,0);
    await Promise.all([reader.poll(),reader.poll()]);
    assert.equal(cursor,null);
    assert.deepEqual(reader.report().map(d=>d.date),days);
    assert.equal(day().pendingDays,13);
    assert(day().current);
    assert.equal(day().dispatch,'DISABLED');
    assert(day().intervals.filter(e=>e.source!=='LUNDA').every(e=>!e.vivaBreak));
    assert(!JSON.stringify(day()).includes('PadlHub '));
    assert.deepEqual(day().closures,[{courtId,startMinute:1200,durationMinutes:60}]);
    assert.deepEqual(day().intervals.map(e=>e.source).sort(),['CUP','LUNDA','VIVA']);
    assert.deepEqual(remote().preview,[{target:'VIVA',action:'BLOCK'}]);
    assert.deepEqual(remote().vivaBreak,{state:'PREVIEW',method:'POST',path:'/api/v1/breaks/batch'});
    assert.deepEqual(day().intervals.find(e=>e.source==='VIVA')!.preview,[{target:'LUNDA',action:'BLOCK'}]);
    for(let i=0;i<32;i++){clock+=10000;await reader.poll();}
    assert.deepEqual([...datesRead].sort(),days);
    assert.equal(day().pendingDays,0);
    await restart();
    next=summary=version=v2;begin=date+'T14:00:00';
    await reader.poll();
    assert.equal(cursor,v1);
    assert.equal(remote().startMinute,840);
    assert.deepEqual(remote().preview,[{target:'VIVA',action:'MOVE'}]);
    assert.deepEqual(remote().vivaBreak,{state:'NEEDS_BINDING',method:'PUT',path:'/api/v1/breaks/batch'});
    await restart();
    // An obsolete full-day snapshot must not overwrite the committed move.
    version=summary=v1;begin=date+'T12:00:00';
    await assert.rejects(reader.poll());
    assert.equal(cursor,v2);
    assert(!day().current);
    assert.equal(remote().startMinute,840);
    assert.deepEqual(remote().preview,[]);
    assert.equal(remote().vivaBreak,undefined);
    version=summary=v2;begin=date+'T14:00:00';
    next=v3;failure='missing';await restart();
    await assert.rejects(reader.poll());
    assert.equal(day().feed,'FAILED');
    assert.equal(day().reason,'DETAIL');
    assert.equal(remote().startMinute,840);
    failure='';await restart();hidden=true;
    await reader.poll();
    assert.equal(cursor,v2);
    await reader.poll(); // failed days rotate behind the rest of the sweep
    assert.equal(remote().status,'MISSING');
    hidden=false;failure='missing';cancelled=true;version=summary=next='2030-12-24T05:10:03Z';
    await restart();await reader.poll();
    assert.equal(remote().status,'CANCELLED');
    assert.deepEqual(remote().preview,[{target:'VIVA',action:'REMOVE'}]);
    assert.deepEqual(remote().vivaBreak,{state:'NEEDS_BINDING',method:'DELETE',path:'/api/v1/breaks/{id}'});
    failure='';cancelled=false;
    const move=async (time:string,second:number)=>{
      begin=time;
      version=summary=next='2030-12-24T05:10:'+String(second).padStart(2,'0')+'Z';
      await restart();await reader.poll();
    };
    await move(date+'T16:00:00',4);
    assert.equal(remote().status,'CONFLICT');
    assert.deepEqual(remote().preview,[]);
    assert.equal(remote().vivaBreak,undefined);
    const later=days[2];
    await move(later+'T12:00:00',5);
    assert.equal(remote(),undefined);
    assert(day().current);
    await restart();await reader.poll();
    const moved=reader.report()[2];
    assert(moved.current);
    assert.equal(moved.intervals[0].source,'LUNDA');
    assert.equal(moved.intervals[0].status,'SIMULATED');
    const beyond=operationalDay(clock,30);
    await move(beyond+'T12:00:00',6);
    assert(!reader.report().some(r=>r.intervals.some(e=>e.source==='LUNDA')));
    assert(!readFileSync(settings.file).includes(beyond));
    await move(date+'T11:00:00',7);
    assert.equal(remote().status,'CONFLICT');
    assert.deepEqual(remote().preview,[]);
    assert.equal(remote().vivaBreak,undefined);
    await move(date+'T12:00:00',8);
    assert.equal(remote().status,'SIMULATED');
    assert.equal(remote().preview[0].target,'VIVA');
    for(const bad of [[{...active,name:'Сингл №1'}],[active,{...active,uid:'wrong'}]]){
      catalogue=bad;await restart();await assert.rejects(reader.poll());
      assert(!day().current);
    }
    catalogue=[active];failure='viva';await restart();
    await assert.rejects(reader.poll());assert(!day().current);
    assert.equal(quota,requests);
    for(const value of [settings.apiKey,active.uid,uid,'private-name','local-private','private-error']){
      assert(!JSON.stringify(reader.report()).includes(value));
      assert(!readFileSync(settings.file).includes(value));
    }
    failure='';
    await move(days[13]+'T23:30:00',9);
    await reader.poll();
    assert.deepEqual(reader.report()[13].intervals.map(i=>i.durationMinutes),[30]);
    clock+=86400000;
    await restart();
    for(let i=0;i<32;i++){clock+=10000;await reader.poll();}
    assert.deepEqual(reader.report().slice(-2).map(d=>d.intervals.map(i=>i.durationMinutes)),[[30],[60]]);
    await reader.close();const count=requests;await reader.poll();assert.equal(requests,count);
    failure='';
    const store=Object.assign(new MemorySchedulingStore(),sources.store);
    const service=()=>new SchedulingService(store,sources.viva as ZavidovoSchedule);
    process.env.SCHEDULING_VIVA_ZAVIDOVO='primary';
    assert.throws(()=>service().enableCourtOneReview(settings,sources.transport),/COURT_ONE_MODE/);
    process.env.SCHEDULING_VIVA_ZAVIDOVO='review';
    const svc=service();
    try {
      const report=svc.enableCourtOneReview(settings,sources.transport);
      assert.throws(()=>svc.enableCourtOneReview(settings,sources.transport),/COURT_ONE_MODE/);
      assert.throws(()=>svc.enableReviewDesk(settings.file),/DESK_MODE/);
      await new Promise(resolve=>setImmediate(resolve));
      assert.equal(report().length,14);
    } finally { await svc.onModuleDestroy(); }
    assert.throws(()=>svc.enableCourtOneReview(settings,sources.transport),/COURT_ONE_MODE/);
    console.log('court-1 observe: 14 days, 3 sources, restart, stale versions, missing, cancellation, binding, GET only: OK');
  }finally{await reader.close();}
}
run().finally(()=>{Date.now=now;rmSync(dir,{recursive:true,force:true});}).catch(e=>{console.error(e);process.exitCode=1;});
