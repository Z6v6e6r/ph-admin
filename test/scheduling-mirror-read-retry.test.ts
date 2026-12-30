import * as assert from 'node:assert/strict';
import { ServiceUnavailableException } from '@nestjs/common';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { VivaCircuitOpenError, VivaRequestTimeoutError } from '../src/integrations/viva/viva-request-governor.service';
import { VivaClosureReadError } from '../src/integrations/viva/zavidovo-schedule';
import { MongoSchedulingStore } from '../src/scheduling/scheduling.store';
import { openZavidovoMirror, prepareZavidovoMirror, runZavidovoMirrorFeed } from '../src/scheduling/zavidovo-mirror';

const date='2030-01-08', cursor='2030-01-08T05:30:00Z';
const realNow=Date.now, timer=global.setTimeout, warn=console.warn;
const courts=Array.from({length:6},(_,n)=>'test-court-'+n);
const directory=mkdtempSync(join(realpathSync(tmpdir()),'mirror-reads-'));
let serial=0;
type Fault={at:'viva'|'bookings'|'load'|'local'|'single'|'changes'|'courts'|'quotaBurst'; error?:unknown; status?:number;
  inFeed?:boolean; retryAfter?:string; repeat?:boolean; brokenLog?:boolean; partial?:boolean; early?:boolean};

async function run(fault:Fault, expectedMs:number, phase:string, reason:string) {
  let now=Date.parse('2030-01-08T06:00:00Z');
  Date.now=()=>now;
  let next:(()=>void)|undefined;
  const timers:number[]=[], states:string[]=[], log:string[]=[], calls:string[]=[], cursors:string[]=[];
  const loads:string[]=[], checkpoints:string[]=[];
  const feedFault=fault.at==='changes' || fault.at==='courts' || fault.inFeed;
  const nextCursor=fault.inFeed?'2030-01-08T05:30:01Z':cursor;
  const rows=['private-first','private-second'].map(uid=>({uid,status:'CANCELLED',updatedAt:cursor}));
  const settings={mode:'ZAVIDOVO_MIRROR' as const,file:join(directory,String(++serial)+'.sqlite'),apiKey:'fixture',courts};
  let failures=0,sharedPauses=0,denied=0;
  const fail=(at:string)=>at===fault.at && (failures===0 || fault.repeat) && ++failures;
  const store=Object.assign(new MongoSchedulingStore(),{
    async governLunda(_station:string,until?:number){
      if (until) {
        sharedPauses++;
        assert.equal(until,now+1000*Number(fault.retryAfter));
      } else if (fault.at==='quotaBurst' && loads.length===1 && denied<3) {
        // Deny the second card, then both attempts to re-enter via the feed.
        now+=[1732,1513,1500][denied++];
        throw Object.assign(new ServiceUnavailableException(),{lundaQueueBusy:true});
      } else now+=200;
    },
    async listByDay(){if (fail('local')) throw fault.error;return [];},
    async withDayLocks():Promise<never>{throw Error('no locks expected');}
  });
  const viva={async simulationDay(){
    if (fail('viva')) throw fault.error;
    const partial=fault.partial && !failures;
    const single=partial || fail('single');
    return {observations:[],snapshot:{checkedAt:new Date(now).toISOString(),slots:[],closures:[],offers:[],
      unverifiedCourts:single?['court-6']:[],rentalFailures:single?{single:partial?'LIMIT' as const:'TIMEOUT' as const}:undefined}};
  }};
  const transport:typeof fetch=async (url,init)=>{
    const u=new URL(String(url)),op=u.pathname.split('/').pop()!;
    calls.push(init?.method+' '+op);
    if (op==='changes') cursors.push(u.searchParams.get('cursor')!);
    const id=u.searchParams.get('uid');
    if (op==='load') loads.push(id!);
    if ((op!=='load' || id===rows[1].uid) && fail(op)) {
      if (fault.error) throw fault.error;
      if (fault.status===404) return new Response(new ReadableStream({
        cancel(){throw Error('private-body');}
      }),{status:404});
      return new Response('private-payload',{status:fault.status,headers:{'content-type':'application/json',...(fault.retryAfter?{'retry-after':fault.retryAfter}:{})}});
    }
    const result=op==='courts'?courts.map((uid,i)=>({uid,active:true,number:i+1,name:i===5?'Сингл корт №1':'Корт №'+(i+1)})):
      op==='changes'?{items:fault.inFeed?rows:[],hasNext:false,nextCursor}:
      op==='bookings'?{items:(fault.at==='load' && !fault.inFeed) || fault.at==='quotaBurst'?rows:[],hasNext:false}:rows.find(r=>r.uid===id);
    return Response.json({result});
  };
  prepareZavidovoMirror(settings);
  const worker=openZavidovoMirror(settings,{viva,store,admin:{} as never,transport,authorize:()=>false});
  global.setTimeout=((fn:()=>void,ms:number)=>{
    if(fn.name!=='run')return timer(fn,ms);
    assert(!next);next=fn;timers.push(ms);return 1;
  }) as unknown as typeof setTimeout;
  console.warn=(s:string)=>{if(fault.brokenLog)throw Error('log sink offline');log.push(s);};
  let halts=0;
  const stop=runZavidovoMirrorFeed(worker,[date],(_date,state)=>states.push(state),{
    cursor,pollMs:8000,onCursor:v=>checkpoints.push(v),onHalt:()=>{halts++;}
  });
  try {
    await new Promise<void>(resolve=>setImmediate(resolve));
    assert.equal(timers[0],expectedMs,phase+' '+reason);
    if (feedFault) {
      assert.deepEqual(states,[]);
      assert.deepEqual(checkpoints,[],'never checkpoint a failed page');
      assert(!calls.includes('GET bookings'));
    }
    const drive=async()=>{
      assert(next);
      now+=timers.at(-1)!;
      const task=next;next=undefined;task();
      await new Promise<void>(resolve=>setImmediate(resolve));
    };
    if (fault.early) {
      const firstPass=calls.slice();
      now-=5000;
      await drive();
      assert.deepEqual(timers,[expectedMs,5000]);
      assert.deepEqual(calls,firstPass,'an early wake-up cannot consume a retry or access the feed');
    }
    if (fault.at==='quotaBurst') {
      const before=calls.slice();
      for (const ms of [500,1000]) {
        await drive();
        assert.equal(timers.at(-1),ms);
        assert.deepEqual(calls,before,'denied admission must never send a request');
        assert.deepEqual(states,['UNAVAILABLE']);
      }
      const feed=log.filter(l=>l.startsWith('MIRROR_READ ')).map(l=>JSON.parse(l.slice(l.indexOf('{'))));
      assert.deepEqual(feed.map(e=>[e.part,e.reason,e.attempt,e.retryMs,e.willStop]),[
        ['COURTS','QUOTA_WAIT',1,500,false],['COURTS','QUOTA_WAIT',2,1000,false]]);
    }
    await drive();
    if (fault.repeat) {
      assert.deepEqual(timers,[expectedMs,60000]);
      await drive();
      assert(!next);
      assert.deepEqual(states,['UNAVAILABLE','UNAVAILABLE','UNAVAILABLE']);
    } else {
      assert.deepEqual(states,feedFault?['CURRENT']:['UNAVAILABLE','CURRENT']);
      assert.deepEqual(cursors,fault.at==='courts'?[cursor]:[cursor,cursor]);
      assert.deepEqual(checkpoints,fault.inFeed?[nextCursor]:[]);
    }
    if (fault.at==='quotaBurst') {
      assert.equal(denied,3);
      assert.deepEqual(loads,[rows[0].uid,...rows.map(r=>r.uid)],'reread the entire day after admission');
      assert.equal(calls.filter(s=>s==='GET bookings').length,2);
    }
    if (fault.at==='load') {
      assert.deepEqual(loads,[...rows,...rows].map(r=>r.uid),'reread every card on a failed page or day');
      assert.equal(calls.filter(s=>s==='GET bookings').length,fault.inFeed?1:2);
    }
    assert.equal(sharedPauses,fault.retryAfter?1:0,'publish a server deadline to the shared governor exactly once');
    assert(calls.every(s=>s.startsWith('GET ')));
    assert.equal(worker.pendingDate(),undefined);
    assert(!log.join('').includes('private'));
    if (!fault.brokenLog) {
      const row=(prefix:string)=>JSON.parse(log.find(s=>s.startsWith(prefix+' '))!.slice(prefix.length+1));
      const d=row(feedFault?'MIRROR_READ':'MIRROR_DAY');
      assert.equal(d.phase,phase);assert.equal(d.reason,reason);
      assert(d.elapsedMs>=0);
      if (feedFault) {
        assert.equal(d.part,fault.inFeed?'DETAIL':fault.at==='courts'?'COURTS':'LIST');
        assert.equal(d.retryMs,expectedMs);
        assert.equal(d.fastRead,expectedMs===1000);
      } else {
        assert.equal(d.date,date);
        if (fault.partial) assert(d.partialViva && !d.fastEligible);
        const attempts=log.filter(l=>l.startsWith('MIRROR_DAY_RETRY ')).map(l=>JSON.parse(l.slice(l.indexOf('{'))));
        assert.deepEqual(attempts.map(r=>r.retryMs),fault.repeat?[expectedMs,60000,0]:[expectedMs]);
        assert.equal(attempts.at(-1).willStop,!!fault.repeat);
      }
    }
  } finally {await stop();worker.close();global.setTimeout=timer;console.warn=warn;}
  assert.equal(halts,fault.repeat?1:0);
}

const server=(status:number,retryAfterMs?:number)=>Object.assign(Error('VIVA_SCHEDULE_READ'),{status,retryAfterMs});
const socket=Object.assign(new TypeError('private-network'),{cause:{code:'UND_ERR_SOCKET'}});
(async()=>{
  Date.now=()=>Date.parse('2030-01-08T06:00:00Z');
  for(const pending of [false,true]) {
    const events:string[]=[];
    const gap={
      async changes(){return {next:cursor,more:false,bookings:[]};},
      changeDates(){return pending?[date]:[];},
      async syncNext(){return 'ACTIVE_GAP';},
      inbox:{restore:()=>[],accept:()=>{},takeProbe:()=>false,finish:()=>events.push('advanced')}
    };
    const stop=runZavidovoMirrorFeed(gap as never,[date],(_,state)=>events.push(state),{
      stopOnActiveGap:true,onHalt:()=>events.push('halt')
    });
    await new Promise<void>(resolve=>setImmediate(resolve));
    await stop();
    assert.deepEqual(events,['ACTIVE_GAP','halt']);
    events.length=0;
    const skip=runZavidovoMirrorFeed({...gap,async syncNext(){
      assert(events.length<4);
      return 'STARTED_UNLINKED';
    }} as never,[date],(_,state)=>events.push(state),{
      stopOnActiveGap:true,onHalt:()=>events.push('halt')
    });
    await new Promise<void>(resolve=>setImmediate(resolve));
    await skip();
    const advanced=['STARTED_UNLINKED','advanced'];
    assert.deepEqual(events,pending?[...advanced,...advanced]:advanced);
  }
  await run({at:'viva',error:new VivaRequestTimeoutError(8500)},1000,'VIVA_DAY','TIMEOUT');
  await run({at:'viva',error:server(503),repeat:true},1000,'VIVA_DAY','SERVER');
  await run({at:'viva',error:Object.assign(Error('VIVA_SCHEDULE_NETWORK'),{status:503})},1000,'VIVA_DAY','NETWORK');
  await run({at:'viva',error:new VivaClosureReadError('TIMEOUT')},1000,'VIVA_CLOSURES','TIMEOUT');
  await run({at:'quotaBurst'},500,'LUNDA_DETAIL','QUOTA_WAIT');
  await run({at:'single'},1000,'VIVA_SINGLE','TIMEOUT');
  await run({at:'viva',error:new VivaClosureReadError('private' as never)},30000,'VIVA_CLOSURES','FAILED');
  await run({at:'viva',error:new VivaClosureReadError('SERVER')},30000,'VIVA_CLOSURES','SERVER');
  await run({at:'viva',error:server(503,90000),early:true},90000,'VIVA_DAY','SERVER');
  await run({at:'viva',error:server(403)},30000,'VIVA_DAY','ACCESS');
  await run({at:'viva',error:server(429)},30000,'VIVA_DAY','LIMIT');
  await run({at:'viva',error:server(502)},30000,'VIVA_DAY','SERVER');
  await run({at:'viva',error:new VivaCircuitOpenError('private',Date.parse('2030-01-08T06:02:00Z'))},119600,'VIVA_DAY','BACKOFF');
  await run({at:'viva',error:Object.assign(Error('VIVA_SCHEDULE_INCOMPLETE'),{status:502})},30000,'VIVA_DAY','INVALID');
  await run({at:'viva',error:Object.assign(Error('private'),{status:503})},30000,'VIVA_DAY','SERVER');
  await run({at:'local',error:new VivaRequestTimeoutError(100)},30000,'CUP_DAY','INTERNAL');
  // A failed 404 body must not become proof of removal.
  await run({at:'load',status:404},30000,'LUNDA_DETAIL','TRANSPORT');
  await run({at:'load',error:socket},1000,'LUNDA_DETAIL','UND_ERR_SOCKET');
  await run({at:'bookings',error:new DOMException('private','TimeoutError')},1000,'LUNDA_LIST','TIMEOUT');
  await run({at:'bookings',status:200},30000,'LUNDA_LIST','JSON');
  await run({at:'bookings',status:502},1000,'LUNDA_LIST','HTTP_502');
  await run({at:'bookings',status:502,partial:true},30000,'LUNDA_LIST','HTTP_502');
  for (const status of [408,500,502,504]) {
    await run({at:'bookings',status,retryAfter:'90',early:true},90000,'LUNDA_LIST','HTTP_'+status);
  }
  await run({at:'bookings',status:503,retryAfter:'90'},90000,'LUNDA_LIST','HTTP_503');
  await run({at:'bookings',status:500,retryAfter:'10'},30000,'LUNDA_LIST','HTTP_500');
  await run({at:'bookings',status:429,retryAfter:'90'},90000,'LUNDA_LIST','HTTP_429');
  await run({at:'bookings',status:401},30000,'LUNDA_LIST','HTTP_401');
  await run({at:'bookings',error:Object.assign(new TypeError('private'),{cause:{code:'private'}})},30000,'LUNDA_LIST','TRANSPORT');
  await run({at:'bookings',error:new TypeError('private')},30000,'LUNDA_LIST','TRANSPORT');
  await run({at:'changes',error:new DOMException('private','TimeoutError')},1000,'LUNDA_CHANGES','TIMEOUT');
  await run({at:'changes',error:socket},1000,'LUNDA_CHANGES','TRANSPORT');
  await run({at:'courts',error:socket},1000,'LUNDA_CHANGES','TRANSPORT');
  await run({at:'load',inFeed:true,error:socket},1000,'LUNDA_CHANGES','TRANSPORT');
  for (const status of [408,500,502,503,504]) {
    await run({at:'changes',status},1000,'LUNDA_CHANGES','HTTP_'+status);
    await run({at:'changes',status,retryAfter:'10'},16000,'LUNDA_CHANGES','HTTP_'+status);
  }
  await run({at:'changes',status:503,retryAfter:'90',early:true},90000,'LUNDA_CHANGES','HTTP_503');
  await run({at:'changes',status:429,retryAfter:'90'},90000,'LUNDA_CHANGES','HTTP_429');
  for (const status of [401,403,501]) await run({at:'changes',status},16000,'LUNDA_CHANGES','HTTP_'+status);
  await run({at:'changes',status:200},16000,'LUNDA_CHANGES','JSON');
  await run({at:'changes',error:new TypeError('private')},16000,'LUNDA_CHANGES','TRANSPORT');
  await run({at:'changes',error:Object.assign(new TypeError('private'),{code:'private'})},16000,'LUNDA_CHANGES','TRANSPORT');
  await run({at:'viva',error:new VivaRequestTimeoutError(100),brokenLog:true},1000,'VIVA_DAY','TIMEOUT');
  console.log(serial,'mirror read diagnostics and bounded retries OK');
})().finally(()=>{Date.now=realNow;rmSync(directory,{recursive:true,force:true});})
  .catch(error=>{console.error(error);process.exitCode=1;});
