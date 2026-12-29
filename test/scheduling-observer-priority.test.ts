import * as assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { VivaObservation } from '../src/integrations/viva/zavidovo-schedule';
import { ObserverPriorityWriter, prepareSimulation, SimulationRegistry } from '../src/scheduling/simulation/registry';
import { MirrorPriorityShadow, mirrorDays, runZavidovoMirrorFeed } from '../src/scheduling/zavidovo-mirror';

const root=mkdtempSync(join(tmpdir(),'observer-priority-'));
const initial=Date.parse('2030-01-08T06:00:00Z'), days=mirrorDays(initial);
let now=initial;
const real={now:Date.now,warn:console.warn,timer:global.setTimeout};
const binding='b'.repeat(64), key='a'.repeat(64);
const logs:string[]=[];
const events=()=>logs.filter(s=>s.startsWith('MIRROR_PRIORITY ')).map(s=>JSON.parse(s.slice(s.indexOf(' ')+1)));
const filtered=(name:string)=>events().filter(v=>v.event===name);
const slot=(i:number)=>({courtId:'court-'+i,startMinute:720,durationMinutes:60});
function frame(observations:VivaObservation[],unverifiedCourts:string[]=[]) {
  return {observations,snapshot:{checkedAt:new Date(++now).toISOString(),
    slots:observations.flatMap(e=>e.slot?[e.slot]:[]),offers:[],closures:[],unverifiedCourts}};
}

async function sources(i:number) {
  const file=join(root,'dates'+i),db=join(root,'registry'+i);
  prepareSimulation(db,binding);
  const writer=new ObserverPriorityWriter(file);
  const r=new SimulationRegistry(db,binding,183,writer);
  async function snapshot() {
    await writer.settled();
    assert.equal(statSync(file).mode&0o777,0o600);
    const raw=readFileSync(file,'utf8');
    assert(!raw.includes(key) && !raw.includes('court') && !raw.includes('binding'));
    const rows=JSON.parse(raw);
    assert(rows.every((h:object)=>Object.keys(h).sort().join()==='at,date,source'));
    return rows;
  }
  try {
    assert.deepEqual(await snapshot(),[]);
    const row={key,slot:{...slot(i),kind:'rental' as const}};
    assert.throws(()=>r.ingest(days[0],frame([row,row]),[],[]));
    assert.deepEqual(await snapshot(),[],'no hints on rollback');
    r.ingest(days[0],frame([row]),[],[]);
    const imported=await snapshot();
    assert.deepEqual(imported,[{date:days[0],source:'VIVA',at:now}]);
    r.ingest(days[0],frame([]),[],[]);
    r.ingest(days[0],frame([row]),[],[]);
    assert.deepEqual(await snapshot(),imported,'missing or unchanged is not a cancellation');
    r.ingest(days[1],frame([row]),[],[]);
    assert.deepEqual(await snapshot(),days.slice(0,2).map(date=>({date,source:'VIVA',at:now})));
    r.ingest(days[1],frame([{key,slot:null}]),[],[]);
    const cancelled=await snapshot();
    assert.equal(cancelled[1].at,now);
    r.ingest(days[1],frame([{key,slot:null}]),[],[]);
    r.ingest(days[2],frame([row],['court-'+i]),[],[]);
    r.ingest(days[3],frame([{key:'c'.repeat(64),slot:{...slot(i),kind:'closure'}}]),[],[]);
    assert.deepEqual(await snapshot(),cancelled,'no repeat, partial Viva day or technical echo');

    const at=new Date(++now).toISOString();
    const lunda={key,updatedAt:at,cancelled:false,slots:[{date:days[4],...slot(i),technical:false}]};
    r.applyChanges({next:at,more:false,bookings:[lunda]});
    const seen=await snapshot();
    assert.deepEqual(seen[2],{date:days[4],source:'LUNDA',at:now});
    r.ingest(days[4],frame([]),[],[]);
    now++;
    r.applyChanges({cursor:at,next:at,more:false,bookings:[lunda]});
    assert.deepEqual(await snapshot(),seen,'return of an omitted row at the cursor boundary');
    const moved=new Date(++now).toISOString();
    const next={...lunda,updatedAt:moved,slots:[{...lunda.slots[0],date:days[5]}]};
    assert.throws(()=>r.applyChanges({cursor:at,next:moved,more:false,bookings:[next,next]}));
    assert.deepEqual(await snapshot(),seen);
    assert.equal(r.feedState()?.cursor,at);
    r.applyChanges({cursor:at,next:moved,more:false,bookings:[next]});
    assert.deepEqual((await snapshot()).slice(-2),days.slice(4,6).map(date=>({date,source:'LUNDA',at:now})));
    const end=new Date(++now).toISOString();
    r.applyChanges({cursor:moved,next:end,more:false,bookings:[{key,updatedAt:end,cancelled:true,slots:[]}]});
    assert.equal((await snapshot())[3].at,now);
    const technical=new Date(++now).toISOString();
    r.applyChanges({cursor:end,next:technical,more:false,bookings:[{key:'d'.repeat(64),updatedAt:technical,
      cancelled:false,slots:[{date:days[6],...slot(i),technical:true}]}]});
    assert.equal((await snapshot()).length,4);
  } finally {r.close();}
  const reopened=new SimulationRegistry(db,binding);
  assert(reopened.feedState()?.cursor);
  reopened.close();
}

async function estimates() {
  now=initial;logs.length=0;
  const file=join(root,'compare'),shadow=new MirrorPriorityShadow(file);
  const signal=(date:string,at=now)=>({date,source:'VIVA',at});
  async function load(...rows:object[]) {
    writeFileSync(file,JSON.stringify(rows),{mode:0o600});
    await shadow.refresh();
  }
  now+=100;
  const notice=signal(days[5]);
  await load(notice);
  for (const kind of ['FEED','RESERVED'] as const) shadow.record(days[0],now,kind,'CURRENT');
  for (const state of ['UNAVAILABLE','ACTIVE_GAP','SYNCED'] as const) shadow.record(days[0],now,'SWEEP',state);
  assert.equal(filtered('CANDIDATE').length,0);
  now+=3000;
  shadow.record(days[0],now,'SWEEP','CURRENT');
  assert.equal(filtered('CANDIDATE')[0].priorityMs,3000);
  await load(notice);
  now+=52096;
  shadow.record(days[5],now,'SWEEP','SYNCED');
  assert.deepEqual(filtered('COMPARED'),[{date:days[5],source:'VIVA',kind:'SWEEP',state:'SYNCED',
    event:'COMPARED',waitMs:55096,priorityMs:3000,leadMs:52096}]);
  await load(notice);
  shadow.record(days[5],now,'SWEEP','CURRENT');
  assert.equal(filtered('COMPARED').length,1,'no replay');
  const restarted=new MirrorPriorityShadow(file);
  await restarted.refresh();
  restarted.record(days[0],now,'SWEEP','CURRENT');
  assert.equal(filtered('CANDIDATE').length,1,'no replay on restart');

  now++;
  await load(signal(days[1]),signal(days[2]));
  shadow.record(days[1],now,'SWEEP','COVERED');
  shadow.record(days[2],now,'FEED','CURRENT');
  assert.equal(filtered('CANDIDATE').length,1,'one calendar slot cannot represent two dates');
  assert.deepEqual(filtered('COMPARED').map(h=>h.leadMs),[52096,0,0]);
  now++;
  await load(signal(days[1]),signal(days[2]),signal(days[3]));
  for (let k=0;k<3;k++) shadow.record(days[0],++now,'SWEEP','CURRENT');
  assert.deepEqual(filtered('CANDIDATE').map(h=>h.date),[days[5],days[1],days[2]]);
  await load(signal(days[1],++now));
  shadow.record(days[1],++now,'SWEEP','CURRENT');
  assert.equal(filtered('SUPERSEDED').length,1);
  assert.equal(filtered('COMPARED').at(-1).leadMs,0);
  shadow.record(days[2],++now,'FEED','UNAVAILABLE');
  assert.equal(filtered('INCONCLUSIVE').length,1);
  now+=180001;
  shadow.record(days[0],now,'SWEEP','CURRENT');
  assert.equal(filtered('EXPIRED').length,1);
  await load(signal(days[5],now-180000),signal('2030-01-22'));
  shadow.record(days[0],now,'SWEEP','CURRENT');
  assert.equal(filtered('CANDIDATE').length,3);
  const before=now;now+=200;
  shadow.record(days[5],before,'SWEEP','CURRENT');
  shadow.record(days[6],before,'SWEEP','UNAVAILABLE');
  shadow.record(days[7],before,'SWEEP','COVERED');
  await load(signal(days[5],before+100),signal(days[6],before-1),signal(days[7],before-1));
  assert.equal(filtered('INCONCLUSIVE').length,3);
  assert.equal(filtered('ALREADY_CHECKED').length,1);
  await load(signal(days[0],++now));
  now=Date.parse('2030-01-09T00:00:00+03:00');
  shadow.record(days[4],now,'SWEEP','CURRENT');
  assert.equal(filtered('EXPIRED').length,2);
}

async function channel() {
  now=initial;logs.length=0;
  const file=join(root,'signals'),db=join(root,'both');
  const writer=new ObserverPriorityWriter(file),shadow=new MirrorPriorityShadow(file);
  prepareSimulation(db,binding);
  const registry=new SimulationRegistry(db,binding,183,writer);
  try {
    const row={key,slot:{...slot(6),kind:'rental' as const}};
    registry.ingest(days[6],frame([row]),[],[{key,updatedAt:new Date(now).toISOString(),
      cancelled:false,slots:[{date:days[6],...slot(1),technical:false}]}]);
    await writer.settled();
    await shadow.refresh();
    shadow.record(days[0],++now,'SWEEP','CURRENT');
    assert.equal(filtered('CANDIDATE')[0].source,'BOTH');
    shadow.record(days[6],++now,'RECOVERY','SYNCED');
    assert.equal(filtered('INCONCLUSIVE').length,1);
    assert.equal(filtered('COMPARED').length,0);
    for (let i=0;i<15;i++) {
      const d=new Date(initial+i*86400000).toISOString().slice(0,10);
      writer.publish(new Map([[d,'VIVA']]));
      now++;
    }
    await writer.settled();
    const batch=JSON.parse(readFileSync(file,'utf8'));
    assert.equal(batch.length,14);
    assert.deepEqual(batch.map((h:{date:string})=>h.date).sort(),days);
    await shadow.refresh();
    writeFileSync(file,'invalid');
    await shadow.refresh();
    const before=events().length;
    shadow.record(days[5],now,'SWEEP','CURRENT');
    assert.equal(events().length,before,'do not use a broken channel');
  } finally {registry.close();}
}

async function faults() {
  now=initial;logs.length=0;
  const file=join(root,'damaged'),shadow=new MirrorPriorityShadow(file);
  const writer=new ObserverPriorityWriter(join(root,'missing','file'));
  const rfile=join(root,'failure-registry');
  prepareSimulation(rfile,binding);
  const r=new SimulationRegistry(rfile,binding,183,writer);
  try {
    assert(r.ingest(days[0],frame([{key,slot:{...slot(4),kind:'rental'}}]),[],[]));
    await writer.settled();
    assert.equal(logs.filter(l=>l.includes('WRITE_FAILED')).length,1);
  } finally {r.close();}
  await shadow.refresh();
  const valid={date:days[8],source:'LUNDA',at:++now};
  for (const raw of ['invalid-private','A'.repeat(2049),JSON.stringify([valid,valid]),
    JSON.stringify([valid,{...valid,date:days[9],source:'private-text'}]),
    JSON.stringify([{...valid,at:now+1}]),JSON.stringify([{...valid,extra:key}])]) {
    writeFileSync(file,raw,{mode:0o600});
    await shadow.refresh();
    shadow.record(days[0],now,'SWEEP','CURRENT');
  }
  writeFileSync(file,JSON.stringify([valid]));chmodSync(file,0o644);
  await shadow.refresh();
  chmodSync(file,0o600);
  symlinkSync(file,file+'-link');
  const linked=new MirrorPriorityShadow(file+'-link');
  writeFileSync(file,JSON.stringify([{...valid,at:++now}]));
  await linked.refresh();
  linked.record(days[0],now,'SWEEP','CURRENT');
  assert.equal(filtered('CANDIDATE').length,0);
  assert(!logs.join().includes('private') && !logs.join().includes(key));
  await shadow.refresh();
  assert.equal(filtered('READ_OK').length,1);
  now+=200;
  shadow.record(days[0],now,'SWEEP','CURRENT');
  now-=50;
  shadow.record(days[8],now,'SWEEP','CURRENT');
  assert.equal(filtered('COMPARED').length,0,'clock rollback');
  console.warn=()=>{throw Error('offline');};
  try {
    writeFileSync(file,'broken');
    await shadow.refresh();
    shadow.record(days[4],now,'FEED','SYNCED');
  } finally { console.warn=log; }
}

async function feed(mode:'no'|'on'|'lost'|'slow') {
  now=initial;logs.length=0;
  const file=join(root,'loop-'+mode),trace:string[]=[];
  const shadow=mode==='no'?undefined:new MirrorPriorityShadow(file);
  if (mode==='slow') shadow!.refresh=()=>new Promise<void>(()=>{});
  if (mode==='on') {
    writeFileSync(file,JSON.stringify([{date:days[6],source:'VIVA',at:++now}]),{mode:0o600});
    await shadow!.refresh();
  }
  now=initial+2000;
  let next:(()=>void)|undefined,page=0,recover=true,quota=true;
  const worker={
    inbox:{restore:()=>[days[12]],finish:(a:string[])=>trace.push('finish '+a),
      accept:(_:unknown,a:string[])=>trace.push('accept '+a),takeProbe:()=>false},
    pendingDate:()=>recover?days[9]:undefined,quotaWait:()=>true,
    async changes(cursor?:string) {
      trace.push('page '+cursor);
      if (++page===1) return {more:true,next:'1',bookings:[]};
      return {more:false,next:'2',bookings:[]};
    },
    changeDates:()=>[days[10]],
    async syncNext(d:string,only:boolean) {
      trace.push((only?'recover ':'sync ')+d);
      if (only){recover=false;return 'SYNCED';}
      if (d===days[1] && quota){quota=false;return 'UNAVAILABLE';}
      return 'CURRENT';
    }
  };
  global.setTimeout=((fn:()=>void,ms:number)=>{
    assert(!next);trace.push('delay '+ms);next=()=>{now+=ms;fn();};return 1;
  }) as unknown as typeof setTimeout;
  const stop=runZavidovoMirrorFeed(worker as never,days,(date,state)=>trace.push(date+' '+state),{
    rolling14:true,cursor:'0',priorityShadow:shadow,onCursor:c=>trace.push('cursor '+c)
  });
  const flush=()=>new Promise<void>(resolve=>setImmediate(resolve));
  try {
    for(let i=0;i<15;i++) {
      await flush();
      const f=next;next=undefined;
      assert(f);f();
    }
    await flush();
    assert.equal(trace.filter(c=>c==='sync '+days[1]).length,2);
    assert.deepEqual(trace.filter(c=>c.startsWith('sync ')).slice(0,6),
      [days[12],days[10],days[0],days[1],days[1],days[2]].map(d=>'sync '+d));
    assert.deepEqual(trace.filter(c=>c.startsWith('cursor ')),['cursor 1','cursor 2']);
    assert(trace.includes('delay 500') && trace.includes('delay 8000'));
    assert(days.every(d=>trace.includes('sync '+d)));
    if (mode==='on') {
      assert.deepEqual(filtered('CANDIDATE').map(h=>h.scheduled),[days[2]]);
      assert.equal(filtered('COMPARED')[0].leadMs,32000);
    }
    return trace;
  } finally {
    await stop();global.setTimeout=real.timer;
    if (mode==='on'||mode==='lost') await shadow!.refresh();
  }
}

function log(s:string){logs.push(s);}
async function main() {
  Date.now=()=>now;console.warn=log;
  try {
    for(let i=1;i<=6;i++) await sources(i);
    await estimates();
    await channel();
    await faults();
    const baseline=await feed('no');
    for (const mode of ['on','lost','slow'] as const) assert.deepEqual(await feed(mode),baseline);
    console.log('Observer priority shadow: 6 courts, both sources, committed changes, timing, rollback, unchanged feed OK');
  } finally {
    Date.now=real.now;console.warn=real.warn;
    rmSync(root,{recursive:true,force:true});
  }
}
main().catch(e=>{console.error(e);process.exitCode=1;});
