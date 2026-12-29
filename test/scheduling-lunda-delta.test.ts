import * as assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { LundaClub } from '../src/scheduling/lunda';
import type { Link } from '../src/scheduling/mirror-journal';
import { runZavidovoMirrorFeed } from '../src/scheduling/zavidovo-mirror';

const root=mkdtempSync(join(realpathSync(tmpdir()),'delta-'));
const real=Date.now, timer=global.setTimeout;
const day='2030-01-08', cursor='2030-01-08T05:30:00.010Z', detail='2030-01-08T05:30:00.001Z';
const named=Array.from({length:6},(_,i)=>({uid:'private-court-'+i,number:i+1,active:true,
  name:i===5?'Сингл корт №1':'Корт №'+(i+1)}));
const courts=named.map(c=>c.uid), mapping=new Map(courts.map((uid,i)=>['court-'+(i+1),uid]));
const secret='fixture-delta', hmac=(key:string,text:string)=>createHmac('sha256',key).update(text).digest('hex');
const binding=hmac(secret,JSON.stringify(['Zavidovo','https://partner-api.lundapadel.app/v1/',[...mapping].sort()]));
const customer={name:'private-name',phone:'private-phone'};
let now=Date.parse('2030-01-08T06:00:00Z');
const reply=(result:unknown)=>Response.json({result});
function setup(count:number,file?:string) {
  const calls:string[]=[];
  const rows=Array.from({length:count},(_,i)=>({uid:'private-id-'+i,externalId:'private-origin-'+i,
    status:'NOT_PAID',begin:day+'T11:00:00',end:day+'T12:00:00',updatedAt:cursor,placeholder:true,totalPrice:0,payedSum:0}));
  const config={move:false,owner:false,feed:[] as typeof rows,lag:true};
  const govern=async()=>{now+=200;};
  const transport:typeof fetch=async (target,init)=>{
    assert.equal(init?.method,'GET');
    const url=new URL(String(target)), op=url.pathname.split('/').pop()!;
    calls.push(op);
    if(op==='courts') return reply(named);
    if(op==='changes') return reply({items:config.feed,nextCursor:cursor,hasNext:false});
    if(op==='bookings') return reply({items:rows,hasNext:false});
    assert.equal(op,'load');
    const i=rows.findIndex(r=>r.uid===url.searchParams.get('uid') || r.externalId===url.searchParams.get('externalId'));
    assert(i>=0);
    const row=rows[i];
    return reply({...row,updatedAt:config.lag?detail:cursor,customer:config.owner?null:customer,
      forSplitGame:false,payments:[],extraServices:[],slots:[{courtUid:courts[config.move?1:i],begin:row.begin,duration:60}]});
  };
  const writer=()=>LundaClub.zavidovoMirror(secret,courts,govern,transport,file);
  const review=new LundaClub('observe',secret,mapping,'Zavidovo',govern,transport,file);
  const links:Link[]=rows.map(({uid,externalId},i)=>({
    source:'VIVA',key:'f'.repeat(64),origin:externalId,remote:uid,attempt:'test',revision:1,
    slot:{date:day,courtId:'court-'+(i+1),startMinute:660,durationMinutes:60},
    proof:hmac(secret,JSON.stringify(['zavidovo-placeholder-v1',binding,uid,externalId,customer.name,customer.phone]))
  }));
  return {writer,review,calls,config,links,rows};
}

async function safety(){
  const file=join(root,'safety');
  const {writer,review,calls,config,links,rows}=setup(1,file);
  const mirror=writer();
  const inbox=mirror.inbox!;
  await review.changes(cursor);
  const local=await review.observedDay(day);
  const page=await mirror.changes(cursor);
  inbox.accept(page,[day]);
  assert.deepEqual(writer().inbox!.restore(),[day],'restart before applying a durable date');
  const frame=await mirror.frame(day,page);
  assert.equal(await frame.currentHold(links[0]),true);
  assert.equal(await frame.currentHold(links[0]),undefined,'one use only');
  inbox.finish([]);
  assert.deepEqual(writer().inbox!.restore(),[]);
  assert.equal(statSync(file).mode&0o777,0o600);
  assert(!/private-|fixture-delta|placeholderProof|customer|externalId/.test(readFileSync(file,'utf8')));
  calls.length=0;
  assert.deepEqual(await review.changes(cursor),page);
  assert.deepEqual(await review.observedDay(day,undefined,undefined,cursor),local);
  assert.deepEqual(calls,['bookings'],'matching reader and newer independent writer');
  config.move=true;
  await assert.rejects(frame.beforeWrite('LUNDA'),'another block moved before a write');
  await assert.rejects(frame.beforeWrite('JOURNAL'));
  assert.equal((await review.observedDay(day,undefined,undefined,detail))[0].slots[0].courtId,'court-2');
  assert.equal((await mirror.frame(day)).bookings[0].slots[0].courtId,'court-2','unchanged summary cannot hide a court move');
  config.move=false;
  config.owner=true;
  assert.equal(await (await mirror.frame(day)).currentHold(links[0]),false);
  config.owner=false;
  config.lag=false;
  const single=await mirror.frame(day);
  calls.length=0;
  assert.equal(await single.currentHold(links[0]),true);
  assert.deepEqual(calls,['load'],'without dual proof external ID remains mandatory');
  const expired=await mirror.frame(day);
  now+=8000;
  assert.equal(await expired.currentHold(links[0]),undefined);
  calls.length=0;
  await review.changes(cursor);
  assert(calls.includes('changes'),'expired heartbeat');
  config.feed=rows;
  const shared=await mirror.changes(cursor);
  inbox.accept(shared,[]);
  const direct=new LundaClub('observe',secret,mapping,'Zavidovo',async()=>{now+=200;},async input=>{
    const op=new URL(String(input)).pathname.split('/').pop();
    if(op==='courts')return reply(named);
    if(op==='changes')return reply({items:rows,hasNext:false,nextCursor:cursor});
    return reply({...rows[0],customer,forSplitGame:false,payments:[],extraServices:[],
      slots:[{courtUid:courts[0],begin:rows[0].begin,duration:60}]});
  });
  const control=await direct.changes(cursor);
  calls.length=0;
  assert.deepEqual(await review.changes(cursor),control,'translate opaque identities to observer binding');
  assert.equal(calls.length,0);
  assert.notEqual(shared.bookings[0].key,control.bookings[0].key);
  inbox.invalidate();
  await review.changes(cursor);
  assert(calls.includes('changes'),'withdraw evidence before dispatch');
  writeFileSync(file,'broken');
  assert.throws(writer,'writer must not discard an unreadable queue');
  calls.length=0;
  await review.changes(cursor);
  assert(calls.includes('changes'),'reader falls back to provider');
}

async function adjacent() {
  const {writer,review,calls,config,rows}=setup(2,join(root,'adjacent'));
  const mirror=writer(),inbox=mirror.inbox!,tomorrow='2030-01-09';
  const sweep=async (date:string,pending:string[]=[])=>{
    const page=await mirror.changes(cursor);
    inbox.accept(page,pending);
    calls.length=0;
    const frame=await mirror.frame(date,page);
    inbox.finish([]);
    return frame;
  };
  const expected=await review.observedDay(day);
  await sweep(tomorrow);
  await sweep(day);
  now+=20000;
  const padded=await sweep(tomorrow);
  assert.deepEqual(padded.bookings,[]);
  assert.deepEqual(calls,['bookings'],'no duplicate loads for verified previous-day holds');
  calls.length=0;
  assert.deepEqual(await review.observedDay(day,undefined,undefined,cursor),expected);
  assert(calls.includes('load'),'own day retains the 8 second limit');
  await sweep(tomorrow,[tomorrow]);
  now+=20000;
  const empty=await mirror.changes(cursor);
  inbox.accept(empty,[]);
  calls.length=0;
  assert.deepEqual(await review.observedDay(tomorrow,undefined,undefined,cursor),[]);
  assert(!calls.includes('load'),'fresh heartbeat and two bounded direct samples in padding');
  config.move=true;
  for (const target of ['JOURNAL','VIVA','LUNDA'] as const) {
    await assert.rejects(padded.beforeWrite(target),'hidden court change must stop any write');
  }
  assert.equal((await sweep(day)).bookings[0].slots[0].courtId,'court-2','own day is always fresh');
  config.move=false;
  await sweep(tomorrow,[tomorrow]);
  assert(calls.includes('load'),'priority must check directly');
  await sweep(day);
  rows[0].externalId='private-new';
  await sweep(tomorrow);
  assert(calls.includes('load'),'changed external reference');
  config.feed=[rows[1]];
  await sweep(tomorrow);
  assert(calls.includes('load'),'feed invalidation');
  config.feed=[];
  await sweep(day);
  now+=110000;
  await sweep(tomorrow);
  assert.equal(calls.filter(c=>c==='load').length,4,'no renewal on padding hit');
  calls.length=0;
  await review.observedDay(day,undefined,undefined,cursor);
  assert(calls.includes('load'),'control always expires');
  await sweep(day);
  const restarted=writer();
  const page=await restarted.changes(cursor);
  restarted.inbox!.accept(page,[]);
  calls.length=0;
  await restarted.frame(tomorrow,page);
  assert(calls.includes('load'),'restart is cold');
}

async function repeatedBoundary() {
  const file=join(root,'boundary');
  const {writer,review,calls,config,rows}=setup(3,file);
  const mirror=writer(),inbox=mirror.inbox!,tomorrow='2030-01-09';
  const commit=async(pending:string[]=[])=>{
    const p=await mirror.changes(cursor);
    inbox.accept(p,pending);
    return p;
  };
  await review.observedDay(day);
  await mirror.frame(day,await commit());
  inbox.finish([]);
  const stamps=()=>JSON.parse(readFileSync(file,'utf8').slice(64)).days[day];
  const before=stamps();
  assert.equal(before.length,3);
  config.feed=[rows[0]];
  await commit();await commit();
  assert.deepEqual(stamps(),before.slice(1),'repeated boundary evicts just its key without renewing the others');
  calls.length=0;
  const today=await review.observedDay(day,undefined,undefined,cursor);
  assert.equal(today.length,3);
  assert.equal(calls.filter(c=>c==='load').length,2,'only the dirty card needs a dual load');
  now+=20000;
  await mirror.frame(tomorrow,await commit());
  inbox.finish([]);
  await commit(); // repeated boundary invalidates the freshly read row, too
  calls.length=0;
  assert.deepEqual(await review.observedDay(tomorrow,undefined,undefined,cursor),[]);
  assert.equal(calls.filter(c=>c==='load').length,2,'use preceding date only for verified padding');
  calls.length=0;
  await review.observedDay(day,undefined,undefined,cursor);
  assert.equal(calls.filter(c=>c==='load').length,6,'never extend the same-day limit');
  await commit([tomorrow]);
  calls.length=0;
  await review.observedDay(tomorrow,undefined,undefined,cursor);
  assert.equal(calls.filter(c=>c==='load').length,6,'queued dates disable all shared evidence');
  inbox.finish([]);
  config.feed=[rows[1],rows[2]];
  await commit();
  assert.equal(stamps(),undefined,'remove empty date after all keys change');
  calls.length=0;
  await review.observedDay(tomorrow,undefined,undefined,cursor);
  assert.equal(calls.filter(c=>c==='load').length,6,'all affected dates invalidated');
  assert(!/private-|fixture-delta|placeholderProof|customer|externalId/.test(readFileSync(file,'utf8')));
}

async function unsafePadding() {
  const tomorrow='2030-01-09';
  for (const overnight of [false,true]) {
    const {writer,review,calls,rows}=setup(1,join(root,'unsafe-'+overnight));
    if (overnight) Object.assign(rows[0],{begin:day+'T23:30:00',end:tomorrow+'T00:30:00'});
    const mirror=writer(),inbox=mirror.inbox!;
    const expected=await review.observedDay(tomorrow);
    assert.equal(expected.length,overnight?1:0);
    // Duplicate the same UID under a different snapshot date without
    // seeding the destination. Even matching duplicates are ambiguous.
    if (!overnight) await mirror.frame('2030-01-10');
    await mirror.frame(day);
    inbox.accept(await mirror.changes(cursor),[]);
    calls.length=0;
    assert.deepEqual(await review.observedDay(tomorrow,undefined,undefined,cursor),expected);
    assert.equal(calls.filter(c=>c==='load').length,2,overnight?'midnight tail':'ambiguous history');
  }
}

async function terminalHolds() {
  const {writer,calls,config,links,rows}=setup(1,join(root,'held'));
  const mirror=writer(),inbox=mirror.inbox!;
  config.feed=rows;
  const read=async(pending:string[]=[],age=0)=>{
    const page=await mirror.changes(cursor);
    inbox.accept(page,pending);
    calls.length=0;
    now+=age;
    return mirror.frame(day,page,undefined,2);
  };
  const frame=await read();
  assert.equal(await frame.currentHold(links[0]),true);
  assert.deepEqual(calls,['bookings'],'the same dual-checked hold needs no third or fourth load');
  config.owner=true;
  for (const target of ['JOURNAL','VIVA','LUNDA'] as const) await assert.rejects(frame.beforeWrite(target));
  config.owner=false;
  await read([day]);
  assert.equal(calls.filter(c=>c==='load').length,2,'priority never trusts the cached hold');
  inbox.finish([]);
  await read([],8000);
  assert.equal(calls.filter(c=>c==='load').length,2,'feed age is measured from the first request');
  const stale=await mirror.changes(cursor);
  inbox.accept(stale,[]);
  rows[0].externalId='new-origin';
  assert.equal(await (await mirror.frame(day,stale)).currentHold(links[0]),false);
  config.move=true;
  assert.equal((await read()).bookings[0].slots[0].courtId,'court-2','same boundary still reads the actual court');
}

async function pairLists() {
  const dates=Array.from({length:5},(_,i)=>new Date(Date.parse(day)+i*86400000).toISOString().slice(0,10));
  for (const mode of ['ok','invalidated','pending','expire','duplicate','paged','changed','overnight','cancelled','rate','restart','ordinary','hidden','midnight','removed','inserted','interruptedPair']) {
    now=Date.parse(day+'T06:00:00Z');
    const file=join(root,'pair-'+mode);
    const lists:string[]=[],loads:string[]=[];
    const rows=dates.map((d,i)=>({uid:'r'+i,externalId:'e'+i,updatedAt:cursor,begin:d+'T11:00:00',
      end:d+'T12:00:00',placeholder:true,status:'NOT_PAID',totalPrice:0,payedSum:0}));
    if (mode==='overnight') Object.assign(rows[1],{begin:dates[1]+'T23:30:00',end:dates[2]+'T00:30:00'});
    if (mode==='cancelled') rows[1].status='CANCELLED';
    if (mode==='ordinary') Object.assign(rows[1],{placeholder:false,externalId:undefined});
    let changed=false,hidden=false;
    const transport:typeof fetch=async (input,init)=>{
      assert.equal(init?.method,'GET');
      const u=new URL(String(input)),q=u.searchParams;
      if(u.pathname.endsWith('/courts')) return reply(named);
      if(u.pathname.endsWith('/changes'))return reply({items:changed?[rows[2]]:[],hasNext:false,nextCursor:cursor});
      if(u.pathname.endsWith('/load')){
        const uid=q.get('uid')!;
        if (mode==='interruptedPair' && uid==='r3') throw new DOMException('late','TimeoutError');
        loads.push(uid);
        const r=rows.find(x=>x.uid===uid);
        if (!r) return new Response(null,{status:404});
        return reply({...r,customer,forSplitGame:false,payments:[],extraServices:[],
          slots:[{courtUid:courts[hidden?1:0],begin:r.begin,duration:60}]});
      }
      assert.equal(u.pathname,'/v1/bookings');
      const from=q.get('dateFrom')!,to=q.get('dateTo')!;
      assert.equal(Date.parse(to+'Z')-Date.parse(from+'Z'),172800000,'never rely on a wider provider window');
      assert.equal(q.get('offset'),'0');
      lists.push(from.slice(0,10));
      const items=rows.filter(r=>r.begin>=from && r.begin<to);
      if(lists.length===2){
        if(mode==='duplicate') items.push(items[0]);
        if(mode==='paged') return reply({items,hasNext:true});
        if(mode==='rate') return new Response(null,{status:429,headers:{'retry-after':'30'}});
      }
      return reply({items,hasNext:false});
    };
    const open=()=>LundaClub.zavidovoMirror(secret,courts,async()=>{now+=200;},transport,file);
    let club=open();
    const run=async(i:number,pending:string[]=[])=>{
      const page=await club.changes(cursor);
      club.inbox!.accept(page,pending);
      const frame=await club.frame(dates[i],page,{phase:'COURTS'},2);
      club.inbox!.finish(club.inbox!.restore().filter(d=>d!==dates[i]));
      return frame;
    };
    await run(0);
    now+=6000;
    if(mode==='rate'){
      await assert.rejects(run(1));
      assert.equal(lists.length,2,'no fallback around a provider pause');
      continue;
    }
    const second=await run(1);
    assert.equal(second.bookings.length,1,mode);
    if(['ordinary','overnight','duplicate','paged','cancelled'].includes(mode)) {
      assert.equal(lists.at(-1),day,mode+' needs the full padded list');
      assert.equal(lists.length,3,mode);
      if(mode==='overnight') assert.equal((await run(2)).bookings.length,2);
      if(mode==='cancelled') assert(second.bookings[0].cancelled);
      continue;
    }
    assert.deepEqual(lists,['2030-01-07',dates[1]]);
    if(mode==='removed') {
      rows.splice(2,1);
      const direct=await run(2);
      assert.deepEqual(direct.bookings,[],'no synthetic cancellation on a stale UID');
      assert.equal(lists.length,3,'404 in cached frame needs a direct list');
      continue;
    }
    if(mode==='inserted' || mode==='interruptedPair') {
      rows.push({...rows[2],uid:'late',externalId:'late-origin',begin:dates[2]+'T14:00:00',end:dates[2]+'T15:00:00'});
      await run(2);
      if (mode==='interruptedPair') await assert.rejects(run(3,[dates[3]]));
      else await run(3);
      club=open();
      assert.deepEqual(club.inbox!.restore(),mode==='interruptedPair'?[dates[3],dates[2]]:[dates[2]],
        'persist the late date before requesting the next detail, including during priority checks');
      if (mode==='interruptedPair') continue;
      assert.equal((await run(2,[dates[2]])).bookings.length,2);
      continue;
    }
    if(mode==='expire')now+=12000;
    if(mode==='invalidated')club.inbox!.invalidate();
    if(mode==='changed')changed=true;
    if(mode==='restart')club=open();
    if(mode==='midnight')now=Date.parse(day+'T21:00:00Z');
    if(mode==='hidden')hidden=true;
    const third=await run(2,mode==='pending'?[dates[2]]:[]);
    assert.equal(third.bookings.length,1,mode);
    assert.equal(third.bookings[0].slots[0].date,dates[2]);
    if (mode==='hidden')assert.equal(third.bookings[0].slots[0].courtId,'court-2');
    if (mode==='ok') {
      assert.deepEqual(loads,['r0','r1','r2']);
      assert.equal(lists.length,2,'three checks use two lists');
      await third.beforeWrite('LUNDA');
      assert.equal(lists.length,3,'no cached list is sufficient for a command');
      hidden=true;
      await assert.rejects(third.beforeWrite('JOURNAL'));
      await assert.rejects(third.beforeWrite('VIVA'));
      assert(!/private-|fixture-delta|placeholderProof|customer|externalId/.test(readFileSync(file,'utf8')));
    } else if (mode!=='hidden') assert.equal(lists.length,3,mode);
  }
  now=Date.parse(day+'T06:00:00Z');
}

async function paging(reject:boolean,advance=false) {
  const file=join(root,'pages-'+reject+'-'+advance);
  const limits:string[]=[];
  const mirror=LundaClub.zavidovoMirror(secret,courts,async()=>{now+=200;},async target=>{
    const u=new URL(String(target));
    if(u.pathname.endsWith('/courts'))return reply(named);
    if(u.pathname.endsWith('/load'))return reply({uid:u.searchParams.get('uid'),status:'CANCELLED',updatedAt:cursor});
    const limit=u.searchParams.get('limit')!;
    limits.push(limit);
    if(limit==='20' && reject)return new Response(null,{status:400});
    const items=Array.from({length:Number(limit)},(_,i)=>({uid:'r'+i,status:'CANCELLED',updatedAt:cursor}));
    return reply({items,hasNext:limits.length===1,
      nextCursor:advance && limits.length>1 ? '2030-01-08T05:30:01Z' : cursor});
  },file);
  const page=await mirror.changes(detail);
  assert.equal(page.more,true);
  if (advance) assert.equal((await mirror.changes(cursor)).bookings.length,20);
  else await assert.rejects(mirror.changes(cursor),'a full equal boundary can hide tied rows');
  assert.deepEqual(limits,reject?['10','20','10']:['10','20']);
}

async function interrupted() {
  const file=join(root,'interrupted');
  const {writer,config,rows}=setup(1,file);
  const tomorrow='2030-01-09';
  const applied:string[]=[];
  let exported:string|undefined,failed=false;
  config.feed=rows;
  const start=async()=>{
    const mirror=writer();
    const worker={
      inbox:mirror.inbox,changes:mirror.changes,probe:mirror.probe,
      changeDates:(items:unknown[])=>items.length?[tomorrow]:[],
      async syncNext(date:string){applied.push(date);return 'CURRENT';}
    };
    const stop=runZavidovoMirrorFeed(worker as never,[day,tomorrow],()=>{},{
      cursor:exported??detail,onCursor(next){
        assert.deepEqual(writer().inbox!.restore(),[tomorrow]);
        exported=next;throw Error('interrupted after cursor export');
      },onFeedError(){failed=true;}
    });
    await new Promise<void>(resolve=>setImmediate(resolve));
    await stop();
  };
  await start();
  assert(failed && exported===cursor && !applied.length);
  failed=false;
  config.feed=[];
  await start();
  assert(!failed);
  assert.deepEqual(applied,[tomorrow,day],'resume before normal sweep even when feed no longer contains the change');
  assert.deepEqual(writer().inbox!.restore(),[]);
}

async function replay(count:number,delta:boolean) {
  const file=delta?join(root,'replay-'+count):undefined;
  const {writer,links,review,calls}=setup(count,file);
  const mirror=writer();
  const times:number[]=[], elapsed:number[]=[];
  let next:(()=>void)|undefined, delay=0;
  global.setTimeout=((fn:()=>void,ms:number)=>{
    if(fn.name!=='run')return timer(fn,ms);
    assert(!next);next=fn;delay=ms;return 1;
  }) as unknown as typeof setTimeout;
  const worker={
    inbox:mirror.inbox,changes:mirror.changes,probe:mirror.probe,changeDates:()=>[],
    async syncNext(date:string,_recovery:boolean,page:Awaited<ReturnType<typeof mirror.changes>>){
      const start=now;
      const frame=await mirror.frame(date,page);
      for (const link of links) assert(await frame.currentHold(link) ?? await mirror.verify(link,true));
      times.push(start);elapsed.push(now-start);
      return 'CURRENT';
    }
  };
  // Exercise the real feed scheduler. Review follows the independent cadence.
  const start=now, until=start+80000;
  let nextReview=start;
  const stop=runZavidovoMirrorFeed(worker as never,[day],()=>{},{
    cursor,pollMs:delta?5000:8000,onFeedError:e=>{throw e;}
  });
  for (;;) {
    await new Promise<void>(resolve=>setImmediate(resolve));
    assert(next);
    const wake=now+delay;
    if(nextReview<=now) {
      if(nextReview===start || nextReview===start+40000)await review.changes(cursor);
      await review.observedDay(day,undefined,undefined,cursor);
      nextReview+=10000;
    }
    if(wake>=until)break;
    now=Math.max(now,wake);
    const fn=next;next=undefined;fn();
  }
  await stop();
  global.setTimeout=timer;
  return {total:calls.length,details:calls.filter(x=>x==='load').length,
    feed:calls.filter(x=>x==='changes').length,times:times.map(t=>t-start),maxDay:Math.max(...elapsed)};
}
async function main(){
  Date.now=()=>now;
  try {
    await terminalHolds();await pairLists();
    await safety();await adjacent();await repeatedBoundary();await unsafePadding();
    await paging(false); await paging(true); await paging(false,true);
    await interrupted();
    for(const n of [0,3]){
      const old=await replay(n,false), delta=await replay(n,true);
      console.log(JSON.stringify({n,old,delta}));
      assert.equal(delta.times.length,old.times.length);
      assert(delta.total<old.total && delta.maxDay<=old.maxDay);
      assert(delta.times.every((t,i)=>t<=old.times[i]));
    }
  } finally {Date.now=real;global.setTimeout=timer;rmSync(root,{recursive:true,force:true});}
}
main().catch(e=>{console.error(e);process.exitCode=1;});
