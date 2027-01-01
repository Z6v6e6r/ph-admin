import * as assert from 'node:assert/strict';
import { ServiceUnavailableException } from '@nestjs/common';
import { LundaClub, classifyLundaFeedError } from '../src/scheduling/lunda';
import type { Link } from '../src/scheduling/mirror-journal';
import { SimulationMonitor } from '../src/scheduling/simulation/monitor';
import { cursorValue } from '../src/scheduling/simulation/observed';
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
  const config={court:0,active:true,fail:false,price:100,placeholder:false,blocked:false,empty:false,
    busy:false,version:cursor,cancelled:false};
  const govern=async()=>{
    if(config.busy) throw Object.assign(new ServiceUnavailableException(),{lundaQueueBusy:true});
    if(config.blocked) throw Error('private-govern');
    now+=200;
  };
  const transport:typeof fetch=async (target,init)=>{
    assert.equal(init?.method,'GET');
    const url=new URL(String(target)), op=url.pathname.split('/').pop()!;
    calls.push(op);
    if (op==='courts') return reply(courts.map((c,i)=>({...c,active:i!==2||config.active})));
    if (config.fail) return new Response(null,{status:429,headers:{'retry-after':'60'}});
    const item={...row,updatedAt:config.version,placeholder:config.placeholder,
      status:config.cancelled?'CANCELLED':row.status};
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

async function comparison() {
  const {writer,reader,config,calls}=fixture();
  function counts(club:typeof writer|typeof reader=writer) {
    club.flushCounts();
    return JSON.parse(logs.at(-1)!.split(' ')[1]);
  }
  const first=await writer.read(date);
  assert.equal(counts().shadowNew,1);
  await reader.observedDay(date);
  assert.equal(counts(reader).shadowNew,1,'separate reader history');
  calls.length=0;
  assert.deepEqual(await writer.read(date),first);
  assert.deepEqual(calls,['courts','bookings','load'],'a predicted hit still loads');
  const match=counts();
  assert.deepEqual([match.shadowMatch,match.shadowDays,match.shadowDifferentDays,match.detailHits],[1,1,0,0]);
  config.court=1;
  assert.equal((await writer.read(date))[0].slots[0].courtId,'court-2');
  const drift=counts();
  assert.deepEqual([drift.shadowMismatch,drift.shadowDifferentDays,drift.shadowMatch],[1,1,0]);
  assert.equal((await reader.observedDay(date))[0].outsideCourt,true);
  assert.equal(counts(reader).shadowMismatch,1,'compare before projection to the review court');
  await writer.read(date);
  assert.equal(counts().shadowNew,1,'discard a divergent candidate');
  config.version='2030-01-08T05:10:00.001000001Z';
  await writer.read(date);
  assert.equal(counts().shadowChanged,1,'preserve sub-millisecond versions');
  config.price++;
  await writer.read(date);
  assert.equal(counts().shadowChanged,1);
  config.price--;
  await writer.read(date);
  assert.equal(counts().shadowNew,1,'different list and load prices cannot seed a comparison');
  config.cancelled=true;
  assert.equal((await writer.read(date))[0].cancelled,true);
  assert.equal(counts().shadowForced,1);
  config.cancelled=false;config.version=cursor;
  await writer.read(date);
  assert.equal(counts().shadowNew,1);
  await writer.frame(date,await writer.changes(cursor));
  const handed=counts();
  assert.deepEqual([handed.detailHits,handed.shadowMatch,handed.shadowDays],[1,0,0]);
  await writer.read(date);
  assert.equal(counts().shadowNew,1,'a feed row invalidates the older card');
  now+=600000;
  await writer.read(date);
  assert.equal(counts().shadowMatch,1);
  now+=300000;
  await writer.read(date);
  assert.equal(counts().shadowExpired,1,'matches cannot refresh age');
  config.court=12;
  await assert.rejects(writer.read(date));
  assert.equal(counts().shadowAborted,1);
  config.court=0;
  await writer.read(date);
  assert.equal(counts().shadowNew,1,'incomplete mappings invalidate predictions');
  config.blocked=true;
  await assert.rejects(writer.changes(cursor));
  config.blocked=false;
  await writer.read(date);
  assert.equal(counts().shadowNew,1,'discard predictions after feed failures');
}

async function reviewQuota() {
  const {reader,config,calls}=fixture();
  let failures=0,applied=0;
  const registry={horizon:183,feedState:()=>({binding:reader.observationBinding,cursor,pending:[]}),
    retryRemovals(){},dueRecovery(){},trackedDates(){return [];},feedFailure(){failures++;},applyChanges(){applied++;},
    ingest(){return true;},close(){}} as unknown as SimulationRegistry;
  const viva={simulationDay:async()=>({observations:[],snapshot:{checkedAt:new Date(now).toISOString(),
    slots:[],closures:[],offers:[],unverifiedCourts:[]}})} as unknown as ZavidovoSchedule;
  const monitor=new SimulationMonitor(registry,viva,async()=>[],reader);
  config.busy=true;
  await assert.rejects(monitor.poll());
  assert.equal(failures,1);
  assert.equal(calls.length,0);
  config.busy=false;now+=8500;
  await monitor.poll();
  assert.equal(applied,1,'the next normal tick can retry a local admission failure');
  assert.equal(calls.filter(n=>n==='changes').length,1);
  config.blocked=true;
  now+=30000;
  await assert.rejects(monitor.poll());
  assert.equal(failures,2);
  now+=10000;
  await assert.rejects(monitor.poll());
  assert.equal(failures,3,'first ordinary delay remains ten seconds');
  now+=10000;
  config.blocked=false;
  await monitor.poll();
  assert.equal(applied,1);
  now+=10000;
  await monitor.poll();
  assert.equal(applied,2,'second ordinary delay remains twenty seconds');
  await monitor.close();
}

async function shadowSafety() {
  const hold={...row,uid:'private-hold',externalId:'private-origin',status:'NOT_PAID',
    totalPrice:0,payedSum:0,placeholder:true};
  let version=cursor,proof=true,partial=false;
  const methods:string[]=[];
  const club=new LundaClub('observe','private-key',new Map(uids.map((u,i)=>['court-'+(i+1),u])),
    'Zavidovo',async()=>{now+=200;},async(target,opts)=>{
      assert.equal(opts?.method,'GET');
      const url=new URL(String(target)),name=url.pathname.split('/').pop()!;
      methods.push(name);
      if(name==='courts') return reply(courts);
      if(name==='bookings') return reply({items:partial?[hold,{...row,uid:'private-other'}]:[hold],hasNext:false});
      if(url.searchParams.get('uid')!==hold.uid) return new Response(null,{status:404});
      return reply({...hold,updatedAt:version,customer:{name:'private-name',phone:'private-phone'},forSplitGame:false,
        payments:proof?[]:[{}],extraServices:[],slots:[{courtUid:uids[4],begin:hold.begin,duration:60}]});
    });
  const last=()=>{club.flushCounts();return JSON.parse(logs.at(-1)!.split(' ')[1]);};
  await club.observedDay(date);
  await club.observedDay(date);
  assert.equal(last().shadowTechnicalMatch,1);
  assert.equal(methods.filter(m=>m==='load').length,2);
  proof=false;
  assert.equal((await club.observedDay(date))[0].slots[0].technical,true);
  assert.equal(last().shadowMismatch,1,'eligibility lost even though interval stayed the same');
  proof=true;
  await club.observedDay(date);
  version='2030-01-08T05:10:01Z';
  assert.equal((await club.observedDay(date))[0].updatedAt,version);
  assert.equal(last().shadowMismatch,1,'stale summary cannot hide a newer card');
  version=cursor;partial=true;
  await assert.rejects(club.observedDay(date));
  assert.equal(last().shadowAborted,1);
  partial=false;
  await club.observedDay(date);
  assert.equal(last().shadowNew,1,'do not publish part of a failed day');
  const original=club['fingerprint'];
  let i=0;
  club['fingerprint']=value=>{
    if (++i===3) throw Error('private-fault');
    return original.call(club,value);
  };
  assert.equal((await club.observedDay(date))[0].slots[0].courtId,'court-5');
  assert.equal(last().shadowAborted,1,'comparison failure is isolated');
}

async function pairedVersions() {
  for (const role of ['mirror','review']) {
    const calls:string[]=[];
    let listed='2030-01-08T05:10:00.005Z', detail=cursor, court=0, technical=true, proof=true;
    let loads=0, disagree=false;
    const transport:typeof fetch=async(target,opts)=>{
      assert.equal(opts?.method,'GET');
      const url=new URL(String(target)),name=url.pathname.split('/').pop()!;
      calls.push(name);
      if(name==='courts') return reply(courts);
      const item={...row,updatedAt:listed,status:'NOT_PAID',placeholder:technical,payedSum:0,
        totalPrice:technical?0:100,externalId:technical?'private-origin':undefined};
      if(name!=='load') loads=0;
      if(name==='bookings') return reply({items:[item],hasNext:false});
      if(name==='changes') return reply({items:[item],nextCursor:listed,hasNext:false});
      assert.equal(name,'load');
      const second=++loads===2;
      assert.deepEqual([...url.searchParams],second && role==='mirror'
        ? [['externalId',item.externalId]] : [['uid',row.uid]]);
      return reply({...item,updatedAt:detail,customer:{name:'private-name',phone:'private-phone'},
        forSplitGame:false,payments:proof?[]:[{}],extraServices:[],
        slots:[{courtUid:uids[second && disagree?court+1:court],begin:row.begin,duration:60}]});
    };
    const govern=async()=>{now+=200;};
    const club=role==='mirror'?LundaClub.zavidovoMirror('private-fixture',uids,govern,transport):
      new LundaClub('observe','private-fixture',new Map(uids.map((u,i)=>['court-'+(i+1),u])),
        'Zavidovo',govern,transport);
    const read=async()=>('read' in club?club.read(date):club.observedDay(date));
    const counts=()=>{club.flushCounts();return JSON.parse(logs.at(-1)!.split(' ')[1]);};
    const check=async(loads=1)=>{
      calls.length=0;
      const [booking]=await read();
      assert.equal(booking.updatedAt,detail);
      assert.equal(booking.listedAt,cursorValue(detail)<cursorValue(listed)?listed:undefined);
      assert.equal(booking.slots[0].courtId,'court-'+(court+1));
      assert.deepEqual(calls.filter(n=>n!=='courts'),['bookings',...Array(loads).fill('load')]);
      return counts();
    };
    assert.equal((await check()).shadowNew,1);
    const stable=await check();
    assert.deepEqual([stable.shadowMatch,stable.shadowTechnicalMatch,stable.shadowLagMatch,stable.detailHits],
      [1,1,1,0],'the same validated pair still reads the card');
    detail='2030-01-08T05:10:00.002Z';
    const drift=await check();
    assert.deepEqual([drift.shadowMismatch,drift.shadowLagMismatch,drift.shadowDifferentDays],[1,1,1]);
    assert.equal((await check()).shadowNew,1,'discard the divergent prediction');
    listed='2030-01-08T05:10:00.006Z';
    assert.equal((await check()).shadowChanged,1,'a list-only update invalidates the prediction');
    listed='2030-01-08T05:10:00.007Z';detail='2030-01-08T05:10:00.003Z';
    assert.equal((await check()).shadowChanged,1,'the same offset is not the same pair');
    court=1;
    assert.equal((await check()).shadowLagMismatch,1,'hidden court move uses the fresh slot');
    await check();
    await club.changes();counts();
    assert.equal((await check()).shadowNew,1,'feed invalidation also applies to a pair');
    now+=900000;
    assert.equal((await check()).shadowExpired,1);
    proof=false;
    await assert.rejects(read());
    assert.equal(counts().shadowAborted,1,'unconfirmed technical lag still fails closed');
    proof=true;listed='2030-01-08T05:10:00.009Z';
    assert.equal((await check(2)).shadowNew,1);
    assert.equal((await check(2)).shadowLagMatch,1,'retain the mandatory second lookup');
    disagree=true;
    await assert.rejects(read(),e=>classifyLundaFeedError(e).reason==='RESPONSE');
    assert.equal(loads,2);
    assert.equal(counts().shadowAborted,1,'inconsistent responses invalidate the entire comparison');
    disagree=false;
    assert.equal((await check(2)).shadowNew,1);
    technical=false;
    await assert.rejects(read());
    assert.equal(counts().shadowAborted,1,'ordinary bookings keep their stricter lag limit');
    listed='2030-01-08T05:10:00.006Z';
    await check();
    const ordinary=await check();
    assert.deepEqual([ordinary.shadowMatch,ordinary.shadowLagMatch,ordinary.shadowTechnicalMatch],[1,1,0]);
    detail=listed;
    assert.equal((await check()).shadowLagMismatch,1,'detail caught up while the list stayed unchanged');
    await check();
    detail='2030-01-08T05:10:00.006000001Z';
    assert.equal((await check()).shadowMismatch,1,'never round a newer detail');
    assert.equal((await check()).shadowNew,1,'an unconfirmed newer detail cannot seed a prediction');

    // The provider can omit .000 on either clock. Keep both source strings intact.
    technical=true;
    detail='2030-01-08T05:10:01Z';listed='2030-01-08T05:10:01.004Z';
    calls.length=0;
    const page=await club.changes(cursor);
    assert.deepEqual(calls.filter(n=>n!=='courts'),['changes','load']);
    assert.equal(page.next,listed);
    assert.equal(page.bookings[0].updatedAt,detail);
    assert.equal(page.bookings[0].listedAt,listed);
    await check();
    assert.equal((await check()).shadowLagMatch,1);
    listed='2030-01-08T05:10:01.050Z';
    await check(2);
    disagree=true;
    await assert.rejects(read());
    assert.equal(loads,2);
    disagree=false;
    for (listed of ['2030-01-08T05:10:01.051Z','2030-01-08T05:10:01.004000001Z']) {
      await assert.rejects(club.changes(cursor),e=>classifyLundaFeedError(e).reason==='DETAIL');
    }
    listed='2030-01-08T05:10:02Z';detail='2030-01-08T05:10:01.996Z';
    await check();
    proof=false;
    await assert.rejects(read());
    proof=true;
    detail='2030-01-08T05:10:01.996000001Z';
    await assert.rejects(read());
    detail='2030-01-08T05:10:02.004Z';
    await check();
  }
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
  const entries=(tag:string)=>logs.slice(start).filter(line=>line.startsWith(tag+' ')).map(line=>JSON.parse(line.slice(tag.length+1)));
  assert.deepEqual(entries('LUNDA_ERROR'),[{phase:'READ',status:429,reason:'NO_BODY'}]);
  const counts=entries('LUNDA_REQUESTS');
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
  try {await pass();await monitor();await comparison();await reviewQuota();await shadowSafety();await pairedVersions();await traffic();await removal();}
  finally {Date.now=realNow;console.info=info;}
  console.log('Lunda one-pass reads, independent checks, quotas, metrics and paged removal OK');
})().catch(error=>{console.error(error);process.exitCode=1;});
