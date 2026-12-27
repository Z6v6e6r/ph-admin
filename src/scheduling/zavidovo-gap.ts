import { createHmac, randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, realpathSync } from 'node:fs';
import { tmpdir, userInfo } from 'node:os';
import { dirname } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { Logger } from '@nestjs/common';
import { VivaAdminService } from '../integrations/viva/viva-admin.service';
import { VivaRequestGovernorService } from '../integrations/viva/viva-request-governor.service';
import { ZavidovoSchedule } from '../integrations/viva/zavidovo-schedule';
import { LundaClub } from './lunda';
import { type Link, openMirrorJournal } from './mirror-journal';
import { MongoSchedulingStore, type SchedulingStore } from './scheduling.store';
import { cursorValue } from './simulation/observed';
import { eligible, type MirrorSlot } from './viva-break-command';
import { type Interval, overlaps } from './viva-grid';

type Settings={mode:'ZAVIDOVO_SINGLE_GAP';file:string;apiKey:string;courts:readonly string[]};
export type GapPermit=Readonly<{
  target:'LUNDA';action:'BLOCK';sourceKey:string;desired:Readonly<MirrorSlot>;
  binding:string;journalSeq:number;expiresAt:number;
}>;
type Dependencies={
  viva:Pick<ZavidovoSchedule,'simulationDay'>;
  store:Required<Pick<SchedulingStore,'governLunda'|'listByDay'|'withDayLocks'>>;
  transport:typeof fetch;
  // Trusted, synchronous server policy must pin the whole permit and the sole writer.
  authorize:(permit:GapPermit)=>boolean;
};
type Phase='PREFLIGHT'|'BLOCK'|'VERIFY';
type State='READY'|'REVIEW'|'UNKNOWN'|'CURRENT'|'SYNCED';

const allowed:readonly MirrorSlot[]=[
  {date:'2026-12-28',courtId:'court-1',startMinute:1080,durationMinutes:60},
  {date:'2026-12-29',courtId:'court-1',startMinute:720,durationMinutes:120},
  {date:'2026-12-30',courtId:'court-1',startMinute:720,durationMinutes:120},
  {date:'2026-12-30',courtId:'court-1',startMinute:1020,durationMinutes:120}
];
function check(ok:unknown):asserts ok {if (!ok) throw Error('GAP_REVIEW');}
function same(a:Interval,b:Interval) {
  return a.courtId===b.courtId && a.startMinute===b.startMinute && a.durationMinutes===b.durationMinutes;
}

// One offline-selected interval per invocation. No startup hook, queue or recovery loop.
// Never adopt, move, remove or release another block, even when its minutes match.
async function execute(settings:Settings,deps:Dependencies,input:GapPermit,phase:Phase):Promise<State> {
  let journal:ReturnType<typeof openMirrorJournal>|undefined;
  let sent=false;
  try {
    const {viva,store,transport,authorize}=deps;
    check(['PREFLIGHT','BLOCK','VERIFY'].includes(phase));
    check(settings.mode==='ZAVIDOVO_SINGLE_GAP' && store instanceof MongoSchedulingStore);
    const permit=Object.freeze({...input,desired:Object.freeze({...input.desired})});
    const {desired,sourceKey,expiresAt,journalSeq}=permit;
    const {date}=desired;
    check(Object.keys(permit).sort().join(',')==='action,binding,desired,expiresAt,journalSeq,sourceKey,target' &&
      Object.keys(desired).sort().join(',')==='courtId,date,durationMinutes,startMinute' &&
      permit.action==='BLOCK' && permit.target==='LUNDA' &&
      allowed.some(s=>s.date===date && same(s,desired)) &&
      typeof sourceKey==='string' && /^[a-f0-9]{64}$/.test(sourceKey) &&
      Number.isSafeInteger(journalSeq) && journalSeq>0 && Number.isSafeInteger(expiresAt));
    let createOnce:string|undefined;
    const courtUid=settings.courts[0];
    const guarded:typeof fetch=async (target,init)=>{
      check(typeof target==='string' && init?.redirect==='error');
      const base='https://partner-api.lundapadel.app/v1/';
      if (init.method==='GET') {
        check(!init.body && ['courts','bookings','bookings/load'].some(path=>target.split('?')[0]===base+path));
      } else {
        const externalId=createOnce;
        createOnce=undefined;
        check(sent && externalId && phase==='BLOCK' && init.method==='POST' &&
          target===base+'bookings/create' && typeof init.body==='string' && Date.now()<expiresAt);
        permitted();
        check(Date.now()>=lockStart && Date.now()-lockStart<9000);
        const begin=date+'T'+desired.startMinute/60+':00:00';
        check(isDeepStrictEqual(JSON.parse(init.body),{parameters:{externalId,placeholder:true,
          slots:[{courtUid,begin,duration:desired.durationMinutes}],extraServices:[],payments:[]}}));
      }
      return transport(target,init);
    };
    const club=LundaClub.zavidovoMirror(settings.apiKey,settings.courts,store.governLunda.bind(store),guarded);
    check(club.binding===permit.binding);
    const start=Date.now();
    function permitted() {
      check(authorize(permit)===true);
      const now=Date.now();
      check(now>=start && now<expiresAt && expiresAt-start<=300000 && eligible(desired,now));
    }
    permitted();
    const log=journal=openMirrorJournal(settings.file,club.binding,phase==='BLOCK'?'rw':'ro');
    const {pending,links,seq}=log.snapshot();
    if (pending) return 'UNKNOWN';
    const old=links.find(l=>l.source==='VIVA' && l.key===sourceKey);
    check(!links.some(l=>l!==old && l.slot?.date===date && overlaps(l.slot,desired)));
    if (old) check(old.slot?.date===date && same(old.slot,desired) && !old.previous &&
      old.revision===1 && old.remote && old.proof);
    check(seq===journalSeq || (old && phase==='BLOCK' && seq===journalSeq+3));
    check(phase!=='VERIFY' || old);

    async function read(owned?:Link) {
      const began=Date.now();
      const [source,target]=await Promise.allSettled([viva.simulationDay(date),club.read(date)]);
      check(source.status==='fulfilled' && target.status==='fulfilled');
      const {observations,snapshot}=source.value;
      const checkedAt=Date.parse(snapshot.checkedAt);
      check(checkedAt>=began && checkedAt<=Date.now() && snapshot.closures &&
        !snapshot.rentalFailures?.panoramic && !snapshot.unverifiedCourts.some(id=>/^court-[1-6]$/.test(id)));
      const sources=observations.filter(o=>o.key===sourceKey);
      const slot=sources[0]?.slot;
      const occupied=snapshot.slots.filter(s=>overlaps(s,desired));
      check(sources.length===1 && slot && slot.kind!=='closure' && same(slot,desired) &&
        observations.filter(o=>o.slot && overlaps(o.slot,desired)).length===1 &&
        occupied.length===1 && same(occupied[0],slot) && occupied[0].kind===slot.kind &&
        !snapshot.closures.some(s=>overlaps(s,desired)));
      const expected=owned && createHmac('sha256',club.binding).update(owned.remote!).digest('hex');
      let matches=0;
      for (const row of target.value) {
        check(cursorValue(row.listedAt ?? row.updatedAt)>=cursorValue(row.updatedAt));
        if (row.cancelled) continue;
        const [s]=row.slots;
        check(row.slots.length===1 && s.date===date && /^court-[1-6]$/.test(s.courtId));
        if (overlaps(s,desired)) {
          check(expected && row.key===expected && s.technical && same(s,desired));
          matches++;
        }
      }
      if (owned) check(matches===1 && await club.verify(owned));
      for (const row of await store.listByDay('Zavidovo',date)) {
        check(row.stationId==='Zavidovo' && row.date===date &&
          (row.status==='CANCELLED' || (row.status==='CONFIRMED' && !overlaps(row,desired))));
      }
      check(Date.now()>=checkedAt && Date.now()-began<30000);
    }

    await read(old);
    permitted();
    check(log.snapshot().seq===seq);
    if (old) return 'CURRENT';
    if (phase==='PREFLIGHT') return 'READY';
    check(phase==='BLOCK');
    const link:Link={source:'VIVA',key:sourceKey,revision:1,slot:desired,origin:randomUUID(),attempt:randomUUID()};
    const lockStart=Date.now();
    await store.withDayLocks(['Zavidovo:'+date],async()=>{
      await read();
      const result=await club.apply(link,()=>{
        permitted();
        check(!sent && Date.now()>=lockStart && Date.now()-lockStart<7500);
        log.append(seq,'SENT',link);
        sent=true;
        createOnce=link.origin;
        check(Date.now()<expiresAt && Date.now()-lockStart<9000 && eligible(desired,Date.now()));
      });
      check(sent && result.state==='SYNCED' && result.uid && result.placeholderProof);
      link.remote=result.uid;
      link.proof=result.placeholderProof;
    });
    // Until both calendars and both provider IDs agree, leave SENT unresolved.
    // The normal worker cannot recover a create from SENT or replay it.
    check(sent && link.remote && link.proof);
    await read(link);
    const ack=log.append(seq+1,'ACK',link);
    log.append(ack,'SYNCED',link);
    return 'SYNCED';
  } catch {
    if (sent) return 'UNKNOWN';
    try {if (journal?.snapshot().pending) return 'UNKNOWN';} catch {return 'UNKNOWN';}
    return 'REVIEW';
  } finally {journal?.close();}
}

// No caller-supplied authorization or dependency injection on the operational path.
const file='/var/lib/phab-zavidovo-mirror/zavidovo-mirror.sqlite';
const policy='/etc/padlhub/zavidovo-gap.json';
function runtimeBinding(apiKey:string) {
  const values=['MONGODB_URI','MONGODB_DB','VIVA_ADMIN_MONGODB_DB','VIVA_ADMIN_MONGODB_COLLECTION',
    'VIVA_ADMIN_API_BASE_URL','VIVA_ADMIN_TOKEN_URL','VIVA_ADMIN_CLIENT_ID','VIVA_ADMIN_USERNAME',
    'VIVA_ADMIN_PASSWORD','VIVA_ADMIN_API_TOKEN'].map(key=>[key,process.env[key] ?? null]);
  return createHmac('sha256',apiKey).update(JSON.stringify(['zavidovo-gap/v1',...values])).digest('hex');
}
function approval(phase:Phase,apiKey:string) {
  const dir=lstatSync(dirname(policy));
  check(dir.uid===0 && dir.isDirectory() && !(dir.mode&0o022) && realpathSync(policy)===policy);
  const fd=openSync(policy,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
  try {
    const stat=fstatSync(fd);
    check(stat.uid===0 && stat.gid===process.getgid?.() && stat.nlink===1 && stat.isFile() &&
      (stat.mode&0o777)===0o640 && stat.size<=2048);
    const grant=JSON.parse(readFileSync(fd,'utf8'));
    check(grant.mode==='ZAVIDOVO_SINGLE_GAP' && grant.phase===phase &&
      grant.runtimeBinding===runtimeBinding(apiKey) && ['mongo','env'].includes(grant.vivaSource) &&
      Object.keys(grant).sort().join(',')==='mode,permit,phase,runtimeBinding,vivaSource');
    return {permit:grant.permit as GapPermit,vivaSource:grant.vivaSource as string};
  } finally {closeSync(fd);}
}

function stopped() {
  const fields=execFileSync('/usr/bin/systemctl',['show','phab-zavidovo-mirror.service','--all',
    '--property=LoadState,ActiveState,MainPID,ControlPID,Job'],{
      encoding:'utf8',timeout:1500,env:{LANG:'C',PATH:'/usr/bin:/bin'},stdio:['ignore','pipe','ignore']
    }).trim().split('\n');
  return ['LoadState=loaded','MainPID=0','ControlPID=0','Job='].every(key=>fields.includes(key)) &&
    (fields.includes('ActiveState=failed') || fields.includes('ActiveState=inactive'));
}

async function main():Promise<State> {
  const phase=process.argv[2] as Phase;
  check(process.argv.length===3 && ['PREFLIGHT','BLOCK','VERIFY'].includes(phase));
  check(process.platform==='linux' && userInfo().username==='phabsched' && process.getuid?.()!==0 &&
    process.env.NODE_ENV==='production' && process.env.MONGODB_URI &&
    !Object.keys(process.env).some(k=>k.startsWith('SCHEDULING_') &&
      !['SCHEDULING_LUNDA_JSON','SCHEDULING_LUNDA_KEY_ZAVIDOVO','SCHEDULING_VIVA_ZAVIDOVO'].includes(k)));
  const apiKey=process.env.SCHEDULING_LUNDA_KEY_ZAVIDOVO;
  const config=JSON.parse(process.env.SCHEDULING_LUNDA_JSON ?? '').Zavidovo;
  check(config.mode==='observe' && apiKey && stopped());
  const grant=approval(phase,apiKey);
  const courts=Array.from({length:6},(_,i)=>config.courts['court-'+(i+1)]);
  const settings:Settings={mode:'ZAVIDOVO_SINGLE_GAP',file,apiKey,courts};
  Logger.overrideLogger(false);
  const store=new MongoSchedulingStore(),admin=new VivaAdminService();
  // This guard only exists in the standalone child, never in the API process.
  const network=global.fetch;
  global.fetch=async (target,init)=>{
    check(typeof target==='string' || target instanceof URL);
    const url=new URL(target);
    const viva=url.origin==='https://api.vivacrm.ru';
    const token='https://kc.vivacrm.ru/realms/prod/protocol/openid-connect/token';
    check((init?.method==='GET' && viva && ['/api/v1/breaks','/api/v1/exercises',
      '/end-user/api/v1/iSkq6G/exercises'].includes(url.pathname)) ||
      (init?.method==='POST' && (url.href===token || (viva &&
        /^\/end-user\/api\/v1\/iSkq6G\/products\/master-services\/[0-9a-f-]{36}\/timeslots$/.test(url.pathname)))));
    return network(target,{...init,redirect:'error'});
  };
  try {
    await admin.onModuleInit();
    const settingsSource=await admin.getSettings();
    check(settingsSource.source===grant.vivaSource && settingsSource.baseUrl==='https://api.vivacrm.ru');
    const viva=new ZavidovoSchedule(admin,new VivaRequestGovernorService());
    return await execute(settings,{store,viva,transport:network,
      authorize:permit=>stopped() &&
        isDeepStrictEqual(approval(phase,apiKey),{permit,vivaSource:grant.vivaSource})},grant.permit,phase);
  } finally {
    await Promise.allSettled([admin.onModuleDestroy(),store.close()]);
    global.fetch=network;
  }
}

if (require.main===module) {
  void main().catch(()=>'UNKNOWN' as const).then(state=>{
    process.stdout.write('ZAVIDOVO_GAP '+state+'\n');
    process.exitCode=['READY','CURRENT','SYNCED'].includes(state)?0:1;
  });
}

// Offline fixtures only. The production file and policy have no test override.
export async function testZavidovoGap(settings:Settings,deps:Dependencies,input:GapPermit,phase:Phase):Promise<State> {
  check(process.env.NODE_ENV==='test' && process.env.SCHEDULING_MEMORY_STORE==='true' &&
    dirname(dirname(settings.file))===realpathSync(tmpdir()) && settings.file!==file);
  return execute(settings,deps,input,phase);
}
