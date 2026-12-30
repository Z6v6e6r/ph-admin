import * as assert from 'node:assert/strict';
import { createHmac, randomUUID } from 'node:crypto';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { heldScope, settledPlace, type Link, openMirrorJournal, prepareMirrorJournal } from '../src/scheduling/mirror-journal';
import { mirrorDays, runZavidovoMirrorFeed } from '../src/scheduling/zavidovo-mirror';

const binding='0'.repeat(64), date='2030-01-08';
const place=(startMinute:number,day=date)=>({date:day,courtId:'court-1',startMinute,durationMinutes:60});
const create=(digit:string,start:number):Link=>({source:'VIVA',key:digit.repeat(64),origin:'fixture-'+digit,
  revision:1,attempt:randomUUID(),slot:place(start)});
function inspect(file:string,statement:string) {
  const db=new (require('node:sqlite').DatabaseSync)(file);
  try {return db.prepare(statement).all();}
  finally {db.close();}
}

function recovery(file:string) {
  prepareMirrorJournal(file,binding);
  const open=()=>openMirrorJournal(file,binding,'Zavidovo',true);
  let journal=open();
  let seq=0;
  const sync=(digit:string,start:number)=>{
    const link=create(digit,start);
    seq=journal.append(seq,'SENT',link);
    link.remote='remote-'+digit;
    link.proof='e'.repeat(64);
    seq=journal.append(seq,'ACK',link);
    seq=journal.append(seq,'SYNCED',link);
    return link;
  };
  const old=sync('1',660), first=sync('2',780), second=sync('3',900);
  seq=journal.pinCoverage(seq,[{link:old,coverage:{key:'5'.repeat(64),slot:old.slot!}}]);
  const stale=openMirrorJournal(file,binding);
  for (const [link,reason] of [[first,'EMPTY'],[second,'NO_RECEIPT']] as const) {
    const {slot,...rest}=link;
    const removal={...rest,attempt:randomUUID(),previous:slot,revision:2};
    seq=journal.append(seq,'SENT',removal);
    journal.allowReadback(seq,removal,reason);
    assert.throws(()=>journal.hold(seq-1));
    journal.hold(seq);
    assert.throws(()=>journal.append(seq,'ACK',removal));
    assert.throws(()=>journal.completeReadback(seq,removal));
    assert.throws(()=>stale.snapshot());
    journal.close();journal=open();
    assert.equal(journal.snapshot().pending,undefined);
    assert.throws(()=>journal.append(seq,'SENT',{...removal,attempt:randomUUID(),slot:place(1080)}));
    assert.throws(()=>journal.append(seq,'SENT',create('6',slot!.startMinute+30)));
  }
  stale.close();
  assert.throws(()=>openMirrorJournal(file,binding));
  assert.equal(inspect(file,'PRAGMA user_version')[0].user_version,3);
  assert.deepEqual(inspect(file,'SELECT reason FROM mirror_holds ORDER BY seq').map((r:any)=>r.reason),['EMPTY','NO_RECEIPT']);
  const free=sync('4',840);
  seq=journal.pinCoverage(seq,[{link:free,coverage:{key:free.key,slot:free.slot!}}]);
  const outbound={...create('a',1020),source:'LUNDA' as const};
  seq=journal.append(seq,'SENT',outbound);
  outbound.remote='break-fixture';
  seq=journal.append(seq,'ACK',outbound);
  journal.close();journal=open();
  assert.equal(journal.snapshot().pending?.phase,'ACK');
  journal.hold(seq);
  assert.throws(()=>journal.append(seq,'SYNCED',outbound));
  assert.equal(journal.snapshot().deferred.length,3);
  const fence=heldScope(binding,[first],[{...first,slot:place(720,'2030-01-09')},
    {...create('b',900),previous:place(750,'2030-01-09'),coverage:{key:'c'.repeat(64),slot:place(900)}}]);
  assert(fence.touches({...create('c',660),slot:place(660,'2030-01-10')}));
  assert(fence.touches({source:'LUNDA',key:createHmac('sha256',binding).update(first.remote!).digest('hex')}));
  assert(!fence.touches({...create('d',780),slot:{...place(780),courtId:'court-2'}}));
  const moved={...create('d',1140),previous:first.slot};
  assert(!heldScope(binding,[first],[settledPlace(moved)]).touches(settledPlace(moved)));
  sync('f',1080);
  assert.equal(journal.snapshot().deferred.length,3);
  inspect(file,"UPDATE mirror_holds SET digest='damaged' WHERE seq=(SELECT min(seq) FROM mirror_holds)");
  assert.throws(()=>journal.snapshot());
  assert.throws(()=>journal.append(seq,'SENT',create('d',1200)));
  journal.close();
}

function releasedInterval(file:string) {
  prepareMirrorJournal(file,binding);
  const journal=openMirrorJournal(file,binding,'Zavidovo',true);
  let seq=0;
  const released=place(720), at='2030-01-08T05:30:00Z';
  const moved=(source:Link['source'],digit:string,time:number)=>{
    const link:Link={...create(digit,time),source,previous:released,revision:2,remote:digit,proof:'a'.repeat(64),
      ...(source==='LUNDA'?{listed:at,version:at}:{})};
    for(const phase of ['SENT','ACK','SYNCED'] as const) seq=journal.append(seq,phase,link);
    return link;
  };
  const viva=moved('VIVA','1',840),lunda=moved('LUNDA','2',960);
  seq=journal.append(seq,'SENT',create('3',720));
  journal.hold(seq);
  seq=journal.pinCoverage(seq,[{link:viva,coverage:{key:'4'.repeat(64),slot:viva.slot!}}]);
  seq=journal.append(seq,'OBSERVED',{...lunda,attempt:randomUUID(),listed:'2030-01-08T05:32:00Z'});
  assert.equal(journal.snapshot().seq,seq);
  assert.equal(journal.snapshot().deferred.length,1);
  journal.close();
}

async function fairness(){
  const real=Date.now,timer=global.setTimeout,warn=console.warn;
  let now=Date.parse(date+'T09:00:00+03:00'),next:(()=>void)|undefined;
  const days=mirrorDays(now),checked:string[]=[],signals:string[]=[];
  let queued=[days[0],days[1]],held=false,feeds=0,stopped=false,broken=false;
  const resume=now+310000;
  const worker={
    isolateErrors:true,readPauseUntil:()=>resume,
    pendingDate:()=>held?undefined:days[0],holdPending:()=>{assert(!held);held=true;},heldCount:()=>1,
    async changes(){
      if(++feeds<=14)throw Object.assign(Error('no response'),{name:'TimeoutError'});
      return {bookings:[],more:false,next:'2030-01-08T06:00:00Z'};
    },
    changeDates:()=>[],
    inbox:{restore:()=>queued,accept:()=>{},finish:(pending:string[])=>{queued=[...pending];},takeProbe:()=>false},
    async syncNext(day:string,recovery:boolean){
      if(recovery)return 'UNKNOWN';
      if(broken) throw Error('journal');
      checked.push(day);
      if(day===days[0])return 'CONFLICT';
      if(day===days[1])return 'UNAVAILABLE';
      if(day===days[2])return 'SYNCED';
      return 'CURRENT';
    },
    fastRead:()=>false,transientRead:()=>true
  };
  try {
    Date.now=()=>now;
    console.warn=(msg:string)=>signals.push(msg);
    global.setTimeout=((fn:()=>void,ms:number)=>{
      assert(!next);next=()=>{now+=ms;fn();};return 1;
    }) as unknown as typeof setTimeout;
    const stop=runZavidovoMirrorFeed(worker as never,days,()=>{},{
      rolling14:true,pollMs:8000,onHalt:()=>{stopped=true;}
    });
    const advance=async()=>{
      await new Promise<void>(resolve=>setImmediate(resolve));
      assert(next);
      const task=next;next=undefined;task();
    };
    for(let i=0;i<6;i++) {
      assert(!feeds && !held);
      const at=now;
      await advance();
      assert(now-at<=60000);
    }
    assert.equal(now,resume);
    assert(signals.some(s=>s.startsWith('MIRROR_PAUSE ')));
    for(let i=0;i<14;i++){assert(!checked.length);await advance();}
    assert(held);
    for(let i=0;i<60;i++)await advance();
    assert(!stopped);
    assert(days.every(day=>checked.includes(day)));
    assert(days.slice(0,3).every(day=>queued.includes(day)));
    assert(signals.some(s=>s.startsWith('MIRROR_HELD ')));
    now+=86400000;
    for(let i=0;i<38;i++)await advance();
    assert(!queued.includes(days[0]));
    assert(checked.includes(mirrorDays(now)[13]));
    broken=true;
    await advance();
    await new Promise<void>(resolve=>setImmediate(resolve));
    assert(stopped);
    await stop();
  } finally {Date.now=real;global.setTimeout=timer;console.warn=warn;}
}

const dir=mkdtempSync(join(realpathSync(tmpdir()),'isolated-'));
try {recovery(join(dir,'journal.sqlite'));releasedInterval(join(dir,'release.sqlite'));}
finally {rmSync(dir,{recursive:true,force:true});}
fairness().then(()=>console.info('Isolation: v2 cutover, crash, lost receipts, overlaps, feed and midnight OK'))
  .catch(e=>{console.error(e);process.exitCode=1;});
