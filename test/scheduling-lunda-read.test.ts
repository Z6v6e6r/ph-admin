import * as assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { ServiceUnavailableException } from '@nestjs/common';
import { LundaClub } from '../src/scheduling/lunda';
import { SimulationMonitor } from '../src/scheduling/simulation/monitor';
import { allowsLundaRead } from '../src/scheduling/simulation/observation-gate';
import { prepareSimulation, SimulationRegistry } from '../src/scheduling/simulation/registry';
import type { ZavidovoSchedule } from '../src/integrations/viva/zavidovo-schedule';

const root=mkdtempSync(join(tmpdir(),'lunda-read-'));
const date='2030-01-03',cursor=date+'T05:00:00Z';
const clock=Date.now,stderr=process.stderr.write;
let now=Date.parse(cursor),logs:string[]=[],test=0;
const courts=Array.from({length:6},(_,i)=>({uid:'private-court-'+i,active:true}));
const mapping=new Map(courts.map((c,i)=>['court-'+(i+1),c.uid]));
const reply=(result:unknown)=>Response.json({result});
const rows=(uid:string)=>({uid,status:'PAID'});
type Fault=()=>Response|never;

async function scenario(endpoint:string,fault:Fault,options:{gate?:()=>void;persistent?:boolean;stop?:boolean;stale?:boolean}={}) {
  logs=[];
  let vivaReads=0,localReads=0,governed=0,hits=0;
  const calls:string[]=[];
  const club=new LundaClub('observe','private-key',mapping,'Zavidovo',async(_,pause)=>{if (!pause) {options.gate?.();governed++;}},async(target,init)=>{
    assert(init && allowsLundaRead(target,init));
    now+=200;
    const url=new URL(String(target)),path=url.pathname.split('/').pop()!;
    calls.push(path);
    if (path===endpoint && (options.persistent || !hits++)) {
      if (options.stale) now+=20000;
      return fault();
    }
    if (path==='courts') return reply(courts);
    if (path==='bookings') return reply({items:[rows('private-uid')],hasNext:false});
    if (path==='load') return reply({...rows('private-uid'),updatedAt:cursor,placeholder:false,
      slots:[{courtUid:courts[0].uid,begin:date+'T12:00:00',duration:60}]});
    throw Error('unexpected path');
  });
  const file=join(root,String(++test));
  prepareSimulation(file,club.observationBinding);
  const registry=new SimulationRegistry(file,club.observationBinding);
  registry.applyChanges({next:cursor,more:false,bookings:[]});
  const viva={simulationDay:async()=>{
    vivaReads++;
    return {observations:[],snapshot:{checkedAt:new Date(++now).toISOString(),
      slots:[],closures:[],offers:[],unverifiedCourts:[]}};
  }} as unknown as ZavidovoSchedule;
  const monitor=new SimulationMonitor(registry,viva,async()=>{localReads++;return [];},club);
  try {
    const read=monitor.refresh(date);
    const joined=monitor.refresh(date);
    const result=Promise.allSettled([read,joined]);
    if (options.stop) {
      await new Promise(resolve=>setTimeout(resolve,30));
      await monitor.close();
    }
    const states=await result;
    assert.equal(states[0].status,states[1].status);
    assert.equal(governed,calls.length);
    assert.equal(vivaReads,localReads);
    const ok=states[0].status==='fulfilled';
    if (!options.stop) {
      assert.equal(registry.feedState()!.cursor,cursor);
      assert.equal(registry.feedState()!.pending.includes(date),!ok);
      assert.equal(vivaReads,ok?1:0);
      assert.equal(registry.view(date,'staff').entries.length,ok?1:0);
    }
    const text=logs.join('');
    for (const value of ['private','partner-api','uid=',cursor,'Authorization']) assert(!text.includes(value));
    const events=logs.filter(line=>line.startsWith('{')).map(line=>JSON.parse(line));
    const warnings=events.filter(e=>e.event==='SCHEDULE_RECHECK_FAILURE');
    assert.equal(warnings.length,ok || options.stop?0:1);
    if (warnings.length) assert.equal(warnings[0].reason,'LUNDA_READ');
    return {calls,ok,temporary:warnings[0]?.transient,events:events.filter(e=>e.event==='SCHEDULE_LUNDA_DAY')};
  } finally {if (!options.stop) await monitor.close();}
}

async function run(){
  Date.now=()=>now;
  process.stderr.write=((s:string)=>{logs.push(s);return true;}) as typeof process.stderr.write;
  const server=()=>new Response('private',{status:503});
  const network=()=>{throw Object.assign(new TypeError('private'),{cause:{code:'ECONNRESET'}});};
  const timeout=()=>{throw Object.assign(Error('private'),{name:'TimeoutError'});};
  for (const [path,phase,fault,reason] of [
    ['courts','COURTS',timeout,'TIMEOUT'],['bookings','LIST',network,'ECONNRESET'],['load','DETAIL',server,'HTTP_503']
  ] as const) {
    const r=await scenario(path,fault);
    assert(r.ok,'one transient failure must be recoverable');
    assert.equal(r.calls.filter(p=>p==='courts').length,2);
    assert.deepEqual(r.calls.slice(-3),['courts','bookings','load']);
    assert.deepEqual(r.events.map(e=>e.outcome),['RETRY','RECOVERED']);
    assert.equal(r.events[0].phase,phase);assert.equal(r.events[0].reason,reason);
    assert.equal(r.events[0].date,date);assert.equal(r.events[1].attempt,2);
  }
  const failed=await scenario('load',server,{persistent:true});
  assert(!failed.ok);
  assert.deepEqual(failed.calls,['courts','bookings','load','courts','bookings','load']);
  assert.deepEqual(failed.events.map(e=>e.outcome),['RETRY','FAILED']);
  for (const fault of [
    ()=>new Response(null,{status:403}),()=>new Response(null,{status:429,headers:{'retry-after':'90'}}),
    ()=>new Response(null,{status:503,headers:{'retry-after':'15'}}),
    ()=>new Response('{private',{headers:{'content-type':'application/json'}}),
    ()=>reply({items:'private',hasNext:false}),()=>{throw Error('private');}
  ]) {
    const r=await scenario('bookings',fault);
    assert(!r.ok);assert.deepEqual(r.calls,['courts','bookings']);
    assert.deepEqual(r.events.map(e=>e.outcome),['FAILED']);
  }
  const missing=await scenario('load',()=>new Response(null,{status:404}));
  assert(!missing.ok);assert.equal(missing.calls.length,3);assert.equal(missing.events[0].reason,'HTTP_404');
  const late=await scenario('courts',server,{stale:true});
  assert(!late.ok);assert.equal(late.calls.length,1);
  assert(!((await scenario('courts',()=>{throw Error('private');})).temporary));
  assert(!((await scenario('courts',()=>new Response(null,{status:401}))).temporary));
  // Pause the entire observer, including the other type of read, on Retry-After.
  for (const source of ['changes','day']) {
    logs=[];
    const calls:string[]=[];
    let failed=false;
    const club=new LundaClub('observe','fixture',mapping,'Zavidovo',async()=>{},async(target,init)=>{
      assert.equal(init?.method,'GET');
      const op=new URL(String(target)).pathname.split('/').pop()!;
      calls.push(op);now+=200;
      if (!failed && op===(source==='day'?'bookings':'changes')) {
        failed=true;
        return new Response(null,{status:429,headers:{'retry-after':'90'}});
      }
      if (op==='courts') return reply(courts);
      return reply({items:[],hasNext:false,nextCursor:cursor});
    });
    const file=join(root,String(++test));
    prepareSimulation(file,club.observationBinding);
    const registry=new SimulationRegistry(file,club.observationBinding);
    const viva={simulationDay:async()=>({observations:[],snapshot:{checkedAt:new Date(++now).toISOString(),
      slots:[],closures:[],offers:[],unverifiedCourts:[]}})} as unknown as ZavidovoSchedule;
    const monitor=new SimulationMonitor(registry,viva,async()=>[],club);
    try {
      if (source==='day') await assert.rejects(monitor.refresh(date));
      else await assert.rejects(monitor.poll());
      const until=club.readPauseUntil;
      assert(until>=now+90000);
      const count=calls.length;
      now=until-1;
      await assert.rejects(monitor.poll());await assert.rejects(monitor.refresh(date));
      assert.equal(calls.length,count);
      now=until;
      await monitor.poll();
      const events=logs.filter(l=>l.startsWith('{')).map(l=>JSON.parse(l));
      const warning=events.filter(e=>e.event==='SCHEDULE_RECHECK_FAILURE');
      assert.equal(warning.length,1);assert.equal(warning[0].transient,true);
      assert.equal(warning[0].cause,'HTTP_429');
      assert.equal(warning[0].waitMs,90000);
      assert.equal(warning[0].reason,source==='day'?'LUNDA_READ':'LUNDA_CHANGES');
      assert(events.some(e=>e.event==='SCHEDULE_LUNDA_OK' && e.date===(source==='day'?date:undefined)));
      assert(!registry.feedState()?.failed);
    } finally {await monitor.close();}
  }
  // Local contention can retry one full GET snapshot. An elapsed shared
  // pause stays transient even if its deadline passed before classification.
  let seen=0;
  const busy=()=>{throw Object.assign(new ServiceUnavailableException(),{lundaQueueBusy:true});};
  const recovered=await scenario('none',server,{gate:()=>{if(!seen++) busy();}});
  assert(recovered.ok);
  assert.equal(recovered.events[0].reason,'QUOTA_WAIT');
  assert.deepEqual(recovered.calls,['courts','bookings','load']);
  const saturated=await scenario('none',server,{gate:busy});
  assert(!saturated.ok && saturated.temporary && !saturated.calls.length);
  const cooldown=await scenario('none',server,{gate:()=>{
    throw Object.assign(new ServiceUnavailableException(),{lundaPauseUntil:now-1});
  }});
  assert(!cooldown.ok && cooldown.temporary && !cooldown.calls.length);
  assert.equal(cooldown.events.length,1);
  const stopped=await scenario('courts',server,{stop:true});
  assert.deepEqual(stopped.calls,['courts']);
}
run().finally(()=>{
  process.stderr.write=stderr;Date.now=clock;
  rmSync(root,{recursive:true,force:true});
}).then(()=>console.log('Lunda observed day retries, diagnostics and failure gates OK'))
  .catch(error=>{console.error(error);process.exitCode=1;});
