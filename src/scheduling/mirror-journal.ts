import { createHash, createHmac, randomUUID } from 'node:crypto';
import { readFileSync, renameSync, writeFileSync, closeSync, fsyncSync, lstatSync, openSync, realpathSync } from 'node:fs';
import { isDeepStrictEqual } from 'node:util';
import { dirname, isAbsolute } from 'node:path';
import { cursorValue } from './simulation/observed';
import { isMirrorCourt, type MirrorStation } from '../integrations/viva/mirror-stations';
import { overlaps } from './viva-grid';
import type { MirrorSlot } from './viva-break-command';

export type Coverage = {key:string;slot:MirrorSlot};
export type Link = {
  // Optional on new outbound technical holds. Existing exercise links keep their original keys.
  closure?:'BREAK'|'EXERCISE'|'CARRY';
  closureStart?:number;
  endedBreak?:MirrorSlot;
  coverage?:Coverage;
  // A local handover preserves the physical hold (origin, uid and proof).
  // Only the latest assignment for a given Viva key is effective.
  reassignedFrom?:string;
  releasedTo?:string;
  cancelledAt?:MirrorSlot;
  pair?:string;
  source:'LUNDA'|'VIVA'; key:string; origin:string; revision:number;
  slot?:MirrorSlot; previous?:MirrorSlot; remote?:string; proof?:string;
  version?:string; listed?:string; attempt:string;
};
type Phase='SENT'|'ACK'|'SYNCED'|'OBSERVED';
type Row={seq:number; phase:Phase; data:string;source:string;identity:string;attempt:string};
function decode(row:Row):Link {
  const link:Link=JSON.parse(row.data);
  check(link && link.source===row.source && link.attempt===row.attempt && link.key===row.identity &&
    /^[a-f0-9]{64}$/.test(link.key) && Number.isSafeInteger(link.revision) && link.revision>0 &&
    (link.slot || link.previous) && ['SENT','ACK','SYNCED','OBSERVED'].includes(row.phase));
  if (link.closure!==undefined) check(link.source==='VIVA' && !link.coverage &&
    (link.closure==='BREAK' || link.closure==='EXERCISE' || link.closure==='CARRY'));
  if (link.closureStart!==undefined) check(link.closure==='BREAK' && link.slot && !link.previous &&
    Number.isInteger(link.closureStart) && link.closureStart>=0 && link.closureStart<link.slot.startMinute);
  if (row.phase!=='SENT' || link.previous) check(link.remote &&
    (link.source==='LUNDA' || (link.proof && /^[a-f0-9]{64}$/.test(link.proof))));
  if (link.endedBreak!==undefined) {
    const s=link.endedBreak;
    check(link.source==='VIVA' && link.closure==='BREAK' && !link.slot && link.previous &&
      s.date===link.previous.date && s.courtId===link.previous.courtId &&
      Number.isInteger(s.startMinute) && s.startMinute>=0 && Number.isInteger(s.durationMinutes) &&
      s.durationMinutes>0 && s.startMinute+s.durationMinutes<link.previous.startMinute+link.previous.durationMinutes);
  }
  if (link.cancelledAt!==undefined) check(link.reassignedFrom && link.closure==='BREAK' &&
    link.slot && link.cancelledAt.date===link.slot.date && Number.isInteger(link.cancelledAt.startMinute) &&
    Number.isInteger(link.cancelledAt.durationMinutes) && link.cancelledAt.durationMinutes>0);
  if (link.pair!==undefined) check(link.source==='VIVA' && link.slot && !link.closure && !link.coverage &&
    /^[a-f0-9]{64}$/.test(link.pair) && link.pair!==link.key);
  if (link.reassignedFrom!==undefined || link.releasedTo!==undefined) {
    check(row.phase==='OBSERVED' && link.source==='VIVA' && !link.coverage && !('operatorResolution' in link));
    if (link.releasedTo!==undefined) check(!link.reassignedFrom && !link.slot && !link.pair &&
      link.previous && link.releasedTo!==link.key && /^[a-f0-9]{64}$/.test(link.releasedTo));
    else check(link.slot && !link.previous && /^[a-f0-9]{64}$/.test(link.reassignedFrom!));
  }
  if (row.phase==='OBSERVED' && link.source==='VIVA') check(link.coverage || link.reassignedFrom || link.releasedTo);
  if (link.coverage!==undefined) {
    const c=link.coverage, s=link.slot;
    check(row.phase==='OBSERVED' && link.source==='VIVA' && s && c && /^[a-f0-9]{64}$/.test(c.key) &&
      c.slot.date===s.date && c.slot.courtId===s.courtId && c.slot.startMinute<=s.startMinute &&
      c.slot.startMinute+c.slot.durationMinutes>=s.startMinute+s.durationMinutes);
  }
  return link;
}
type Database={
  close():void; exec(sql:string):void;
  prepare(sql:string):{
    get(...values:(number|string)[]):Row|undefined;
    all():Row[]; run(...values:(number|string)[]):unknown;
  };
};
function check(ok:unknown):asserts ok { if (!ok) throw Error('MIRROR_JOURNAL'); }
function parent(file:string) {
  const dir=dirname(file), stat=lstatSync(dir);
  check(isAbsolute(file) && realpathSync(dir)===dir && stat.isDirectory() &&
    stat.uid===process.getuid?.() && !(stat.mode&0o077));
  return dir;
}
function connect(file:string):Database {
  parent(file);
  const stat=lstatSync(file);
  check(stat.isFile() && stat.nlink===1 && stat.uid===process.getuid?.() && (stat.mode&0o777)===0o600);
  const db:Database=new (require('node:sqlite').DatabaseSync)(file);
  try {
    db.exec('PRAGMA trusted_schema=OFF; PRAGMA synchronous=FULL; PRAGMA busy_timeout=2000;');
    return db;
  } catch (e) {db.close();throw e;}
}

// Explicit, offline, single-owner provisioning. A missing journal must never mean
// "no existing mirrors" to a running worker.
export function prepareMirrorJournal(file:string,binding:string) {
  check(/^[a-f0-9]{64}$/.test(binding));
  const dir=parent(file);
  closeSync(openSync(file,'wx',0o600));
  const db=connect(file);
  try {
    db.exec(`BEGIN IMMEDIATE;
      CREATE TABLE owner(binding TEXT PRIMARY KEY) STRICT;
      CREATE TABLE transitions(seq INTEGER PRIMARY KEY, at INTEGER NOT NULL, attempt TEXT NOT NULL,
        source TEXT NOT NULL CHECK(source IN ('VIVA','LUNDA')), identity TEXT NOT NULL CHECK(length(identity)=64),
        phase TEXT NOT NULL CHECK(phase IN ('SENT','ACK','SYNCED','OBSERVED')), data TEXT NOT NULL CHECK(json_valid(data) AND
          json_extract(data,'$.attempt') IS attempt AND json_extract(data,'$.source') IS source AND
          json_extract(data,'$.key') IS identity),
        UNIQUE(attempt,phase)) STRICT;
      CREATE INDEX latest_link ON transitions(source,identity,seq);
      PRAGMA application_id=1515408693; PRAGMA user_version=1;`);
    db.prepare('INSERT INTO owner VALUES(?)').run(binding);
    db.exec('COMMIT');
  } finally {db.close();}
  const fd=openSync(dir,'r');
  try {fsyncSync(fd);} finally {closeSync(fd);}
}

type Place = Pick<Link,'source'|'key'|'slot'|'previous'|'coverage'|'remote'|'pair'>;

// Preserve every obstacle in the original provider grid. A held key follows
// date/court edits, old/new intervals and consolidated Viva exercises.
export function settledPlace(link:Link):Place {
  // A completed move has already released its previous interval.
  return {...link,previous:undefined};
}

export function heldScope(binding:string, seeds:readonly Place[], observations:readonly Place[]) {
  const keys=new Set<string>(), slots:MirrorSlot[]=[];
  const names=(item:Place)=>{
    const ids=[item.source+':'+item.key];
    if(item.coverage) ids.push('VIVA:'+item.coverage.key);
    if(item.pair) ids.push('VIVA:'+item.pair);
    if(item.remote) {
      ids.push(item.source+':remote:'+item.remote);
      if(item.source==='VIVA') ids.push('LUNDA:'+createHmac('sha256',binding).update(item.remote).digest('hex'));
    }
    return ids;
  };
  const places=(item:Place)=>[item.previous,item.slot,item.coverage?.slot].filter((s):s is MirrorSlot=>!!s);
  const mark=(item:Place)=>{for(const id of names(item))keys.add(id);slots.push(...places(item));};
  const touches=(item:Place)=>keys.size>0 && (names(item).some(id=>keys.has(id)) ||
    places(item).some(a=>slots.some(b=>a.date===b.date && overlaps(a,b))));
  for(const seed of seeds) mark(seed);
  if(seeds.length){
    const rest=new Set(observations);
    let more=true;
    while(more) {
      more=false;
      for(const row of rest) if(touches(row)){mark(row);rest.delete(row);more=true;}
    }
  }
  return {touches,affects:(day:string)=>slots.some(s=>s.date===day)};
}

export function openMirrorJournal(file:string,binding:string,station:MirrorStation='Zavidovo',isolate=false) {
  const db=connect(file), original=lstatSync(file,{bigint:true});
  const v3=()=>!!db.prepare('SELECT 1 FROM pragma_user_version WHERE user_version=3').get();
  const guard=()=>{
    const stat=lstatSync(file,{bigint:true});
    check(stat.ino===original.ino && stat.dev===original.dev && stat.nlink===1n &&
      (stat.mode&0o777n)===0o600n && db.prepare(`SELECT 1 FROM owner, pragma_user_version
        WHERE (user_version=1 AND binding=?) OR (user_version=2 AND binding=?)
           OR (user_version=3 AND binding=? AND ?=1)`).get(binding,'v2:'+binding,'v3:'+binding,isolate?1:0));
  };
  try {
    guard();
    check(db.prepare('SELECT 1 FROM pragma_application_id WHERE application_id=1515408693').get() &&
      db.prepare('SELECT 1 FROM pragma_user_version WHERE user_version IN (1,2,3)').get() &&
      db.prepare("SELECT 1 FROM pragma_quick_check WHERE quick_check='ok'").get());
  } catch (e) {db.close();throw e;}
  const last=()=>db.prepare('SELECT * FROM transitions ORDER BY seq DESC LIMIT 1').get();
  const transaction=<T>(fn:()=>T)=>{
    guard();
    db.exec('BEGIN IMMEDIATE');
    try {guard();const value=fn();db.exec('COMMIT');return value;}
    catch (e) {db.exec('ROLLBACK');throw e;}
  };
  // The journal is append-only. A sidecar records eligibility for read-only
  // recovery, never a receipt. A stale copy cannot authorize a different SENT.
  const marker=file+'.remove-check';
  const removal=(seq:number,link:Link)=>{
    const row=last();
    check(row && row.seq===seq && row.phase==='SENT' && !parked(row) && link.source==='VIVA' &&
      link.previous && !link.slot && isDeepStrictEqual(decode(row),JSON.parse(JSON.stringify(link))));
    const prior=db.prepare(`SELECT * FROM transitions WHERE source=? AND identity=?
      AND phase IN ('SYNCED','OBSERVED') ORDER BY seq DESC LIMIT 1`).get(link.source,link.key);
    check(prior);
    const saved=decode(prior);
    check(!saved.coverage && !saved.pair && saved.revision+1===link.revision && saved.remote===link.remote && saved.origin===link.origin &&
      saved.proof===link.proof && isDeepStrictEqual(saved.slot,link.previous));
    return createHash('sha256').update(JSON.stringify([binding,row.seq,row.data])).digest('hex');
  };
  const reasons=['EMPTY','CANCELLED','PARTIAL','NO_RECEIPT'];
  const readReason=(seq:number,link:Link)=>{
    const hash=removal(seq,link);
    const stat=lstatSync(marker);
    check(stat.isFile() && stat.nlink===1 && stat.uid===process.getuid?.() &&
      (stat.mode&0o777)===0o600 && stat.size<128);
    const data=JSON.parse(readFileSync(marker,'utf8'));
    check(data.hash===hash && reasons.includes(data.reason));
    return data.reason as string;
  };
  const digest=(r:Row,reason:string)=>createHash('sha256')
    .update(JSON.stringify([binding,r.seq,r.phase,r.data,reason])).digest('hex');
  const held=()=>{
    if(!v3()) return [];
    const rows=db.prepare(`SELECT t.*, h.digest, h.reason FROM mirror_holds h LEFT JOIN transitions t ON t.seq=h.seq
      WHERE NOT EXISTS (SELECT 1 FROM transitions s WHERE s.attempt=t.attempt AND s.phase IN ('SYNCED','OBSERVED'))`).all();
    const unfinished=db.prepare(`SELECT * FROM transitions WHERE seq IN (SELECT max(seq) FROM transitions
      GROUP BY attempt HAVING sum(phase IN ('SYNCED','OBSERVED'))=0)`).all();
    const tail=last();
    check(unfinished.every(t=>rows.some(r=>r.seq===t.seq)||t.seq===tail?.seq));
    return rows.map(raw=>{
      const row=raw as Row & {digest:string;reason:string};
      check((row.phase==='SENT'||row.phase==='ACK') && digest(row,row.reason)===row.digest &&
        unfinished.some(t=>t.seq===row.seq));
      const link=decode(row);
      for(const slot of [link.previous,link.slot]) if(slot)
        check(isMirrorCourt(slot.courtId,station) && /^\d{4}-\d\d-\d\d$/.test(slot.date) &&
          Number.isInteger(slot.startMinute) && Number.isInteger(slot.durationMinutes) && slot.startMinute>=0 &&
          slot.durationMinutes>0 && slot.startMinute+slot.durationMinutes<=1440);
      return link;
    });
  };
  const parked=(row:Row)=>v3() && !!db.prepare('SELECT 1 FROM mirror_holds WHERE seq=?').get(row.seq);
  const latest=()=>db.prepare(`SELECT * FROM transitions WHERE seq IN
    (SELECT max(seq) FROM transitions WHERE phase IN ('SYNCED','OBSERVED') GROUP BY source,identity)`).all().map(decode).filter(l=>!l.releasedTo);
  const checkIndependent=(items:Place[])=>{
    if(!v3())return;
    const fence=heldScope(binding,held(),latest().map(settledPlace));
    check(!items.some(fence.touches));
  };
  return {
    // Opt-in cutover only on an unresolved provider operation, after readback.
    // Keep the original transition and any removal evidence. No synthetic ACK.
    hold:(seq:number)=>transaction(()=>{
      const row=last();
      check(isolate && row && row.seq===seq && (row.phase==='SENT'||row.phase==='ACK') && !parked(row));
      const link=decode(row);
      let reason:string|undefined;
      if(row.phase==='SENT' && link.source==='VIVA' && link.previous && !link.slot){
        try { reason=readReason(seq,link); } catch { /* No authority to retry or infer removal. */ }
      }
      if(!v3()){
        db.exec('CREATE TABLE mirror_holds(seq INTEGER PRIMARY KEY, digest TEXT NOT NULL, reason TEXT) STRICT');
        db.prepare('UPDATE owner SET binding=? WHERE binding IN (?,?)').run('v3:'+binding,binding,'v2:'+binding);
        db.exec('PRAGMA user_version=3');
        guard();
      }
      db.prepare('INSERT INTO mirror_holds(seq,digest,reason) VALUES(?,?,?)').run(seq,digest(row,reason??''),reason??'');
      check(held().some(l=>l.attempt===row.attempt));
    }),
    // An operator may have closed a failed MOVE by recording the actual,
    // unchanged hold. This never grants write authority or proves the move.
    retainedTarget:(link:Link)=>{
      if (!('operatorResolution' in link)) return;
      const r=link.operatorResolution as {kind:string;sentSeq:number;previousSeq:number;sentDigest:string;
        providerAcknowledgement:boolean;targetConfirmed:boolean};
      check(r?.kind==='RETAIN_PREVIOUS' && r.providerAcknowledgement===false && r.targetConfirmed===false &&
        Number.isSafeInteger(r.sentSeq) && Number.isSafeInteger(r.previousSeq) && r.sentSeq>r.previousSeq);
      const sent=db.prepare('SELECT * FROM transitions WHERE seq=?').get(r.sentSeq);
      const prior=db.prepare('SELECT * FROM transitions WHERE seq=?').get(r.previousSeq);
      check(sent?.phase==='SENT' && prior?.phase==='SYNCED' && sent.attempt===link.attempt &&
        createHash('sha256').update(sent.data).digest('hex')===r.sentDigest);
      const move=decode(sent), saved=decode(prior);
      check(move.slot && link.slot && move.slot.date===link.slot.date && isMirrorCourt(move.slot.courtId,station) &&
        Number.isSafeInteger(move.slot.startMinute) && Number.isSafeInteger(move.slot.durationMinutes) &&
        move.slot.startMinute>=0 && move.slot.durationMinutes>0 && move.slot.startMinute+move.slot.durationMinutes<=1440 &&
        move.revision===link.revision && saved.revision+1===link.revision &&
        isDeepStrictEqual(move.previous,link.slot) && isDeepStrictEqual(saved.slot,link.slot) &&
        [move,saved].every(l=>l.source==='VIVA' && l.key===link.key && l.proof===link.proof &&
          l.origin===link.origin && l.remote===link.remote));
      return move.slot;
    },
    allowReadback:(seq:number,link:Link,reason:string)=>transaction(()=>{
      check(reasons.includes(reason));
      const hash=removal(seq,link),tmp=marker+'.'+randomUUID();
      writeFileSync(tmp,JSON.stringify({hash,reason}),{mode:0o600,flag:'wx',flush:true});
      renameSync(tmp,marker);
      const fd=openSync(parent(file),'r');
      try {fsyncSync(fd);} finally {closeSync(fd);}
    }),
    readbackReason:(seq:number,link:Link)=>transaction(()=>readReason(seq,link)),
    completeReadback:(seq:number,link:Link)=>transaction(()=>{
      const reason=readReason(seq,link);
      const removalResolution={kind:'AUTOMATIC_REMOVAL_READBACK',providerAcknowledgement:false,reason};
      db.prepare('INSERT INTO transitions(at,attempt,source,identity,phase,data) VALUES(?,?,?,?,?,?)')
        .run(Date.now(),link.attempt,link.source,link.key,'SYNCED',JSON.stringify({...link,removalResolution}));
    }),
    close:()=>db.close(),
    snapshot:()=>transaction(()=>{
      const tail=last();
      const links=latest(),deferred=held();
      return {seq:tail?.seq ?? 0,links,deferred,
        pending:tail && tail.phase!=='SYNCED' && tail.phase!=='OBSERVED' && !parked(tail)
          ? {phase:tail.phase,link:decode(tail)} : undefined};
    }),
    // No synthetic provider receipt. Publish both sides of the permutation
    // or neither. An older reader rejects a Viva OBSERVED without coverage.
    canReassign:()=>isolate && v3(),
    reassign:(seq:number,from:Link,target:Pick<Link,'key'|'closure'|'pair'>,other?:Link,cancelledAt?:MirrorSlot)=>transaction(()=>{
      const tail=last();
      check(isolate && v3() && tail && tail.seq===seq &&
        (tail.phase==='SYNCED' || tail.phase==='OBSERVED' || parked(tail)));
      const links=latest(), prior=other ? [from,other] : [from];
      for(const row of prior) {
        check(row.source==='VIVA' && row.slot && row.slot.date===from.slot?.date && row.remote && row.proof &&
          (row.closureStart===undefined || (row===from && !other && row.closure==='BREAK' && target.closure==='BREAK' && !target.pair)) && !('operatorResolution' in row) &&
          links.some(l=>isDeepStrictEqual(row,l)) && links.filter(l=>l.source==='VIVA' &&
            (l.origin===row.origin || l.remote===row.remote)).length===1);
        if(row.coverage) check(row===from && row.coverage.key===target.key && isDeepStrictEqual(row.coverage.slot,row.slot));
      }
      check(other ? other.key===target.key && other.key!==from.key && !other.pair :
        target.key===from.key || !links.some(l=>l.source==='VIVA' && l.key===target.key));
      check(!links.some(l=>l.source==='VIVA' && l.key!==from.key && l.key!==other?.key &&
        [l.coverage?.key,l.pair].some(k=>k && (k===target.key || k===from.key || k===target.pair))));
      if(target.pair) check(!links.some(l=>l.source==='VIVA' && l.key===target.pair));
      const assign=(old:Link,key:string,closure?:Link['closure'],pair?:string):Link=>({
        source:'VIVA',key,closure,pair,attempt:randomUUID(),revision:old.revision+1,
        slot:old.slot,remote:old.remote,origin:old.origin,proof:old.proof,reassignedFrom:old.key
      });
      const updates=[assign(from,target.key,target.closure,target.pair)];
      if(other) updates.push({...assign(other,from.key,from.closure),cancelledAt});
      else if(from.key!==target.key) updates.push({source:'VIVA',key:from.key,origin:from.origin,
        revision:from.revision+1,attempt:randomUUID(),previous:from.slot,remote:from.remote,proof:from.proof,
        releasedTo:target.key});
      checkIndependent([...prior.map(settledPlace),...updates]);
      for(const link of updates) {
        const {key,attempt}=link,data=JSON.stringify(link);
        decode({seq:++seq,source:'VIVA',identity:key,phase:'OBSERVED',attempt,data});
        db.prepare("INSERT INTO transitions(at,attempt,source,identity,phase,data) VALUES(?,?,'VIVA',?,'OBSERVED',?)")
          .run(Date.now(),attempt,key,data);
      }
    }),
    // Pin the entire verified group atomically. A v1-only worker must refuse
    // this file: it could otherwise treat a superseded cancellation as REMOVE.
    pinCoverage:(seq:number,pins:ReadonlyArray<{link:Link;coverage:Coverage}>)=>transaction(()=>{
      const tail=last();
      check(tail && tail.seq===seq && (tail.phase==='SYNCED' || tail.phase==='OBSERVED' || parked(tail)) && pins.length);
      checkIndependent(pins.map(({link,coverage})=>({...settledPlace(link),coverage})));
      for (const {link,coverage} of pins) {
        const prior=db.prepare(`SELECT * FROM transitions WHERE source='VIVA' AND identity=?
          ORDER BY seq DESC LIMIT 1`).get(link.key);
        check(prior && prior.phase==='SYNCED' && isDeepStrictEqual(decode(prior),link));
        check(!link.pair);
        const attempt=randomUUID(), data=JSON.stringify({...link,attempt,coverage});
        decode({seq:++seq,source:'VIVA',identity:link.key,phase:'OBSERVED',attempt,data});
        db.prepare("INSERT INTO transitions(at,attempt,source,identity,phase,data) VALUES(?,?,'VIVA',?,'OBSERVED',?)")
          .run(Date.now(),attempt,link.key,data);
      }
      // Also fence an already-open older worker at its next owner check.
      db.prepare('UPDATE owner SET binding=? WHERE binding=?').run('v2:'+binding,binding);
      if(!v3()) db.exec('PRAGMA user_version=2');
      guard();
      return seq;
    }),
    append:(seq:number,phase:Phase,link:Link)=>transaction(()=>{
      const tail=last();
      check((tail?.seq ?? 0)===seq);
      if (phase==='SENT' || phase==='OBSERVED') {
        check(!tail || tail.phase==='SYNCED' || tail.phase==='OBSERVED' || parked(tail));
        checkIndependent([phase==='SENT'?link:settledPlace(link)]);
        if (phase==='SENT' && link.source==='VIVA') {
          const prior=db.prepare(`SELECT * FROM transitions WHERE source='VIVA' AND identity=?
            ORDER BY seq DESC LIMIT 1`).get(link.key);
          check(!link.reassignedFrom && !link.releasedTo && (!prior || decode(prior).pair===link.pair) &&
            !link.coverage && (!prior || !decode(prior).coverage) &&
            !latest().some(l=>l.coverage?.key===link.key || l.pair===link.key));
        }
        if (phase==='OBSERVED') {
          const prior=db.prepare(`SELECT * FROM transitions WHERE source=? AND identity=?
            AND phase IN ('SYNCED','OBSERVED') ORDER BY seq DESC LIMIT 1`).get(link.source,link.key);
          check(prior && link.source==='LUNDA');
          const saved=decode(prior);
          check(cursorValue(link.version)>=cursorValue(saved.version) &&
            cursorValue(link.listed)>=cursorValue(saved.listed) &&
            cursorValue(link.listed)>=cursorValue(link.version));
          const {version,listed,attempt}=link;
          check(isDeepStrictEqual({...saved,version,listed,attempt},JSON.parse(JSON.stringify(link))));
        }
      } else {
        check(tail && !parked(tail) && tail.phase===(phase==='ACK'?'SENT':'ACK'));
        const before=decode(tail);
        const after:Link=JSON.parse(JSON.stringify(link));
        check(after.remote && (after.source==='LUNDA' || after.proof));
        if (phase==='ACK' && !before.previous) {
          before.remote=after.remote;
          if (after.proof) before.proof=after.proof;
        }
        check(isDeepStrictEqual(before,after));
      }
      db.prepare('INSERT INTO transitions(at,attempt,source,identity,phase,data) VALUES(?,?,?,?,?,?)')
        .run(Date.now(),link.attempt,link.source,link.key,phase,JSON.stringify(link));
      return seq+1;
    })
  };
}
