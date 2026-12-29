import * as assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtempSync, realpathSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Logger } from '@nestjs/common';
import { mirrorStations } from '../src/integrations/viva/mirror-stations';
import { VivaAdminService } from '../src/integrations/viva/viva-admin.service';
import { VivaRequestGovernorService } from '../src/integrations/viva/viva-request-governor.service';
import { closureSlots, LyubertsySchedule, mirrorRoom, rentalStarts } from '../src/integrations/viva/zavidovo-schedule';
import { LundaClub } from '../src/scheduling/lunda';
import { provisionLyubertsyMirror, startLyubertsyMirror } from '../src/scheduling/lyubertsy-mirror';
import { MongoSchedulingStore } from '../src/scheduling/scheduling.store';
import { breakMarker, eligible } from '../src/scheduling/viva-break-command';
import { openLyubertsyMirror, openZavidovoMirror, prepareLyubertsyMirror, prepareZavidovoMirror } from '../src/scheduling/zavidovo-mirror';

const original=global.fetch, now=Date.now, info=console.info, warn=console.warn;
const dir=mkdtempSync(join(realpathSync(tmpdir()),'lyubertsy-mirror-'));
const profile=mirrorStations.Lyubertsy, date='2030-12-30', next='2030-12-31', station='Lyubertsy';
const mode='LYUBERTSY_MIRROR', apiKey='fixture-only-lyubertsy';
const courts=Array.from({length:7},(_,i)=>'test-room-'+(i+1));
const catalogue=courts.map((uid,i)=>({uid,active:true,number:i+1,name:i===6?'Корт №7 сингл':'Корт №'+(i+1)})).reverse();
// Replace only the partner directory fingerprint inside this isolated test process.
const pin=require('../src/scheduling/lyubertsy-catalog');
const originalPin=pin.lyubertsyCatalogDigest;
const settings=(name:string)=>({mode,file:join(dir,name),apiKey,courts} as const);
let clock=Date.parse('2030-12-29T04:00:00Z');
const stamp=()=>new Date(clock).toISOString();
let locked=false, competing=false, authorized=true, exercise=false, cancelled=false, wrong=false;
let customer=false, lost=false, delayed=false, stale=false, moved=false, details=0;
let record:any, breaks:any[]=[];
const writes:string[]=[], logs:string[]=[];
const store=Object.assign(new MongoSchedulingStore(),{
  async withDayLocks<T>(keys:string[],fn:()=>Promise<T>){
    assert.deepEqual(keys,[station+':'+date]);
    locked=true;try{return await fn();}finally{locked=false;}
  },
  async governLunda(id:string){assert.equal(id,station);clock+=250;},
  async listByDay(id:string,d:string){
    assert.equal(id,station);assert.equal(d,date);
    return competing && locked ? [{stationId:station,date,status:'CONFIRMED',courtId:'court-7',
      startMinute:1380,durationMinutes:60} as import('../src/scheduling/scheduling.types').ScheduleOccurrence] : [];
  }
});
function halfHour(start:string,end:string,minutes:string) {
  return {studioId:profile.studio,roomId:profile.rooms[6],subServiceId:profile.rentals.single,
    timeFrom:date+'T'+start+':00+03:00',timeTo:(end==='00:00'?next:date)+'T'+end+':00+03:00',availableDuration:minutes};
}
const slots=[[halfHour('23:00','23:30','PT1H')],[halfHour('23:30','00:00','PT30M')]];
const offer=(slots:any[])=>({byTrainer:{NO_TRAINER:{slots}}});
const http:typeof fetch=async (target,init)=>{
  const url=new URL(String(target)), headers=new Headers(init?.headers);
  clock+=550;
  assert.equal(url.origin,'https://api.vivacrm.ru');
  assert.equal(init?.redirect,'error');
  assert(!headers.has('x-api-key') && init?.signal);
  const publicRead=url.pathname.startsWith('/end-user/');
  assert.equal(headers.has('authorization'),!publicRead);
  if (url.pathname.endsWith('/timeslots')) {
    assert.equal(url.pathname,'/end-user/api/v1/iSkq6G/products/master-services/'+profile.master+'/timeslots');
    const {subServiceIds}=JSON.parse(String(init.body));
    assert.deepEqual(subServiceIds.length,1);
    assert([profile.rentals.panoramic,profile.rentals.single].includes(subServiceIds[0]));
    return Response.json(offer(subServiceIds[0]===profile.rentals.single ? slots : []));
  }
  if (init.method==='GET') {
    assert.equal(url.searchParams.get('studioId'),profile.studio);
    if (url.pathname==='/api/v1/breaks') return Response.json(breaks);
    assert(url.pathname.endsWith('/exercises'));
    const current=exercise && url.searchParams.get('date')===date && (!cancelled || !publicRead);
    return Response.json(current?[{id:'my-exercise',studioId:profile.studio,roomId:profile.rooms[5],
      date,timeFrom:moved?'09:00':'07:00',timeTo:moved?'10:00':'08:00',canceled:cancelled,status:cancelled?'CANCELED':'ACTIVE'}]:[]);
  }
  assert(locked && headers.get('idempotency-key')===headers.get('x-correlation-id'));
  writes.push('VIVA '+init.method);
  if (init.method==='DELETE') {
    assert.equal(url.pathname,'/api/v1/breaks/'+breaks[0].id);
    breaks=[];return Response.json({});
  }
  assert.equal(url.pathname,'/api/v1/breaks/batch');
  const [item]=JSON.parse(String(init.body));
  assert.equal(item.roomId,profile.rooms[6]);
  assert.equal(item.timeTo,next+'T00:00+03:00');
  breaks=[{...item,id:randomUUID(),studioId:profile.studio,canceled:false}];
  return Response.json(breaks);
};
const provider=(result:unknown,status=200)=>Response.json({result},{status});
const transport:typeof fetch=async(target,init)=>{
  clock+=250;
  const url=new URL(String(target)), headers=new Headers(init?.headers);
  assert.equal(url.origin,'https://partner-api.lundapadel.app');
  assert.equal(headers.get('X-Api-Key'),apiKey);
  assert(!headers.has('Authorization') && init?.signal);
  assert.equal(init.redirect,'error');
  if (init.method==='GET') {
    if (url.pathname==='/v1/courts') return provider(wrong ? catalogue.map((r,i)=>i?r:{...r,uid:'wrong'}) : catalogue);
    if (url.pathname==='/v1/bookings' || url.pathname==='/v1/bookings/changes')
      return provider({items:record?[{...record,updatedAt:stale?stamp():record.updatedAt}]:[],hasNext:false,nextCursor:stamp()});
    assert.equal(url.pathname,'/v1/bookings/load');
    details++;
    if (delayed && record) return provider({},503);
    if (record && (url.searchParams.get('uid')===record.uid || url.searchParams.get('externalId')===record.externalId))
      return provider(record);
    return provider({},404);
  }
  writes.push(url.pathname);
  assert(locked && !record);
  assert.equal(url.pathname,'/v1/bookings/create');
  const {parameters}=JSON.parse(String(init.body));
  assert.deepEqual(parameters.slots,[{courtUid:courts[5],begin:date+'T07:00:00',duration:60}]);
  assert(parameters.placeholder && !parameters.payments.length && !parameters.extraServices.length);
  record={...parameters,uid:'owned-block',customer:customer?{name:'private-name',phone:'private-phone'}:null,
    status:'NOT_PAID',totalPrice:0,payedSum:0,forSplitGame:false,cancellation:null,updatedAt:stamp(),
    begin:date+'T07:00:00',end:date+'T08:00:00'};
  if (lost) throw Error('private-error');
  return provider(record);
};
async function run(){
  Date.now=()=>clock;global.fetch=http;Logger.overrideLogger(false);
  console.info=console.warn=(line:string)=>logs.push(line);
  delete process.env.SCHEDULING_LUNDA_KEY_LYUBERTSY;
  await assert.rejects(provisionLyubertsyMirror(),/LYUBERTSY_MIRROR_CONFIG/);
  await assert.rejects(startLyubertsyMirror(undefined as never),/DISABLED/);
  process.env.SCHEDULING_LUNDA_KEY_LYUBERTSY=apiKey;
  process.env.SCHEDULING_LUNDA_KEY_ZAVIDOVO='other-fixture';
  await assert.rejects(provisionLyubertsyMirror(),/CONFIG/);
  delete process.env.SCHEDULING_LUNDA_KEY_ZAVIDOVO;
  delete process.env.VIVA_ADMIN_API_TOKEN;
  process.env.VIVA_ADMIN_USERNAME='fixture-user';
  process.env.VIVA_ADMIN_PASSWORD='fixture-password';
  process.env.VIVA_ADMIN_TOKEN_URL='https://other.invalid/token';
  let grants=0;
  global.fetch=async (target,init)=>{
    grants++;
    assert.equal(String(target),'https://kc.vivacrm.ru/realms/prod/protocol/openid-connect/token');
    assert.equal(init?.redirect,'error');
    return Response.json({access_token:'fixture-access',expires_in:3600});
  };
  const getReader=()=>VivaAdminService.lyubertsyBreakWorker(mode).scheduleExercisesReader(AbortSignal.timeout(1000));
  await assert.rejects(getReader());
  assert.equal(grants,0);
  delete process.env.VIVA_ADMIN_TOKEN_URL;
  await getReader();
  assert.equal(grants,1);
  global.fetch=http;
  process.env.VIVA_ADMIN_API_TOKEN='synthetic';
  process.env.VIVA_ADMIN_API_BASE_URL='https://api.vivacrm.ru';
  assert.throws(()=>VivaAdminService.lyubertsyBreakWorker('ZAVIDOVO_MIRROR' as never));
  const admin=VivaAdminService.lyubertsyBreakWorker(mode);
  const deps={store,admin,transport,authorize:()=>authorized};
  const discover=()=>LundaClub.lyubertsyCourts(apiKey,store.governLunda.bind(store),transport);
  await assert.rejects(discover());
  assert.throws(()=>prepareLyubertsyMirror(settings('unpinned')));
  pin.lyubertsyCatalogDigest=createHash('sha256').update(JSON.stringify(courts)).digest('hex');
  assert.deepEqual(await discover(),courts);
  wrong=true;await assert.rejects(discover());wrong=false;
  assert.throws(()=>prepareLyubertsyMirror({...settings('permuted'),courts:[...courts].reverse()}));
  assert.throws(()=>prepareLyubertsyMirror({...settings('six'),courts:courts.slice(0,6)}));
  const zadmin=VivaAdminService.zavidovoBreakWorker('ZAVIDOVO_MIRROR');
  const zconfig={...settings('zavidovo'),mode:'ZAVIDOVO_MIRROR' as const,courts:courts.slice(0,6)};
  prepareZavidovoMirror(zconfig);
  assert.throws(()=>openLyubertsyMirror(settings('zavidovo'),deps));
  assert.throws(()=>openZavidovoMirror(zconfig,{...deps,admin:zadmin,
    viva:new LyubertsySchedule(admin,new VivaRequestGovernorService())}),/MIRROR_REVIEW/);
  assert.notEqual(breakMarker('same'),breakMarker('same',station));
  assert.throws(()=>mirrorRoom('court-7'));
  const early={date,courtId:'court-6',startMinute:420,durationMinutes:60};
  assert(eligible(early,clock,station) && !eligible(early,clock));
  assert(!eligible({...early,startMinute:419},clock,station));
  assert(!eligible({...early,startMinute:1381},clock,station));
  assert.equal(rentalStarts(offer(slots),date,'single',station)[0].durationMinutes,60);
  assert.throws(()=>rentalStarts(offer(slots),date,'panoramic',station));
  const open=(name:string)=>openLyubertsyMirror(settings(name),deps);
  const create=(name:string)=>{prepareLyubertsyMirror(settings(name));return open(name);};
  let worker=create('inbound');
  assert.throws(()=>openLyubertsyMirror(settings('inbound'),{...deps,admin:zadmin as never}));
  assert.throws(()=>openLyubertsyMirror({...settings('inbound'),apiKey:'fixture-rotated'},deps));
  // A stale previous-day list and a matching page must not hide a move.
  // No write is planned, so only a real detail reload can catch the failure.
  record={uid:'yesterday',updatedAt:stamp(),status:'PAID',placeholder:false,totalPrice:100,payedSum:100,
    slots:[{courtUid:courts[0],begin:'2030-12-29T10:00:00',duration:60}],
    begin:'2030-12-29T10:00:00',end:'2030-12-29T11:00:00'};
  const oldPage=await worker.changes();
  delayed=true;
  const previousLoads=details;
  assert.equal(await worker.syncNext(date,false,oldPage),'UNAVAILABLE');
  assert.equal(details,previousLoads+1);
  delayed=false;
  record={uid:'foreign-booking',updatedAt:stamp(),status:'PAID',placeholder:false,totalPrice:100,payedSum:100,
    slots:[{courtUid:courts[6],begin:date+'T23:00:00',duration:60}],begin:date+'T23:00:00',end:next+'T00:00:00'};
  wrong=true;assert.equal(await worker.syncNext(date),'UNAVAILABLE');wrong=false;
  const page=await worker.changes();
  assert.deepEqual(worker.changeDates(page.bookings),[date]);
  worker.inbox!.accept(page,[date]);
  const before=details;
  competing=true;
  const task=worker.syncNext(date,false,page);
  assert.equal(await worker.syncNext(date),'BUSY');
  assert.equal(await task,'CONFLICT');
  assert(details>before);
  competing=false;stale=true;assert.equal(await worker.syncNext(date),'UNAVAILABLE');stale=false;
  assert.deepEqual(writes,[]);
  assert.equal(await worker.syncNext(date),'SYNCED');
  assert.throws(()=>closureSlots(breaks,date));
  worker.close();worker=open('inbound');
  assert.equal(worker.inbox!.cursor(),page.next);
  assert.deepEqual(worker.inbox!.restore(),[date]);
  assert.equal(await worker.syncNext(date),'CURRENT');
  assert.deepEqual(writes,['VIVA POST']);
  record={...record,status:'CANCELLED',updatedAt:stamp(),slots:[]};
  assert.equal(await worker.syncNext(date),'SYNCED');
  assert.deepEqual(writes,['VIVA POST','VIVA DELETE']);
  worker.close();
  exercise=true; record=undefined;
  worker=create('outbound');authorized=false;
  assert.equal(await worker.syncNext(date),'REVIEW');
  assert(!record);authorized=true;
  assert.equal(await worker.syncNext(date),'SYNCED');
  assert.equal(await worker.syncNext(date),'CURRENT');
  moved=true;
  assert.equal(await worker.syncNext(date),'REVIEW');
  moved=false;cancelled=true;
  assert.equal(await worker.syncNext(date),'REVIEW');
  assert.equal(writes.length,3);worker.close();cancelled=false;
  for (const reason of ['lost','customer','delayed']) {
    record=undefined;lost=reason==='lost';customer=reason==='customer';delayed=reason==='delayed';
    worker=create(reason);
    const count:number=writes.length;
    assert.equal(await worker.syncNext(date),'UNKNOWN');worker.close();
    delayed=false;
    worker=open(reason);
    assert.equal(await worker.syncNext(date,true),reason==='delayed'?'SYNCED':'UNKNOWN');
    assert.equal(writes.length,count+1);
    worker.close();
    assert(!readFileSync(settings(reason).file).includes('private-'));
  }
  assert(!/private-|fixture-only|owned-block|foreign-booking/.test(logs.join('')));
}
run().then(()=>info('Lyubertsy mirror: seven courts, midnight, isolation, both directions, recovery OK'))
  .catch(e=>{console.error(e,logs.slice(-3));process.exitCode=1;})
  .finally(()=>{
    pin.lyubertsyCatalogDigest=originalPin;
    Date.now=now;global.fetch=original;console.info=info;console.warn=warn;
    rmSync(dir,{recursive:true,force:true});
  });
