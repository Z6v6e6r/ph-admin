import * as assert from 'node:assert/strict';
import { createHash, createHmac, randomUUID } from 'node:crypto';
import { chmodSync,renameSync,statSync,writeFileSync,mkdtempSync,realpathSync,readFileSync,rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MongoSchedulingStore,MemorySchedulingStore } from '../src/scheduling/scheduling.store';
import { Logger, ServiceUnavailableException } from '@nestjs/common';
import { VivaAdminService,ZAVIDOVO_STUDIO_ID as studioId } from '../src/integrations/viva/viva-admin.service';
import { closureSlots,mirrorRoom,type VivaSlot,type VivaObservation } from '../src/integrations/viva/zavidovo-schedule';
import { ChangeReadError, classifyLundaFeedError, LundaClub, LundaError } from '../src/scheduling/lunda';
import { mirrorDays,openZavidovoMirror,prepareZavidovoMirror,runZavidovoMirror,runZavidovoMirrorFeed } from '../src/scheduling/zavidovo-mirror';

const original=global.fetch,realNow=Date.now,dir=mkdtempSync(join(realpathSync(tmpdir()),'mirror-'));
let clock=Date.parse('2030-12-22T09:00:00Z');
const date='2030-12-24',courtId='court-1',courts=['first','second','third','fourth','fifth','sixth'];
const stamp=()=>new Date(clock).toISOString();
const writes:string[]=[];
const settings=(file:string)=>({mode:'ZAVIDOVO_MIRROR' as const,file:join(dir,file),apiKey:'fixture-mirror',courts});
let locked=false,competing=false,authorized=true,shiftedOffers=false,quotaMs=160;
const store=Object.assign(new MongoSchedulingStore(),{
  async withDayLocks<T>(keys:string[],fn:()=>Promise<T>){
    assert.deepEqual(keys,['Zavidovo:'+date]);locked=true;
    try{return await fn();}finally{locked=false;}
  },
  async governLunda(){clock+=quotaMs;},
  async listByDay(){return competing && locked ? [{stationId:'Zavidovo',date,courtId,startMinute:840,
    durationMinutes:60,status:'CONFIRMED'} as import('../src/scheduling/scheduling.types').ScheduleOccurrence] : [];}
});
const provider=(result:unknown,status=200)=>Response.json({result},{status});
const vivaKey='b'.repeat(64), appId=randomUUID();
let removed:any,checks:string[]=[];
let exercise:VivaSlot|null|undefined;
let replacements:{key:string;slot:VivaSlot|null}[]|undefined;
let record:any, others:any[]=[], breaks:any[]=[], fail='',wrong=false,stale=false,unavailable=false;
const booking=(time:string)=>({uid:'foreign-booking',updatedAt:stamp(),status:'NOT_PAID',placeholder:false,
  customer:{name:'sensitive-name',phone:'sensitive-phone'},payedSum:0,payments:[],forSplitGame:false,
  slots:[{courtUid:courts[0],begin:date+'T'+time+':00',duration:60}]});
let refusal:(()=>Response)|undefined;
const transport:typeof fetch=async (target,init)=>{
  const u=new URL(String(target)),op=u.pathname.split('/').pop();
  assert.equal(u.origin,'https://partner-api.lundapadel.app');
  assert.equal(init?.redirect,'error');
  if (init?.method==='GET') {
    if (locked && fail==='pre-timeout') throw new DOMException('private','TimeoutError');
    if (locked && fail==='pre-limit') return new Response(null,{status:429,headers:{'retry-after':'90'}});
    if (op==='courts') return provider(courts.map((uid,i)=>({uid,number:i+1,name:i===5?'Сингл корт №1':'Корт №'+(i+1),active:!wrong||i!==2})));
    if (removed) {
      const field=op==='bookings'?'list':u.searchParams.has('uid')?'uid':'externalId';
      checks.push(field);
      if (field==='list' && fail==='more') return provider({items:[],hasNext:true});
      if (field==='list' && fail==='listed') return provider({items:[removed],hasNext:false});
      if (field==='list' && fail==='duplicate') return provider({items:[booking('12:00'),booking('12:00')],hasNext:false});
      if (field===fail || (fail==='lag' && checks.length===1)) return provider(removed);
      if (field==='uid' && fail==='null') return provider(null);
      if (field==='uid' && fail==='offline') throw Error('private');
    }
    if (op==='bookings' && fail==='list-price') return provider({items:others.map(r=>({...r,totalPrice:1})),hasNext:false});
    if (op==='bookings') {
      const offset=Number(u.searchParams.get('offset')),limit=Number(u.searchParams.get('limit'));
      const items=[...others,...(record?[record]:[])];
      return provider({items:items.slice(offset,offset+limit),hasNext:offset+limit<items.length});
    }
    assert.equal(op,'load');
    if (fail==='one-check' && u.searchParams.has('externalId') &&
        u.searchParams.get('externalId')===others[0].externalId) return provider({},503);
    if (fail==='late-uid' && record && u.searchParams.has('uid')) throw Error('offline');
    const other=others.find(r=>u.searchParams.get('uid')===r.uid ||
      (r.externalId && u.searchParams.get('externalId')===r.externalId));
    if(other)return provider(other);
    if (!record || (u.searchParams.get('uid')!==record.uid &&
        u.searchParams.get('externalId')!==record.externalId)) return provider({},404);
    return provider(record);
  }
  assert.equal(init?.method,'POST');
  const {parameters:p}=JSON.parse(String(init?.body));
  writes.push('LUNDA '+op);
  if (op==='create') {
    assert(!record && p.placeholder && !p.payments.length && !p.extraServices.length);
    record={...booking('12:00'),...p,uid:replacements?'own-'+writes.length:'own',totalPrice:0,slotsPriceAdjustment:0};
    if (fail==='price') record={...record,customer:null,totalPrice:100};
    if (fail==='lost-create') throw Error('private');
  } else {
    assert.equal(p.uid,'own');
    if (op==='cancel') {
      const old=record;
      record=undefined;
      if (!fail) return provider(old);
      removed=old;
      if (fail.startsWith('restart-')) {
        stale=true;
        if (fail==='restart-lost') throw Error('private');
        if (fail==='restart-cancelled') return provider({...old,status:'CANCELLED',slots:[]});
        if (fail==='restart-partial') return provider({externalId:old.externalId});
        if (fail==='restart-ack') return provider(old);
        if (fail==='restart-404') return provider({},404);
      }
      if (fail==='lost-cancel') throw Error('private');
      if (fail==='cancelled') return provider({...old,status:'CANCELLED',slots:[]});
      if (fail==='partial') return provider({uid:old.uid});
      if (fail==='denied') return provider({},403);
      if (fail==='mismatch') return provider({...old,uid:'other'});
      if (fail==='paid') return provider({...old,payedSum:10});
      if (fail==='customer') return provider({...old,customer:null});
      if (fail==='missing-source') exercise=undefined;
      if (fail==='restored') exercise={courtId,startMinute:720,durationMinutes:60,kind:'rental'};
      if (fail==='revoked') authorized=false;
      if (fail==='overlap') others=[booking('12:00')];
      return provider({});
    }
    assert.equal(op,'update');
    if(refusal) return refusal();
    if (fail==='move-400') return provider({message:'private'},400);
    if (fail==='move-429') return provider({},429);
    if (fail==='move-401') return provider({message:'private'},401);
    if (fail==='move-timeout') throw new DOMException('private','TimeoutError');
    if (fail==='move-business') return Response.json({errorType:'private'});
    if (fail==='move-unchanged') return provider(record);
    record={...record,slots:p.slots,updatedAt:stamp()};
  }
  return provider(record);
};
const viva={async simulationDay(d:string,mirrorClosures=false){
  if (!replacements) assert.equal(d,date);
  const observations=replacements ?? (exercise===undefined?[]:[{key:vivaKey,slot:exercise,...(mirrorClosures && exercise?.kind==='closure'?{technical:true as const}:{})}]);
  return {observations,
    snapshot:{slots:observations.flatMap(o=>o.slot?[o.slot]:[]),closures:closureSlots(breaks,d),
      checkedAt:new Date(clock-(stale?31000:0)).toISOString(),unverifiedCourts:unavailable?[courtId]:[],
      offers:(shiftedOffers?[820]:[720,840,930]).flatMap(startMinute=>['court-1','court-5','court-6'].map(courtId=>({courtId,startMinute,durationMinutes:90})))}};
}};
const attempts=new Set<string>();
const http:typeof fetch=async(target,init)=>{
  const url=new URL(String(target)),h=new Headers(init?.headers);
  assert.equal(url.origin,'https://api.vivacrm.ru');
  assert.equal(init?.redirect,'error');
  assert(h.has('Authorization') && init?.signal);
  if (init.method==='GET'){
    assert.equal(url.pathname,'/api/v1/breaks');
    assert.equal(url.searchParams.get('studioId'),studioId);
    if(fail==='history-down' && url.searchParams.get('includeCanceled')==='true') return Response.json({},{status:503});
    if(fail==='ack' && breaks.length) throw Error('private');
    return Response.json(breaks);
  }
  assert(h.get('Idempotency-Key') && h.get('Idempotency-Key')===h.get('X-Correlation-ID'));
  const attempt=h.get('Idempotency-Key')!;
  assert(!attempts.has(attempt));attempts.add(attempt);
  writes.push('VIVA '+init.method);
  clock+=25; // Simulate provider time after the durable SENT marker.
  if (init.method==='DELETE'){
    assert.equal(url.pathname,'/api/v1/breaks/'+appId);
    assert.equal(init.body,undefined);
    if(fail==='nodelete') return Response.json({}, {status:200});
    breaks=[];
    return Response.json({}, {status:200});
  }
  assert.equal(url.pathname,'/api/v1/breaks/batch');
  const batch=JSON.parse(String(init.body));
  assert.equal(batch.length,1);
  assert(!JSON.stringify(batch).includes('sensitive'));
  assert.equal(batch[0].id,init.method==='PUT'?appId:undefined);
  const updated={...batch[0],id:init.method==='POST' && breaks.length?randomUUID():appId,canceled:false,studioId};
  breaks=[...breaks.filter(b=>b.id!==updated.id),updated];
  if(fail==='lost') throw Error('private');
  if(fail==='bad-id') return Response.json([{id:'wrong'}]);
  return Response.json([updated]);
};
async function run(){
  process.env.VIVA_ADMIN_API_TOKEN='synthetic';
  process.env.VIVA_ADMIN_API_BASE_URL='https://api.vivacrm.ru';
  global.fetch=http;Date.now=()=>clock;Logger.overrideLogger(false);
  assert(!('commitScheduleBreak' in new VivaAdminService()));
  assert.throws(()=>VivaAdminService.zavidovoBreakWorker('observe' as never));
  const admin=VivaAdminService.zavidovoBreakWorker('ZAVIDOVO_MIRROR');
  assert.throws(()=>prepareZavidovoMirror({...settings('disabled'),mode:'observe' as never}));
  function retain(mode:string) {
    const db=new (require('node:sqlite').DatabaseSync)(settings(mode).file);
    const [sent,prior]=db.prepare('SELECT * FROM transitions ORDER BY seq DESC LIMIT 2').all();
    const move=JSON.parse(sent.data);
    const resolution={kind:'RETAIN_PREVIOUS',previousSeq:prior.seq,sentSeq:sent.seq,
      sentDigest:createHash('sha256').update(sent.data).digest('hex'),providerAcknowledgement:false,targetConfirmed:false};
    const retained={...move,slot:move.previous,previous:undefined,operatorResolution:resolution};
    db.prepare("INSERT INTO transitions(at,attempt,source,identity,phase,data) VALUES(?,?,'VIVA',?,'SYNCED',?)")
      .run(clock,move.attempt,move.key,JSON.stringify(retained));
    db.close();
  }
  const open=(name:string)=>openZavidovoMirror(settings(name),{store,admin,viva,transport,authorize:()=>authorized});
  const create=(name:string)=>{prepareZavidovoMirror(settings(name));return open(name);};
  const info=console.info, syncLogs:string[]=[];
  console.info=(line:string)=>{if (line.startsWith('MIRROR_SYNC ')) syncLogs.push(line);};
  assert.throws(()=>open('missing'));
  let worker=create('direct');
  assert.throws(()=>openZavidovoMirror(settings('direct'),{store:Object.assign(new MemorySchedulingStore(),{governLunda:store.governLunda}),admin,viva,
    transport,authorize:()=>true}));
  assert.throws(()=>prepareZavidovoMirror(settings('direct')));
  assert.throws(()=>openZavidovoMirror({...settings('direct'),courts:[...courts].reverse()},{store,admin,viva,transport,authorize:()=>authorized}));
  assert.throws(()=>prepareZavidovoMirror({...settings('five'),courts:courts.slice(0,5)}));
  record=booking('14:00');
  let task=worker.syncNext(date);
  assert.equal(await worker.syncNext(date),'BUSY');
  assert.equal(await task,'SYNCED');
  assert.equal(breaks[0].timeFrom,date+'T14:00+03:00');
  assert.equal(await worker.syncNext(date),'CURRENT');
  worker.close();worker=open('direct');
  const first=record;
  record=undefined;
  assert.equal(await worker.syncNext(date),'REVIEW');
  record={...booking('15:30'),updatedAt:first.updatedAt};
  assert.equal(await worker.syncNext(date),'REVIEW');
  record={...first,updatedAt:stamp()};
  assert.equal(await worker.syncNext(date),'CURRENT');
  worker.close();worker=open('direct');
  record={...first,status:'CANCELLED',updatedAt:new Date(Date.parse(first.updatedAt)+1).toISOString()};
  assert.equal(await worker.syncNext(date),'REVIEW');
  record=booking('15:30');
  breaks[0].title='manual edit';
  assert.equal(await worker.syncNext(date),'REVIEW');
  breaks[0].title='';
  assert.equal(await worker.syncNext(date),'SYNCED');
  assert.equal(breaks[0].timeFrom,date+'T15:30+03:00');
  record={...record,status:'CANCELLED',updatedAt:stamp()};
  assert.equal(await worker.syncNext(date),'SYNCED');
  assert.equal(await worker.syncNext(date),'CURRENT');
  assert.deepEqual(writes,['VIVA POST','VIVA PUT','VIVA DELETE']);
  worker.close();record=undefined;
  const game=(startMinute:number):VivaSlot=>({courtId,startMinute,durationMinutes:60,kind:'rental'});
  exercise=game(720);
  worker=create('reverse');
  assert.equal(await worker.syncNext(date),'SYNCED');
  assert.equal(await worker.syncNext(date),'CURRENT');
  worker.close();worker=open('reverse');
  exercise=game(930);
  record.customer.name='changed';
  assert.equal(await worker.syncNext(date),'REVIEW');
  record.customer.name='sensitive-name';
  assert.equal(await worker.syncNext(date),'SYNCED');
  exercise=null;
  assert.equal(await worker.syncNext(date),'SYNCED');
  assert.deepEqual(writes.slice(3),['LUNDA create','LUNDA update','LUNDA cancel']);
  worker.close();
  console.info=info;
  assert(!/sensitive|foreign-booking|fixture|court-|uid|origin/.test(syncLogs.join('')));
  const timings=syncLogs.map(line=>JSON.parse(line.slice('MIRROR_SYNC '.length)));
  assert.deepEqual(timings.map(t=>t.direction),[...Array(3).fill('LUNDA_TO_VIVA'),...Array(3).fill('VIVA_TO_LUNDA')]);
  assert(timings.every(t=>t.state==='SYNCED' && t.elapsedMs>=t.afterSentMs && t.afterSentMs>=25));
  assert(timings.every(t=>('sourceAgeMs' in t)===(t.direction==='LUNDA_TO_VIVA')));
  for(const name of ['direct','reverse']){
    const file=readFileSync(settings(name).file);
    for(const word of ['sensitive-name','sensitive-phone','foreign-booking','fixture-mirror'])assert(!file.includes(word));
  }
  worker=create('conflict');
  exercise=game(840);record=booking('14:00');
  assert.equal(await worker.syncNext(date),'CONFLICT');
  exercise=undefined;
  wrong=true;assert.equal(await worker.syncNext(date),'UNAVAILABLE');wrong=false;
  stale=true;assert.equal(await worker.syncNext(date),'UNAVAILABLE');stale=false;
  unavailable=true;assert.equal(await worker.syncNext(date),'UNAVAILABLE');unavailable=false;
  authorized=false;assert.equal(await worker.syncNext(date),'UNAVAILABLE');authorized=true;
  competing=true;assert.equal(await worker.syncNext(date),'CONFLICT');competing=false;
  assert.equal(writes.length,6);
  worker.close();
  {
    const saved=clock,logger=console.info,logs:string[]=[];
    console.info=(line:string)=>{if(line.startsWith('MIRROR_GRID '))logs.push(line);};
    const config=settings('double-booking');
    prepareZavidovoMirror(config);
    const monitor=openZavidovoMirror(config,{store,admin,viva,transport,authorize:()=>false,isolateErrors:true});
    const expected=(...conflicts:number[][])=>assert.equal(logs.pop(),
      'MIRROR_GRID '+JSON.stringify({date,conflicts}));
    try {
      exercise=game(840);record=booking('14:00');
      assert.equal(await monitor.syncNext(date),'CONFLICT');
      expected([1,840,900]);
      exercise=game(870);
      await monitor.syncNext(date);
      expected([1,870,900]);
      unavailable=true;
      assert.equal(await monitor.syncNext(date),'UNAVAILABLE');
      unavailable=false;
      assert.deepEqual(logs,[]);
      for(const slot of [game(900),{...game(840),courtId:'court-2'},
          {...game(840),kind:'closure' as const},{...game(840),kind:'busy' as const}]) {
        exercise=slot;
        await monitor.syncNext(date);
        expected();
      }
      exercise={...game(840),kind:'busy',activity:'game'};
      await monitor.syncNext(date);
      expected([1,840,900]);
      record.slots.push(...booking('16:00').slots);
      assert.equal(await monitor.syncNext(date),'UNAVAILABLE','multi-slot command still prohibited');
      expected([1,840,900]);
      exercise=game(840);
      for(const flag of [{placeholder:true},{externalId:'another-copy'},{status:'CANCELLED'}]) {
        record={...booking('14:00'),...flag};
        await monitor.syncNext(date);
        expected();
      }
      record=booking('14:00');
      clock=Date.parse(date+'T15:00:00+03:00');
      await monitor.syncNext(date);
      expected();
      assert.equal(writes.length,6);
      assert.deepEqual(logs,[]);
    } finally {monitor.close();console.info=logger;clock=saved;record=undefined;exercise=undefined;}
  }
  // Missing first or destination first, the only allowed command is a
  // same-owner update. A restart can settle through reads but never replay.
  {
    const saved=clock,before=writes.length;
    const next='2030-12-25';
    const later={...game(1140),durationMinutes:120};
    let destination=date,desired=later,duplicate=false,cancelled=false,race='',interrupt='',offline=false;
    const crossStore=Object.assign(new MongoSchedulingStore(),{
      governLunda:store.governLunda,
      async withDayLocks<T>(keys:string[],fn:()=>Promise<T>){
        assert.deepEqual(keys,(record && !cancelled?[date,next]:[date]).map(d=>'Zavidovo:'+d));locked=true;
        try{return await fn();}finally{locked=false;}
      },
      async listByDay(stationId:string,d:string){
        return locked && race===d?[{courtId,startMinute:1140,durationMinutes:120,stationId,date:d,status:'CONFIRMED'} as
          import('../src/scheduling/scheduling.types').ScheduleOccurrence]:[];
      }
    });
    let slow=false;
    const dates={async simulationDay(d:string){
      if (slow && d==='2031-01-04') clock+=90000;
      const observations=d===destination || (duplicate && d==='2030-12-26')?[{key:vivaKey,slot:desired}]:
        (cancelled && d===date?[{key:vivaKey,slot:null}]:[]);
      return {observations,snapshot:{slots:observations.flatMap(i=>i.slot?[i.slot]:[]),closures:[],offers:[],
        checkedAt:stamp(),unverifiedCourts:[]}};
    }};
    const wrapper:typeof fetch=async (target,init)=>{
      if (offline || (interrupt==='ACK' && String(target).includes('/bookings?') &&
          record?.slots[0].begin.startsWith(next))) throw Error('offline');
      const response=await transport(target,init);
      if (init?.method==='POST' && interrupt==='SENT') offline=true;
      return response;
    };
    const connect=()=>openZavidovoMirror(settings('dates'),{store:crossStore,admin,
      viva:dates,transport:wrapper,rollingDateMoves:true,authorize:op=>{
        if (op.action==='MOVE') {
          assert.equal(op.target,'LUNDA');
          assert.equal(op.previous?.courtId,op.desired?.courtId);
          assert.notEqual(op.previous?.date,op.desired?.date);
        }
        return authorized;
      }});
    record=undefined;others=[];breaks=[];
    prepareZavidovoMirror(settings('dates'));worker=connect();
    assert.equal(await worker.syncNext(date),'SYNCED');
    destination='2031-01-05';
    assert.equal(await worker.syncNext(date),'REVIEW','outside 14 dates');
    destination=next;duplicate=true;
    assert.equal(await worker.syncNext(next),'REVIEW','ambiguous new day');
    duplicate=false;cancelled=true;
    for (const d of [date,next]) assert.equal(await worker.syncNext(d),'REVIEW','contradictory cancellation');
    cancelled=false;desired={...later,courtId:'court-2'};
    assert.equal(await worker.syncNext(date),'REVIEW','changed court');
    desired=later;
    slow=true;
    assert.equal(await worker.syncNext(date),'UNAVAILABLE','discard an overlong discovery');
    slow=false;
    const owned=record;
    record={...owned,uid:'swapped'};
    assert.equal(await worker.syncNext(date),'REVIEW','different owner');record=owned;
    const foreign=booking('19:00');
    foreign.slots[0].begin=next+'T19:00:00';others=[foreign];
    assert.equal(await worker.syncNext(next),'CONFLICT','busy destination');others=[];
    for (race of [date,next]) assert.equal(await worker.syncNext(date),'CONFLICT','local change under lock');
    race='';authorized=false;
    assert.equal(await worker.syncNext(date),'REVIEW');authorized=true;
    assert.deepEqual(writes.slice(before),['LUNDA create']);
    assert.equal(await worker.syncNext(date),'SYNCED');
    assert.equal(record.slots[0].begin,next+'T19:00:00');
    assert.equal(await worker.syncNext(next),'CURRENT');
    assert.equal(await worker.syncNext(date),'CURRENT');
    destination=date;desired={...later,startMinute:1130};interrupt='SENT';
    assert.equal(await worker.syncNext(date),'UNKNOWN');
    assert.equal(worker.pendingDate(),date);
    worker.close();offline=false;interrupt='';worker=connect();
    others=[foreign];
    assert.equal(await worker.syncNext(date,true),'UNKNOWN','old slot still busy');
    others=[];
    assert.equal(await worker.syncNext(date,true),'SYNCED');
    assert.equal(record.slots[0].begin,date+'T18:50:00');
    assert.equal(record.uid,owned.uid);
    assert.deepEqual(writes.slice(before),['LUNDA create','LUNDA update','LUNDA update']);
    destination=next;interrupt='ACK';
    assert.equal(await worker.syncNext(next),'UNKNOWN');
    worker.close();interrupt='';worker=connect();
    assert.equal(await worker.syncNext(next,true),'SYNCED');
    assert.equal(await worker.syncNext(next),'CURRENT');
    assert.equal(writes.length,before+4);
    destination=date;
    assert.equal(await worker.syncNext(date),'SYNCED');
    destination='';cancelled=true;
    assert.equal(await worker.syncNext(date),'SYNCED','confirmed cancellation still works');
    assert.deepEqual(writes.slice(before+3),['LUNDA update','LUNDA update','LUNDA cancel']);
    worker.close();record=undefined;clock=saved;
    destination=date;cancelled=false;desired=later;
    prepareZavidovoMirror(settings('retained-dates'));
    const reconnect=()=>openZavidovoMirror(settings('retained-dates'),{store:crossStore,admin,
      viva:dates,transport:wrapper,rollingDateMoves:true,authorize:()=>true});
    worker=reconnect();
    assert.equal(await worker.syncNext(date),'SYNCED');
    destination=next;fail='move-400';
    assert.equal(await worker.syncNext(next),'UNKNOWN');
    worker.close();fail='';
    // A same-day retention is the only supported operator resolution.
    retain('retained-dates');
    worker=reconnect();
    assert.equal(await worker.syncNext(next),'UNAVAILABLE');
    worker.close();record=undefined;clock=saved;
    // A future reservation on the next day moved back into today's running time.
    destination=date;cancelled=false;desired=later;
    prepareZavidovoMirror(settings('running-dates'));
    const activeDates=openZavidovoMirror(settings('running-dates'),{store:crossStore,admin,
      viva:dates,transport:wrapper,rollingDateMoves:true,authorize:()=>true});
    assert.equal(await activeDates.syncNext(date),'SYNCED');
    destination=next;
    assert.equal(await activeDates.syncNext(next),'SYNCED');
    destination=date;desired={...later,startMinute:1130};
    clock=Date.parse(date+'T19:07:00+03:00');
    const index=writes.length;
    assert.equal(await activeDates.syncNext(next),'SYNCED');
    assert.equal(await activeDates.syncNext(date),'CURRENT');
    assert.equal(record.slots[0].begin,date+'T18:50:00');
    assert.deepEqual(writes.slice(index),['LUNDA update']);
    activeDates.close();record=undefined;clock=saved;
    desired=later;
    prepareZavidovoMirror(settings('expired-dates'));
    const expiredDates=openZavidovoMirror(settings('expired-dates'),{store:crossStore,admin,
      viva:dates,transport:wrapper,rollingDateMoves:true,authorize:op=>{
        if (op.action==='MOVE' && op.desired?.date===date) clock=Date.parse(date+'T21:00:00+03:00');
        return true;
      }});
    assert.equal(await expiredDates.syncNext(date),'SYNCED');
    destination=next;
    assert.equal(await expiredDates.syncNext(next),'SYNCED');
    destination=date;
    clock=Date.parse(date+'T20:59:55+03:00');
    const sentCount=writes.length;
    for (const day of [date,next,date]) assert.equal(await expiredDates.syncNext(day),'ACTIVE_GAP');
    assert.equal(expiredDates.pendingDate(),undefined);
    assert.equal(writes.length,sentCount);
    expiredDates.close();record=undefined;clock=saved;
    for(const independent of [date,next]) {
      const cfg=settings('move-lookup-'+independent),start:number=writes.length;
      destination=date;desired=later;
      const local=Object.assign(new MongoSchedulingStore(),{
        governLunda:store.governLunda,listByDay:crossStore.listByDay,
        async withDayLocks<T>(keys:string[],fn:()=>Promise<T>){
          assert.deepEqual(keys,['Zavidovo:'+(others.length?independent:date)]);
          locked=true;try{return await fn();}finally{locked=false;}
        }
      });
      const twoDates={async simulationDay(d:string){
        const frame=await dates.simulationDay(d);
        if(others.length && d===independent) {
          const slot={...later,startMinute:840};
          return {...frame,observations:[...frame.observations,{key:'a'.repeat(64),slot}],
            snapshot:{...frame.snapshot,slots:[...frame.snapshot.slots,slot]}};
        }
        return frame;
      }};
      prepareZavidovoMirror(cfg);
      worker=openZavidovoMirror(cfg,{store:local,admin,viva:twoDates,transport:wrapper,rollingDateMoves:true,
        isolateErrors:true,authorize:()=>true});
      replacements=[];
      assert.equal(await worker.syncNext(date),'SYNCED');
      others.push(record);record=undefined;
      destination=next;fail='one-check';
      assert.equal(await worker.syncNext(independent),'UNAVAILABLE');
      assert.equal(await worker.syncNext(independent),'SYNCED');
      assert.equal(record.slots[0].begin,independent+'T14:00:00');
      assert.deepEqual(writes.slice(start),['LUNDA create','LUNDA create']);
      worker.close();clock=saved;others=[];record=undefined;fail='';replacements=undefined;
    }
  }
  {
    const saved=clock,before=writes.length;
    record=undefined;others=[];breaks=[];exercise=game(930);
    worker=create('pre-limit');fail='pre-timeout';
    assert.equal(await worker.syncNext(date),'UNAVAILABLE');
    assert(!worker.fastRead() && !worker.quotaWait() && !worker.pendingDate());
    assert.equal(writes.length,before,'no fast retry or write for an error under the day lock');
    fail='pre-limit';
    assert.equal(await worker.syncNext(date),'UNAVAILABLE');
    assert(worker.transientRead() && !worker.pendingDate());
    assert(worker.readPauseUntil()-clock>89000);
    assert.equal(writes.length,before);
    clock=worker.readPauseUntil();fail='';
    assert.equal(await worker.syncNext(date),'SYNCED');
    assert.deepEqual(writes.slice(before),['LUNDA create']);
    worker.close();clock=saved;exercise=undefined;record=undefined;
  }
  // A move with no confirmation must remain fenced, even after restart.
  for (const [mode,reason] of [['move-400','HTTP_400'],['move-401','HTTP_401'],['move-429','HTTP_429'],
    ['move-business','PROVIDER_ERROR'],['move-timeout','TIMEOUT'],['move-unchanged','RESPONSE_OK']]) {
    const saved=clock,info=console.info,logs:string[]=[];
    record=undefined;others=[];breaks=[];exercise=game(930);
    worker=create(mode);
    assert.equal(await worker.syncNext(date),'SYNCED');
    const before:number=writes.length;
    try {
      console.info=(line:string)=>{logs.push(line);};
      fail=mode;exercise=game(890);
      assert.equal(await worker.syncNext(date),'UNKNOWN');
      assert(!worker.fastRead() && !worker.quotaWait());
      worker.close();worker=open(mode);
      assert.equal(await worker.syncNext(date,true),'UNKNOWN');
      assert(!worker.fastRead() && !worker.quotaWait());
      assert.equal(worker.pendingDate(),date);
      assert.deepEqual(writes.slice(before),['LUNDA update']);
      const events=logs.filter(l=>l.startsWith('MIRROR_MOVE ')).map(l=>JSON.parse(l.slice(12)));
      assert.equal(events.filter(e=>e.phase==='UPDATE').length,1);
      assert.equal(events.find(e=>e.phase==='UPDATE').reason,reason);
      if (mode==='move-unchanged' || mode==='move-timeout')
        assert(events.some(e=>e.phase==='READBACK' && e.reason==='MISMATCH'));
      assert(events.some(e=>e.phase==='VERIFY' && e.reason==='MISMATCH'));
      for(const e of events) {
        assert.deepEqual(Object.keys(e).sort(),['elapsedMs','phase','reason']);
        assert(Number.isSafeInteger(e.elapsedMs) && e.elapsedMs>=0);
      }
      assert(!logs.some(l=>/private|sensitive|own|synthetic/.test(l)||l.includes(record.externalId)));
      if (mode==='move-400') {
        worker.close();fail='';
        retain(mode);
        worker=open(mode);
        assert.equal(await worker.syncNext(date),'ACTIVE_GAP');
        worker.close();worker=open(mode);
        assert.equal(await worker.syncNext(date),'ACTIVE_GAP');
        assert.deepEqual(writes.slice(before),['LUNDA update']);
        exercise=game(900);
        assert.equal(await worker.syncNext(date),'SYNCED','a distinct movement still works');
        assert.deepEqual(writes.slice(before),['LUNDA update','LUNDA update']);
      }
    } finally {
      console.info=info;worker.close();clock=saved;exercise=undefined;record=undefined;fail='';
    }
  }
  // Court 2: a 50-minute shift overlaps the old owned block by ten minutes.
  {
    const saved=clock, before=writes.length;
    record=undefined;others=[];breaks=[];
    const second=(minute:number)=>({...game(minute),courtId:'court-2'});
    exercise=second(810);
    worker=create('slide');
    assert.equal(await worker.syncNext(date),'SYNCED');
    exercise=second(760);
    const foreign=booking('12:00');
    foreign.slots[0].courtUid=courts[1];
    others=[foreign];
    assert.equal(await worker.syncNext(date),'CONFLICT','new leading edge occupied');
    foreign.slots[0].begin=date+'T14:00:00';
    assert.equal(await worker.syncNext(date),'CONFLICT','old trailing edge occupied');
    foreign.slots[0].begin=date+'T12:00:00';
    others=[];
    const owned=record;
    record={...owned,uid:'swapped'};
    assert.equal(await worker.syncNext(date),'REVIEW');
    record=owned;
    assert.equal(writes.length,before+1);
    clock=Date.parse(date+'T12:38:53+03:00');
    assert.equal(await worker.syncNext(date),'SYNCED');
    assert.equal(record.uid,owned.uid);
    assert.deepEqual(record.slots,[{courtUid:courts[1],begin:date+'T12:40:00',duration:60}]);
    worker.close();worker=open('slide');
    assert.equal(await worker.syncNext(date),'CURRENT');
    exercise=null;
    assert.equal(await worker.syncNext(date),'SYNCED');
    assert.deepEqual(writes.slice(before),['LUNDA create','LUNDA update','LUNDA cancel']);
    worker.close();clock=saved;
    exercise=second(810);
    worker=create('active-slide');
    assert.equal(await worker.syncNext(date),'SYNCED');
    exercise=second(760);
    const count=writes.length;
    clock=Date.parse(date+'T12:40:00+03:00');
    others=[foreign];
    assert.equal(await worker.syncNext(date),'CONFLICT');
    others=[];
    record.customer.name='changed';
    assert.equal(await worker.syncNext(date),'REVIEW');
    record.customer.name='sensitive-name';
    worker.close();worker=open('active-slide');
    const originalUid=record.uid;
    assert.equal(await worker.syncNext(date),'SYNCED');
    assert.equal(record.uid,originalUid);
    assert.deepEqual(record.slots,[{courtUid:courts[1],begin:date+'T12:40:00',duration:60}]);
    for (const time of ['13:35','13:41','14:29']) {
      clock=Date.parse(date+'T'+time+':00+03:00');
      assert.equal(await worker.syncNext(date),'CURRENT');
    }
    assert.equal(worker.pendingDate(),undefined);
    assert.deepEqual(writes.slice(count),['LUNDA update']);
    worker.close();clock=saved;exercise=undefined;record=undefined;
  }
  {
    const saved=clock;
    const at=(time:string)=>Date.parse(date+'T'+time+':00+03:00');
    const second=(minute:number)=>({...game(minute),courtId:'court-2'});
    // A provider refusal is evidence for an operator only. No fallback POST,
    // implicit release, raw error text, or claim of a successful move.
    const rejections:[string,()=>Response,string,number][]=[
      ['past',()=>Response.json({errorType:'private-name',userErrorMessage:'Начало в прошлом private-phone'}, {status:400}),'PAST_START',400],
      ['step',()=>Response.json({messages:[{message:'private: multiple of 30'}]}, {status:400}),'TIME_STEP',400],
      ['duration',()=>Response.json({message:'Неверная длительность занятия'}, {status:400}),'SLOT',400],
      ['occupied',()=>Response.json({message:'Корт занят'}, {status:400}),'OCCUPIED',400],
      ['oversize',()=>Response.json({message:'private'.repeat(1500)}, {status:400}),'TOO_LARGE',400],
      ['invalid',()=>new Response('private',{status:400,headers:{'content-type':'application/json'}}),'UNREADABLE',400],
      ['html',()=>new Response('<html>private</html>',{status:500}),'NON_JSON',500],
      ['business',()=>Response.json({errorType:'SLOT_IN_PAST',message:'private'}),'PAST_START',200],
      ['late',()=>new Response(null,{status:503}),'NO_BODY',503],
      ['slow',()=>new Response(new ReadableStream(),{status:400,headers:{'content-type':'application/json'}}),'BODY_TIMEOUT',400]
    ];
    for(const [scenario,deny,reason,status] of rejections) {
      const before:number=writes.length,info=console.info,warn=console.warn,events:string[]=[];
      const cfg=settings('active-'+scenario);
      clock=saved;record=undefined;exercise={...second(780),durationMinutes:120};
      prepareZavidovoMirror(cfg);
      const reopen=()=>openZavidovoMirror(cfg,{store,admin,viva,transport,authorize:()=>true,isolateErrors:true});
      worker=reopen();
      assert.equal(await worker.syncNext(date),'SYNCED');
      const original=record;
      exercise={...game(780),durationMinutes:120};
      clock=at(scenario==='past'?'14:38':'13:05');
      console.info=console.warn=(line:string)=>{events.push(line);};
      const readLog=(tag:string)=>events.filter(e=>e.startsWith(tag+' ')).map(e=>JSON.parse(e.slice(tag.length+1)));
      try {
        refusal=deny;
        assert.equal(await worker.syncNext(date),'UNKNOWN');
        assert.deepEqual(readLog('LUNDA_ERROR'),[{phase:'UPDATE',status,reason}]);
        const move={date,previousDate:date,fromCourt:2,toCourt:1,fromStart:780,fromEnd:900,start:780,end:900};
        assert.deepEqual(readLog('MIRROR_ACTIVE_MOVE'),[{...move,reason:scenario==='past'?'NO_WINDOW':'REVIEW'}]);
        if(scenario==='late') {
          // A delayed provider update becomes visible after the initial mismatch.
          record={...original,slots:[{courtUid:courts[0],begin:date+'T13:00:00',duration:120}],updatedAt:stamp()};
          worker.close();worker=reopen();
          assert.equal(await worker.syncNext(date,true),'SYNCED');
          assert.deepEqual(readLog('MIRROR_ACTIVE_MOVE').at(-1),{...move,reason:'RESOLVED'});
          assert.equal(worker.pendingDate(),undefined);
          assert.deepEqual(writes.slice(before),['LUNDA create','LUNDA update']);
          continue;
        }
        assert.equal(await worker.syncNext(date,true),'UNKNOWN');
        worker.holdPending();worker.close();worker=reopen();
        assert.equal(await worker.syncNext(date),'UNKNOWN');
        const latest=()=>readLog('MIRROR_ACTIVE_MOVE').at(-1);
        if(scenario==='past') assert.equal(latest().reason,'NO_WINDOW');
        else {
          const {ageMs,...hint}=latest();
          assert(ageMs>=0 && ageMs<30000);
          assert.deepEqual(hint,{...move,reason:'CANDIDATE',remainingStart:810,remainingEnd:900});
          others=[booking('14:00')];
          await worker.syncNext(date);
          assert.equal(latest().reason,'OCCUPIED');
          others=[];exercise=null;
          await worker.syncNext(date);
          assert.equal(latest().reason,'REVIEW');
        }
        assert.equal(worker.heldCount(),1);
        assert.equal(record,original);
        assert.deepEqual(writes.slice(before),['LUNDA create','LUNDA update']);
        assert(!/private|sensitive|fixture-mirror|foreign-booking/.test(events.join('')));
      } finally {
        worker.close();console.info=info;console.warn=warn;refusal=undefined;clock=saved;
        exercise=record=undefined;others=[];
      }
    }
    // Regression: the same Viva key moved from 20:00 to 17:30 at 18:01.
    for (const scenario of ['disjoint','both-running','previous-ended','other-court','expired','lost','cutoff']) {
      clock=saved;record=undefined;exercise=second(scenario==='both-running'?1055:scenario==='previous-ended'?900:1200);
      const name='running-move-'+scenario;
      const before:number=writes.length;
      worker=create(name);
      assert.equal(await worker.syncNext(date),'SYNCED');
      const owned=record;
      exercise=scenario==='other-court'?game(1050):second(1050);
      clock=at(scenario==='expired'?'18:30':'18:01');
      if (scenario==='expired') {
        assert.equal(await worker.syncNext(date),'ACTIVE_GAP');
        clock=at('21:00');
        assert.equal(await worker.syncNext(date),'CURRENT');
        assert.deepEqual(writes.slice(before),['LUNDA create']);
      } else if (scenario==='cutoff') {
        worker.close();
        worker=openZavidovoMirror(settings(name),{store,admin,viva,transport,authorize:op=>{
          assert.equal(op.target,'LUNDA');assert.equal(op.action,'MOVE');
          clock=at('18:30');return true;
        }});
        clock=at('18:30')-5000;
        assert.equal(await worker.syncNext(date),'ACTIVE_GAP');
        assert.equal(worker.pendingDate(),undefined);
        assert.deepEqual(writes.slice(before),['LUNDA create']);
      } else if (scenario==='lost') {
        fail='move-timeout';
        assert.equal(await worker.syncNext(date),'UNKNOWN');
        worker.close();fail='';worker=open(name);
        assert.equal(await worker.syncNext(date,true),'UNKNOWN');
        assert.equal(worker.pendingDate(),date);
        assert.deepEqual(writes.slice(before),['LUNDA create','LUNDA update']);
      } else {
        if (scenario==='disjoint') {
          const foreign=booking('17:45');foreign.slots[0].courtUid=courts[1];others=[foreign];
          assert.equal(await worker.syncNext(date),'CONFLICT');
          others=[];
          record={...owned,uid:'swapped'};
          assert.equal(await worker.syncNext(date),'REVIEW');
          record=owned;authorized=false;
          assert.equal(await worker.syncNext(date),'REVIEW');
          assert.equal(worker.pendingDate(),undefined);
          authorized=true;
        }
        assert.equal(await worker.syncNext(date),'SYNCED',scenario);
        assert.equal(record.uid,owned.uid);
        assert.equal(record.externalId,owned.externalId);
        assert.deepEqual(record.slots,[{courtUid:courts[scenario==='other-court'?0:1],begin:date+'T17:30:00',duration:60}]);
        worker.close();worker=open(name);
        assert.equal(await worker.syncNext(date),'CURRENT');
        assert.equal(worker.pendingDate(),undefined);
        assert.deepEqual(writes.slice(before),['LUNDA create','LUNDA update']);
      }
      worker.close();
    }
    // The old interval starts while a move to a later slot is being authorized.
    for (const stage of ['authorization','commit']) {
      const file='move-start-'+stage;
      clock=saved;record=undefined;exercise=second(1080);
      worker=create(file);
      assert.equal(await worker.syncNext(date),'SYNCED');
      worker.close();
      clock=at('18:00')-5000;exercise=second(1200);
      const count:number=writes.length;
      let committing=false;
      worker=openZavidovoMirror(settings(file),{store,admin,viva,transport,authorize:()=>{
        if (stage==='authorization') clock=at('18:00');else committing=true;
        return true;
      }});
      const proto=require('node:sqlite').DatabaseSync.prototype;
      const exec=proto.exec;
      if (stage==='commit') proto.exec=function(sql:string) {
        const value=exec.call(this,sql);
        if (committing && sql==='COMMIT') {committing=false;clock=at('18:00');}
        return value;
      };
      try {
        assert.equal(await worker.syncNext(date),stage==='commit'?'UNKNOWN':'ACTIVE_GAP');
        assert(!committing && clock>=at('18:00') && clock<at('18:01')); // Includes a possible verification GET.
        assert.equal(worker.pendingDate(),stage==='commit'?date:undefined);
        assert.equal(writes.length,count);
      } finally {proto.exec=exec;worker.close();}
    }
    clock=saved;exercise=undefined;record=undefined;
  }
  {
    worker=create('minutes');
    exercise=game(761);
    assert.equal(await worker.syncNext(date),'SYNCED');
    assert.equal(record.slots[0].begin,date+'T12:41:00');
    assert.equal(await worker.syncNext(date),'CURRENT');
    worker.close();record=undefined;exercise=undefined;
    worker=create('exact-break');
    record=booking('12:05');
    assert.equal(await worker.syncNext(date),'SYNCED');
    assert.equal(breaks[0].timeFrom,date+'T12:05+03:00');
    assert.equal(breaks[0].timeTo,date+'T13:05+03:00');
    assert.equal(await worker.syncNext(date),'CURRENT');
    worker.close();record=undefined;breaks=[];
    worker=create('shifted-offer');
    shiftedOffers=true;record=booking('13:40');
    assert.equal(await worker.syncNext(date),'SYNCED');
    assert.equal(breaks[0].timeFrom,date+'T13:40+03:00');
    assert.equal(breaks[0].timeTo,date+'T14:40+03:00');
    worker.close();shiftedOffers=false;record=undefined;breaks=[];
    worker=create('invalid-minutes');
    record=booking('12:60');
    assert.equal(await worker.syncNext(date),'UNAVAILABLE');
    record=booking('12:40');
    assert.equal(await worker.syncNext(date),'CONFLICT','no covering Viva offer');
    record.slots[0].begin=date+'T12:20:01';
    assert.equal(await worker.syncNext(date),'UNAVAILABLE','seconds are never rounded');
    worker.close();record=undefined;
  }
  // Actual worker, including both absence proofs and the intervening full snapshot.
  // A slow/incomplete snapshot cannot send a cancel, even with working pagination.
  for (const size of [101,115]) {
    exercise=game(720); record=removed=undefined; fail=''; quotaMs=200;
    worker=create('crowded-'+size);
    assert.equal(await worker.syncNext(date),'SYNCED');
    const before:number=writes.length;
    others=Array.from({length:size},(_,i)=>({uid:'expired-'+i,externalId:'other:ref/'+i,
      updatedAt:stamp(),status:'CANCELLED',placeholder:false,slots:[]}));
    exercise=null;
    if (size===115) {
      assert.equal(await worker.syncNext(date),'UNAVAILABLE');
      assert.equal(writes.length,before);
      others=[];
    }
    assert.equal(await worker.syncNext(date),'SYNCED');
    assert.deepEqual(writes.slice(before),['LUNDA cancel']);
    assert.equal(worker.pendingDate(),undefined);
    worker.close();others=[];quotaMs=160;
  }
  for (const fault of ['empty','cancelled','partial','lost-cancel','lag','externalId','uid','listed',
    'more','duplicate','null','offline','missing-source','restored','overlap','revoked','denied','mismatch','paid','customer']) {
    record=removed=undefined;exercise=game(720);fail='';checks=[];
    const name='remove-'+fault;
    worker=create(name);
    assert.equal(await worker.syncNext(date),'SYNCED',fault);
    const count:number=writes.length;
    exercise=null;fail=fault;
    const automatic=['empty','cancelled','partial','lost-cancel','lag'].includes(fault);
    const rejected=['denied','mismatch','paid','customer'].includes(fault);
    assert.equal(await worker.syncNext(date),automatic?'SYNCED':'UNKNOWN',fault);
    worker.close();
    if (automatic) {
      assert(checks.filter(c=>c==='uid').length>=2 && checks.filter(c=>c==='externalId').length>=2);
      assert(checks.filter(c=>c==='list').length>=3);
    }
    if (rejected) assert.deepEqual(checks,[]);
    others=[];exercise=null;authorized=true;fail='';
    worker=open(name);
    assert.equal(await worker.syncNext(date,true),automatic?'CURRENT':rejected?'UNKNOWN':'SYNCED',fault);
    assert.equal(await worker.syncNext(date),rejected?'UNKNOWN':'CURRENT',fault);
    worker.close();
    assert.deepEqual(writes.slice(count),['LUNDA cancel']);
    const db=new (require('node:sqlite').DatabaseSync)(settings(name).file,{readOnly:true});
    const rows=db.prepare('SELECT phase,data FROM transitions ORDER BY seq').all();
    assert.deepEqual(rows.map((r:any)=>r.phase),['SENT','ACK','SYNCED','SENT',...(rejected?[]:['SYNCED'])]);
    if (!rejected) {
      assert.equal(JSON.parse(rows[4].data).removalResolution.providerAcknowledgement,false);
      assert(!readFileSync(settings(name).file+'.remove-check','utf8').includes('sensitive'));
    }
    db.close();
  }
  removed=undefined;
  // Simulate process loss before the terminal row. Even complete receipts
  // must wait for fresh evidence. An absent or stale marker grants nothing.
  for (const receipt of ['empty','lost','cancelled','partial','404','ack']) {
    const name='restart-'+receipt;
    record=removed=undefined;exercise=game(720);fail='';
    worker=create(name);
    assert.equal(await worker.syncNext(date),'SYNCED');
    const before:number=writes.length;
    const path=settings(name).file+'.remove-check';
    if (receipt==='empty') writeFileSync(path,'stale',{mode:0o600});
    fail=name;exercise=null;
    assert.equal(await worker.syncNext(date),'UNKNOWN');
    worker.close();stale=false;fail='';
    if (receipt!=='ack') {
      assert.equal(statSync(path).mode & 0o777,0o600);
      const content=readFileSync(path,'utf8');
      if (receipt==='empty') {
        renameSync(path,path+'.saved');
        const blocked=async()=>{
          worker=open(name);
          assert.equal(await worker.syncNext(date,true),'UNKNOWN');
          worker.close();
        };
        await blocked();
        writeFileSync(path,readFileSync(settings('remove-empty').file+'.remove-check'),{mode:0o600});
        await blocked();
        writeFileSync(path,JSON.stringify({...JSON.parse(content),reason:'REJECTED'}));
        await blocked();
        writeFileSync(path,content);chmodSync(path,0o644);
        await blocked();
        renameSync(path+'.saved',path);
      }
    }
    worker=open(name);
    assert.equal(await worker.syncNext(date,true),'SYNCED',name);
    worker.close();worker=open(name);
    assert.equal(worker.pendingDate(),undefined);
    assert.equal(await worker.syncNext(date),'CURRENT');
    assert.deepEqual(writes.slice(before),['LUNDA cancel']);
    worker.close();
  }
  removed=undefined;
  for(fail of ['lost','bad-id','ack','lost-create','price']){
    const fault=fail, before:number=writes.length;
    breaks=[];exercise=undefined;record=booking('14:00');
    if(fail==='lost-create' || fail==='price'){exercise=game(720); record=undefined;}
    worker=create(fault);
    assert.equal(await worker.syncNext(date),'UNKNOWN');
    worker.close();worker=open(fault);
    fail='';
    assert.equal(await worker.syncNext(date),fault==='ack'?'SYNCED':'UNKNOWN');
    assert.equal(writes.length,before+1);
    worker.close();
  }
  // A move with a lost reply can only finish by verifying the original identity.
  record=booking('14:00');breaks=[];exercise=undefined;
  worker=create('lost-move');
  assert.equal(await worker.syncNext(date),'SYNCED');
  record=booking('15:30');fail='lost';
  assert.equal(await worker.syncNext(date),'UNKNOWN');
  const sentCount:number=writes.length;
  worker.close();worker=open('lost-move');fail='';
  assert.equal(await worker.syncNext(date),'SYNCED');
  assert.equal(writes.length,sentCount);
  worker.close();
  // Two independent processes can race after observing the same empty destination.
  // Only the first compare-and-append may pass the dispatch fence.
  breaks=[];exercise=undefined;record=booking('14:00');
  const one=create('parallel'),two=open('parallel');
  const count:number=writes.length;
  const results=await Promise.all([one.syncNext(date),two.syncNext(date)]);
  assert(results.includes('SYNCED'));
  assert.equal(writes.length,count+1);
  assert.equal(await two.syncNext(date),'CURRENT');
  one.close();two.close();
  // Both sources in a single day, with two distinct orders sharing the same customer.
  breaks=[];record=undefined;exercise=game(720);
  others=[booking('14:00'),{...booking('15:30'),uid:'another'}];
  const joint=create('joint');
  const start:number=writes.length;
  for(let n=0;n<3;n++) assert.equal(await joint.syncNext(date),'SYNCED');
  assert.equal(await joint.syncNext(date),'CURRENT');
  assert.deepEqual(writes.slice(start),['LUNDA create','VIVA POST','VIVA POST']);
  assert.equal(new Set(breaks.map(b=>b.comment)).size,2);
  assert.deepEqual(breaks.map(b=>b.timeFrom),[date+'T14:00+03:00',date+'T15:30+03:00']);
  assert.throws(()=>runZavidovoMirror(joint,[],()=>{}));
  assert.throws(()=>runZavidovoMirror(joint,['2031-02-01'],()=>{}));
  const reports:string[]=[];
  const stop=runZavidovoMirror(joint,[date],(d,state)=>reports.push(d+' '+state));
  await stop();
  assert.deepEqual(reports,[date+' CURRENT']);
  assert.equal(writes.length,start+3);
  joint.close();
  // Replacement and consolidation on one court. Populate the real v1
  // journal via normal creates, then reopen across the first coverage pin.
  {
    breaks=[];record=undefined;others=[];exercise=undefined;
    const name='replaced', key=(n:number)=>String(n).repeat(64);
    const row=(n:number,start:number,durationMinutes=60)=>({key:key(n),
      slot:start?{...game(start),durationMinutes}:null});
    replacements=[];
    const before=writes.length;
    worker=create(name);
    for (const n of [1,2,3]) {
      replacements.push(row(n,600+n*60));
      assert.equal(await worker.syncNext(date),'SYNCED');
      others.push(record);record=undefined;
    }
    worker.close();
    worker=open(name);
    const db=new (require('node:sqlite').DatabaseSync)(settings(name).file);
    const binding=db.prepare('SELECT binding FROM owner').get().binding;
    const legacyOwner=()=>db.prepare('SELECT 1 FROM owner WHERE binding=?').get(binding);
    const version=()=>db.prepare('PRAGMA user_version').get().user_version;
    const observations=()=>db.prepare("SELECT count(*) AS n FROM transitions WHERE phase='OBSERVED'").get().n;
    const next=[row(4,660),row(3,0),row(2,720,120),row(1,0)];
    replacements=next.slice(0,3);
    assert.equal(await worker.syncNext(date),'REVIEW','missing cancellation');
    replacements=[...next,row(6,780)];
    assert.equal(await worker.syncNext(date),'REVIEW','overlapping source');
    replacements=next;
    fail='list-price';
    assert.equal(await worker.syncNext(date),'UNAVAILABLE','list and card disagree on price');
    fail='';
    others[1].customer.name='changed';
    assert.equal(await worker.syncNext(date),'REVIEW','customer drift');
    others[1].customer.name='sensitive-name';
    const originalUid=others[0].uid;
    others[0].uid='substituted';
    assert.equal(await worker.syncNext(date),'REVIEW','foreign placeholder');
    others[0].uid=originalUid;
    others.push(booking('13:00'));
    assert.equal(await worker.syncNext(date),'REVIEW','double booking');
    others.pop();
    const last=others.pop();
    assert.equal(await worker.syncNext(date),'REVIEW','incomplete coverage');
    others.push(last);
    assert.equal(version(),1);
    assert.equal(observations(),0);
    db.exec(`CREATE TRIGGER abort_group BEFORE INSERT ON transitions
      WHEN NEW.phase='OBSERVED' AND (SELECT count(*) FROM transitions WHERE phase='OBSERVED')=1
      BEGIN SELECT RAISE(ABORT,'synthetic'); END`);
    assert.equal(await worker.syncNext(date),'UNAVAILABLE');
    assert.equal(version(),1);
    assert.equal(observations(),0);
    assert(legacyOwner());
    db.exec('DROP TRIGGER abort_group');
    assert.equal(await worker.syncNext(date),'COVERED');
    assert.equal(version(),2);
    assert.equal(legacyOwner(),undefined);
    assert.equal(observations(),3);
    worker.close();worker=open(name);
    replacements=next.slice().reverse();
    assert.equal(await worker.syncNext(date),'COVERED');
    const held=others;
    others=[];replacements=[row(4,660)];
    assert.equal(await worker.syncNext('2030-12-25'),'REVIEW','moved to next day, destination read first');
    others=held;
    replacements=next.slice(1);
    assert.equal(await worker.syncNext(date),'REVIEW','successor disappeared');
    replacements=[row(4,0),...next.slice(1)];
    assert.equal(await worker.syncNext(date),'REVIEW','successor cancelled');
    replacements=[row(4,900),...next.slice(1)];
    assert.equal(await worker.syncNext(date),'REVIEW','successor moved');
    replacements=[next[0],next[1],row(2,720,90),next[3]];
    assert.equal(await worker.syncNext(date),'REVIEW','partial coverage');
    assert.equal(writes.length,before+3);
    replacements=[...next,row(5,1080)];
    assert.equal(await worker.syncNext(date),'SYNCED','protect independent booking');
    assert.equal(record.slots[0].begin,date+'T18:00:00');
    assert.equal(await worker.syncNext(date),'COVERED');
    const saved=clock;
    clock=Date.parse(date+'T13:15:00+03:00');
    assert.equal(await worker.syncNext(date),'COVERED','first part elapsed');
    const combined=replacements;
    replacements=[next[0],next[1],row(2,720),next[3],row(6,780),row(5,1080)];
    clock=Date.parse(date+'T13:59:59+03:00');
    assert.equal(await worker.syncNext(date),'REVIEW','pinned second hour still active');
    clock=Date.parse(date+'T14:00:00+03:00');
    assert.equal(await worker.syncNext(date),'CURRENT','expired split cannot block later bookings');
    worker.close();worker=open(name);
    assert.equal(await worker.syncNext(date),'CURRENT','expired split after restart');
    assert.equal(observations(),3);
    assert.equal(writes.length,before+4);
    assert.equal(await worker.syncNext('2030-12-25'),'REVIEW','date change is still protected');
    replacements=[next[0],next[1],row(2,780,90),next[3],row(5,1080)];
    assert.equal(await worker.syncNext(date),'REVIEW','edited interval still active');
    replacements=combined;
    clock=Date.parse(date+'T14:01:00+03:00');
    assert.equal(await worker.syncNext(date),'CURRENT');
    replacements=[row(4,1140),...next.slice(1),row(5,1080)];
    assert.equal(await worker.syncNext(date),'REVIEW','moved after original ended');
    clock=saved;
    assert.equal(observations(),3);
    assert.deepEqual(writes.slice(before),Array(4).fill('LUNDA create'));
    db.close();worker.close();
    // A cancelled consolidated successor is not authority to touch either
    // original hour. A fourth, independent interval can still be mirrored.
    worker=openZavidovoMirror(settings(name),{store,admin,viva,transport,authorize:()=>true,isolateErrors:true});
    others.push(record);record=undefined;
    replacements=[next[0],next[1],row(2,0),next[3],row(5,1080),row(7,1140)];
    assert.equal(await worker.syncNext(date),'REVIEW');
    assert.equal(await worker.syncNext(date),'SYNCED');
    assert.equal(record.slots[0].begin,date+'T19:00:00');
    assert.equal(await worker.syncNext(date),'REVIEW');
    assert.deepEqual(writes.slice(before),Array(5).fill('LUNDA create'));
    worker.close();
    replacements=undefined;others=[];record=undefined;
  }
  {
    const config=settings('offline-link');
    prepareZavidovoMirror(config);
    worker=openZavidovoMirror(config,{store,admin,viva,transport,authorize:()=>true,isolateErrors:true});
    const before=writes.length;
    replacements=[{key:'1'.repeat(64),slot:game(720)}];
    assert.equal(await worker.syncNext(date),'SYNCED');
    others.push(record);record=undefined;
    fail='one-check';
    replacements.push({key:'2'.repeat(64),slot:game(840)});
    assert.equal(await worker.syncNext(date),'UNAVAILABLE');
    assert.equal(await worker.syncNext(date),'SYNCED');
    assert.equal(record.slots[0].begin,date+'T14:00:00');
    assert.equal(await worker.syncNext(date),'UNAVAILABLE');
    fail='';
    assert.equal(await worker.syncNext(date),'CURRENT');
    assert.deepEqual(writes.slice(before),['LUNDA create','LUNDA create']);
    worker.close();replacements=undefined;others=[];record=undefined;
  }
  // After the owner adds court 5 and Single, a Lunda booking on court-6 must use
  // the six-court map and the sixth Viva room.
  breaks=[];exercise=undefined;others=[];record=booking('14:00');
  record.slots[0].courtUid=courts[5];
  const sixth=create('sixth');
  assert.equal(await sixth.syncNext(date),'SYNCED');
  assert.equal(breaks[0].roomId,'7240febc-d242-4735-b90c-8c8770d842fc');
  assert.equal(breaks[0].timeFrom,date+'T14:00+03:00');
  sixth.close();
  breaks=[];exercise=undefined;others=[];record=booking('14:00');
  record.slots[0].courtUid=courts[4];
  const fifth=create('fifth');
  assert.equal(await fifth.syncNext(date),'SYNCED');
  assert.equal(breaks[0].roomId,'1779c4a4-fd48-477f-bd2d-25706611172e');
  fifth.close();
  breaks=[];record=undefined;others=[];exercise={courtId:'court-5',startMinute:720,durationMinutes:60,kind:'rental'};
  const fifthReverse=create('fifth-reverse');
  assert.equal(await fifthReverse.syncNext(date),'SYNCED');
  assert.equal(record.slots[0].courtUid,courts[4]);
  fifthReverse.close();
  breaks=[];record=undefined;exercise={courtId:'court-6',startMinute:720,durationMinutes:60,kind:'rental'};
  const sixthReverse=create('sixth-reverse');
  assert.equal(await sixthReverse.syncNext(date),'SYNCED');
  assert.equal(record.slots[0].courtUid,courts[5]);
  sixthReverse.close();
  // A 200 {} DELETE that did not actually remove the break must not become SYNCED.
  breaks=[];exercise=undefined;others=[];record=booking('14:00');
  const nodelete=create('nodelete');
  assert.equal(await nodelete.syncNext(date),'SYNCED');
  record={...record,status:'CANCELLED',updatedAt:new Date(Date.parse(record.updatedAt)+1).toISOString()};
  fail='nodelete';
  assert.equal(await nodelete.syncNext(date),'UNKNOWN');
  assert.equal(breaks.length,1);
  nodelete.close();fail='';
  // Use real journals and the provider adapter. Keep every replacement
  // across a restart, including the boundary between assignment and POST.
  {
    const row=(n:number,start:number,durationMinutes=60,court=1)=>({key:String(n).repeat(64),
      slot:start?{...game(start),courtId:'court-'+court,durationMinutes}:null});
    const pause=(id:string,start:string,end:string,canceled=false)=>({id,studioId,canceled,
      roomId:mirrorRoom('court-1'),timeFrom:date+'T'+start+'+03:00',timeTo:date+'T'+end+'+03:00'});
    let allow=true,excluded=true,denyCourt='',reads=0,drift=false,runningBreaks=false;
    const reader={
      async excludesExercise(){return excluded;},
      async simulationDay(d:string){
        assert.equal(d,date);
        const observations:VivaObservation[]=replacements!.map(x=>({...x}));
        const slots=observations.flatMap(o=>o.slot?[o.slot]:[]);
        const closures=closureSlots(breaks.filter(b=>!b.canceled),d,'Zavidovo',observations);
        if(drift && ++reads===2) closures.push({...game(720),kind:'closure'});
        return {observations,snapshot:{slots,closures,unverifiedCourts:[],checkedAt:stamp(),
          offers:[{courtId,startMinute:840,durationMinutes:60}]}};
      }
    };
    const multi:typeof fetch=async (url,init)=>{
      if(init?.method!=='POST') {
        if(fail==='readback-offline') throw new DOMException('offline','TimeoutError');
        if(fail==='version-at-lock' && locked && String(url).includes('/load?'))
          return provider({...others[0],updatedAt:new Date(Date.parse(others[0].updatedAt)+1000).toISOString()});
        if(fail==='old-detail' && String(url).includes('/load?') && new URL(String(url)).searchParams.has('externalId'))
          return provider({...others[0],updatedAt:new Date(Date.parse(others[0].updatedAt)-1).toISOString()});
        return transport(url,init);
      }
      const {parameters:p}=JSON.parse(String(init.body));
      assert(locked);
      if(!p.uid) {
        const response=await transport(url,init);
        others.push(record);record=undefined;
        return response;
      }
      const i=others.findIndex(r=>r.uid===p.uid);
      assert(i>=0);
      const r=others[i];
      if(p.slots) {
        writes.push('LUNDA update');
        if(fail==='reject-running') return provider({},400);
        r.slots=p.slots;r.updatedAt=stamp();
        if(fail==='lost-running') {
          fail='readback-offline';
          throw new DOMException('offline','TimeoutError');
        }
      } else {
        writes.push('LUNDA cancel');
        others.splice(i,1);
        if(fail==='empty') return provider({});
      }
      return provider(r);
    };
    let config=settings('temporary');
    const connect=()=>openZavidovoMirror(config,{store,admin,viva:reader,transport:multi,
      rollingDateMoves:true,isolateErrors:true,mirrorClosures:true,runningBreaks,authorize:op=>{
        if(op.runningBreak) {
          assert(op.technical && op.target==='LUNDA' && op.previous && op.action!=='BLOCK');
          if(!allow) return false;
        }
        if(!op.journalOnly) return true;
        assert(locked && op.target==='LUNDA');
        if(!allow) return Promise.resolve(false) as unknown as boolean;
        return op.previous?.courtId!==denyCourt;
      }});
    const dbOpen=()=>new (require('node:sqlite').DatabaseSync)(config.file);
    const setup=async(name:string,initial:ReturnType<typeof row>[],closures:any[]=[])=>{
      config=settings(name);prepareZavidovoMirror(config);
      const db=dbOpen();
      db.exec("CREATE TABLE mirror_holds(seq INTEGER PRIMARY KEY,digest TEXT NOT NULL,reason TEXT) STRICT;"+
        "UPDATE owner SET binding='v3:'||binding;PRAGMA user_version=3;");
      db.close();
      breaks=closures;others=[];record=undefined;replacements=initial;
      const w=connect();
      for(let i=0;i<initial.length+closures.length;i++) assert.equal(await w.syncNext(date),'SYNCED',name);
      w.close();
    };
    const tick=async(expected:string)=>{
      const w=connect();
      try {assert.equal(await w.syncNext(date),expected,config.file.split('/').pop());}
      finally {w.close();}
    };
    const slots=()=>others.map(r=>[r.slots[0].courtUid,r.slots[0].begin.slice(11,16),r.slots[0].duration]).sort();
    await setup('reused',[row(1,720)]);
    replacements=[row(1,780),row(2,720)];
    let count=writes.length;
    allow=false;await tick('REVIEW');allow=true;
    fail='old-detail';await tick('REVIEW');fail='';
    reads=0;drift=true;await tick('REVIEW');drift=false;
    others[0].customer.name='changed';await tick('REVIEW');others[0].customer.name='sensitive-name';
    const db=dbOpen();
    db.exec("CREATE TRIGGER stop_assignment BEFORE INSERT ON transitions WHEN NEW.phase='OBSERVED' AND "+
      "json_extract(NEW.data,'$.releasedTo') IS NOT NULL BEGIN SELECT RAISE(ABORT,'test'); END");
    await tick('UNAVAILABLE');
    assert.equal(db.prepare("SELECT count(*) n FROM transitions WHERE phase='OBSERVED'").get().n,0);
    db.exec('DROP TRIGGER stop_assignment');db.close();
    await tick('SYNCED');
    assert.equal(writes.length,count);
    await tick('SYNCED');await tick('CURRENT');
    assert.deepEqual(slots(),[['first','12:00',60],['first','13:00',60]]);
    await setup('shift-to-closed',[row(1,720),row(2,720,60,5)]);
    replacements=[row(1,720,60,5),row(2,0)];
    count=writes.length;
    excluded=false;await tick('REVIEW');excluded=true;
    denyCourt='court-1';await tick('REVIEW');denyCourt='';
    await tick('SYNCED');fail='empty';await tick('SYNCED');fail='';
    await tick('CURRENT');
    assert.deepEqual(writes.slice(count),['LUNDA cancel']);
    assert.deepEqual(slots(),[['fifth','12:00',60]]);
    await setup('chain',[row(1,1050,90,4),row(2,1140,90,4),row(3,1140,60,6)]);
    replacements=[row(3,1140,60,4),row(2,1050,90,4),row(1,960,90,4)];
    count=writes.length;
    for(let i=0;i<4;i++) await tick('SYNCED');
    await tick('CURRENT');
    assert.deepEqual(writes.slice(count),['LUNDA update','LUNDA update']);
    assert.deepEqual(slots(),[['fourth','16:00',90],['fourth','17:30',90],['fourth','19:00',60]]);
    await setup('closure-replaces-cancel',[row(1,1080,90)]);
    replacements=[row(1,0)];breaks=[pause('pause','17:30','19:00')];
    count=writes.length;
    await tick('SYNCED');await tick('SYNCED');await tick('CURRENT');
    assert.deepEqual(writes.slice(count),['LUNDA update']);
    assert.deepEqual(slots(),[['first','17:30',90]]);
    await setup('pair',[row(1,1140,90)]);
    replacements=[row(1,1140,90,4),row(3,1200),row(2,1140)];
    count=writes.length;
    for(let i=0;i<3;i++) await tick('SYNCED');
    await tick('CURRENT');
    assert.deepEqual(slots(),[['first','19:00',120],['fourth','19:00',90]]);
    assert(!writes.slice(count).includes('LUNDA cancel'));
    replacements.pop();await tick('REVIEW');
    replacements.push(row(2,0),row(4,1140));
    await tick('SYNCED');await tick('CURRENT');
    replacements=[row(1,1140,90,4),row(3,0),row(4,1140)];
    await tick('SYNCED');await tick('SYNCED');await tick('CURRENT');
    assert.deepEqual(slots(),[['first','19:00',60],['fourth','19:00',90]]);
    for(const start of [720,780]) {
      await setup('same-primary-'+start,[row(1,720,120)]);
      replacements=[row(1,start),row(2,1500-start)];
      count=writes.length;await tick('SYNCED');await tick('CURRENT');
      assert.equal(writes.length,count);
    }
    const pinned=async(name:string)=>{
      await setup(name,[row(1,720,120)]);
      replacements=[row(1,0),row(2,720,120)];
      const legacy=openZavidovoMirror(config,{store,admin,viva:reader,transport:multi,authorize:()=>false,isolateErrors:true});
      assert.equal(await legacy.syncNext(date),'COVERED');legacy.close();
    };
    await pinned('elapsed-coverage');
    const beforePin=clock;
    count=writes.length;
    clock=Date.parse(date+'T12:15:00+03:00');
    await tick('COVERED');
    clock=Date.parse(date+'T14:00:00+03:00');
    await tick('CURRENT');
    assert.equal(writes.length,count);
    replacements.push(row(3,1080));
    await tick('SYNCED');await tick('CURRENT');
    assert.deepEqual(writes.slice(count),['LUNDA create']);
    assert.deepEqual(slots(),[['first','12:00',120],['first','18:00',60]]);
    clock=beforePin;
    await pinned('old-coverage');
    replacements=[row(1,0)];await tick('REVIEW');
    replacements.push(row(2,0));
    count=writes.length;
    await tick('SYNCED');await tick('SYNCED');await tick('CURRENT');
    assert.deepEqual(writes.slice(count),['LUNDA cancel']);
    const beforeElapsed=clock;
    await setup('elapsed-version',[]);
    others=[booking('14:00')];
    await tick('SYNCED');
    clock=Date.parse(date+'T15:10:00+03:00');
    others[0].updatedAt=stamp();
    replacements=[row(1,1080)];
    count=writes.length;
    await tick('SYNCED');await tick('CURRENT');
    assert.deepEqual(writes.slice(count),['LUNDA create']);
    clock=beforeElapsed;
    await setup('watermark-first',[row(1,720)]);
    const incoming=booking('14:00');
    others.push(incoming);
    await tick('SYNCED');
    replacements=[row(1,960),row(2,720)];
    others[1]={...incoming,updatedAt:stamp()};
    count=writes.length;
    await tick('SYNCED');
    others[1]={...incoming,status:'CANCELLED',slots:[],updatedAt:new Date(Date.parse(incoming.updatedAt)+1).toISOString()};
    await tick('SYNCED');await tick('SYNCED');await tick('REVIEW');
    assert.deepEqual(writes.slice(count),['LUNDA create']);
    global.fetch=async (url,init)=>{
      const params=new URL(String(url)).searchParams;
      const end=Date.parse(params.get('dateTo')!);
      return Response.json(breaks.filter(b=>(params.get('includeCanceled')==='true' || !b.canceled) &&
        [0,86400000].includes(end-Date.parse(b.timeFrom.slice(0,10)))));
    };
    await setup('cancelled-break-swap',[],[pause('a','12:00','13:00'),pause('b','14:00','15:00')]);
    breaks=[pause('a','12:00','13:00',true),pause('b','12:00','13:00')];
    await tick('SYNCED');await tick('SYNCED');await tick('CURRENT');
    assert.deepEqual(slots(),[['first','12:00',60]]);
    const originalClock=clock;
    const at=(time:string)=>clock=Date.parse(date+'T'+time+':00+03:00');
    const onThird=(id:string,start:string,end:string,canceled=false)=>({
      ...pause(id,start,end,canceled),roomId:mirrorRoom('court-3')});
    // A real booking moved from another court must remain protected until its
    // last minute. The original break may be edited or replaced under a new ID.
    for(const replaced of [false,true]) {
      clock=originalClock;
      await setup('running-replace-'+replaced,[row(1,1080,60,2)],[onThird('a','16:00','23:00')]);
      const uid=others.find(r=>r.slots[0].courtUid===courts[2]).uid;
      count=writes.length;
      replacements=[row(1,1140,60,3)];
      breaks=replaced ? [onThird('a','16:00','23:00',true),onThird('b','22:00','23:00')] :
        [onThird('a','22:00','23:00')];
      at('19:10');
      runningBreaks=true;
      const w=connect();
      assert(['REVIEW','CONFLICT'].includes(await w.syncNext(date)));
      assert.equal(writes.length,count);
      at('20:01');
      // Release temporary isolation after a complete fresh pass.
      let result=await w.syncNext(date);
      if(result==='REVIEW'||result==='CONFLICT')result=await w.syncNext(date);
      assert.equal(result,'SYNCED');
      w.close();
      if(replaced) {
        assert.equal(writes.length,count);
        await tick('SYNCED');
      }
      await tick('CURRENT');
      assert.deepEqual(writes.slice(count),['LUNDA update']);
      assert.deepEqual(slots(),[['second','18:00',60],['third','22:00',60]]);
      assert.equal(others.find(r=>r.slots[0].courtUid===courts[2]).uid,uid);
    }
    clock=originalClock;
    await setup('running-edit',[],[pause('a','12:00','21:00')]);
    at('13:10');
    count=writes.length;
    breaks=[pause('a','12:00','19:00')];
    runningBreaks=false;await tick('ACTIVE_GAP');runningBreaks=true;
    reads=0;drift=true;await tick('REVIEW');drift=false;
    fail='version-at-lock';await tick('REVIEW');fail='';
    allow=false;await tick('REVIEW');allow=true;
    competing=true;await tick('CONFLICT');competing=false;
    others[0].customer.name='changed';await tick('REVIEW');others[0].customer.name='sensitive-name';
    breaks=[];await tick('REVIEW');
    assert.equal(writes.length,count);
    breaks=[pause('a','12:00','19:00')];
    await tick('SYNCED');await tick('CURRENT');
    assert.deepEqual(slots(),[['first','12:00',420]]);
    breaks=[pause('a','12:00','19:00',true)];
    await tick('SYNCED');await tick('CURRENT');
    assert.deepEqual(writes.slice(count),['LUNDA update','LUNDA cancel']);
    clock=originalClock;
    await setup('running-ended',[],[pause('a','12:00','21:00')]);
    at('15:10');
    count=writes.length;
    breaks=[pause('a','12:00','15:00')];
    fail='empty';await tick('SYNCED');fail='';await tick('CURRENT');
    assert.deepEqual(writes.slice(count),['LUNDA cancel']);
    clock=originalClock;
    at('13:10');
    await setup('running-clipped',[],[pause('a','12:00','21:00')]);
    at('14:10');
    assert.deepEqual(slots(),[['first','13:30',450]]);
    breaks=[pause('a','13:30','21:00')];
    await tick('CURRENT');
    breaks=[pause('a','13:30','21:00',true)];
    await tick('SYNCED');await tick('CURRENT');
    for(const fault of ['lost-running','reject-running']) {
      clock=originalClock;
      await setup(fault,[],[pause('a','12:00','21:00')]);
      at('13:10');
      count=writes.length;
      breaks=[pause('a','15:00','21:00')];
      fail=fault;await tick('UNKNOWN');fail='';
      await tick(fault==='lost-running'?'SYNCED':'UNKNOWN');
      await tick(fault==='lost-running'?'CURRENT':'UNKNOWN');
      assert.deepEqual(writes.slice(count),['LUNDA update']);
    }
    clock=originalClock;
    global.fetch=http;
    breaks=[];replacements=undefined;others=[];record=undefined;
  }
  // A closure is not a double booking, but it does need a zero-price
  // Lunda block. Long intervals are allowed only for a technical source.
  {
    breaks=[];record=undefined;others=[];
    const name='technical-exercise';
    prepareZavidovoMirror(settings(name));
    const technical=openZavidovoMirror(settings(name),{store,admin,viva,transport,rollingDateMoves:true,
      isolateErrors:true,mirrorClosures:true,authorize:op=>op.technical===true && op.target==='LUNDA'});
    exercise={courtId:'court-1',startMinute:600,durationMinutes:420,kind:'closure'};
    const n=writes.length;
    assert.equal(await technical.syncNext(date),'SYNCED');
    assert.deepEqual(record.slots,[{courtUid:courts[0],begin:date+'T11:00:00',duration:360}]);
    assert.equal(await technical.syncNext(date),'CURRENT');
    assert.equal(writes.length,n+1);
    technical.close();
  }
  {
    const saved=clock,n=writes.length;
    clock=Date.parse(date+'T14:37:00+03:00');
    exercise=record=undefined;
    breaks=[{studioId,id:'private-full',roomId:mirrorRoom('court-5'),canceled:false,
      timeFrom:date+'T11:00+03:00',timeTo:date+'T23:00+03:00'}];
    const reader={async simulationDay(d:string){
      const observations:VivaObservation[]=[];
      const closures=closureSlots(breaks,d,'Zavidovo',observations);
      const slots:VivaSlot[]=exercise?[exercise]:[];
      if (exercise) observations.push({key:vivaKey,slot:exercise});
      return {observations,snapshot:{slots,closures,checkedAt:stamp(),unverifiedCourts:[],offers:[]}};
    }};
    const cfg=settings('running-break');
    prepareZavidovoMirror(cfg);
    const connect=()=>openZavidovoMirror(cfg,{store,admin,viva:reader,transport,rollingDateMoves:true,
      isolateErrors:true,mirrorClosures:true,authorize:op=>op.target==='LUNDA'});
    let w=connect();
    assert.equal(await w.syncNext(date),'SYNCED');
    assert.deepEqual((record as any).slots,[{courtUid:courts[4],begin:date+'T15:00:00',duration:480}]);
    w.close();
    w=connect();
    assert.equal(await w.syncNext(date),'CURRENT');
    // A failed search for cancellation cannot block a different court.
    breaks=[];fail='history-down';exercise=game(1020);
    others=[record];record=undefined;
    replacements=[];
    assert.equal(await w.syncNext(date),'REVIEW');
    assert.equal(await w.syncNext(date),'SYNCED');
    assert.deepEqual(writes.slice(n),['LUNDA create','LUNDA create']);
    w.close();
    fail='';others=[];record=undefined;exercise=undefined;replacements=undefined;
    clock=saved;
  }
  // A move into the previous day is visible in both two-day GETs. Even if
  // the last closure leaves the day, a newer inbound version must survive.
  {
    const name='break-move',n=writes.length,prior='2030-12-23';
    const manual=(d:string)=>({studioId,id:'moved-break',roomId:mirrorRoom('court-5'),canceled:false,
      timeFrom:d+'T16:00+03:00',timeTo:d+'T17:00+03:00'});
    const rows=(d:string)=>breaks.filter(b=>[0,86400000].includes(Date.parse(d)-Date.parse(b.timeFrom.slice(0,10))));
    const reader={async simulationDay(d:string){
      const observations:VivaObservation[]=[];
      const closures=closureSlots(rows(d),d,'Zavidovo',observations);
      return {observations,snapshot:{slots:[],closures,checkedAt:stamp(),unverifiedCourts:[],
        offers:[{courtId,startMinute:840,durationMinutes:60}]}};
    }};
    const both=Object.assign(new MongoSchedulingStore(),{governLunda:store.governLunda,listByDay:store.listByDay,
      async withDayLocks<T>(keys:string[],fn:()=>Promise<T>){
        assert.deepEqual(keys,(record?[prior,date]:[date]).map(d=>'Zavidovo:'+d));
        locked=true;try{return await fn();}finally{locked=false;}
      }});
    global.fetch=async (target,init)=>init?.method==='GET' ?
      Response.json(rows(new URL(String(target)).searchParams.get('dateTo')!)) : http(target,init);
    const connect=()=>openZavidovoMirror(settings(name),{store:both,admin,viva:reader,transport,
      rollingDateMoves:true,isolateErrors:true,mirrorClosures:true,authorize:()=>true});
    const first=booking('14:00');
    others=[first];record=undefined;breaks=[];
    prepareZavidovoMirror(settings(name));
    let w=connect();
    assert.equal(await w.syncNext(date),'SYNCED');
    breaks.push(manual(date));
    assert.equal(await w.syncNext(date),'SYNCED');
    others=[{...first,updatedAt:stamp()}];
    breaks[1]=manual(prior);
    assert.equal(await w.syncNext(date),'SYNCED','move the last break to yesterday');
    assert.equal(record.slots[0].begin,prior+'T16:00:00');
    w.close();
    others=[{...first,status:'CANCELLED',slots:[],updatedAt:new Date(Date.parse(first.updatedAt)+1).toISOString()}];
    w=connect();
    assert.equal(await w.syncNext(date),'REVIEW','stale cancellation after cross-date move');
    assert.deepEqual(writes.slice(n),['VIVA POST','LUNDA create','LUNDA update']);
    w.close();
    global.fetch=http;others=[];record=undefined;breaks=[];
  }
  // Viva games/splits arrive as kind 'busy' but still occupy the court and
  // must receive a Lunda placeholder. The default reader still omits closures.
  breaks=[];record=undefined;others=[];
  exercise={courtId:'court-1',startMinute:720,durationMinutes:60,kind:'busy'};
  const busy=create('busy');
  const busyWrites=writes.length;
  assert.equal(await busy.syncNext(date),'SYNCED');
  assert.equal(writes[busyWrites],'LUNDA create');
  assert.equal(record.slots[0].begin,date+'T12:00:00');
  assert.equal(await busy.syncNext(date),'CURRENT');
  const savedClock=clock;
  clock=Date.parse(date+'T12:00:00+03:00');
  const currentCount=writes.length;
  assert.equal(await busy.syncNext(date),'CURRENT');
  exercise=null;
  assert.equal(await busy.syncNext(date),'REVIEW');
  exercise={courtId:'court-1',startMinute:720,durationMinutes:60,kind:'busy'};
  const gap=create('started-without-link');
  assert.equal(await gap.syncNext(date),'ACTIVE_GAP');
  assert.equal(writes.length,currentCount);
  others=[booking('14:00')];
  assert.equal(await gap.syncNext(date),'SYNCED');
  assert.deepEqual(writes.slice(currentCount),['VIVA POST']);
  others=[];breaks=[];gap.close();
  clock=savedClock;
  busy.close();
  {
    // Real changeDates: a Lunda-origin link matches by key; a VIVA-origin placeholder
    // matches only through HMAC(binding, link.remote). Both must return the date for CANCELLED.
    const DatabaseSync=require('node:sqlite').DatabaseSync;
    const bdb=new DatabaseSync(settings('busy').file,{readOnly:true});
    const binding=(bdb.prepare('SELECT binding FROM owner').get() as any).binding as string;
    bdb.close();
    const observedKey=createHmac('sha256',binding).update(record.uid).digest('hex');
    const verifyBusy=open('busy');
    assert.deepEqual(verifyBusy.changeDates([{key:observedKey,cancelled:true,slots:[]}]),[date]);
    verifyBusy.close();
    breaks=[];exercise=undefined;others=[];record=booking('14:00');
    const lundaChange=create('change-dates-lunda');
    assert.equal(await lundaChange.syncNext(date),'SYNCED');
    const ldb=new DatabaseSync(settings('change-dates-lunda').file,{readOnly:true});
    const rows=ldb.prepare('SELECT data FROM transitions ORDER BY seq').all() as any[];
    ldb.close();
    const link=rows.map(r=>JSON.parse(r.data)).find(x=>x.source==='LUNDA');
    assert(link && typeof link.key==='string');
    assert.deepEqual(lundaChange.changeDates([{key:link.key,cancelled:true,slots:[]}]),[date]);
    lundaChange.close();
    record={...record,status:'CANCELLED',updatedAt:stamp()};
    const neighbor=openZavidovoMirror(settings('change-dates-lunda'),{store,admin,transport,
      viva:{async simulationDay(){return {observations:[],snapshot:{slots:[],closures:[],
        checkedAt:stamp(),unverifiedCourts:[],offers:[]}};}},authorize:()=>false});
    assert.equal(await neighbor.syncNext('2030-12-25'),'CURRENT');
    neighbor.close();

    const saved=clock;
    clock=Date.parse('2030-12-22T23:59:00+03:00');
    const beforeRoll=mirrorDays(clock);
    clock+=120000;
    const edge='2031-01-05';
    assert(!beforeRoll.includes(edge));
    const newDayViva={async simulationDay(d:string){
      assert.equal(d,edge);
      return {observations:[],snapshot:{slots:[],closures:[],checkedAt:stamp(),unverifiedCourts:[],
        offers:[{courtId,startMinute:840,durationMinutes:60}]}};
    }};
    record=booking('14:00');record.slots[0].begin=edge+'T14:00:00';
    breaks=[];
    const edgeStore=Object.assign(new MongoSchedulingStore(),{governLunda:store.governLunda,
      listByDay:store.listByDay,async withDayLocks<T>(keys:string[],fn:()=>Promise<T>){
        assert.deepEqual(keys,['Zavidovo:'+edge]);return fn();
      }});
    prepareZavidovoMirror(settings('new-day'));
    const edgeWorker=openZavidovoMirror(settings('new-day'),{store:edgeStore,admin,transport,viva:newDayViva,
      authorize:op=>!!op.desired && mirrorDays(Date.now()).includes(op.desired.date)});
    const beforeEdge=writes.length;
    assert.equal(await edgeWorker.syncNext('2031-01-06'),'UNAVAILABLE');
    assert.equal(await edgeWorker.syncNext(edge,true),'CURRENT');
    assert.equal(writes.length,beforeEdge);
    assert.equal(await edgeWorker.syncNext(edge),'SYNCED');
    assert.equal(writes.length,beforeEdge+1);
    edgeWorker.close();clock=saved;
  }
  {
    const saved=clock;
    const at=(time:string)=>Date.parse(date+'T'+time+'+03:00');
    const before=writes.length;
    record=undefined;others=[];breaks=[];
    exercise={courtId:'court-2',startMinute:760,durationMinutes:90,kind:'busy'};
    clock=at('13:17:00');
    let active=create('late-viva');
    assert.equal(await active.syncNext(date),'SYNCED');
    assert.deepEqual(record.slots,[{courtUid:courts[1],begin:date+'T12:40:00',duration:90}]);
    assert.equal(record.placeholder,true);
    active.close();active=open('late-viva');
    assert.equal(await active.syncNext(date),'CURRENT');
    exercise=null;
    assert.equal(await active.syncNext(date),'REVIEW');
    active.close();
    assert.deepEqual(writes.slice(before),['LUNDA create']);

    record=undefined;
    exercise={courtId,startMinute:840,durationMinutes:60,kind:'rental'};
    clock=at('14:00:00');
    const exact=create('late-exact');
    competing=true;
    assert.equal(await exact.syncNext(date),'CONFLICT','local booking committed under the lock');
    competing=false;
    others=[booking('14:30')];
    assert.equal(await exact.syncNext(date),'CONFLICT');
    others=[];
    authorized=false;
    assert.equal(await exact.syncNext(date),'REVIEW');
    assert.equal(exact.pendingDate(),undefined);
    authorized=true;
    assert.equal(writes.length,before+1);
    assert.equal(await exact.syncNext(date),'SYNCED');
    assert.equal(record.slots[0].begin,date+'T14:00:00');
    exact.close();

    record=undefined;clock=at('15:00:00');
    const ended=create('late-expired');
    assert.equal(await ended.syncNext(date),'CURRENT');
    ended.close();
    const expiring=Object.assign(new MongoSchedulingStore(),{listByDay:store.listByDay,withDayLocks:store.withDayLocks,
      async governLunda(){if(locked)clock=at('15:00:00');else clock+=160;}});
    clock=at('14:59:55');
    prepareZavidovoMirror(settings('late-expiring'));
    const edge=openZavidovoMirror(settings('late-expiring'),{store:expiring,admin,transport,viva,authorize:()=>true});
    assert.equal(await edge.syncNext(date),'CURRENT');
    assert.equal(clock,at('15:00:00'));
    assert.equal(edge.pendingDate(),undefined);
    edge.close();

    for (const stage of ['authorization','commit']) {
      const file='late-'+stage;
      clock=at('14:59:55');
      prepareZavidovoMirror(settings(file));
      let committing=false;
      const boundary=openZavidovoMirror(settings(file),{store,admin,transport,viva,
        authorize:()=>{if(stage==='authorization')clock=at('15:00:00');else committing=true;return true;}});
      const proto=require('node:sqlite').DatabaseSync.prototype;
      const exec=proto.exec;
      if (stage==='commit') proto.exec=function(sql:string) {
        const value=exec.call(this,sql);
        if (committing && sql==='COMMIT') {committing=false;clock=at('15:00:00');}
        return value;
      };
      try {
        assert.equal(await boundary.syncNext(date),stage==='commit'?'UNKNOWN':'CURRENT');
        assert.equal(clock,at('15:00:00'));
        assert(!committing);
        assert.equal(boundary.pendingDate(),stage==='commit'?date:undefined);
      } finally {proto.exec=exec;boundary.close();}
    }

    exercise=undefined;clock=at('14:25:00');record=booking('14:00');
    const reverse=create('late-from-lunda');
    assert.equal(await reverse.syncNext(date),'ACTIVE_GAP');
    reverse.close();
    assert.equal(writes.length,before+2);

    record=undefined;exercise={courtId,startMinute:840,durationMinutes:60,kind:'rental'};
    fail='lost-create';
    const lost=create('late-lost');
    assert.equal(await lost.syncNext(date),'UNKNOWN');
    assert.equal(lost.pendingDate(),date);
    lost.close();fail='';
    const restart=open('late-lost');
    assert.equal(await restart.syncNext(date,true),'UNKNOWN');
    restart.close();
    assert.deepEqual(writes.slice(before),['LUNDA create','LUNDA create','LUNDA create']);
    record=undefined;fail='late-uid';
    const ack=create('late-ack');
    assert.equal(await ack.syncNext(date),'UNKNOWN');
    ack.close();fail='';clock=at('15:01:00');
    const readback=open('late-ack');
    assert.equal(await readback.syncNext(date,true),'SYNCED');
    assert.equal(readback.pendingDate(),undefined);
    readback.close();
    assert.deepEqual(writes.slice(before+3),['LUNDA create']);
    record=undefined;exercise=undefined;clock=saved;
  }
  await feedOrchestratorTest();
  await feedPaginationTest();
  await feedCoverageTest();
  await feedRolloverTest();
  await rollingRecoveryTest();
  await rolloverDuringReadTest();
  await feedErrorTest();
  await transientFeedTest();
  await feedRepeatBoundaryTest();
  await mirrorChangesBoundaryTest();
  console.log('Mirror: both directions, create/move/remove, restart, ownership, lost ack, collision, stale and redaction OK');
}

async function feedOrchestratorTest() {
  const events:string[]=[];
  const reports:string[]=[];
  const cursors:string[]=[];
  const seenCursors:(string|undefined)[]=[];
  const changeKey='c'.repeat(64), otherKey='d'.repeat(64);
  let changesCalls=0,state='SYNCED';
  const worker:any={
    async changes(cursor?:string) {
      changesCalls++; seenCursors.push(cursor); events.push('change');
      if(changesCalls===1) return {cursor,next:'2030-12-22T09:00:01.000Z',more:false,bookings:[
        {key:changeKey,cancelled:false,slots:[{date,courtId:'court-1',startMinute:720,durationMinutes:60,technical:false}]},
        {key:otherKey,cancelled:false,slots:[{date:'2030-12-30',courtId:'court-1',startMinute:720,durationMinutes:60,technical:false}]}]};
      return {cursor,next:'2030-12-22T09:00:01.000Z',more:false,bookings:[]};
    },
    changeDates(bookings:any[]) {
      return [...new Set(bookings.flatMap((b:any)=>b.slots.map((s:any)=>s.date)))] as string[];
    },
    async syncNext(d:string) {
      assert.equal(d,date);
      events.push('sync');
      if(state==='SYNCED'){state='CURRENT';return 'SYNCED';}
      return 'CURRENT';
    }
  };
  const stop=runZavidovoMirrorFeed(worker,[date],(d,s)=>reports.push(d+' '+s),
    {pollMs:20,cursor:'start-cursor',onCursor:c=>cursors.push(c)});
  for(let i=0;i<200&&!reports.includes(date+' SYNCED');i++) await new Promise(resolve=>setTimeout(resolve,5));
  assert(reports.includes(date+' SYNCED'));
  await stop();
  const stoppedAt=events.length;
  await new Promise(resolve=>setTimeout(resolve,30));
  assert.equal(events.length,stoppedAt);
  assert.equal(events[0],'change');
  assert.equal(events[1],'sync');
  assert.equal(seenCursors[0],'start-cursor');
  assert(cursors.includes('2030-12-22T09:00:01.000Z'));
  assert(reports.includes(date+' CURRENT'));
}

async function feedCoverageTest() {
  const calls:string[]=[], days=mirrorDays(clock);
  const worker:any={
    async changes(){return {next:'same',more:false,bookings:[]};},
    changeDates(){return [days[0]];},
    async syncNext(d:string){
      calls.push(d);
      if (calls.length>16) return 'REVIEW';
      return d===days[0]?'COVERED':'CURRENT';
    },
  };
  const stop=runZavidovoMirrorFeed(worker,days,()=>{}, {rolling14:true,pollMs:100});
  try {
    for(let i=0;i<650 && calls.length<15;i++) await new Promise(resolve=>setTimeout(resolve,5));
    assert.deepEqual(calls.slice(0,15),[days[0],...days]);
  } finally {await stop();}
}

async function feedPaginationTest() {
  const d2='2030-12-25', events:string[]=[], reports:string[]=[];
  let calls=0;
  const worker:any={
    async changes(cursor?:string) {
      calls++; events.push('change:'+cursor);
      if(calls===1) return {cursor,next:'cursor-1',more:true,bookings:[
        {key:'e'.repeat(64),cancelled:false,slots:[{date,courtId:'court-1',startMinute:720,durationMinutes:60,technical:false}]}]};
      if(calls===2) return {cursor,next:'cursor-2',more:false,bookings:[
        {key:'f'.repeat(64),cancelled:false,slots:[{date:d2,courtId:'court-1',startMinute:720,durationMinutes:60,technical:false}]}]};
      return {cursor,next:'cursor-2',more:false,bookings:[]};
    },
    changeDates(bs:any[]) {return [...new Set(bs.flatMap((b:any)=>b.slots.map((s:any)=>s.date)))] as string[];},
    async syncNext(d:string) {events.push('sync:'+d); return 'CURRENT';}
  };
  const stop=runZavidovoMirrorFeed(worker,[date,d2],(d,s)=>reports.push(d+' '+s),{pollMs:20,cursor:'cursor-0'});
  for(let i=0;i<200&&!events.includes('sync:'+d2);i++) await new Promise(resolve=>setTimeout(resolve,5));
  await stop();
  assert.equal(events[0],'change:cursor-0');
  assert.equal(events[1],'change:cursor-1');
  assert.equal(events[2],'sync:'+date);
  assert.equal(events[3],'sync:'+d2);
  assert.deepEqual(reports.slice(0,2),[date+' CURRENT',d2+' CURRENT']);
}

async function feedRolloverTest() {
  const prevNow=Date.now; let fakeNow=Date.parse('2030-12-22T09:00:00Z');
  Date.now=()=>fakeNow;
  const calls:string[]=[];
  const worker:any={
    async changes(cursor?:string) {return {cursor,next:'r1',more:false,bookings:[]};},
    changeDates() {return [];},
    async syncNext(d:string) {calls.push(d); return 'CURRENT';}
  };
  try {
    const stop=runZavidovoMirrorFeed(worker,['2030-12-22','2030-12-23','2030-12-25'],()=>{}, {pollMs:20});
    for(let i=0;i<200&&!calls.includes('2030-12-22');i++) await new Promise(resolve=>setTimeout(resolve,5));
    fakeNow=Date.parse('2030-12-24T09:00:00Z');
    for(let i=0;i<200&&!calls.includes('2030-12-25');i++) await new Promise(resolve=>setTimeout(resolve,5));
    await stop();
    assert(calls.includes('2030-12-25'));
    assert(!calls.includes('2030-12-23'));
  } finally {Date.now=prevNow;}
}

async function rollingRecoveryTest() {
  const saved=clock;
  const calls:string[]=[];
  let pending=true;
  const worker:any={
    pendingDate:()=>pending ? date : undefined,
    async changes() {
      return {more:false,next:'p1',bookings:[]};
    },
    changeDates(){return ['2031-01-05'];},
    async syncNext(d:string,only:boolean) {
      calls.push(d+(only?' recover':''));
      if(only){pending=false;return 'SYNCED';}
      return d==='2030-12-22'?'ACTIVE_GAP':'CURRENT';
    },
  };
  clock=Date.parse('2030-12-22T23:59:55+03:00');
  const days=mirrorDays(clock);
  assert.throws(()=>runZavidovoMirrorFeed(worker,[date],()=>{}, {rolling14:true}));
  const stop=runZavidovoMirrorFeed(worker,days,()=>{}, {rolling14:true,pollMs:100});
  try {
    for(let i=0;i<200 && calls.length<2;i++) await new Promise(resolve=>setTimeout(resolve,5));
    assert.deepEqual(calls.slice(0,2),[date+' recover','2030-12-22']);
    clock+=6000;
    for(let i=0;i<500 && !calls.includes('2031-01-05');i++) await new Promise(resolve=>setTimeout(resolve,5));
    assert(calls.includes('2030-12-23') && calls.includes('2031-01-05'));
    assert.equal(calls.filter(d=>d==='2030-12-22').length,1);
    assert(!calls.includes('2031-01-06'));
  } finally {await stop();clock=saved;}
}

async function rolloverDuringReadTest() {
  const saved=clock;
  for (const phase of ['page','pending','fixed']) {
    clock=Date.parse('2030-12-22T23:59:59+03:00');
    const before=mirrorDays(clock), after=mirrorDays(clock+2000);
    const calls:string[]=[];
    const edge=after[13], changed=after[2];
    let first=true;
    const worker:any={
      async changes() {
        if (first && phase!=='pending') clock+=2000;
        first=false;
        return {more:false,next:'p',bookings:[]};
      },
      changeDates(){return phase==='pending'?[changed]:[before[0],edge];},
      async syncNext(d:string) {
        calls.push(d);
        if (phase==='pending' && calls.length===1) clock+=2000;
        return 'CURRENT';
      },
    };
    const stop=runZavidovoMirrorFeed(worker,before,()=>{}, {rolling14:phase!=='fixed',pollMs:100});
    try {
      for(let i=0;i<650 && calls.length<15;i++) await new Promise(resolve=>setTimeout(resolve,5));
      assert(!calls.includes(before[0]));
      if (phase==='fixed') {
        assert(!calls.includes(edge));
        assert.deepEqual(calls.slice(0,13),before.slice(1));
      } else {
        if (phase==='page') assert.equal(calls[0],edge);
        assert.deepEqual([...new Set(calls)].sort(),after);
      }
    } finally {await stop();clock=saved;}
  }
}

async function transientFeedTest() {
  const saved=clock, warn=console.warn, schedule=global.setTimeout;
  const logs:string[]=[],delays:number[]=[],calls:string[]=[],writes:string[]=[],stops:boolean[]=[];
  let tick:(()=>void)|undefined;
  const drive=async()=>{
    await new Promise<void>(resolve=>setImmediate(resolve));
    const next=tick;tick=undefined;
    assert(next);clock+=delays.at(-1)!;next();
    await new Promise<void>(resolve=>setImmediate(resolve));
  };
  const errorOf=async(transport:typeof fetch)=>{
    const club=LundaClub.zavidovoMirror('fixture-mirror',courts,async()=>{},transport);
    try {await club.changes();} catch (error) {return error;}
    assert.fail('failure expected');
  };
  const timeout=await errorOf(async()=>{throw new DOMException('private-test','TimeoutError');});
  const deny=()=>{throw Object.assign(new ServiceUnavailableException(),{lundaQueueBusy:true});};
  const denied=LundaClub.zavidovoMirror('fixture-mirror',courts,deny,async()=>assert.fail('no admission'));
  const busy=await denied.changes().then(()=>assert.fail('expected denial'),e=>e);
  assert.equal(classifyLundaFeedError(busy).reason,'QUOTA_WAIT');
  const transport=await errorOf(async()=>{throw new TypeError('private-test');});
  const primitive=await errorOf(async()=>Response.json(true));
  const malformed=await errorOf(async()=>new Response('private-test',{headers:{'content-type':'application/json'}}));
  for (const [err,reason,retryable] of [
    [timeout,'TIMEOUT',true],[transport,'TRANSPORT',true],[malformed,'JSON',false],[primitive,'RESPONSE',false],
    [new LundaError(429),'HTTP_429',true],[new LundaError(503),'HTTP_503',true],
    [new LundaError(401),'HTTP_401',false],[new ChangeReadError('DETAIL'),'DETAIL',false],
    [new ChangeReadError('CURSOR'),'CURSOR',false],[new LundaError(),'RESPONSE',false],
    [Error('private-test'),'INTERNAL',false]
  ] as const) assert.deepEqual(classifyLundaFeedError(err),{reason,retryable});
  let stop:(()=>Promise<void>)|undefined;
  try {
    console.warn=(s:string)=>{logs.push(s);};
    global.setTimeout=((fn:()=>void,ms:number)=>{
      assert(!tick);tick=fn;delays.push(ms);return 1;
    }) as unknown as typeof setTimeout;
    const queue=[timeout,transport,new LundaError(503),timeout,undefined,timeout];
    const worker:any={
      async changes(cursor:string) {
        calls.push(cursor);
        const err=queue.shift();
        if (err) throw err;
        return {more:false,next:'after',bookings:[]};
      },
      changeDates(){return [];},
      async syncNext(){writes.push('reconcile');return 'CURRENT';}
    };
    const options={cursor:'before',onCursor:(v:string)=>writes.push(v),
      onFeedError:(_e:unknown,s:boolean)=>stops.push(s)};
    stop=runZavidovoMirrorFeed(worker,[date],()=>{},options);
    for(let i=0;i<3;i++)await drive();
    assert.deepEqual(writes,[]);
    assert.deepEqual(stops,[false,false,false,false]);
    assert.deepEqual(delays,[1000,20000,40000,60000]);
    await drive();assert.deepEqual(writes,['after','reconcile']);
    await drive();assert.equal(delays.at(-1),1000,'a complete page restores the first early retry');
    assert.deepEqual(calls,['before','before','before','before','before','after']);
    assert(logs[0].includes('TIMEOUT') && !logs.join('').includes('private-test'));
    await stop();tick=undefined;
    for(const permanent of [false,true]) {
      stops.length=delays.length=writes.length=0;
      worker.changes=async()=>{throw permanent && !stops.length?new ChangeReadError('CURSOR'):timeout;};
      stop=runZavidovoMirrorFeed(worker,[date],()=>{},options);
      const limit=permanent?3:12;
      for(let i=1;i<limit;i++)await drive();
      assert.equal(stops.length,limit);
      assert.equal(stops.at(-1),true);
      assert(!tick && writes.length===0 && delays.every(ms=>ms<=60000));
      await stop();
    }
    // One long Retry-After consumes one attempt. Do not retry early or write.
    stops.length=delays.length=writes.length=calls.length=0;
    let pause=0;
    worker.readPauseUntil=()=>pause;
    worker.changes=async(cursor:string)=>{
      calls.push(cursor);
      if (calls.length===1) {pause=clock+90000;throw new LundaError(429,pause);}
      return {more:false,next:cursor,bookings:[]};
    };
    stop=runZavidovoMirrorFeed(worker,[date],()=>{},options);
    await new Promise<void>(resolve=>setImmediate(resolve));
    assert.deepEqual(delays,[90000]);assert.deepEqual(stops,[false]);assert.deepEqual(writes,[]);
    await drive();
    assert.deepEqual(calls,['before','before']);assert.deepEqual(writes,['reconcile']);
    await stop();tick=undefined;
    const flags:boolean[]=[];
    worker.transientRead=()=>true;
    worker.syncNext=async()=> 'UNAVAILABLE';
    stop=runZavidovoMirrorFeed(worker,[date],(_d,_state,temporary)=>flags.push(!!temporary),options);
    await drive();await drive();
    assert.deepEqual(flags,[true,true,false]);assert(!tick);
    assert.deepEqual(delays.slice(-2),[30000,60000],'ordinary read failures keep their backoff');
    await stop();writes.length=0;
    // Only two consecutive local denials can shorten the second retry.
    for(const [first,second,expected] of [
      [busy,busy,[500,1000]], [busy,timeout,[500,32000]], [timeout,busy,[1000,32000]],
      [timeout,timeout,[1000,32000]], [transport,timeout,[16000,32000]],
      [new LundaError(503),timeout,[16000,32000]], [new ChangeReadError('DETAIL'),timeout,[16000,32000]],
      [new LundaError(429),busy,[16000,32000]], [busy,new LundaError(503),[500,32000]],
      [new ChangeReadError('CURSOR'),busy,[16000,32000]]
    ] as const) {
      calls.length=delays.length=0;
      worker.changes=async(cursor:string)=>{calls.push(cursor);throw calls.length===1?first:second;};
      stop=runZavidovoMirrorFeed(worker,[date],()=>assert.fail(),{...options,pollMs:8000});
      await drive();
      assert.deepEqual(delays,expected);
      assert.deepEqual(calls,['before','before']);
      assert.deepEqual(writes,[]);
      await stop();tick=undefined;
    }
    delays.length=stops.length=0;
    worker.changes=async()=>{throw busy;};
    stop=runZavidovoMirrorFeed(worker,[date],()=>assert.fail(),{...options,pollMs:8000});
    for(let i=1;i<12;i++)await drive();
    assert.deepEqual(delays,[500,1000,...Array(9).fill(60000)]);
    assert.deepEqual(stops,[...Array(11).fill(false),true]);
    assert(!tick && writes.length===0);
    await stop();

    // A confirmed timeout cannot bypass a shared pause published while asleep.
    calls.length=delays.length=0;
    worker.changes=async(cursor:string)=>{calls.push(cursor);throw timeout;};
    stop=runZavidovoMirrorFeed(worker,[date],()=>assert.fail(),{...options,pollMs:8000});
    await new Promise<void>(resolve=>setImmediate(resolve));
    pause=clock+90000;
    await drive();
    assert.deepEqual(delays,[1000,89000]);
    assert.deepEqual(calls,['before']);
    await drive();
    assert.deepEqual(calls,['before','before']);
    assert.equal(delays.at(-1),32000);
    await stop();tick=undefined;pause=0;
    for(const phase of ['COURTS','MAPPING'] as const) {
      worker.changes=async(_cursor:string,part:{phase:string})=>{part.phase=phase;throw timeout;};
      stop=runZavidovoMirrorFeed(worker,[date],()=>assert.fail(),{...options,pollMs:phase==='COURTS'?100:8000});
      await new Promise<void>(resolve=>setImmediate(resolve));
      assert.equal(delays.at(-1),phase==='COURTS'?200:16000);
      await stop();tick=undefined;
    }

    // A pause appearing after the second denial wins even on early wake-up.
    calls.length=delays.length=0;
    worker.changes=async(cursor:string)=>{
      calls.push(cursor);
      if(calls.length===2)pause=clock+90000;
      throw busy;
    };
    stop=runZavidovoMirrorFeed(worker,[date],()=>assert.fail(),options);
    await drive();
    assert.deepEqual(delays,[500,90000]);
    pause+=30000;
    await drive();
    assert.deepEqual(delays,[500,90000,30000]);
    assert.deepEqual(calls,['before','before']);
    await stop();tick=undefined;pause=0;

    // An accepted page resets both counters. On retries keep its checkpoint
    // and priority day until the subsequent page is complete.
    const queued=[timeout,undefined,busy,busy,undefined];
    const order:string[]=[];
    calls.length=delays.length=0;
    worker.changes=async(cursor:string)=>{
      calls.push(cursor);
      const err=queued.shift();
      if(err)throw err;
      return queued.length?{next:'p2',more:true,bookings:[{}]}:{next:'end',more:false,bookings:[]};
    };
    worker.changeDates=(b:unknown[])=>b.length?['2030-12-25']:[];
    worker.syncNext=async(d:string)=>{order.push(d);return 'CURRENT';};
    stop=runZavidovoMirrorFeed(worker,[date,'2030-12-25'],()=>{},
      {...options,pollMs:8000,onCursor:v=>order.push(v)});
    await drive();await drive();
    assert.deepEqual(delays,[1000,500,1000]);
    assert.deepEqual(order,['p2']);
    await drive();
    assert.deepEqual(calls,['before','before','p2','p2','p2']);
    assert.deepEqual(order,['p2','end','2030-12-25',date]);
    await stop();tick=undefined;

    const visited:string[]=[];
    let loop=0;
    worker.quotaWait=()=>true;
    worker.changes=async()=>({more:false,next:'before',bookings:[{updatedAt:String(++loop)}]});
    worker.changeDates=()=>loop===2?['2030-12-25']:[];
    worker.syncNext=async(d:string)=>{
      visited.push(d);
      return d===date?'UNAVAILABLE':'CURRENT';
    };
    stop=runZavidovoMirrorFeed(worker,[date,'2030-12-25'],()=>{},options);
    await drive();
    assert.deepEqual(visited,[date,'2030-12-25',date]);
    assert.deepEqual(delays.slice(-2),[500,30000],'other day cannot renew the fast retry');
    await stop();tick=undefined;
    worker.changeDates=()=>[date];
    worker.syncNext=async()=>{pause=clock+90000;return 'UNAVAILABLE';};
    stop=runZavidovoMirrorFeed(worker,[date],()=>{},options);
    await new Promise<void>(resolve=>setImmediate(resolve));
    assert.equal(delays.at(-1),90000);
    await stop();tick=undefined;pause=0;
    worker.syncNext=async()=> 'UNAVAILABLE';
    stop=runZavidovoMirrorFeed(worker,[date],()=>{},options);
    await drive();await drive();
    assert.deepEqual(delays.slice(-2),[500,60000]);
    assert(!tick,'sustained contention retains the existing stop limit');
    await stop();
    assert.deepEqual(writes,[]);
    // A failed second page must retain the first page's priority date and cursor.
    const pages:string[]=[], reconciled:string[]=[];
    worker.changes=async(cursor:string)=>{
      pages.push(cursor);
      if(pages.length===2)throw transport;
      return pages.length===1?{next:'p2',more:true,bookings:[{}]}:{next:'end',more:false,bookings:[]};
    };
    worker.changeDates=(b:unknown[])=>b.length?['2030-12-25']:[];
    worker.syncNext=async(d:string)=>{reconciled.push(d);return 'CURRENT';};
    stop=runZavidovoMirrorFeed(worker,[date,'2030-12-25'],()=>{},options);
    await drive();
    assert.deepEqual(pages,['before','p2','p2']);
    assert.deepEqual(writes,['p2','end']);
    assert.deepEqual(reconciled,['2030-12-25',date]);
    await stop();tick=undefined;
    // Shutdown while a successful read is in flight must not checkpoint that page.
    let finish!:()=>void;
    worker.changes=()=>new Promise(resolve=>{finish=()=>resolve({next:'late',more:false,bookings:[]});});
    stop=runZavidovoMirrorFeed(worker,[date],()=>{},options);
    const closing=stop();finish();await closing;
    assert.deepEqual(writes,['p2','end']);
    assert.deepEqual(reconciled,['2030-12-25',date]);
  } finally {await stop?.();global.setTimeout=schedule;console.warn=warn;clock=saved;}
}

async function feedErrorTest() {
  const willStop:boolean[]=[];
  const worker:any={
    async changes() {throw Error('feed-synthetic');},
    changeDates() {return [];},
    async syncNext() {assert.fail('syncNext must not run when changes fails');}
  };
  const stop=runZavidovoMirrorFeed(worker,[date],()=>{}, {pollMs:100,
    onFeedError:(_error,shouldStop)=>willStop.push(shouldStop)});
  for(let i=0;i<400&&willStop.length<3;i++) await new Promise(resolve=>setTimeout(resolve,5));
  assert.deepEqual(willStop,[false,false,true]);
  await stop();
  await new Promise(resolve=>setTimeout(resolve,50));
  assert.equal(willStop.length,3);
}

async function mirrorChangesBoundaryTest() {
  const at='2030-12-24T06:00:00.000Z';
  const named=courts.map((uid,i)=>({uid,active:true,number:i+1,name:i===5?'Сингл корт №1':'Корт №'+(i+1)}));
  const detail={uid:'boundary-uid',status:'NOT_PAID',placeholder:false,payedSum:0,payments:[],forSplitGame:false,
    extraServices:[],totalPrice:0,slots:[{courtUid:courts[0],begin:date+'T12:00:00',duration:60}],updatedAt:at};
  const row={uid:'boundary-uid',status:'NOT_PAID',placeholder:false,payedSum:0,updatedAt:at,
    begin:date+'T12:00:00',end:date+'T13:00:00'};
  const t:typeof fetch=async (target)=>{
    const u=new URL(String(target));
    if(u.pathname==='/v1/courts') return Response.json({result:named});
    if(u.pathname==='/v1/bookings/changes') return Response.json({result:{items:[row],hasNext:false,nextCursor:at}});
    if(u.pathname==='/v1/bookings/load') return Response.json({result:detail});
    throw Error('unexpected-path');
  };
  const club=LundaClub.zavidovoMirror('fixture-mirror',courts,async()=>{},t);
  const first=await club.changes();
  assert.equal(first.next,at);
  const repeat=await club.changes(at);
  assert.equal(repeat.next,at);
  assert.equal(repeat.bookings.length,1);

  const technical={...detail,placeholder:true,externalId:'mirror-copy',customer:null};
  const later='2030-12-24T06:00:00.008Z';
  let changed=false, external=0, price=0, listedAt=later;
  const crossCheck=LundaClub.zavidovoMirror('fixture-mirror',courts,store.governLunda,async target=>{
    const url=new URL(String(target));
    if(url.pathname==='/v1/courts')return provider(named);
    if(url.pathname==='/v1/bookings/changes')return provider({items:[{
      ...row,externalId:technical.externalId,totalPrice:price,placeholder:true,updatedAt:listedAt
    }],hasNext:false,nextCursor:later});
    assert.equal(url.pathname,'/v1/bookings/load');
    if(url.searchParams.get('uid')===technical.uid)return provider(technical);
    assert.equal(url.searchParams.get('externalId'),technical.externalId);
    external++;
    return provider(changed?{...technical,uid:'swapped'}:technical);
  });
  const result=await crossCheck.changes();
  assert.equal(result.bookings[0].listedAt,later);
  assert.equal(result.bookings[0].slots[0].technical,true);
  changed=true;
  await assert.rejects(crossCheck.changes(later));
  assert.equal(external,2);
  changed=false;price=1;listedAt='2030-12-24T06:00:00.003Z';
  await assert.rejects(crossCheck.changes(),'contradictory price on a 3ms newer list');
  price=0;
  assert.equal((await crossCheck.changes()).bookings[0].listedAt,listedAt);
}

async function feedRepeatBoundaryTest() {
  const d2='2030-12-25';
  let dateLookups=0, syncs=0;
  const page={next:'same-cursor',more:false,bookings:[
    {key:'e'.repeat(64),cancelled:true,slots:[]}]};
  const worker:any={
    async changes(cursor?:string) {return {...page,cursor};},
    changeDates() {dateLookups++; return [date];},
    async syncNext(d:string) {syncs++; return 'CURRENT';}
  };
  const stop=runZavidovoMirrorFeed(worker,[date,d2],()=>{}, {pollMs:20,cursor:'same-cursor'});
  for(let i=0;i<200&&dateLookups<1;i++) await new Promise(resolve=>setTimeout(resolve,5));
  await new Promise(resolve=>setTimeout(resolve,80));
  await stop();
  assert.equal(dateLookups,1);
  assert(syncs>=1);
}
run().finally(()=>{global.fetch=original;Date.now=realNow;rmSync(dir,{recursive:true,force:true});})
  .catch(e=>{console.error(e);process.exitCode=1;});
