import { createHash, randomUUID } from 'node:crypto';
import { readFileSync, renameSync, writeFileSync, closeSync, fsyncSync, lstatSync, openSync, realpathSync, constants, fstatSync } from 'node:fs';
import { isDeepStrictEqual } from 'node:util';
import { dirname, isAbsolute } from 'node:path';
import { cursorValue } from './simulation/observed';
import type { MirrorSlot } from './viva-break-command';

export type Coverage = {key:string;slot:MirrorSlot};
export type Link = {
  coverage?:Coverage;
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
  if (row.phase!=='SENT' || link.previous) check(link.remote &&
    (link.source==='LUNDA' || (link.proof && /^[a-f0-9]{64}$/.test(link.proof))));
  if (row.phase==='OBSERVED' && link.source==='VIVA') check(link.coverage);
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
function connect(file:string,access?:'ro'|'rw'):Database {
  parent(file);
  const stat=lstatSync(file,{bigint:true});
  check(stat.isFile() && stat.nlink===1n && Number(stat.uid)===process.getuid?.() && (stat.mode&0o777n)===0o600n);
  // Node 22.13 ignores SQLite URI flags. Open without O_CREAT and compare
  // identities on both sides of SQLite's open before touching the journal.
  const fd=access ? openSync(file,constants.O_NOFOLLOW|(access==='ro'?constants.O_RDONLY:constants.O_RDWR)) : undefined;
  const unchanged=()=>{
    if (fd===undefined) return;
    const opened=fstatSync(fd,{bigint:true}), current=lstatSync(file,{bigint:true});
    check(opened.isFile() && opened.dev===stat.dev && opened.ino===stat.ino &&
      opened.dev===current.dev && opened.ino===current.ino &&
      opened.nlink===1n && opened.uid===stat.uid && (opened.mode&0o777n)===0o600n);
  };
  try {
    unchanged();
    const db:Database=new (require('node:sqlite').DatabaseSync)(file,{readOnly:access==='ro'});
    try {
      unchanged();
      db.exec('PRAGMA trusted_schema=OFF; PRAGMA synchronous=FULL; PRAGMA busy_timeout=2000;');
      return db;
    } catch (e) {db.close();throw e;}
  } finally {if (fd!==undefined) closeSync(fd);}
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

export function openMirrorJournal(file:string,binding:string,access?:'ro'|'rw') {
  check(access===undefined || access==='ro' || access==='rw');
  const db=connect(file,access), original=lstatSync(file,{bigint:true});
  const guard=()=>{
    const stat=lstatSync(file,{bigint:true});
    check(stat.ino===original.ino && stat.dev===original.dev && stat.nlink===1n &&
      (stat.mode&0o777n)===0o600n && db.prepare(`SELECT 1 FROM owner, pragma_user_version
        WHERE (user_version=1 AND binding=?) OR (user_version=2 AND binding=?)`).get(binding,'v2:'+binding));
  };
  try {
    guard();
    check(db.prepare('SELECT 1 FROM pragma_application_id WHERE application_id=1515408693').get() &&
      db.prepare('SELECT 1 FROM pragma_user_version WHERE user_version IN (1,2)').get() &&
      db.prepare("SELECT 1 FROM pragma_quick_check WHERE quick_check='ok'").get());
  } catch (e) {db.close();throw e;}
  const last=()=>db.prepare('SELECT * FROM transitions ORDER BY seq DESC LIMIT 1').get();
  const transaction=<T>(fn:()=>T)=>{
    guard();
    db.exec(access==='ro'?'BEGIN':'BEGIN IMMEDIATE');
    try {const value=fn();db.exec('COMMIT');return value;}
    catch (e) {db.exec('ROLLBACK');throw e;}
  };
  // The journal is append-only. A sidecar records eligibility for read-only
  // recovery, never a receipt. A stale copy cannot authorize a different SENT.
  const marker=file+'.remove-check';
  const removal=(seq:number,link:Link)=>{
    const row=last();
    check(row && row.seq===seq && row.phase==='SENT' && link.source==='VIVA' &&
      link.previous && !link.slot && isDeepStrictEqual(decode(row),JSON.parse(JSON.stringify(link))));
    const prior=db.prepare(`SELECT * FROM transitions WHERE source=? AND identity=?
      AND phase='SYNCED' ORDER BY seq DESC LIMIT 1`).get(link.source,link.key);
    check(prior);
    const saved=decode(prior);
    check(saved.revision+1===link.revision && saved.remote===link.remote && saved.origin===link.origin &&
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
  return {
    allowReadback:(seq:number,link:Link,reason:string)=>transaction(()=>{
      check(access!=='ro' && reasons.includes(reason));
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
      const links:Link[]=db.prepare(`SELECT * FROM transitions WHERE seq IN
        (SELECT max(seq) FROM transitions WHERE phase IN ('SYNCED','OBSERVED') GROUP BY source,identity)`).all()
        .map(decode);
      return {seq:tail?.seq ?? 0,links,
        pending:tail && tail.phase!=='SYNCED' && tail.phase!=='OBSERVED' ? {phase:tail.phase,link:decode(tail)} : undefined};
    }),
    // Pin the entire verified group atomically. A v1-only worker must refuse
    // this file: it could otherwise treat a superseded cancellation as REMOVE.
    pinCoverage:(seq:number,pins:ReadonlyArray<{link:Link;coverage:Coverage}>)=>transaction(()=>{
      const tail=last();
      check(tail && tail.seq===seq && (tail.phase==='SYNCED' || tail.phase==='OBSERVED') && pins.length);
      for (const {link,coverage} of pins) {
        const prior=db.prepare(`SELECT * FROM transitions WHERE source='VIVA' AND identity=?
          ORDER BY seq DESC LIMIT 1`).get(link.key);
        check(prior && prior.phase==='SYNCED' && isDeepStrictEqual(decode(prior),link));
        const attempt=randomUUID(), data=JSON.stringify({...link,attempt,coverage});
        decode({seq:++seq,source:'VIVA',identity:link.key,phase:'OBSERVED',attempt,data});
        db.prepare("INSERT INTO transitions(at,attempt,source,identity,phase,data) VALUES(?,?,'VIVA',?,'OBSERVED',?)")
          .run(Date.now(),attempt,link.key,data);
      }
      // Also fence an already-open older worker at its next owner check.
      db.prepare('UPDATE owner SET binding=? WHERE binding=?').run('v2:'+binding,binding);
      db.exec('PRAGMA user_version=2');
      guard();
      return seq;
    }),
    append:(seq:number,phase:Phase,link:Link)=>transaction(()=>{
      const tail=last();
      check((tail?.seq ?? 0)===seq);
      if (phase==='SENT' || phase==='OBSERVED') {
        check(!tail || tail.phase==='SYNCED' || tail.phase==='OBSERVED');
        if (phase==='SENT' && link.source==='VIVA') {
          const prior=db.prepare(`SELECT * FROM transitions WHERE source='VIVA' AND identity=?
            ORDER BY seq DESC LIMIT 1`).get(link.key);
          check(!link.coverage && (!prior || !decode(prior).coverage) &&
            !db.prepare(`SELECT 1 FROM transitions WHERE source='VIVA' AND phase='OBSERVED'
              AND json_extract(data,'$.coverage.key')=? LIMIT 1`).get(link.key));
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
        check(tail && tail.phase===(phase==='ACK'?'SENT':'ACK'));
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
