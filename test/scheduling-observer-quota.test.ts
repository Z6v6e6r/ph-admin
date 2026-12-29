import * as assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ServiceUnavailableException } from '@nestjs/common';
import type { ZavidovoSchedule } from '../src/integrations/viva/zavidovo-schedule';
import { LundaClub } from '../src/scheduling/lunda';
import { SimulationMonitor } from '../src/scheduling/simulation/monitor';
import { operationalDay } from '../src/scheduling/simulation/observed';
import { prepareSimulation, SimulationRegistry } from '../src/scheduling/simulation/registry';

const root=mkdtempSync(join(tmpdir(),'cup-observer-'));
const start=Date.parse('2030-01-08T06:00:00Z'), cursor='2030-01-08T05:10:00.001Z', next='2030-01-08T05:10:00.002Z';
const courts=Array.from({length:6},(_,i)=>({uid:'fixture-'+i,active:true}));
const mapping=new Map(courts.map((c,i)=>['court-'+(i+1),c.uid]));
const realNow=Date.now, realTimeout=global.setTimeout;
let now=start, serial=0;
const waits:number[]=[];
const frame=()=>({observations:[],snapshot:{checkedAt:new Date(now).toISOString(),
  slots:[],closures:[],offers:[],unverifiedCourts:[]}});
const quota=()=>Object.assign(new ServiceUnavailableException(),{lundaQueueBusy:true});

function fixture(complete=false) {
  now=start;
  waits.length=0;
  const calls:string[]=[], cursors:(string|null)[]=[];
  const cfg={admit:()=>{},list:()=>Response.json({result:{items:[],hasNext:false,nextCursor:cursor}}),
    day:()=>[] as {uid:string;status:string}[],date:operationalDay(now,7),delay:0};
  const transport:typeof fetch=async (target,init)=>{
    assert.equal(init?.method,'GET');
    const url=new URL(String(target)), op=url.pathname.split('/').pop()!;
    const uid=url.searchParams.get('uid');
    calls.push(uid ?? op);
    now+=150;
    if (op==='courts') return Response.json({result:courts});
    if (op==='changes') {
      cursors.push(url.searchParams.get('cursor'));
      return cfg.list();
    }
    if (op==='bookings') return Response.json({result:{items:cfg.day(),hasNext:false}});
    assert.equal(op,'load');
    now+=cfg.delay;
    return Response.json({result:{uid,status:'PAID',updatedAt:next,placeholder:false,customer:{name:'fixture'},
      slots:[{courtUid:courts[uid==='one'?0:5].uid,begin:cfg.date+'T12:00:00',duration:60}]}});
  };
  const club=new LundaClub('observe','fixture',mapping,'Zavidovo',async()=>cfg.admit(),transport);
  const binding=club.observationBinding, file=join(root,++serial+'.sqlite');
  prepareSimulation(file,binding);
  const registry=new SimulationRegistry(file,binding);
  const feed=()=>registry.feedState()!;
  registry.applyChanges({next:cursor,more:false,bookings:[]});
  const dates=feed().pending;
  assert.equal(dates.length,183);
  for (const date of complete ? dates : dates.slice(0,4)) registry.ingest(date,frame(),[],[]);
  const viva={simulationDay:async()=>{now+=500;return frame();}} as unknown as ZavidovoSchedule;
  const monitor=new SimulationMonitor(registry,viva,async()=>[],club);
  now+=30000;
  return {cfg,calls,cursors,feed,registry,monitor,file,binding};
}

async function slowDay(change=false) {
  const {cfg,calls,cursors,feed,monitor,registry}=fixture(true);
  try {
    await monitor.poll();
    const checked=feed().checked!;
    now=checked+29500;
    cfg.date=operationalDay(now,1);
    cfg.day=()=>[{uid:'one',status:'PAID'}];
    let deny=true;
    cfg.admit=()=>{
      if (deny && calls.at(-1)==='bookings') {
        deny=false;
        now=checked+29500+11203;
        cfg.delay=13406;
        throw quota();
      }
    };
    if (change) {
      // A caller joining this day must not wait for the following feed.
      // Let the feed reply on a later turn, after checking the join.
      const other=operationalDay(now,33);
      let joined=false;
      cfg.list=()=>{
        cfg.delay=0;
        return Response.json({result:{items:[{uid:'two',status:'PAID',updatedAt:next}],nextCursor:next,hasNext:false}});
      };
      const running=monitor.poll();
      registry.unavailable(other,now);
      const manual=monitor.refresh(cfg.date).then(()=>{joined=true;});
      const admit=cfg.admit;
      let joinedBeforeReply=false;
      cfg.admit=async()=>{
        admit();
        if (calls.at(-1)==='changes') {
          await new Promise(resolve=>setImmediate(resolve));
          joinedBeforeReply=joined;
        }
      };
      await Promise.all([running,manual]);
      assert.ok(joinedBeforeReply);
      assert.equal(feed().cursor,next);
      assert.deepEqual(feed().pending,[cfg.date,other]);
      assert.equal(feed().sweep,start);
      return;
    }
    await monitor.poll();
    const age=now-checked;
    assert.equal(age,29500+25559+500+150);
    cfg.day=()=>[];
    now=checked+60100; // The next regular tick would cross the recovery threshold.
    await monitor.poll();
    console.log('day retry, feed at ms',feed().checked!-checked,'pending',feed().pending.length);
    assert.equal(feed().sweep,start,'a recovered day must not requeue the whole season');
    assert.equal(feed().pending.length,0);
    assert.equal(cursors.length,2,'only one due feed read');
    assert.equal(feed().checked,checked+age,'read at the end of the delayed day');
    assert.deepEqual(waits,[500]);
  } finally { await monitor.close(); }
}

async function partialPage() {
  const {cfg,calls,cursors,feed,registry,monitor,file,binding}=fixture(true);
  const rows=['one','two'].map(uid=>({uid,status:'PAID',updatedAt:next}));
  cfg.list=()=>Response.json({result:{items:rows,hasNext:false,nextCursor:next}});
  const other=operationalDay(now,33);
  registry.unavailable(other,now);
  let denied=false;
  const during:ReturnType<typeof feed>[]=[];
  cfg.admit=()=>{
    if (!denied && calls.at(-1)==='one') { denied=true; throw quota(); }
    if (denied && cursors.length===1) during.push(feed());
  };
  try {
    await monitor.poll();
    assert.deepEqual(cursors,[cursor,cursor]);
    assert.ok(during.length);
    for (const before of during) {
      assert.equal(before.cursor,cursor);
      assert.equal(before.checked,start);
      assert.deepEqual(before.pending,[other]);
    }
    assert.deepEqual(calls.slice(0,7),['courts','changes','one','courts','changes','one','two']);
    assert.equal(feed().cursor,next);
    assert.equal(feed().sweep,start);
    assert.equal(feed().failed,false);
    assert.deepEqual(feed().pending,[other]);
    assert.deepEqual(waits,[500]);
  } finally { await monitor.close(); }
  const reopened=new SimulationRegistry(file,binding);
  try { assert.equal(reopened.feedState()!.cursor,next);assert.deepEqual(reopened.feedState()!.pending,[other]); }
  finally {reopened.close();}
}

async function failures() {
  for (const kind of ['repeat','pause','malformed','impostor','stale','oldDay','late','expired','midRead','failed']) {
    const {cfg,cursors,feed,registry,monitor}=fixture();
    const before=feed();
    if (kind==='oldDay') now+=86400000;
    if (kind==='stale') now+=31000;
    if (kind==='expired') now=start+59800;
    if (kind==='midRead') now=start+59300;
    if (kind==='failed') registry.feedFailure('DETAIL');
    let attempts=0;
    cfg.admit=()=>{
      attempts++;
      if (attempts===1) {
        if (kind==='late') now+=12000;
        if (kind==='impostor') throw Object.assign(Error('QUOTA_WAIT'),{lundaQueueBusy:true});
        throw quota();
      }
      if (kind==='repeat' && attempts===2) throw quota();
    };
    if (kind==='pause') cfg.list=()=>new Response(null,{status:429,headers:{'retry-after':'90'}});
    if (kind==='malformed') cfg.list=()=>Response.json({result:{items:[],hasNext:false,nextCursor:'invalid'}});
    try {
      if (kind==='pause') await assert.rejects(monitor.poll());
      else await monitor.poll();
      const state=feed();
      assert.equal(state.failed,kind!=='midRead',kind);
      assert.equal(state.cursor,cursor,kind);
      assert.equal(state.checked,kind==='midRead'?now-650:before.checked,kind);
      assert.ok(state.sweep!>before.sweep! && state.pending.length>=182,kind);
      const retried=['pause','repeat','malformed','midRead'].includes(kind);
      assert.deepEqual(waits.filter(ms=>ms!==125),retried || kind==='expired' ? [500] : [],kind);
      assert.equal(cursors.length,['pause','malformed','midRead'].includes(kind)?1:0,kind);
      if (kind==='pause') {
        assert.equal(state.reason,'LIMIT');
        now+=60000;
        await assert.rejects(monitor.poll());
        assert.equal(cursors.length,1);
      }
      if (kind==='malformed') assert.equal(state.reason,'CURSOR');
      if (kind==='repeat') {
        now+=10000;
        await monitor.poll();
        assert.equal(cursors.length,0,'second failure retains the longer delay');
        now+=10000;
        await monitor.poll();
        assert.equal(cursors.length,1);
        assert.equal(feed().failed,false);
        assert.ok(feed().pending.length>=180);
      }
    } finally { await monitor.close(); }
  }
}

async function stop() {
  const {cfg,calls,feed,monitor,file,binding}=fixture();
  const saved=feed();
  let stopped:Promise<void>|undefined;
  cfg.admit=()=>{
    realTimeout(()=>{stopped=monitor.close();},0);
    throw quota();
  };
  await monitor.poll();
  assert.ok(stopped);
  await stopped;
  assert.deepEqual(calls,[]);
  const reopened=new SimulationRegistry(file,binding);
  try { assert.deepEqual(reopened.feedState(),saved); }
  finally {reopened.close();}
}

async function run() {
  Date.now=()=>now;
  global.setTimeout=((fn:()=>void,ms:number)=>{
    waits.push(ms);
    now+=ms;
    return realTimeout(fn,0);
  }) as typeof setTimeout;
  try {
    await slowDay();
    await slowDay(true);
    await partialPage();
    await failures();
    await stop();
    console.log('scheduling-observer-quota: ok');
  } finally {
    Date.now=realNow;global.setTimeout=realTimeout;
    rmSync(root,{recursive:true,force:true});
  }
}
run().catch(error=>{console.error(error);process.exitCode=1;});
