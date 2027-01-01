import * as assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { LundaClub, classifyLundaFeedError } from '../src/scheduling/lunda';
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

// Zavidovo serial reads can include both sides of midnight. A 9 ms list
// skew requires both identifiers even for every previous-day placeholder.
async function denseSweep() {
  const prior='2030-01-07';
  const sweep=async (size:number,cost:number,vivaMs:number,initial:boolean,success=false,tail=false)=>{
    const rows=Array.from({length:size},(_,i)=>{
      const prefix=(i<22?prior:day)+'T',hour=11+Math.floor(i/courts.length);
      return {uid:'local-'+i,externalId:'paired-'+i,status:'NOT_PAID',begin:prefix+hour+':00:00',
        end:prefix+(hour+1)+':00:00',updatedAt:cursor,placeholder:true,totalPrice:0,payedSum:0};
    });
    const seen=new Set<string>();
    const mirror=LundaClub.zavidovoMirror(secret,courts,async()=>{now+=cost;},async (input,init)=>{
      assert.equal(init?.method,'GET');
      const u=new URL(String(input)),op=u.pathname.split('/').pop();
      if(op==='courts') return reply(named);
      if(op==='changes') return reply({items:[],nextCursor:cursor,hasNext:false});
      if(op==='bookings') return reply({items:rows,hasNext:false});
      assert.equal(op,'load');
      const key=u.searchParams.has('uid')?'uid':'externalId';
      const index=rows.findIndex(r=>r[key]===u.searchParams.get(key));
      assert(index>=0 && !seen.has(key+index));
      seen.add(key+index);
      if(tail && seen.size===size*2) now+=1000;
      const row=rows[index];
      return reply({...row,updatedAt:detail,customer,forSplitGame:false,payments:[],extraServices:[],
        slots:[{courtUid:courts[index%courts.length],begin:row.begin,duration:60}]});
    },join(root,'dense-'+now));
    const page=initial?await mirror.changes(cursor):undefined;
    if(page) mirror.inbox!.accept(page,[]);
    const started=now;
    now+=vivaMs;
    const read=()=>mirror.frame(day,page,undefined,initial?started:undefined);
    if(!success) {
      await assert.rejects(read(),e=>classifyLundaFeedError(e).reason==='READ_WINDOW');
      if(tail) assert.equal(seen.size,2*size,'last response crossed the deadline');
      return;
    }
    const result=await read();
    assert.equal(result.bookings.length,size-22);
    assert.equal(seen.size,2*size);
    assert(now-started-vivaMs>=22000 && now-started-vivaMs<26000 && now-started<29000);
    const links:Link[]=rows.map<Link>(({uid,externalId},i)=>({
      source:'VIVA',key:hmac(secret,uid),origin:externalId,remote:uid,attempt:'test',revision:1,
      slot:{date:day,courtId:'court-'+(i%courts.length+1),startMinute:(11+Math.floor(i/courts.length))*60,durationMinutes:60},
      proof:hmac(secret,JSON.stringify(['zavidovo-placeholder-v1',binding,uid,externalId,customer.name,customer.phone]))
    })).slice(22);
    seen.clear();
    links.sort((a,b)=>result.compareAt(a)-result.compareAt(b));
    for (const link of links) assert(await result.currentHold(link) ?? await mirror.verify(link,true));
    assert(seen.size>0 && now-started<30000,'also recheck stale cards before the frame expires');
    for (const target of ['JOURNAL','VIVA','LUNDA'] as const) {
      await assert.rejects(result.beforeWrite(target),e=>classifyLundaFeedError(e).reason==='READ_WINDOW');
    }
  };
  await sweep(43,260,2500,true,true);
  await sweep(43,255,2500,false); // last pair crosses 22 s
  await sweep(43,260,2500,false); // control read
  await sweep(43,260,7200,true); // insufficient freshness left after Viva
  await sweep(39,300,2500,true); // small page
  await sweep(43,315,2500,true); // too slow even for a full initial day
  await sweep(43,292,2500,true,false,true);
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
    await denseSweep();await safety();await adjacent();await repeatedBoundary();await unsafePadding();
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
