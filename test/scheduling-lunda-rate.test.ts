import { createHash, createHmac } from 'node:crypto';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Link } from '../src/scheduling/mirror-journal';
import * as assert from 'node:assert/strict';
import { MongoServerError } from 'mongodb';
import { ServiceUnavailableException } from '@nestjs/common';
import { MongoSchedulingStore } from '../src/scheduling/scheduling.store';
import { LundaClub, classifyLundaFeedError } from '../src/scheduling/lunda';

// Two adjacent fully booked days. A 1 ms list skew still requires fresh
// lookups by both identifiers, including every row of yesterday's padding.
async function denseDay(ids:string[], scenario?:{total:number;prior:number;early:boolean;today?:boolean;latency?:number;lateTail?:boolean;large?:'initial'|'expired'|'control'|'slowViva'|'standard';seed?:number;skew?:'timer'|'quota'}) {
  const station=ids.length===7 ? 'Lyubertsy' : 'Piter';
  const mirror=station==='Lyubertsy' ? LundaClub.lyubertsyMirror : LundaClub.piterMirror;
  const size=scenario?.total ?? 67, padding=scenario?.prior ?? 38;
  const dir=mkdtempSync(join(realpathSync(tmpdir()),'mirror-quota-'));
  const now=Date.now,timer=global.setTimeout;
  let at=Date.parse(scenario?.today?'2031-01-01T15:15:00+03:00':'2030-12-30T06:00:00Z');
  const current='2031-01-01',prior='2030-12-31';
  const rows=Array.from({length:size},(_,i)=>{
    const start=Date.parse(i<padding?prior:current)+(7+Math.floor(i/ids.length))*3600000;
    const iso=(n:number)=>new Date(n).toISOString().slice(0,19);
    const begin=iso(start);
    return {uid:'local-'+i,externalId:'paired-'+i,updatedAt:new Date(at).toISOString(),
      status:'NOT_PAID',totalPrice:0,payedSum:0,placeholder:true,customer:null,cancellation:null,
      forSplitGame:false,extraServices:[],payments:[],begin,end:iso(start+3600000),
      slots:[{courtUid:ids[i%ids.length],begin,duration:60}]};
  });
  // Six previous-day cancellations and one on the day being compared.
  const removed=scenario?.today?7:0;
  for(let i=0;i<removed;i++) rows.push({...rows[i===6?padding:i],
    uid:'local-'+(size+i),externalId:'paired-'+(size+i),status:'CANCELLED'});
  const calls:number[]=[],grants:number[]=[],seen=new Set<string>();
  let deny=false,throttle=false,pause=0,reconcile=false,slow=false,reverse=false;
  const timers:{until:number;fn:()=>void}[]=[];
  let tick=false,lease=0,collisions=0;
  let seed=scenario?.seed ?? 111;
  function vary(range:number) {
    seed=(1664525*seed+1013904223)>>>0;
    return Math.floor(seed*range/4294967296);
  }
  // Advance virtual time only after all pending promise reactions. Overlapping
  // quota and HTTP waits must elapse together, including out-of-order replies.
  function schedule(fn:()=>void,delay:number) {
    timers.push({until:at+delay,fn});
    if (tick) return;
    tick=true;
    setImmediate(function step(){
      const event=timers.sort((a,b)=>a.until-b.until).shift()!;
      at=Math.max(at,event.until);
      event.fn();
      if (timers.length) setImmediate(step);
      else tick=false;
    });
  }
  const wait=(ms:number)=>new Promise<void>(resolve=>schedule(resolve,ms));
  let live=0,peak=0,duplicate=false,deniedGrant=-1;
  let fail:'http'|'invalid'|'transientFirst'|'deniedFirst'|undefined;
  try {
    Date.now=()=>at;
    // Simulate an early timer after a delayed quota response. Transport
    // and grant durations themselves still advance by their full amount.
    global.setTimeout=((fn:()=>void,delay:number)=>schedule(fn,
      scenario?.skew==='timer' ? delay+vary(6) : scenario?.early && grants.length>65 ? Math.max(1,delay-2) : delay)) as unknown as typeof setTimeout;
    const client=mirror('fixture-p',ids,async (name,until)=>{
      assert.equal(name,station);
      if(until){pause=until;return;}
      if(deny || grants.length===deniedGrant)throw new Error('grant refused');
      grants.push(at);
      if(scenario?.skew) {
        // The store samples the clock after async lock lookup. An early
        // request pays for a refused round trip and a 65 ms retry.
        const ms=scenario.skew==='quota' ? 85 : 45;
        const lag=vary(scenario.skew==='quota' ? 3 : 1);
        if(lag) await wait(lag);
        while(at<lease){collisions++;await wait(ms+65);}
        lease=at+125;
        await wait(ms+vary(8));
        return;
      }
      // The admission round trip varies. A late reply cannot buy a burst.
      await wait(reverse ? 155 : grants.length%13===0 ? 175 : 70);
    },async (target,init)=>{
      assert.equal(init?.method,'GET');
      calls.push(at);
      peak=Math.max(peak,++live);
      const url=new URL(String(target)),name=url.pathname.split('/').pop();
      const first=url.searchParams.get('uid')==='local-0';
      const tail=scenario?.lateTail && url.searchParams.get('externalId')==='paired-0';
      try { await wait(tail || slow && name==='load' ? 3300 : scenario?.skew ? 42+vary(37)+(vary(100)<2?200:0) : scenario ? (scenario.latency ?? 155) : first ? 380 : reverse ? 30 : 115); }
      finally { live--; }
      if(name==='courts')return Response.json({result:ids.map((uid,i)=>({uid,active:true,number:i+1,name:station==='Lyubertsy' && i===6 ? 'Корт №7 сингл' : 'Корт №'+(i+1)}))});
      if(name==='bookings')return Response.json({result:{hasNext:false,
        items:(duplicate ? [...rows,rows[2]] : scenario ? [...rows].reverse() : rows).map(r=>({...r,updatedAt:r.status==='CANCELLED'?r.updatedAt:new Date(Date.parse(r.updatedAt)+1).toISOString()}))}});
      assert.equal(name,'load');
      if(fail==='transientFirst' || fail==='deniedFirst') {
        return new Response(null,{status:first===(fail==='transientFirst') ? 403 : 503});
      }
      if(fail && url.searchParams.get('uid')==='local-1') {
        return new Response(new ReadableStream({cancel:()=>wait(550)}),
          {status:fail==='http'?403:200,headers:{'content-type':'text/plain'}});
      }
      if(reconcile && url.searchParams.get('externalId')==='paired-1')
        return Response.json({result:{...rows[1],payedSum:1}});
      if(throttle)return new Response(null,{status:429,headers:{'retry-after':first?'60':'90'}});
      if(url.searchParams.has('externalId')) {
        const id=url.searchParams.get('externalId')!.slice(7);
        assert(seen.has('?uid=local-'+id));
      }
      seen.add(url.search);
      return Response.json({result:rows.find(r=>url.searchParams.get('uid')===r.uid ||
        url.searchParams.get('externalId')===r.externalId)});
    },scenario ? join(dir,'inbox') : undefined);
    if (scenario) {
      const mac=(data:unknown)=>createHmac('sha256','fixture-p').update(JSON.stringify(data)).digest('hex');
      const binding=mac([station,'https://partner-api.lundapadel.app/v1/',ids.map((u,i)=>['court-'+(i+1),u]).sort()]);
      const links:Link[]=rows.slice(padding,size).map(({uid,externalId},i)=>({
        source:'VIVA',key:'f'.repeat(64),origin:externalId,remote:uid,attempt:'test',revision:1,
        slot:{date:current,courtId:'court-'+((i+padding)%ids.length+1),startMinute:(7+Math.floor((i+padding)/ids.length))*60,durationMinutes:60},
        proof:mac([station.toLowerCase()+'-placeholder-v1',binding,uid,externalId,null,null])
      }));
      const started=at;
      const vivaMs=scenario.large==='slowViva'?7200:2800;
      at+=vivaMs;
      if (scenario.lateTail) {
        await assert.rejects(client.frame(current),e=>classifyLundaFeedError(e).reason==='READ_WINDOW');
        assert.equal(seen.size,2*size,'last response crossed the deadline');
        assert.equal(peak,1,'small pages stay sequential');
        assert(!live && !timers.length);
        return;
      }
      const initial=scenario.large && scenario.large!=='control' ? started : undefined;
      const read=()=>client.frame(current,undefined,undefined,initial);
      if (scenario.large && scenario.large!=='initial') {
        await assert.rejects(read(),e=>classifyLundaFeedError(e).reason==='READ_WINDOW');
        const bound=scenario.large==='expired' ? 26000 : scenario.large==='slowViva' ? 29000-vivaMs : 22000;
        assert(at-started-vivaMs>=bound && at-started-vivaMs<bound+500);
        assert(!live && !timers.length);
        return;
      }
      const frame=await read();
      assert.deepEqual(frame.bookings.filter(b=>!b.cancelled).map(b=>b.slots[0].courtId),
        links.map(l=>l.slot!.courtId).reverse());
      assert.equal(frame.bookings.length,links.length+removed);
      if(scenario.large) assert(at-started-vivaMs>=22000 && at-started-vivaMs<26000);
      else assert(at-started-vivaMs<22000);
      if(scenario.skew) assert.equal(collisions,0,'no early quota calls while reading a dense page');
      assert.equal(seen.size,2*size+removed,'both lookups on each hold and one per cancellation');
      assert.equal(calls.length,2*size+removed+2);
      if(scenario.today) {
        const live=links.filter(l=>l.slot!.startMinute>=15*60);
        assert.equal(live.length,4);
        for(const link of live) assert.equal(await frame.currentHold(link),true,'live holds must still be fresh');
        links.length=0;
      }
      links.sort((a,b)=>frame.compareAt(a)-frame.compareAt(b));
      for (const link of links) assert(await frame.currentHold(link) ?? await client.verify(link,true));
      assert(at-started<30000,'full reconciliation must fit the original freshness window');
      if(scenario.skew) assert.equal(collisions,0,'no early quota calls after the page either');
      assert.equal(grants.length,calls.length);
      for (const times of [grants,calls]) assert(times.slice(1).every((t,i)=>t-times[i]>=125));
      // A 30 ms response completes before the next permitted dispatch.
      if(scenario.skew) assert(peak>0 && peak<=2);
      else assert.equal(peak,scenario.latency===30 ? 1 : 2);
      assert(live===0 && !timers.length);
      // The order hint must not hide a changed previous-day placeholder.
      reconcile=true;
      await assert.rejects(client.frame(current));
      assert(!live && !timers.length);
      return;
    }
    for(reverse of [false,true]) {
      peak=0;seen.clear();grants.length=0;calls.length=0;
      const started=at;
      assert.equal((await client.frame(current)).bookings.length,29);
      assert(at-started<22000);
      assert.equal(seen.size,134);
      assert.equal(calls.length,136);
      assert.equal(grants.length,calls.length);
      for(const times of [grants,calls]){
        assert(times.slice(1).every((t,i)=>t-times[i]>=125));
        assert(times.every(t=>times.filter(u=>u>=t && u<t+1000).length<=8));
      }
      assert(live===0 && peak===2 && !timers.length);
    }
    reverse=false;
    deny=true;
    await assert.rejects(client.frame(current));
    assert.equal(calls.length,136);
    deny=false;duplicate=true;
    await assert.rejects(client.frame(current));
    assert.equal(calls.length,138,'reject duplicate UID before any detail');
    duplicate=false;reconcile=true;
    await assert.rejects(client.frame(current));
    assert(!live && !timers.length && calls.length<150);
    reconcile=false;
    for (fail of ['http','invalid'] as const) {
      const before:number=calls.length;
      await assert.rejects(client.frame(current),e=>classifyLundaFeedError(e).reason===
        (fail==='http'?'HTTP_403':'RESPONSE'));
      assert.equal(calls.length,before+4,'close before waiting on the failed response body');
      assert(!live && !timers.length);
    }
    for(fail of ['transientFirst','deniedFirst'] as const) {
      const before:number=calls.length;
      await assert.rejects(client.frame(current),e=>classifyLundaFeedError(e).reason==='HTTP_403');
      assert.equal(calls.length,before+4,'a denial vetoes the transient error in either order');
      assert(!live && !timers.length);
    }
    fail=undefined;
    const beforeDeny:number=calls.length;
    deniedGrant=grants.length+3;
    await assert.rejects(client.frame(current));
    assert.equal(calls.length,beforeDeny+3,'second grant refused while first GET is in flight');
    assert(!live && !timers.length);
    deniedGrant=-1;
    slow=true;
    await assert.rejects(client.frame(current),e=>classifyLundaFeedError(e).reason==='READ_WINDOW');
    assert(!live && !timers.length);
    slow=false;throttle=true;
    const prior=calls.length;
    await assert.rejects(client.frame(current));
    assert.equal(calls.length,prior+4,'both in flight, no additional dispatch after rejection');
    assert(pause>at+88000 && !live && !timers.length);
    const count=calls.length;
    await assert.rejects(client.frame(current));
    assert.equal(calls.length,count);
  } finally {Date.now=now;global.setTimeout=timer;rmSync(dir,{recursive:true,force:true});}
}

async function run() {
  type Row={expiresAt:Date;lundaRevision?:string;lundaQueue?:{id:string;until:Date}[]};
  const locks=new Map<string,Row>(),granted:number[]=[];
  const key='lunda-rate/Zavidovo';
  const sleep=(ms:number)=>new Promise(resolve=>setTimeout(resolve,ms));
  const leases:number[]=[],expiry:number[]=[],admitted:number[]=[];
  let offline=false,network=0,delayAck=0,extend=0;
  // Simulate unique _id, CAS, and legacy updates which know only expiresAt.
  const collection={
    async findOneAndUpdate(filter:any,patch:any) {
      const now=+filter.expiresAt.$lte;
      if (+(locks.get(filter._id)?.expiresAt??0)>now) throw new MongoServerError({code:11000,message:'busy'});
      locks.set(filter._id,patch.$set);
      return patch.$set;
    },
    async updateOne(filter:any,patch:any,opts:any) {
      const prior=locks.get(filter._id);
      if (patch.$max) {
        locks.set(filter._id,{...prior,expiresAt:new Date(Math.max(+(prior?.expiresAt??0),+patch.$max.expiresAt))});
        return;
      }
      if (extend && prior) {
        prior.expiresAt=new Date(extend);
        extend=0;
      }
      if (prior && opts.upsert) throw new MongoServerError({code:11000,message:'busy'});
      if (!opts.upsert && (!prior || +filter.expiresAt!==+prior.expiresAt ||
          filter.lundaRevision!==(prior.lundaRevision??null))) return {matchedCount:0};
      const next=patch.$set;
      locks.set(filter._id,next);
      if (!prior || +next.expiresAt!==+prior.expiresAt) {
        const sent=Date.now();
        leases.push(+next.expiresAt-sent);
        granted.push(sent);
        expiry.push(+next.expiresAt);
        if (delayAck) { const lag=delayAck;delayAck=0;await sleep(lag); }
      }
      return prior ? {matchedCount:1} : {upsertedCount:1};
    },
    async findOne(filter:any) {
      if (offline) throw Error('unavailable');
      return structuredClone(locks.get(filter._id)??null);
    }
  };
  const instance=()=>{
    const store=new MongoSchedulingStore();
    Object.defineProperty(store,'locks',{value:async()=>collection});
    return async(station:string,pause?:number)=>{
      await store.governLunda(station,pause);
      if (station==='Zavidovo' && !pause) admitted.push(Date.now());
    };
  };
  const one=instance(),two=instance();
  await Promise.all([one('Zavidovo'),two('Zavidovo'),one('Zavidovo'),two('Zavidovo')]);
  assert.equal(granted.length,4);
  const order:number[]=[];
  const stream=async(govern:typeof one,n:number)=>{
    for(let i=0;i<5;i++){
      await govern('Zavidovo');
      order.push(n);
    }
  };
  await Promise.all([stream(one,1),stream(two,2)]);
  assert.deepEqual(order,[1,2,1,2,1,2,1,2,1,2]);
  assert(expiry.slice(1).every((t,i)=>t-expiry[i]>=200));
  assert.deepEqual(locks.get(key)?.lundaQueue,[]);
  // An abandoned ticket cannot strand the live worker.
  locks.set(key,{expiresAt:new Date(0),lundaQueue:[{id:'gone',until:new Date(Date.now()+60)}]});
  const until=+locks.get(key)!.lundaQueue![0].until;
  await one('Zavidovo');
  assert(granted.at(-1)!>=until);
  delayAck=90;
  const beforeLag=granted.length;
  await two('Zavidovo');
  assert.equal(granted.length,beforeLag+1,'moderately late acknowledgement still usable');
  delayAck=180;
  const count=granted.length;
  await one('Zavidovo');
  assert.equal(granted.length,count+2,'discard late grant');
  assert(leases.at(-2)!<=200 && leases.at(-1)!>350,'only a new reservation may extend the window');
  delayAck=248;
  await one('Zavidovo');
  assert.equal(granted.length,count+3,'accept measured lag with a longer reservation');
  assert(+locks.get(key)!.expiresAt-Date.now()>=50);
  // A normal peer must still wait for the extended reservation.
  const gate=+locks.get(key)!.expiresAt;
  await two('Zavidovo');
  assert(granted.at(-1)!>=gate);
  assert(leases.at(-1)!<=200);
  delayAck=380;
  const beforeStale=granted.length;
  await one('Zavidovo');
  assert.equal(granted.length,beforeStale+2,'stale even in slow mode');
  assert(admitted.every(t=>admitted.filter(a=>a>=t && a<t+1000).length<=6));
  const held=two('Zavidovo');
  await sleep(20);
  assert.equal(locks.get(key)?.lundaQueue?.length,1);
  const pause=Date.now()+10000;
  await one('Zavidovo',pause);
  await assert.rejects(held,(e:any)=>e.lundaPauseUntil===pause);
  assert.equal(granted.length,beforeStale+2);
  await sleep(5050);
  locks.clear();
  await one('Zavidovo');
  assert(leases.at(-1)!<=200,'recover normal pacing after storage recovers');
  const afterRecovery=granted.length;
  // A legacy writer extends the gate after findOne, before updateOne.
  locks.set(key,{expiresAt:new Date(0)});
  const extension=Date.now()+10000;
  extend=extension;
  await assert.rejects(one('Zavidovo'),(e:any)=>e.lundaPauseUntil===extension);
  assert.equal(granted.length,afterRecovery);
  locks.clear();
  // The three dedicated keys have distinct lanes. All three transports must
  // be in flight before any of the simulated responses can complete.
  const calls:string[]=[];
  let resume!:()=>void;
  const barrier=new Promise<void>(resolve=>{resume=resolve;});
  const read=(name:string)=>async()=>{
    calls.push(name);
    if(calls.length===3) resume();
    await barrier;
    return new Response(null,{status:429,headers:{'retry-after':'90'}});
  };
  const ids=Array.from({length:10},(_,i)=>'id-'+i);
  // Pin only synthetic catalogues in this test process.
  const l=require('../src/scheduling/lyubertsy-catalog'),p=require('../src/scheduling/piter-catalog');
  const priorL=l.lyubertsyCatalogDigest,priorP=p.piterCatalogDigest;
  const digest=(n:number)=>createHash('sha256').update(JSON.stringify(ids.slice(0,n))).digest('hex');
  l.lyubertsyCatalogDigest=digest(7);p.piterCatalogDigest=digest(10);
  let expired=false;
  const timeout=setTimeout(()=>{expired=true;resume();},2000);
  try {
    const clients=[
      LundaClub.zavidovoMirror('fixture-z',ids.slice(0,6),one,read('Zavidovo')),
      LundaClub.lyubertsyMirror('fixture-l',ids.slice(0,7),two,read('Lyubertsy')),
      LundaClub.piterMirror('fixture-p',ids,one,read('Piter'))
    ];
    await Promise.all(clients.map(client=>assert.rejects(client.changes(),
      e=>classifyLundaFeedError(e).reason==='HTTP_429')));
    assert(!expired,'three independent in-flight requests');
    await denseDay(ids);
    await denseDay(ids,{total:67,prior:23,early:false});
    await denseDay(ids,{total:73,prior:44,early:true});
    await denseDay(ids,{total:67,prior:23,early:true,latency:30});
    await denseDay(ids,{total:73,prior:44,early:false,skew:'timer'});
    await denseDay(ids,{total:73,prior:44,early:true,skew:'quota'});
    await denseDay(ids,{total:39,prior:20,early:false,latency:180,lateTail:true});
    await denseDay(ids,{total:84,prior:44,early:true,skew:'quota',large:'initial',today:true});
    // Piter 31 Dec + 1 Jan. Check all 84 rows and all 40 current holds.
    await denseDay(ids,{total:84,prior:44,early:true,skew:'quota',large:'initial'});
    await denseDay(ids,{total:84,prior:44,early:false,skew:'timer',large:'initial'});
    await denseDay(ids,{total:84,prior:44,early:true,skew:'quota',large:'control'});
    await denseDay(ids,{total:84,prior:44,early:true,skew:'quota',large:'slowViva'});
    await denseDay(ids,{total:100,prior:60,early:false,skew:'timer',large:'expired'});
    // Lyubertsy 4–5 Jan: previous day padding plus 29 current holds.
    const seven=ids.slice(0,7);
    await denseDay(seven,{total:84,prior:44,early:true,skew:'quota',large:'standard'});
    await denseDay(seven,{total:61,prior:32,early:false});
    await denseDay(seven,{total:67,prior:38,early:true,skew:'quota'});
    await denseDay(seven,{total:73,prior:44,early:false,skew:'timer'});
    // A delayed last quota grant must still pace the first no-op verification.
    await denseDay(seven,{total:67,prior:38,early:true,skew:'timer',seed:474100142});
    await denseDay(seven,{total:39,prior:20,early:false,latency:180,lateTail:true});
    await denseDay(seven); // duplicate rows, quota denial, 429, partial and late responses
    assert.deepEqual(calls.sort(),['Lyubertsy','Piter','Zavidovo']);
    assert.deepEqual([...locks.keys()].sort(),calls.map(name=>'lunda-rate/'+name));
    for(const name of calls) assert(+locks.get('lunda-rate/'+name)!.expiresAt>Date.now()+80000);
  } finally {
    clearTimeout(timeout);
    l.lyubertsyCatalogDigest=priorL;p.piterCatalogDigest=priorP;
  }
  locks.clear();
  await one('Zavidovo',Date.now()+90000);
  await Promise.all([one('Piter'),two('Lyubertsy')]);
  assert(+locks.get(key)!.expiresAt>Date.now()+80000);
  locks.clear();
  const other=Date.now();
  await two('Lyubertsy');
  assert(+locks.get('lunda-rate/Lyubertsy')!.expiresAt>=other+125);
  assert(+locks.get('lunda-rate/Lyubertsy')!.expiresAt<=Date.now()+125);

  const courts=['a','b','c','d','e','f'];
  const club=(govern:typeof one, retry:string, status=429)=>LundaClub.zavidovoMirror('fixture',courts,
    govern,async(_url,init)=>{
      assert.equal(init?.method,'GET');
      network++;
      return new Response(null,{status,headers:{'retry-after':retry}});
    });
  locks.set(key,{expiresAt:new Date(0),lundaQueue:Array.from({length:8},(_,i)=>
    ({id:String(i),until:new Date(Date.now()+1200)}))});
  const warn=console.warn;
  const logs:string[]=[];
  try {
    console.warn=line=>logs.push(line);
    await assert.rejects(club(two,'90').changes(),e=>classifyLundaFeedError(e).reason==='QUOTA_WAIT');
  } finally {console.warn=warn;}
  assert.equal(logs.length,1);
  assert(logs[0].startsWith('LUNDA_QUOTA '));
  const diagnostic=JSON.parse(logs[0].slice('LUNDA_QUOTA '.length));
  assert.equal(diagnostic.depth,8);
  assert.deepEqual(Object.keys(diagnostic).sort(),['collisions','depth','discarded','elapsedMs','event','maxAckMs']);
  assert.equal(network,0);
  locks.clear();
  const reader=club(one,'90'),peer=club(two,'90');
  const start=Date.now();
  await assert.rejects(reader.changes(),e=>classifyLundaFeedError(e).reason==='HTTP_429');
  assert(reader.pauseUntil()>=start+90000);
  await one('Zavidovo',start+5000);
  await assert.rejects(peer.changes(),e=>classifyLundaFeedError(e).reason==='COOLDOWN');
  assert.equal(reader.pauseUntil(),peer.pauseUntil());
  await assert.rejects(peer.changes(),e=>classifyLundaFeedError(e).reason==='COOLDOWN');
  assert.equal(network,1);
  offline=true;
  await assert.rejects(club(two,'90').changes(),e=>
    e instanceof ServiceUnavailableException && !classifyLundaFeedError(e).retryable);
  assert.equal(network,1);
  offline=false;
  for (const [retry,status,min] of [['invalid',429,60000],['90',503,90000],
    [new Date(Date.now()+105000).toUTCString(),429,100000]] as const) {
    locks.clear();
    const local=club(one,retry,status),before=Date.now();
    await assert.rejects(local.changes(),e=>classifyLundaFeedError(e).reason==='HTTP_'+status);
    assert(local.pauseUntil()>=before+min);
    assert.equal(+locks.get(key)!.expiresAt,local.pauseUntil());
  }
}
run().then(()=>console.log('Shared quota, concurrent grants, cooldown, Retry-After and storage failure OK'))
  .catch(error=>{console.error(error);process.exitCode=1;});
