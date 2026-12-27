import * as assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { symlinkSync, existsSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { VivaSlot } from '../src/integrations/viva/zavidovo-schedule';
import { LundaClub } from '../src/scheduling/lunda';
import { openMirrorJournal, prepareMirrorJournal, type Link } from '../src/scheduling/mirror-journal';
import { MongoSchedulingStore } from '../src/scheduling/scheduling.store';
import type { ScheduleOccurrence } from '../src/scheduling/scheduling.types';
import { testZavidovoGap, type GapPermit } from '../src/scheduling/zavidovo-gap';

const dir=mkdtempSync(join(realpathSync(tmpdir()),'gap-'));
const realNow=Date.now, realFetch=global.fetch;
let clock=Date.parse('2026-12-27T23:00:00+03:00');
const stamp=()=>new Date(clock).toISOString();
const courts=['first','second','third','fourth','fifth','sixth'];
const apiKey='fixture-only', sourceKey='b'.repeat(64), courtId='court-1';
const gaps=[
  {date:'2026-12-28',courtId,startMinute:1080,durationMinutes:60},
  {date:'2026-12-29',courtId,startMinute:720,durationMinutes:120},
  {date:'2026-12-30',courtId,startMinute:720,durationMinutes:120},
  {date:'2026-12-30',courtId,startMinute:1020,durationMinutes:120}
];
const reply=(result:unknown,status=200)=>Response.json({result},{status});

function fixture(fault='',desired=gaps[0]) {
  const {date,startMinute,durationMinutes}=desired;
  const settings={mode:'ZAVIDOVO_SINGLE_GAP' as const,file:join(dir,randomUUID()),apiKey,courts};
  let locked=false, reads=0, lists=0, writes=0, accepted=0, approved=true;
  const store=Object.assign(new MongoSchedulingStore(),{
    async withDayLocks<T>(keys:string[],fn:()=>Promise<T>){
      assert.deepEqual(keys,['Zavidovo:'+date]);
      locked=true;
      try { return await fn(); } finally { locked=false; }
    },
    async governLunda(){clock+=160;},
    async listByDay(){
      return locked && fault==='cup'?[{...desired,stationId:'Zavidovo',status:'CONFIRMED'} as ScheduleOccurrence]:[];
    }
  });
  const slot:VivaSlot={courtId,startMinute,durationMinutes,kind:'rental'};
  const viva={async simulationDay(d:string){
    reads++;
    assert.equal(d,date);
    if (locked && fault==='slow') clock+=7500;
    const cancelled=(locked && fault==='cancelled') || (writes && fault==='late cancellation');
    const key=locked && fault==='replacement'?'d'.repeat(64):sourceKey;
    const active=cancelled?null:locked && fault==='moved'?{...slot,startMinute:startMinute-30}:slot;
    const extra=fault==='overlap'?[slot]:[];
    return {observations:[{key,slot:active}],snapshot:{
      slots:active?[active,...extra]:[],closures:fault==='closed'?[slot]:fault==='unavailable'?null:[],
      checkedAt:fault==='stale'?new Date(clock-1000).toISOString():stamp(),offers:[],
      unverifiedCourts:fault==='unverified'?[courtId]:[]
    }};
  }};
  let own:any;
  const foreign={uid:'foreign',updatedAt:stamp(),status:'NOT_PAID',placeholder:true,customer:null,
    payedSum:0,payments:[],forSplitGame:false,slots:[{courtUid:courts[0],
      begin:date+'T'+startMinute/60+':00:00',duration:durationMinutes}]};
  const transport:typeof fetch=async (target,init)=>{
    const u=new URL(String(target)), op=u.pathname.split('/').pop();
    assert.equal(u.origin,'https://partner-api.lundapadel.app');
    if (init?.method==='GET') {
      if (op==='courts') return reply(courts.map((uid,i)=>({uid,number:i+1,
        name:i===5?'Сингл корт №1':'Корт №'+(i+1),active:!(locked && fault==='catalogue' && i===0)})));
      if (op==='bookings') {
        lists++;
        if (fault==='offline') throw Error('unavailable');
        const occupied=(locked && fault==='occupied') || (writes && fault==='late overlap');
        const items=occupied?[foreign]:[];
        return reply({items:own && fault!=='not listed'?[...items,own]:items,hasNext:false});
      }
      assert.equal(op,'load');
      if (u.searchParams.get('uid')===foreign.uid) return reply(foreign);
      if (own && (u.searchParams.get('uid')===own.uid || u.searchParams.get('externalId')===own.externalId))
        return reply(own);
      return reply({},404);
    }
    writes++;
    assert.equal(locked,true);
    assert.equal(init?.method,'POST');
    assert.equal(op,'create');
    assert.equal(snapshot().pending?.phase,'SENT');
    const {parameters:p}=JSON.parse(String(init?.body));
    assert.deepEqual(p,{externalId:p.externalId,placeholder:true,slots:foreign.slots,extraServices:[],payments:[]});
    accepted++;
    own={...foreign,...p,uid:'own',updatedAt:stamp(),cancellation:null,totalPrice:0,slotsPriceAdjustment:0};
    if (fault==='lost') throw Error('lost receipt');
    if (fault==='paid') own.totalPrice=1;
    return reply(own);
  };
  const binding=LundaClub.zavidovoMirror(apiKey,courts,store.governLunda,transport).binding;
  const journal=()=>openMirrorJournal(settings.file,binding);
  function snapshot() {
    const j=journal();
    try {return j.snapshot();} finally {j.close();}
  }
  const link:Link={source:'VIVA',key:fault==='prior source'?sourceKey:'a'.repeat(64),
    slot:fault==='journal overlap'?desired:{...desired,startMinute:660,durationMinutes:60},
    origin:randomUUID(),attempt:randomUUID(),revision:1};
  if (fault!=='missing journal') {
    prepareMirrorJournal(settings.file,binding);
    const j=journal();
    try {
      j.append(0,'SENT',link);
      if (fault!=='pending') {
        const ack={...link,remote:'unrelated',proof:'a'.repeat(64)};
        j.append(1,'ACK',ack);
        j.append(2,'SYNCED',ack);
      }
    } finally {j.close();}
  }
  const permit:GapPermit={target:'LUNDA',action:'BLOCK',sourceKey,desired,binding,journalSeq:3,expiresAt:clock+60000};
  const authorize=(op:GapPermit)=>{
    assert(Object.isFrozen(op) && Object.isFrozen(op.desired));
    if (locked && fault==='revoked') approved=false;
    if (locked && fault==='late revoke' && snapshot().pending) approved=false;
    if (locked && fault==='journal race') {
      const j=journal();
      try {j.append(3,'SENT',{...link,attempt:randomUUID()});} finally {j.close();}
    }
    return approved;
  };
  return {
    settings,permit,snapshot,run:(p=permit,phase:'PREFLIGHT'|'BLOCK'|'VERIFY'='BLOCK')=>
      testZavidovoGap(settings,{viva,store,transport,authorize},p,phase),
    corrupt:()=>{own.customer={name:'fixture',phone:'fixture'};},
    counts:()=>({reads,lists,writes,accepted})
  };
}

async function main(){
  Date.now=()=>clock;
  global.fetch=async()=>{throw Error('offline');};
  const dry=fixture();
  assert.equal(await dry.run(dry.permit,'PREFLIGHT'),'READY');
  assert.equal(await dry.run(dry.permit,'VERIFY'),'REVIEW');
  assert.equal(dry.counts().writes,0);
  assert.equal(dry.snapshot().seq,3);
  assert.equal(await dry.run(),'SYNCED');
  assert.equal(await dry.run(dry.permit,'VERIFY'),'REVIEW');
  assert.equal(await dry.run({...dry.permit,journalSeq:6},'VERIFY'),'CURRENT');
  assert.equal(dry.snapshot().seq,6);
  assert.equal(dry.counts().writes,1);
  for (const gap of gaps) {
    const f=fixture('',gap);
    const prior=f.snapshot().links[0];
    assert.equal(await f.run(),'SYNCED');
    assert.deepEqual(f.counts(),{reads:3,lists:3,writes:1,accepted:1});
    const {seq,pending,links}=f.snapshot();
    assert.equal(seq,6);
    assert.equal(pending,undefined);
    assert.equal(links.length,2);
    assert.deepEqual(links.find(item=>item.key===prior.key),prior);
    assert.deepEqual(links.find(item=>item.key===sourceKey)?.slot,gap);
    assert.equal(await f.run(),'CURRENT');
    f.corrupt();
    assert.equal(await f.run(),'REVIEW');
    assert.equal(f.counts().writes,1);
    assert.equal(f.snapshot().seq,6);
  }
  const f=fixture(), valid=f.permit;
  for (const patch of [{date:'2026-12-31'},{date:'2026-12-29'},{courtId:'court-2'},{durationMinutes:120},
    {startMinute:1050},{durationMinutes:'60'},{extra:true}]) {
    assert.equal(await f.run({...valid,desired:{...valid.desired,...patch}} as GapPermit),'REVIEW');
  }
  for (const patch of [{previous:valid.desired},{action:'REMOVE'},{action:'MOVE'},{target:'VIVA'},
    {expiresAt:clock},{expiresAt:clock+300001},{binding:'1'.repeat(64)},{journalSeq:2},{sourceKey:'bad'}])
    assert.equal(await f.run({...valid,...patch} as GapPermit),'REVIEW');
  Object.assign(f.settings,{mode:'ZAVIDOVO_MIRROR'});
  assert.equal(await f.run(),'REVIEW');
  assert.equal(f.counts().reads,0);
  assert.equal(f.counts().writes,0);
  for (const fault of ['pending','cancelled','moved','replacement','unverified','offline','overlap','stale',
    'unavailable','closed','cup','slow','occupied','catalogue','revoked','prior source','journal overlap',
    'missing journal','journal race']) {
    const g=fixture(fault);
    const state=await g.run();
    assert.equal(state,fault==='pending'||fault==='journal race'?'UNKNOWN':'REVIEW',fault);
    assert.equal(g.counts().writes,0,fault);
  }
  for (const fault of ['lost','paid','late overlap','late cancellation','not listed']) {
    const g=fixture(fault);
    assert.equal(await g.run(),'UNKNOWN',fault);
    assert.equal(g.snapshot().pending?.phase,'SENT');
    assert.equal(await g.run(),'UNKNOWN',fault);
    assert.equal(g.counts().writes,1,fault);
  }
  const revoked=fixture('late revoke');
  assert.equal(await revoked.run(),'UNKNOWN');
  assert.equal(revoked.snapshot().pending?.phase,'SENT');
  assert.equal(revoked.counts().writes,0);
  // Even a future change in the common reconciler may not switch endpoint or payload.
  const restore=LundaClub.zavidovoMirror;
  for (const change of ['route','body','replay']) {
    const probe=fixture();
    LundaClub.zavidovoMirror=(key,uids,govern,send)=>restore(key,uids,govern,async(target,init)=>{
      if (init?.method!=='POST') return send(target,init);
      if (change==='route') return send(String(target).replace('/create','/update'),init);
      if (change==='body') return send(target,{...init,body:'{"parameters":{"payments":[1]}}'});
      await send(target,init);
      return send(target,init);
    });
    try {
      assert.equal(await probe.run(),'UNKNOWN');
      assert.equal(probe.snapshot().pending?.phase,'SENT');
      assert.equal(probe.counts().writes,change==='replay'?1:0);
    } finally {LundaClub.zavidovoMirror=restore;}
  }
  const link=fixture();
  const actual=link.settings.file;
  const alias=join(dir,randomUUID());
  symlinkSync(actual,alias);
  link.settings.file=alias;
  assert.equal(await link.run(),'REVIEW');
  assert.equal(link.counts().reads,0);
  assert.equal(link.counts().writes,0);
  const missing=fixture('missing journal');
  assert.equal(await missing.run(),'REVIEW');
  assert(!existsSync(missing.settings.file));
  const ro=openMirrorJournal(actual,link.permit.binding,'ro');
  try {
    const prior=ro.snapshot().links[0];
    assert.throws(()=>ro.append(3,'SENT',{...prior,attempt:randomUUID()}));
    assert.equal(ro.snapshot().seq,3);
  } finally {ro.close();}
  const started=fixture();
  clock=Date.parse('2026-12-28T18:00:00+03:00');
  assert.equal(await started.run({...started.permit,expiresAt:clock+10000}),'REVIEW');
  assert.equal(started.counts().reads,0);
  console.log('zavidovo single gap checks passed');
}
main().finally(()=>{
  global.fetch=realFetch;
  Date.now=realNow;
  rmSync(dir,{recursive:true});
}).catch(error=>{console.error(error);process.exitCode=1;});
