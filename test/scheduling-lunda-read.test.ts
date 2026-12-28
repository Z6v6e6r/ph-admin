import * as assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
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

async function scenario(endpoint:string,fault:Fault,options:{persistent?:boolean;stop?:boolean;stale?:boolean}={}) {
  logs=[];
  let vivaReads=0,localReads=0,governed=0,hits=0;
  const calls:string[]=[];
  const club=new LundaClub('observe','private-key',mapping,'Zavidovo',async(_,pause)=>{if (!pause) governed++;},async(target,init)=>{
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
    return {calls,ok,events:events.filter(e=>e.event==='SCHEDULE_LUNDA_DAY')};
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
  const stopped=await scenario('courts',server,{stop:true});
  assert.deepEqual(stopped.calls,['courts']);
}
run().finally(()=>{
  process.stderr.write=stderr;Date.now=clock;
  rmSync(root,{recursive:true,force:true});
}).then(()=>console.log('Lunda observed day retries, diagnostics and failure gates OK'))
  .catch(error=>{console.error(error);process.exitCode=1;});
