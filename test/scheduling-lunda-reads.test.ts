import * as assert from 'node:assert/strict';
import { LundaClub, classifyLundaFeedError } from '../src/scheduling/lunda';
import type { Link } from '../src/scheduling/mirror-journal';
import { SimulationMonitor } from '../src/scheduling/simulation/monitor';
import type { SimulationRegistry } from '../src/scheduling/simulation/registry';
import type { ZavidovoSchedule } from '../src/integrations/viva/zavidovo-schedule';

const realNow=Date.now, info=console.info;
let now=Date.parse('2030-01-08T06:00:00Z');
const date='2030-01-08', cursor='2030-01-08T05:10:00.001Z';
const courts=Array.from({length:6},(_,n)=>({uid:'private-court-'+n,number:n+1,
  active:true,name:n===5?'Сингл корт №1':'Корт №'+(n+1)}));
const uids=courts.map(c=>c.uid);
const row={uid:'private-id',status:'PAID',updatedAt:cursor,placeholder:false,
  begin:date+'T11:00:00',end:date+'T12:00:00',totalPrice:100,payedSum:100};
const reply=(result:unknown)=>Response.json({result});
const logs:string[]=[];

function fixture() {
  const calls:string[]=[];
  const config={court:0,active:true,fail:false,price:100,placeholder:false,blocked:false,empty:false};
  const govern=async()=>{if(config.blocked) throw Error('private-govern');now+=200;};
  const transport:typeof fetch=async (target,init)=>{
    assert.equal(init?.method,'GET');
    const url=new URL(String(target)), op=url.pathname.split('/').pop()!;
    calls.push(op);
    if (op==='courts') return reply(courts.map((c,i)=>({...c,active:i!==2||config.active})));
    if (config.fail) return new Response(null,{status:429,headers:{'retry-after':'60'}});
    const item={...row,placeholder:config.placeholder};
    if (op==='changes') return reply({items:config.empty?[]:[item],hasNext:false,nextCursor:cursor});
    if (op==='bookings') return reply({items:[{...item,totalPrice:config.price}],hasNext:false});
    assert.equal(op,'load');
    assert.equal(url.searchParams.get('uid'),row.uid);
    return reply({...item,customer:{name:'private-name'},slots:[{
      courtUid:uids[config.court] ?? 'unmapped',begin:item.begin,duration:60}]});
  };
  const writer=LundaClub.zavidovoMirror('private-fixture',uids,govern,transport);
  const reader=LundaClub.courtOneReader('private-fixture',uids[0],govern,transport,uids.slice(1));
  return {writer,reader,config,calls};
}

async function pass() {
  const {writer,reader,calls,config}=fixture();
  const page=await writer.changes(cursor);
  const frame=await writer.frame(date,page);
  assert.deepEqual(calls,['courts','changes','load','bookings']);
  assert.equal(frame.bookings[0].slots[0].courtId,'court-1');
  await frame.beforeWrite('JOURNAL');
  assert.deepEqual(calls.slice(-2),['courts','load']);
  config.court=1; // Same timestamps and summary, different court in the detail.
  await assert.rejects(frame.beforeWrite('VIVA'));
  const secondFrame=await writer.frame(date,await writer.changes(cursor));
  config.court=0;
  await assert.rejects(secondFrame.beforeWrite('JOURNAL'));
  config.court=1;
  assert.equal((await writer.frame(date,page)).bookings[0].slots[0].courtId,'court-2');
  assert.deepEqual(calls.slice(-3),['courts','bookings','load']);
  const second=await writer.changes(cursor);
  await reader.observedDay(date,undefined,second);
  assert.deepEqual(calls.slice(-3),['courts','bookings','load'],'instance isolation');
  await writer.frame(date,second);
  assert.deepEqual(calls.slice(-1),['bookings']);
  config.active=false;
  await assert.rejects((await writer.frame(date,await writer.changes(cursor))).beforeWrite('VIVA'));
  await assert.rejects(writer.changes(cursor));
  assert.deepEqual(calls.slice(-2),['courts','courts']);
  config.active=true;
  const third=await writer.changes(cursor);
  config.price++;
  await writer.frame(date,third);
  assert.deepEqual(calls.slice(-2),['bookings','load'],'different summary');
  config.price--;config.placeholder=true;
  await writer.frame(date,await writer.changes(cursor));
  assert.deepEqual(calls.slice(-2),['bookings','load'],'technical holds are never shared');
  config.placeholder=false;
  const expired=await writer.changes(cursor);
  now+=8000;
  await writer.frame(date,expired);
  assert.deepEqual(calls.slice(-2),['bookings','load'],'expired');
  config.court=8;
  await assert.rejects(writer.changes(cursor));
  config.court=0;config.empty=true;
  await writer.changes(cursor);
  assert.deepEqual(calls.slice(-2),['courts','changes'],'unmapped court invalidates the catalog');
  calls.length=0;
  await writer.changes(cursor);
  assert.deepEqual(calls,['changes']);
  now+=3600000;
  await writer.changes(cursor);
  assert.deepEqual(calls.slice(-2),['courts','changes'],'TTL');
}

async function monitor() {
  const {reader,calls}=fixture();
  const registry={horizon:183,feedState:()=>({binding:reader.observationBinding,cursor,pending:[date]}),
    retryRemovals(){},dueRecovery(){},applyChanges(){},ingest(){return true;},close(){}} as unknown as SimulationRegistry;
  const viva={simulationDay:async()=>({observations:[],snapshot:{checkedAt:new Date(now).toISOString(),
    slots:[],closures:[],offers:[],unverifiedCourts:[]}})} as unknown as ZavidovoSchedule;
  const monitor=new SimulationMonitor(registry,viva,async()=>[],reader);
  await monitor.poll();
  assert.deepEqual(calls,['courts','changes','load','bookings']);
  await monitor.poll();
  assert.deepEqual(calls.slice(-2),['bookings','load'],'no carry into next poll');
  await monitor.close();
  const counts=JSON.parse(logs.at(-1)!.split(' ')[1]);
  assert.equal(counts.role,'review');
  assert.deepEqual([counts.courts,counts.changes,counts.bookings,counts.load,counts.detailHits,counts.courtHits],
    [1,1,2,2,1,2]);
}

async function traffic() {
  const {writer,config,calls}=fixture();
  const start=logs.length;
  config.blocked=true;
  await assert.rejects(writer.changes());
  config.blocked=false;config.empty=true;
  await writer.changes();
  config.fail=true;
  await assert.rejects(writer.changes(cursor),e=>classifyLundaFeedError(e).reason==='HTTP_429');
  await assert.rejects(writer.changes(cursor),e=>classifyLundaFeedError(e).reason==='COOLDOWN');
  assert.deepEqual(calls,['courts','changes','changes']);
  now=writer.pauseUntil()+1;
  config.fail=false;
  await writer.changes(cursor);
  writer.flushCounts();
  const counts=logs.slice(start).map(line=>JSON.parse(line.split(' ')[1]));
  assert.deepEqual(counts.map(c=>[c.role,c.courts,c.changes]),[['mirror',1,2],['mirror',1,1]]);
  assert(!logs.some(line=>/private|cursor|uid|2030|\/v1\//i.test(line)));
}

async function removal() {
  const link:Link={source:'VIVA',key:'fixture',revision:2,attempt:'test',remote:'removed',
    origin:'origin',proof:'proof',previous:{date,courtId:'court-1',startMinute:600,durationMinutes:60}};
  for (const fault of ['ok','empty','duplicate','uid','externalId','shift','malformed','loop','slow']) {
    const offsets:number[]=[];
    const club=LundaClub.zavidovoMirror('private-fixture',uids,async()=>{now+=200;},async (target,init)=>{
      assert.equal(init?.method,'GET');
      const url=new URL(String(target));
      if (url.pathname==='/v1/courts') return reply(courts);
      if (url.pathname==='/v1/bookings/load') return new Response(null,{status:404});
      assert.equal(url.pathname,'/v1/bookings');
      const offset=Number(url.searchParams.get('offset'));
      offsets.push(offset);
      const items=Array.from({length:offset?2:100},(_,i)=>({uid:'row-'+(offset+i),externalId:'other:ref/'+i}));
      if (!offset) return reply({items,hasNext:true});
      if (fault==='slow') now+=22000;
      if (fault==='empty') items.length=0;
      if (fault==='duplicate') items[1].uid='row-1';
      if (fault==='shift') items[0].uid='shifted';
      if (fault==='uid') items[1].uid=link.remote!;
      if (fault==='externalId') items[1].externalId=link.origin;
      return reply({items,hasNext:fault==='malformed'?null:fault==='loop'});
    });
    assert.equal(await club.verify(link),fault==='ok',fault);
    assert.deepEqual(offsets.slice(0,2),[0,99]);
    assert.equal(offsets.length,fault==='loop'?10:2);
  }
}

(async()=>{
  Date.now=()=>now;
  console.info=(line:string)=>{logs.push(line);};
  try {await pass();await monitor();await traffic();await removal();}
  finally {Date.now=realNow;console.info=info;}
  console.log('Lunda one-pass reads, independent checks, quotas, metrics and paged removal OK');
})().catch(error=>{console.error(error);process.exitCode=1;});
