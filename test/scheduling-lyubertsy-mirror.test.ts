import * as assert from 'node:assert/strict';
import { createHash, createHmac, randomUUID } from 'node:crypto';
import { mkdtempSync, realpathSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Logger } from '@nestjs/common';
import { mirrorStations } from '../src/integrations/viva/mirror-stations';
import { VivaAdminService } from '../src/integrations/viva/viva-admin.service';
import { VivaRequestGovernorService } from '../src/integrations/viva/viva-request-governor.service';
import { closureSlots, LyubertsySchedule, PiterSchedule, mirrorRoom, rentalStarts } from '../src/integrations/viva/zavidovo-schedule';
import { LundaClub, configuredClubs } from '../src/scheduling/lunda';
import { provisionLyubertsyMirror, startLyubertsyMirror } from '../src/scheduling/lyubertsy-mirror';
import { provisionPiterMirror, startPiterMirror } from '../src/scheduling/piter-mirror';
import { MongoSchedulingStore } from '../src/scheduling/scheduling.store';
import { breakMarker, eligible, runningBreakChange } from '../src/scheduling/viva-break-command';
import { openPiterMirror, preparePiterMirror, openLyubertsyMirror, openZavidovoMirror, prepareLyubertsyMirror, prepareZavidovoMirror } from '../src/scheduling/zavidovo-mirror';

const original=global.fetch, now=Date.now, info=console.info, warn=console.warn;
async function suite(station:'Lyubertsy'|'Piter'){
const piter=station==='Piter';
const dir=mkdtempSync(join(realpathSync(tmpdir()),station+'-mirror-'));
const profile=mirrorStations[station], date='2030-12-30', next='2030-12-31';
const apiKey='fixture-only-'+station;
const courts=Array.from({length:piter?10:7},(_,i)=>'test-room-'+(i+1));
const last=courts.length-1, format=piter?'panoramic':'single';
const catalogue=courts.map((uid,i)=>({uid,active:true,number:i+1,name:!piter&&i===6?'Корт №7 сингл':'Корт №'+(i+1)})).reverse();
// Replace only the partner directory fingerprint inside this isolated test process.
const pin=piter?require('../src/scheduling/piter-catalog'):require('../src/scheduling/lyubertsy-catalog');
const digest=piter?'piterCatalogDigest':'lyubertsyCatalogDigest';
const originalPin=pin[digest];
const settings=(name:string)=>({file:join(dir,name),apiKey,courts});
const prepare=(config:ReturnType<typeof settings>)=>piter ? preparePiterMirror({...config,mode:'PITER_MIRROR'}) :
  prepareLyubertsyMirror({...config,mode:'LYUBERTSY_MIRROR'});
const provision=piter?provisionPiterMirror:provisionLyubertsyMirror;
const start=piter?startPiterMirror:startLyubertsyMirror;
const makeAdmin=()=>piter?VivaAdminService.piterBreakWorker('PITER_MIRROR'):VivaAdminService.lyubertsyBreakWorker('LYUBERTSY_MIRROR');
const keyName='SCHEDULING_LUNDA_KEY_'+station.toUpperCase();
const proofName='SCHEDULING_LUNDA_'+station.toUpperCase()+'_CONTACT_PROOF';
let clock=Date.parse('2030-12-29T04:00:00Z');
const stamp=()=>new Date(clock).toISOString();
let locked=false, competing=false, authorized=true, exercise=false, cancelled=false, wrong=false;
let secondExercise=false, lateLock=false, firstOccupied=false;
let assigned=false,skew=0,otherExternal=false;
let listOverride:Record<string,unknown>={};
const contact={name:'private-service',phone:'private-contact'};
const contactPin=createHmac('sha256',apiKey).update(JSON.stringify([station+'/mirror/contact/v1',contact.name,contact.phone])).digest('hex');
let customer=false, lost=false, delayed=false, stale=false, moved=false, details=0;
let record:any, older:any, dailyLookup=false, breaks:any[]=[];
let checkingBreaks=false,changedBreak=false,readBreaks=0;
let hiddenActive=false,technicalName='',overnight=false,rescheduled=false,historyDown=false;
let exerciseDate=date, courtIndex=5, exerciseCourt=5, duplicate=false, denyRemove=false, loseUpdate=false;
let rejectActive=false;
let loseCancel=false, rejectAfterRemove=false, changedAtSend=false, removePending=false;
const excluded=new Set<string>();
const keyFor=(day:string)=>station+':'+day;
const writes:string[]=[], logs:string[]=[];
const store=Object.assign(new MongoSchedulingStore(),{
  async withDayLocks<T>(keys:string[],fn:()=>Promise<T>){
    assert.deepEqual(keys,exerciseDate===date ? [keyFor(date)] : [keyFor(date),keyFor(next)]);
    if (lateLock) clock=Date.parse(date+'T07:00:00+03:00');
    locked=true;try{return await fn();}finally{locked=false;}
  },
  async governLunda(id:string){assert.equal(id,station);clock+=250;},
  async listByDay(id:string,d:string){
    assert.equal(id,station);assert([date,next].includes(d));
    if(firstOccupied) return [{stationId:station,date,status:'CONFIRMED',courtId:'court-1',
      startMinute:420,durationMinutes:60} as import('../src/scheduling/scheduling.types').ScheduleOccurrence];
    return competing && locked ? [{stationId:station,date,status:'CONFIRMED',courtId:'court-'+courts.length,
      startMinute:1380,durationMinutes:60} as import('../src/scheduling/scheduling.types').ScheduleOccurrence] : [];
  }
});
function halfHour(start:string,end:string,minutes:string) {
  return {studioId:profile.studio,roomId:profile.rooms[last],subServiceId:profile.rentals[format],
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
    const {subServiceIds,date:searched}=JSON.parse(String(init.body));
    assert.deepEqual(subServiceIds.length,1);
    assert(subServiceIds[0] && [profile.rentals.panoramic,profile.rentals.single].includes(subServiceIds[0]));
    return Response.json(offer(searched===date && subServiceIds[0]===profile.rentals[format] ? slots : []));
  }
  if (init.method==='GET') {
    assert.equal(url.searchParams.get('studioId'),profile.studio);
    if (url.pathname==='/api/v1/breaks') {
      if (!checkingBreaks) return Response.json(breaks);
      const target=url.searchParams.get('dateTo')!;
      if (target!==date) {excluded.add(target);return Response.json([]);}
      if (url.searchParams.get('includeCanceled')==='true' && historyDown) return Response.json({}, {status:503});
      if (url.searchParams.get('includeCanceled')==='false' && hiddenActive) return Response.json([{
        ...breaks[0],canceled:false,comment:breakMarker(randomUUID(),station),
        timeFrom:date+'T12:00+03:00',timeTo:date+'T13:00+03:00'}]);
      if (changedBreak && ++readBreaks===2) return Response.json([]);
      return Response.json(breaks.filter(b=>!b.canceled || url.searchParams.get('includeCanceled')==='true'));
    }
    assert(url.pathname.endsWith('/exercises'));
    const day=url.searchParams.get('date')!;
    if (technicalName) {
      const shown=overnight?'2030-12-29':date;
      if (rescheduled) {
        const on=day===next;
        return Response.json(on || (!publicRead && day===shown) ? [{id:'private-exercise',studioId:profile.studio,
          roomId:profile.rooms[5],date:day,timeFrom:'10:00',timeTo:'11:00',
          type:{name:technicalName},canceled:!on,status:on?'ACTIVE':'CANCELED'}] : []);
      }
      return Response.json(day===shown?[{id:'private-exercise',studioId:profile.studio,roomId:profile.rooms[5],
        date:day,timeFrom:day+(overnight?'T22:00':'T07:00'),timeTo:date+(overnight?'T08:00':'T10:00'),
        type:{name:technicalName},canceled:false,status:'ACTIVE'}]:[]);
    }
    if (cancelled && !publicRead && day!==date) excluded.add(day);
    const copy=duplicate && day===next;
    const current=exercise && (copy || (day===exerciseDate && (!cancelled || !publicRead)));
    const off=cancelled && !copy;
    const extra=secondExercise && day===date ? [{id:'already-started',studioId:profile.studio,
      roomId:profile.rooms[0],date:day,timeFrom:'07:00',timeTo:'08:00',canceled:false,status:'ACTIVE'}] : [];
    return Response.json(current?[...extra,{id:'my-exercise',studioId:profile.studio,roomId:profile.rooms[exerciseCourt],
      date:day,timeFrom:moved?'09:00':'07:00',timeTo:moved?'10:00':'08:00',canceled:off,status:off?'CANCELED':'ACTIVE'}]:[]);
  }
  assert(locked && headers.get('idempotency-key')===headers.get('x-correlation-id'));
  writes.push('VIVA '+init.method);
  if (init.method==='DELETE') {
    assert.equal(url.pathname,'/api/v1/breaks/'+breaks[0].id);
    breaks=[];return Response.json({});
  }
  assert.equal(url.pathname,'/api/v1/breaks/batch');
  const [item]=JSON.parse(String(init.body));
  assert.equal(item.roomId,profile.rooms[last]);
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
    if (url.pathname==='/v1/bookings' || url.pathname==='/v1/bookings/changes') {
      dailyLookup=!!record;
      return provider({items:record?[{...record,...listOverride,updatedAt:stale?stamp():skew?new Date(Date.parse(record.updatedAt)+skew).toISOString():record.updatedAt}]:[],hasNext:false,nextCursor:stamp()});
    }
    assert.equal(url.pathname,'/v1/bookings/load');
    details++;
    if (otherExternal && record && url.searchParams.has('externalId')) return provider({...record,payedSum:100});
    if (older && !dailyLookup) return provider(older);
    dailyLookup=false;
    if (delayed && record) return provider({},503);
    if (rejectAfterRemove && removePending) return provider({},503);
    if (changedAtSend && locked && url.searchParams.has('uid')) return provider({...record,payedSum:100});
    if (record && (url.searchParams.get('uid')===record.uid || url.searchParams.get('externalId')===record.externalId))
      return provider(record);
    return provider({},404);
  }
  writes.push(url.pathname);
  assert(locked);
  const {parameters}=JSON.parse(String(init.body));
  if (url.pathname==='/v1/bookings/update') {
    const begin=exerciseDate+(moved?'T09:00:00':'T07:00:00');
    assert.deepEqual(parameters,{uid:'owned-block',slots:[{courtUid:courts[exerciseCourt],begin,duration:60}]});
    if(rejectActive) return Response.json({messages:[{message:'private-name: slot in past'}]},{status:400});
    record={...record,slots:parameters.slots,begin,end:exerciseDate+(moved?'T10:00:00':'T08:00:00'),updatedAt:stamp()};
    if (loseUpdate) { delayed=true;throw Error('private-update'); }
    return provider(record);
  }
  if (url.pathname==='/v1/bookings/cancel') {
    assert.deepEqual(parameters,{uid:'owned-block'});
    assert.equal(excluded.size,13);
    const removed=record;
    record=undefined;
    removePending=true;
    if (loseCancel) throw Error('private-cancel');
    return provider(removed);
  }
  assert(!record);
  assert.equal(url.pathname,'/v1/bookings/create');
  const begin=date+(secondExercise?'T09:00:00':'T07:00:00');
  assert.deepEqual(parameters.slots,[{courtUid:courts[courtIndex],begin,duration:60}]);
  assert(parameters.placeholder && !parameters.payments.length && !parameters.extraServices.length);
  record={...parameters,uid:'owned-block',customer:customer?{name:'private-name',phone:'private-phone'}:null,
    status:'NOT_PAID',totalPrice:0,payedSum:0,forSplitGame:false,cancellation:null,updatedAt:stamp(),
    begin,end:date+(secondExercise?'T10:00:00':'T08:00:00')};
  if (assigned) {record.customer={...contact};delete record.cancellation;}
  if (lost) throw Error('private-error');
  return provider(record);
};
async function run(){
  Date.now=()=>clock;global.fetch=http;Logger.overrideLogger(false);
  console.info=console.warn=(line:string)=>logs.push(line);
  delete process.env[proofName];
  delete process.env[keyName];
  await assert.rejects(provision(),/MIRROR_CONFIG/);
  await assert.rejects(start(undefined as never),/DISABLED/);
  process.env[keyName]=apiKey;
  process.env.SCHEDULING_LUNDA_KEY_ZAVIDOVO='other-fixture';
  await assert.rejects(provision(),/CONFIG/);
  delete process.env.SCHEDULING_LUNDA_KEY_ZAVIDOVO;
  const otherKey=piter?'SCHEDULING_LUNDA_KEY_LYUBERTSY':'SCHEDULING_LUNDA_KEY_PITER';
  process.env[otherKey]='other-fixture';
  await assert.rejects(provision(),/CONFIG/);
  delete process.env[otherKey];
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
  const getReader=()=>makeAdmin().scheduleExercisesReader(AbortSignal.timeout(1000));
  await assert.rejects(getReader());
  assert.equal(grants,0);
  delete process.env.VIVA_ADMIN_TOKEN_URL;
  await getReader();
  assert.equal(grants,1);
  global.fetch=http;
  process.env.VIVA_ADMIN_API_TOKEN='synthetic';
  process.env.VIVA_ADMIN_API_BASE_URL='https://api.vivacrm.ru';
  assert.throws(()=>VivaAdminService.lyubertsyBreakWorker('ZAVIDOVO_MIRROR' as never));
  assert.throws(()=>VivaAdminService.piterBreakWorker('LYUBERTSY_MIRROR' as never));
  const admin=makeAdmin();
  if (piter) {
    await assert.rejects(admin.scheduleRentalTimes(date,'single',AbortSignal.timeout(100)),/VIVA_SCHEDULE_QUERY/);
    assert.throws(()=>configuredClubs({SCHEDULING_LUNDA_JSON:JSON.stringify({Piter:{mode:'mirror',courts:{'court-1':'a'}}}),
      SCHEDULING_LUNDA_KEY_PITER:apiKey}),/CONFIG_INVALID/);
    assert.equal(mirrorRoom('court-10',station),'414c676f-e86a-436b-9437-b02b79e519fe');
    for (const id of ['court-0','court-01','court-11','court-10a']) assert.throws(()=>mirrorRoom(id,station));
    assert.throws(()=>mirrorRoom('court-10','Lyubertsy'));
  }
  const deps={isolateErrors:false,mirrorClosures:false,runningBreaks:false,store,admin,transport,
    authorize:(op:{action:string;technical?:true;target:string})=>authorized && !(denyRemove && op.action==='REMOVE') &&
      (!checkingBreaks || op.target==='LUNDA' && op.technical===true)};
  const openWith=(config:ReturnType<typeof settings>,connection:ReturnType<typeof makeAdmin>=admin)=>{
    if (piter) {
      assert(connection.station==='Piter');
      return openPiterMirror({...config,mode:'PITER_MIRROR'},{...deps,admin:connection});
    }
    assert(connection.station==='Lyubertsy');
    return openLyubertsyMirror({...config,mode:'LYUBERTSY_MIRROR'},{...deps,admin:connection});
  };
  const discover=()=>(piter?LundaClub.piterCourts:LundaClub.lyubertsyCourts)(apiKey,store.governLunda.bind(store),transport);
  await assert.rejects(discover());
  assert.throws(()=>prepare(settings('unpinned')));
  pin[digest]=createHash('sha256').update(JSON.stringify(courts)).digest('hex');
  assert.deepEqual(await discover(),courts);
  wrong=true;await assert.rejects(discover());wrong=false;
  assert.throws(()=>prepare({...settings('permuted'),courts:[...courts].reverse()}));
  assert.throws(()=>prepare({...settings('six'),courts:courts.slice(0,6)}));
  const zadmin=VivaAdminService.zavidovoBreakWorker('ZAVIDOVO_MIRROR');
  const zconfig={...settings('zavidovo'),mode:'ZAVIDOVO_MIRROR' as const,courts:courts.slice(0,6)};
  prepareZavidovoMirror(zconfig);
  assert.throws(()=>openWith(settings('zavidovo')));
  assert.throws(()=>openZavidovoMirror(zconfig,{...deps,admin:zadmin,
    viva:admin.station==='Piter'?new PiterSchedule(admin,new VivaRequestGovernorService()):
      new LyubertsySchedule(admin,new VivaRequestGovernorService())}),/MIRROR_REVIEW/);
  assert.notEqual(breakMarker('same'),breakMarker('same',station));
  assert.throws(()=>mirrorRoom('court-7'));
  const early={date,courtId:'court-6',startMinute:420,durationMinutes:60};
  assert(eligible(early,clock,station) && !eligible(early,clock));
  assert(!eligible({...early,startMinute:419},clock,station));
  assert(!eligible({...early,startMinute:1381},clock,station));
  assert.equal(rentalStarts(offer(slots),date,format,station)[0].durationMinutes,60);
  assert.throws(()=>rentalStarts(offer(slots),date,piter?'single':'panoramic',station));
  const open=(name:string)=>openWith(settings(name));
  const create=(name:string)=>{prepare(settings(name));return open(name);};
  let worker=create('inbound');
  if (piter) {
    const foreign=VivaAdminService.lyubertsyBreakWorker('LYUBERTSY_MIRROR');
    assert.throws(()=>openPiterMirror({...settings('inbound'),mode:'PITER_MIRROR'},{...deps,admin:foreign as never}));
  } else {
    assert.throws(()=>openLyubertsyMirror({...settings('inbound'),mode:'LYUBERTSY_MIRROR'},{...deps,admin:zadmin as never}));
  }
  assert.throws(()=>openWith({...settings('inbound'),apiKey:'fixture-rotated'}));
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
    slots:[{courtUid:courts[last],begin:date+'T23:00:00',duration:60}],begin:date+'T23:00:00',end:next+'T00:00:00'};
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
  const createPath='/v1/bookings/create', updatePath='/v1/bookings/update', cancelPath='/v1/bookings/cancel';
  moved=true;exerciseCourt=last;
  assert.equal(await worker.syncNext(date),'SYNCED');
  assert.equal(await worker.syncNext(date),'CURRENT');
  assert.deepEqual(writes.slice(2),[createPath,updatePath]);
  cancelled=true;duplicate=true;
  assert.equal(await worker.syncNext(date),'REVIEW');
  duplicate=false;denyRemove=true;
  assert.equal(await worker.syncNext(date),'UNAVAILABLE');
  assert.equal(worker.pendingDate(),undefined);
  denyRemove=false;
  assert.deepEqual(writes.slice(2),[createPath,updatePath]);
  excluded.clear();
  assert.equal(await worker.syncNext(date),'SYNCED');
  assert.equal(await worker.syncNext(date),'CURRENT');
  assert.deepEqual(writes.slice(2),[createPath,updatePath,cancelPath]);
  assert(!record);
  worker.close();
  cancelled=false;moved=false;removePending=false;
  courtIndex=exerciseCourt=last;
  worker=create('date-move');
  assert.equal(await worker.syncNext(date),'SYNCED');
  exerciseDate=next;
  assert.equal(await worker.syncNext(date),'SYNCED');
  assert.equal(record.begin,next+'T07:00:00');
  worker.close();exerciseDate=date;

  for (let i=0;i<courts.length;i++) {
    record=undefined;cancelled=moved=removePending=false;
    courtIndex=exerciseCourt=i;
    const initial:number=writes.length;
    worker=create('court-'+(i+1));
    assert.equal(await worker.syncNext(date),'SYNCED');
    moved=true;
    assert.equal(await worker.syncNext(date),'SYNCED');
    excluded.clear();cancelled=true;
    assert.equal(await worker.syncNext(date),'SYNCED');
    assert.deepEqual(writes.slice(initial),[createPath,updatePath,cancelPath]);
    worker.close();
  }
  // Payments, a customer and changed ownership all invalidate a previous receipt.
  for (const reason of ['paid','customer','other','replacement','missing','locked','locked-move',
      'stale-paid','stale-customer','stale-version','stale-date','lost-update','lost-cancel']) {
    record=undefined;cancelled=false;moved=false;removePending=false;
    worker=create('protect-'+reason);
    assert.equal(await worker.syncNext(date),'SYNCED');
    const beforeWrites:number=writes.length;
    if (reason.startsWith('stale-')) {
      // The list and the detail show newer data. All later lookups agree
      // with one another but return a stale, empty block under the old UID.
      older=record;
      record={...record,updatedAt:stamp()};
      if (reason==='stale-date') exerciseDate=next;
    }
    if (reason==='paid' || reason==='stale-paid' || reason==='stale-date')
      record={...record,payedSum:100,status:'PAID'};
    if (reason==='customer' || reason==='stale-customer') record={...record,customer:{name:'private-name',phone:'private-phone'}};
    if (reason==='other') record={...record,externalId:'another-origin'};
    if (reason==='replacement') record={...record,uid:'new-holder'};
    if (reason==='missing') exercise=false;
    changedAtSend=reason==='locked' || reason==='locked-move';
    loseUpdate=reason==='lost-update';
    loseCancel=rejectAfterRemove=reason==='lost-cancel';
    moved=loseUpdate || reason==='paid' || reason==='locked-move' || reason==='stale-customer';
    cancelled=!moved && exerciseDate===date;
    excluded.clear();
    const result=await worker.syncNext(date);
    if (loseUpdate || loseCancel) {
      assert.equal(result,'UNKNOWN');
      assert.deepEqual(writes.slice(beforeWrites),[loseUpdate?updatePath:cancelPath]);
      worker.close();worker=open('protect-'+reason);
      delayed=rejectAfterRemove=false;
      assert.equal(await worker.syncNext(date,true),'SYNCED');
      assert.equal(writes.length,beforeWrites+1);
    } else {
      assert.equal(result,'REVIEW',reason);
      assert.equal(writes.length,beforeWrites);
    }
    worker.close();
    exercise=true;exerciseDate=date;older=undefined;changedAtSend=false;loseUpdate=false;loseCancel=false;
  }
  cancelled=moved=removePending=false;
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
  assigned=true;lost=customer=delayed=false;
  for(const name of ['unpinned','incorrect','approved','new-contact','no-ack']){
    record=undefined;cancelled=moved=removePending=otherExternal=false;skew=5;lost=name==='no-ack';
    if(name!=='unpinned')process.env[proofName]=name==='incorrect'?'f'.repeat(64):contactPin;
    const count:number=writes.length;
    worker=create(name);
    if(['unpinned','incorrect','no-ack'].includes(name)){
      assert.equal(await worker.syncNext(date),'UNKNOWN');worker.close();worker=open(name);
      assert.equal(await worker.syncNext(date,true),'UNKNOWN');
      assert.deepEqual(writes.slice(count),[createPath]);worker.close();continue;
    }
    assert.equal(await worker.syncNext(date),'SYNCED',name);
    worker.close();worker=open(name);
    assert.equal(await worker.syncNext(date),'CURRENT');
    if(name==='new-contact'){
      record.customer={...contact,name:'another'};skew=0;cancelled=true;
      assert.equal(await worker.syncNext(date),'REVIEW');
      assert.deepEqual(writes.slice(count),[createPath]);
    }else{
      const latest=await worker.changes();assert.equal(latest.bookings.length,1);
      otherExternal=true;assert.equal(await worker.syncNext(date),'UNAVAILABLE');otherExternal=false;
      for(const delta of [51,-1]){skew=delta;assert.equal(await worker.syncNext(date),'UNAVAILABLE');}
      skew=5;cancelled=true;
      for(const row of [{slots:[{...record.slots[0],courtUid:courts[0]}]},{courtUid:courts[0]},
          {slots:[]},{customer:{...contact,name:'another'}},{payedSum:100},{payments:[{}]},{cancellation:{}}]){
        listOverride=row;
        assert.equal(await worker.syncNext(date),'UNAVAILABLE');
        assert.deepEqual(writes.slice(count),[createPath]);
      }
      listOverride={customer:undefined,slots:undefined};cancelled=false;
      skew=50;assert.equal(await worker.syncNext(date),'CURRENT');
      listOverride={};
      skew=5;moved=true;assert.equal(await worker.syncNext(date),'SYNCED');
      cancelled=true;excluded.clear();assert.equal(await worker.syncNext(date),'SYNCED');
      assert.deepEqual(writes.slice(count),[createPath,updatePath,cancelPath]);
    }
    worker.close();
    assert(!readFileSync(settings(name).file).includes('private-'));
  }
  if (piter) {
    const count=writes.length;
    record=undefined;lost=false;skew=0;
    clock=Date.parse(date+'T06:59:54+03:00');
    lateLock=true;
    worker=create('started-during-lock');
    assert.equal(await worker.syncNext(date),'STARTED_UNLINKED');
    assert(!worker.pendingDate() && !record);
    worker.close();
    lateLock=false;
    clock=Date.parse(date+'T07:15:00+03:00');
    worker=create('already-started');
    assert.equal(await worker.syncNext(date),'STARTED_UNLINKED');
    assert(!worker.pendingDate() && !record);
    secondExercise=moved=true;
    record={uid:'foreign-hold',externalId:'another-source',placeholder:true,customer:null,forSplitGame:false,
      status:'NOT_PAID',totalPrice:0,payedSum:0,payments:[],extraServices:[],updatedAt:stamp(),
      slots:[{courtUid:courts[0],begin:date+'T07:00:00',duration:60}],begin:date+'T07:00:00',end:date+'T08:00:00'};
    assert.equal(await worker.syncNext(date),'ACTIVE_GAP');
    assert(!worker.pendingDate());
    assert.equal(writes.length,count);
    record=undefined;
    assert.equal(await worker.syncNext(date),'SYNCED');
    assert.equal(await worker.syncNext(date),'STARTED_UNLINKED');
    clock=Date.parse(date+'T09:15:00+03:00');
    assert.equal(await worker.syncNext(date),'CURRENT');
    assert.deepEqual(writes.slice(count),[createPath]);
    worker.close();
  }
  deps.isolateErrors=true;
  {
    clock=Date.parse('2030-12-29T04:00:00Z');
    exercise=true; record=undefined; courtIndex=exerciseCourt=1;
    moved=firstOccupied=secondExercise=cancelled=assigned=customer=delayed=lost=removePending=false;
    const before=writes.length,offset=logs.length;
    worker=create('active-refusal');
    assert.equal(await worker.syncNext(date),'SYNCED');
    exerciseCourt=0;rejectActive=true;
    clock=Date.parse(date+'T07:05:00+03:00');
    assert.equal(await worker.syncNext(date),'UNKNOWN');
    const events=(tag:string)=>logs.slice(offset).filter(line=>line.startsWith(tag+' ')).map(line=>JSON.parse(line.slice(tag.length+1)));
    assert.deepEqual(events('LUNDA_ERROR'),[{phase:'UPDATE',status:400,reason:'PAST_START'}]);
    const move={date,previousDate:date,fromCourt:2,toCourt:1,fromStart:420,fromEnd:480,start:420,end:480};
    assert.deepEqual(events('MIRROR_ACTIVE_MOVE'),[{...move,reason:'REVIEW'}]);
    assert.equal(await worker.syncNext(date,true),'UNKNOWN');
    worker.holdPending();worker.close();worker=open('active-refusal');
    assert.equal(await worker.syncNext(date),'UNKNOWN');
    const {ageMs,...hint}=events('MIRROR_ACTIVE_MOVE').at(-1);
    assert(ageMs>=0 && ageMs<30000);
    assert.deepEqual(hint,{...move,reason:'CANDIDATE',remainingStart:450,remainingEnd:480});
    clock=Date.parse(date+'T07:38:00+03:00');
    assert.equal(await worker.syncNext(date),'UNKNOWN');
    assert.equal(events('MIRROR_ACTIVE_MOVE').at(-1).reason,'NO_WINDOW');
    assert.equal(worker.heldCount(),1);
    assert.deepEqual(writes.slice(before),[createPath,updatePath]);
    worker.close();rejectActive=false;
  }
  // The full first court stays occupied. A different court on this
  // same date still receives exactly one hold, even over a lost receipt.
  clock=Date.parse('2030-12-29T04:00:00Z');
  exercise=secondExercise=moved=firstOccupied=lost=true;
  cancelled=assigned=customer=delayed=removePending=false;
  courtIndex=exerciseCourt=5;
  record=undefined;
  const countBefore=writes.length;
  worker=create('isolation');
  assert.equal(await worker.syncNext(date),'CONFLICT');
  assert.equal(await worker.syncNext(date),'UNKNOWN');
  assert.equal(worker.pendingDate(),date);
  assert.equal(await worker.syncNext(date,true),'UNKNOWN');
  worker.holdPending();
  worker.close();
  worker=open('isolation');
  assert.equal(worker.heldCount(),1);
  assert.equal(worker.pendingDate(),undefined);
  assert.equal(await worker.syncNext(date),'CONFLICT');
  assert.equal(await worker.syncNext(date),'CONFLICT');
  firstOccupied=false;
  secondExercise=false;
  assert.equal(await worker.syncNext(date),'UNKNOWN');
  assert.deepEqual(writes.slice(countBefore),[createPath]);
  worker.close();
  // Real schedule reader, private break id and the same journal across closure edits.
  record=undefined;
  skew=0;exercise=lost=cancelled=moved=false;
  checkingBreaks=true;
  const manual={studioId:profile.studio,roomId:profile.rooms[5],id:'private-break',canceled:false,
    title:'private-title',comment:'private-notes',timeFrom:date+'T07:00+03:00',timeTo:date+'T08:00+03:00'};
  const beforeBreaks=writes.length;
  breaks=[manual];
  worker=create('disabled');
  assert.equal(await worker.syncNext(date),'CURRENT');
  worker.close();
  deps.mirrorClosures=true;
  breaks=[{...manual,comment:breakMarker(randomUUID(),station)}];
  worker=create('ignore-inbound');
  assert.equal(await worker.syncNext(date),'CURRENT');
  worker.close();
  // Even an edited marker on a real Lunda-origin break does not create an outgoing hold.
  checkingBreaks=false;
  record={uid:'foreign-booking',updatedAt:stamp(),status:'PAID',placeholder:false,totalPrice:100,payedSum:100,
    slots:[{courtUid:courts[last],begin:date+'T23:00:00',duration:60}],begin:date+'T23:00:00',end:next+'T00:00:00'};
  breaks=[];
  worker=create('no-echo');
  assert.equal(await worker.syncNext(date),'SYNCED');
  assert.equal(await worker.syncNext(date),'CURRENT');
  // A new closure must not preempt the watermark of an unchanged inbound booking.
  const inbound=record;
  record={...inbound,updatedAt:stamp()};
  breaks.push(manual);
  authorized=false;
  assert.equal(await worker.syncNext(date),'REVIEW');
  authorized=true;
  breaks.pop();
  worker.close();
  worker=open('no-echo');
  const latest=record;
  record={...inbound,status:'CANCELLED',slots:[],updatedAt:new Date(Date.parse(inbound.updatedAt)+1).toISOString()};
  assert.equal(await worker.syncNext(date),'REVIEW','stale cancellation after independent break proposal');
  worker.close();
  record=latest;
  worker=open('no-echo');
  breaks[0].comment='';
  assert.equal(await worker.syncNext(date),'REVIEW');
  assert.equal(await worker.syncNext(date),'REVIEW');
  assert.deepEqual(writes.slice(beforeBreaks),['VIVA POST']);
  worker.close();
  checkingBreaks=true;
  record=undefined;
  breaks=[manual];
  worker=create('edited-before-send');
  changedBreak=true;
  assert.equal(await worker.syncNext(date),'REVIEW');
  assert.equal(readBreaks,2);
  changedBreak=false;
  worker.close();
  worker=create('duplicated-slot');
  breaks=[manual,{...manual,id:'second-break'}];
  assert.equal(await worker.syncNext(date),'CONFLICT');
  worker.close();
  assert.equal(writes.length,beforeBreaks+1);
  breaks=[manual];
  worker=create('break-lifecycle');
  assert.equal(await worker.syncNext(date),'SYNCED');
  worker.close();
  worker=open('break-lifecycle');
  assert.equal(await worker.syncNext(date),'CURRENT');
  const movedBreak={...manual,roomId:profile.rooms[last],timeFrom:date+'T09:00+03:00',timeTo:date+'T10:00+03:00'};
  breaks=[movedBreak];
  moved=true;exerciseCourt=last;
  assert.equal(await worker.syncNext(date),'SYNCED');
  assert.equal(await worker.syncNext(date),'CURRENT');
  worker.close();
  for (const ambiguous of [[],[{...manual,canceled:true}]]) {
    breaks=ambiguous;
    worker=open('break-lifecycle');
    assert.equal(await worker.syncNext(date),'REVIEW');
    worker.close();
    assert.deepEqual(writes.slice(beforeBreaks+1),[createPath,updatePath]);
  }
  breaks=[{...movedBreak,canceled:true}];
  hiddenActive=true;
  worker=open('break-lifecycle');
  assert.equal(await worker.syncNext(date),'REVIEW');
  worker.close();
  assert.deepEqual(writes.slice(beforeBreaks+1),[createPath,updatePath]);
  hiddenActive=false;
  historyDown=true;
  worker=open('break-lifecycle');
  assert.equal(await worker.syncNext(date),'REVIEW');
  assert.equal(worker.pendingDate(),undefined);
  assert.deepEqual(writes.slice(beforeBreaks+1),[createPath,updatePath]);
  historyDown=false;
  worker.close();
  excluded.clear();
  worker=open('break-lifecycle');
  assert.equal(await worker.syncNext(date),'SYNCED');
  assert.equal(await worker.syncNext(date),'CURRENT');
  assert.deepEqual(writes.slice(beforeBreaks+1),[createPath,updatePath,cancelPath]);
  worker.close();
  assert(!readFileSync(settings('break-lifecycle').file).includes('private-'));
  breaks=[];
  moved=removePending=false;
  technicalName='Турнир на закрытие сезона';
  worker=create('ambiguous');
  assert.equal(await worker.syncNext(date),'CURRENT');
  assert(!record);
  worker.close();
  overnight=true;
  technicalName='Техническое закрытие';
  worker=create('morning');
  assert.equal(await worker.syncNext(date),'SYNCED');
  assert.equal(await worker.syncNext(date),'CURRENT');
  rescheduled=true;
  assert.equal(await worker.syncNext(date),'REVIEW','a new daytime occurrence vetoes removal of the morning carry');
  assert.deepEqual(writes.slice(beforeBreaks+1),[createPath,updatePath,cancelPath,createPath]);
  worker.close();
  // Real station reader, adapter and journal, including the last court outside Zavidovo's range.
  const current=Date.parse(date+'T07:15:00+03:00');
  const late={...early,courtId:'court-'+courts.length,startMinute:1410,durationMinutes:30};
  assert(runningBreakChange(early,late,current,station));
  assert(!runningBreakChange(early,late,current,'Zavidovo'));
  assert(!runningBreakChange(early,{...late,courtId:'court-'+(courts.length+1)},current,station));
  assert(!runningBreakChange(early,{...late,durationMinutes:60},current,station));
  assert(!runningBreakChange(early,{...late,date:next},current,station));
  assert(!runningBreakChange(early,undefined,Date.parse(date+'T08:00:00+03:00'),station));
  technicalName='';overnight=rescheduled=false;
  record=undefined;
  const offset=writes.length;
  breaks=[manual];
  worker=create('running-break');
  assert.equal(await worker.syncNext(date),'SYNCED');
  worker.close();
  clock=current;
  moved=true;exerciseCourt=last;
  breaks=[movedBreak];
  worker=open('running-break');
  assert.equal(await worker.syncNext(date),'ACTIVE_GAP');
  worker.close();
  deps.runningBreaks=true;
  const coverage=()=>JSON.parse(logs.filter(line=>line.startsWith('MIRROR_OCCUPANCY ')).at(-1)!.split(' ')[1]);
  worker=open('running-break');
  assert.equal(await worker.syncNext(date),'SYNCED');
  const beforeMove=coverage();
  assert.equal(beforeMove.vivaOnly,60);
  assert(beforeMove.lundaOnly>0 && beforeMove.lundaOnly<=45 && beforeMove.both===0);
  assert.equal(await worker.syncNext(date),'CURRENT');
  assert.deepEqual(coverage(),{date,courts:courts.length,vivaOnly:0,lundaOnly:0,both:60});
  worker.close();
  clock=Date.parse(date+'T09:10:00+03:00');
  excluded.clear();
  breaks=[{...movedBreak,canceled:true}];
  changedAtSend=true;
  worker=open('running-break');
  assert.equal(await worker.syncNext(date),'REVIEW');
  assert.deepEqual(writes.slice(offset),[createPath,updatePath]);
  worker.close();
  changedAtSend=false;
  worker=open('running-break');
  assert.equal(await worker.syncNext(date),'SYNCED');
  worker.close();
  worker=open('running-break');
  assert.equal(await worker.syncNext(date),'CURRENT');
  assert.deepEqual(writes.slice(offset),[createPath,updatePath,cancelPath]);
  worker.close();
  delete process.env[proofName];
  assert(!logs.join('').includes(contactPin));
  assert(!/private-|fixture-only|owned-block|foreign-booking/.test(logs.join('')));
}
try {
  await run();
  info(station+' mirror: '+courts.length+' courts, midnight, isolation, automatic moves and cancellation, recovery OK');
} catch (error) {
  console.error(logs.slice(-3));
  throw error;
} finally {
  delete process.env[keyName];
  delete process.env[proofName];
  pin[digest]=originalPin;
  Date.now=now;global.fetch=original;console.info=info;console.warn=warn;
  rmSync(dir,{recursive:true,force:true});
}
}
suite('Lyubertsy').then(()=>suite('Piter')).catch(e=>{console.error(e);process.exitCode=1;});
