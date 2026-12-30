import * as assert from 'node:assert/strict';
import { Logger } from '@nestjs/common';
import type { RequestUser } from '../src/common/rbac/request-user.interface';
import { VivaAdminService, ZAVIDOVO_RENTALS } from '../src/integrations/viva/viva-admin.service';
import { VivaCircuitOpenError, VivaRequestGovernorService, VivaRequestTimeoutError } from '../src/integrations/viva/viva-request-governor.service';
import { closureSlots, rentalStarts, scheduleFailure, ZavidovoSchedule } from '../src/integrations/viva/zavidovo-schedule';
import { SchedulingService } from '../src/scheduling/scheduling.service';
import { MemorySchedulingStore } from '../src/scheduling/scheduling.store';

const stationId = 'Zavidovo';
const studio = { id: '35a83a42-cf68-4c1c-ba1a-7fb5f1c744e9' };
const room = { id: '82bae79d-8df6-4690-a8af-41264f0b7117' };
const single = { id: '7240febc-d242-4735-b90c-8c8770d842fc' };
const user: RequestUser = { id: 'demo', roles: [], stationIds: [stationId], permissions: ['*'], connectorRoutes: [] };
const date = new Date(Date.now() + 86400000 * 3).toISOString().slice(0, 10);
const rental = {
  studioId: studio.id, subServiceId: ZAVIDOVO_RENTALS.panoramic, roomId: room.id, availableDuration: 'PT2H',
  timeFrom: date + 'T13:00:00+03:00', timeTo: date + 'T13:30:00+03:00', price: { from: 12345 }
};
const next = { ...rental, timeFrom: rental.timeTo, timeTo: date + 'T14:00:00+03:00', availableDuration: 'PT30M' };
const packed = (...rows: unknown[]) => ({byTrainer:{NO_TRAINER:{trainer:null,slots:rows.map(r=>[r])}}});
const row = { id: 'fixture', studio, room, status: 'ACTIVE', date, type: { name: 'Аренда' },
  timeFrom: date + 'T09:00:00Z', timeTo: date + 'T13:00:00+03:00', clients: [{ name: 'Sensitive' }] };
const input = { stationId, date, courtId: 'court-1', startMinute: 750, durationMinutes: 60,
  type: 'COURT_RENTAL' as const, title: 'Local', paymentStatus: 'PAID' as const };
function error(code: string) {
  return (e: any) => e.getResponse?.().code === code;
}

async function main() {
  Logger.overrideLogger(false);
  assert.equal(scheduleFailure(new VivaRequestTimeoutError(100)),'TIMEOUT');
  assert.equal(scheduleFailure(new VivaCircuitOpenError('test',Date.now())),'BACKOFF');
  assert.equal(scheduleFailure(Error('VIVA_SCHEDULE_INCOMPLETE')),'INVALID');
  assert.equal(scheduleFailure(Error('VIVA_SCHEDULE_BUSY')),'BUSY');
  assert.equal(scheduleFailure(Error('VIVA_SCHEDULE_NETWORK')),'NETWORK');
  assert.equal(scheduleFailure({status:403}),'ACCESS');
  assert.equal(scheduleFailure({status:503}),'SERVER');
  assert.equal(scheduleFailure(Error('private')),'FAILED');
  const search = (raw: unknown) => rentalStarts(raw, date, 'panoramic');
  assert.deepEqual(search(packed(rental,next)), [
    {courtId:'court-1',startMinute:780,durationMinutes:60},
    {courtId:'court-1',startMinute:810,durationMinutes:30}
  ]);
  assert.equal(search(packed(rental))[0].durationMinutes,30);
  assert.equal(search(packed({...rental,availableDuration:'PT30M'},next))[0].durationMinutes,30);
  assert.equal(search(packed(rental,{...next,available:false}))[0].durationMinutes,30);
  const offset={...rental,timeFrom:date+'T13:40:00+03:00',timeTo:date+'T14:10:00+03:00'};
  const following={...next,timeFrom:offset.timeTo,timeTo:date+'T14:40:00+03:00'};
  assert.deepEqual(search(packed(offset,following)),[
    {courtId:'court-1',startMinute:820,durationMinutes:60},
    {courtId:'court-1',startMinute:850,durationMinutes:30}
  ]);
  assert.equal(search(packed(offset,{...following,timeFrom:date+'T14:11:00+03:00',
    timeTo:date+'T14:41:00+03:00'}))[0].durationMinutes,30);
  assert.throws(()=>search(packed({...offset,timeTo:date+'T14:09:00+03:00'})),/INCOMPLETE/);
  assert.throws(()=>search(packed({...offset,timeFrom:date+'T13:40:01+03:00'})),/INCOMPLETE/);
  assert.throws(()=>search(packed(offset,offset)),/INCOMPLETE/);
  assert.deepEqual(search(packed()),[]);
  const later = new Date(Date.parse(date)+86400000).toISOString().slice(0,10);
  const shifted = {...rental,date:later,timeFrom:later+'T13:00:00+03:00',timeTo:later+'T13:30:00+03:00'};
  assert.deepEqual(search(packed(shifted)),[]);
  for (const invalid of [packed(shifted,next),packed(rental,shifted),packed({...shifted,date}),
    packed({...shifted,timeTo:rental.timeTo}),packed({...shifted,roomId:single.id}),
    packed({...shifted,availableDuration:'bad'}),packed(shifted,shifted)]) {
    assert.throws(()=>search(invalid),/INCOMPLETE/);
  }
  for (const bad of [packed(rental,rental), {}, ...[
    {studioId:'unrelated'}, {roomId:single.id}, {subServiceId:ZAVIDOVO_RENTALS.single},
    {timeFrom:'2020-01-01T13:00:00+03:00'}, {timeTo:next.timeTo}, {timeFrom:'13:00'},
    {availableDuration:'PT0M'}, {roomPartGroupId:'split'}, {trainerId:'trainer'}, {available:'true'},
    {studio:{id:'other'}}, {subService:{id:'other'}}, {roomPartGroup:{}}, {trainer:{}},
    {room:{id:single.id}}, {roomFormat:'PART'}, {courtId:single.id}
  ].map(patch=>packed({...rental,...patch}))]) assert.throws(()=>search(bad),/INCOMPLETE/);
  delete process.env.SCHEDULING_LUNDA_JSON;
  delete process.env.SCHEDULING_VIVA_ZAVIDOVO;
  const store = new MemorySchedulingStore();
  const old = new SchedulingService(store);
  const local = await old.create(input, user, 'seed');
  assert.equal((await old.getDay(user,stationId,date)).viva, undefined);
  const admin = new VivaAdminService();
  Object.assign(admin, {
    getResolvedSettings: async () => ({ config: { baseUrl: 'https://api.vivacrm.ru' } }),
    requireAccessToken: async () => 'synthetic-only'
  });
  const previous = new Date(Date.parse(date) - 86400000).toISOString().slice(0, 10);
  const closure = { id: 'test-break', room, studio, canceled: false, title: 'Sensitive', comment: 'Sensitive',
    timeFrom: date + 'T13:00:00+03:00', timeTo: date + 'T13:30:00+03:00' };
  const parse = (raw: unknown) => closureSlots(raw, date);
  assert.deepEqual(parse([{ ...closure, canceled: true }]), []);
  assert.deepEqual(parse([{ ...closure, timeFrom: previous + 'T23:00:00+03:00', timeTo: date + 'T00:30:00+03:00' }]),
    [{ courtId: 'court-1', startMinute: 0, durationMinutes: 30, kind: 'closure' }]);
  for (const bad of [{}, [closure, closure], ...[
    { room: { id: 'else' } }, { studioId: 'else' }, { station:{id:'else'} }, { canceled: null }, { roomId: single.id },
    { timeFrom: '12:00' }, { timeTo: closure.timeFrom }, { roomPartGroup: {} }, { roomIds: ['bad'] },
    { canceled: true, status: 'ACTIVE' }, { canceled: true, cancelled: false }, { status: 'CANCELLED' },
    { courts: ['other'] }, { courtIds: ['other'] }, { allocations: [{}] }, { resources: [{}] }
  ].map(patch => [{ ...closure, ...patch }])]) assert.throws(() => parse(bad), /INCOMPLETE/);
  const privateRows:import('../src/integrations/viva/zavidovo-schedule').VivaObservation[]=[];
  const observed=(raw:unknown)=>closureSlots(raw,date,'Zavidovo',privateRows);
  const overnight={...closure,timeFrom:previous+'T22:00:00+03:00',timeTo:date+'T14:30:00+03:00'};
  assert.deepEqual(observed([overnight]),parse([overnight]));
  assert.deepEqual(privateRows[0].slot,{courtId:'court-1',startMinute:660,durationMinutes:210,kind:'closure'});
  assert.deepEqual(observed([{...overnight,canceled:true}]),[]);
  assert.equal(privateRows[1].key,privateRows[0].key);
  assert.equal(privateRows[1].slot,null);
  assert.deepEqual(privateRows[1].cancelledSlot,privateRows[0].slot);
  observed([closure]);
  assert.notEqual(privateRows[2].key,privateRows[0].key);
  assert(!/Sensitive|test-break/.test(JSON.stringify(privateRows)));
  const mirrored={...closure,comment:'PadlHub '+'a'.repeat(32)};
  assert.deepEqual(observed([mirrored]),parse([closure]));
  assert.equal(privateRows.length,3);
  let breaks: unknown = [];
  const history = new Date(Date.now() - 3 * 86400000).toISOString().slice(0, 10);
  const historyEve = new Date(Date.parse(history) - 86400000).toISOString().slice(0, 10);
  const completedRequests: string[] = [];
  let calls = 0;
  const formats: string[] = [];
  let data: unknown = [row];
  const before = globalThis.fetch;
  globalThis.fetch = async (target, init) => {
    const url = new URL(String(target));
    calls++;
    assert.equal(new Headers(init?.headers).get('user-agent'),'PadlHub/1.0');
    if (url.pathname.endsWith('/timeslots')) {
      assert.equal(url.href,'https://api.vivacrm.ru/end-user/api/v1/iSkq6G/products/master-services/26c3e2b0-0269-4404-9a42-037d5d218a2b/timeslots');
      assert.equal(init?.method,'POST');
      assert.equal(init?.redirect,'error');
      assert.ok(init?.signal);
      assert.equal(new Headers(init?.headers).get('authorization'),null);
      const body=JSON.parse(String(init?.body));
      const serviceId=body.subServiceIds[0];
      assert.deepEqual(body,{date,trainers:{type:'NO_TRAINER'},roomFormat:'FULL_ROOM',subServiceIds:[serviceId]});
      formats.push(serviceId);
      if (data==='advanced') return Response.json(packed({...shifted,subServiceId:serviceId,
        roomId:serviceId===ZAVIDOVO_RENTALS.single ? single.id : room.id}));
      if (serviceId===ZAVIDOVO_RENTALS.single) {
        return Response.json(packed({...rental,roomId:single.id,subServiceId:serviceId,timeFrom:'2030-01-01T13:00:00+03:00'}));
      }
      if (data==='search-down') return Response.json({}, {status:429,headers:{'Retry-After':'180'}});
      return Response.json(packed(rental,next));
    }
    assert.equal(url.searchParams.get('studioId'),studio.id);
    if (url.pathname === '/api/v1/breaks') {
      assert.equal(url.origin, 'https://api.vivacrm.ru');
      assert.equal(init?.method, 'GET');
      assert.equal(init.redirect, 'error');
      assert.ok(init.signal);
      assert.equal(new Headers(init.headers).get('authorization'), 'Bearer synthetic-only');
      if (data === 'history') return Response.json([]);
      assert.deepEqual(Object.fromEntries(url.searchParams), {
        studioId: studio.id, dateFrom: previous, dateTo: date, includeCanceled: 'false'
      });
      if (breaks === 'down') return Response.json({}, {status:503});
      return Response.json(breaks);
    }
    if (url.pathname === '/end-user/api/v1/iSkq6G/exercises') {
      assert.equal(url.searchParams.has('includeCompleted'),false);
      if (data === 'history') return Response.json([]);
      assert.equal(new Headers(init?.headers).get('authorization'),null);
      assert.equal(url.origin,'https://api.vivacrm.ru');
      if (data === 'missing-overnight' && url.searchParams.get('date') !== date) {
        return Response.json([{ ...row, room: single, date: url.searchParams.get('date'), timeFrom: '23:30',
          timeTo: date + 'T11:30:00+03:00', id: 'public-overnight' }]);
      }
      return Response.json(url.searchParams.get('date') === date && (data === 'partial' || data === 'public') ? [row] : []);
    }
    assert.equal(url.origin + url.pathname,'https://api.vivacrm.ru/api/v1/exercises');
    assert.equal(init?.method,'GET');
    assert.equal(init.redirect,'error');
    assert.ok(init.signal);
    assert.equal(url.searchParams.get('includeCanceled'),'true');
    assert.equal(url.searchParams.get('includeCompleted'),'true');
    assert.equal(url.searchParams.get('size'),'1000');
    if (data === 'history') {
      const day = url.searchParams.get('date')!;
      if (url.searchParams.get('includeCompleted') !== 'true') return Response.json([]);
      completedRequests.push(day);
      const game = { ...row, date: day, status:'COMPLETED', canceled:false,
        type:{ name:'Игра 2 на 2' }, timeFrom:'16:00', timeTo:'17:00' };
      return Response.json(day === historyEve
        ? [{ ...game, id:'overnight', timeFrom:'23:30', timeTo:history+'T00:30:00+03:00' }]
        : [game, { ...game, id:'canceled-game', status:'CANCELED', canceled:true,
          timeFrom:'17:00', timeTo:'18:00' }]);
    }
    if (url.searchParams.get('date') !== date) {
      return Response.json([{ ...row, date: url.searchParams.get('date'), timeFrom: '23:30',
        timeTo: date + 'T00:30:00+03:00', id: 'previous' }]);
    }
    if (data === 'advanced' || data === 'partial' || data === 'missing-overnight' || data === 'search-down') return Response.json([]);
    if (data === 'down') return Response.json({message:'Sensitive'},{status:503});
    if (data === 'paged') {
      const number = Number(url.searchParams.get('page'));
      return Response.json({ number, totalElements: 2, totalPages: 2, last: number === 1,
        content: [{ ...row, id: 'page-' + number, room: number ? single : room }] });
    }
    return Response.json(data);
  };
  try {
    const make = (db = store) => new SchedulingService(db,
      new ZavidovoSchedule(admin, new VivaRequestGovernorService()));
    process.env.SCHEDULING_VIVA_ZAVIDOVO = 'review';
    data = 'history';
    const historyService = make(new MemorySchedulingStore());
    const past = await historyService.getDay(user,stationId,history);
    assert.deepEqual(completedRequests,[historyEve,history]);
    assert.deepEqual(past.viva?.busy.map(x=>[x.courtId,x.startMinute,x.durationMinutes,x.activity]),
      [['court-1',0,30,'game'],['court-1',960,60,'game']]);
    assert.equal(past.summary.occupiedMinutes,60);
    assert.equal(past.permissions.write,false);
    assert.deepEqual(past.viva?.reviewStarts,[]);
    assert.deepEqual(formats,[]);
    calls = 0;
    process.env.SCHEDULING_VIVA_ZAVIDOVO = 'primary';
    const service = make();
    const wrong = { ...user, permissionStationScopes: { 'schedule:read': ['Lyubertsy'] } };
    await assert.rejects(service.getDay(wrong,stationId,date),error('SCHEDULE_STATION_FORBIDDEN'));
    await assert.rejects(service.checkInterval(wrong,stationId,date,'court-1','660','60'),error('SCHEDULE_STATION_FORBIDDEN'));
    await assert.rejects(service.checkInterval(user,stationId,date,'court-1','670','60'),error('SCHEDULE_INTERVAL_INVALID'));
    await assert.rejects(service.checkInterval(user,stationId,date,'court-9','660','60'),error('SCHEDULE_INTERVAL_INVALID'));
    assert.equal(calls,0);
    data = [row, { ...row, id:'other', studio:{ id:'elsewhere' }, room:{ id:'outside' } },
      { ...row, id:'gone', status:'CANCELLED' },
      { ...row, id:'technical', room:single, type:{ name:'Техническое закрытие' } }];
    const [day, peer] = await Promise.all([service.getDay(user,stationId,date), service.getDay(user,stationId,date)]);
    assert.deepEqual(day.viva, peer.viva);
    assert.equal(calls,7);
    assert.deepEqual(formats,[ZAVIDOVO_RENTALS.panoramic,ZAVIDOVO_RENTALS.single]);
    assert.deepEqual(day.viva?.rentalStarts,[]);
    assert.equal(day.viva?.mode,'review');
    assert.deepEqual(day.viva?.upcomingDays,[date]);
    assert.equal(day.viva?.exerciseCount,3);
    assert.equal(day.resources.length,6);
    assert.equal(day.resources[5].name,'Сингл №1');
    assert.equal(day.permissions.write,false);
    assert.equal(day.permissions.cancel,false);
    assert.equal(day.viva?.busy.find(x => x.courtId === 'court-6')?.kind,'closure');
    assert.equal(day.viva?.busy.find(x => x.startMinute === 0)?.durationMinutes,30);
    assert.equal(day.summary.occupiedMinutes,90);
    assert.equal(day.summary.sellableMinutes,6*720-60);
    assert.deepEqual(day.viva?.offerConflicts,[{courtId:'court-1',startMinute:780,durationMinutes:30}]);
    assert.equal(day.summary.attentionCount,2); // one overlap plus an offer during the local booking
    assert.equal(day.summary.freeWindowCount,0);
    assert.equal(day.occurrences[0].vivaOverlap,true);
    assert.deepEqual(day.viva?.conflicts,[{courtId:'court-1',startMinute:750,durationMinutes:30,sources:['CUP','VIVA']}]);
    for (const privateValue of [room.id,studio.id,single.id,'Sensitive','synthetic-only','fixture']) {
      assert.ok(!JSON.stringify(day).includes(privateValue));
    }
    const cached = await service.getDay(user,stationId,date);
    assert.equal(calls,7);
    assert.equal(cached.viva?.checkedAt,day.viva?.checkedAt);
    const check = (s: SchedulingService, start = '750', duration = '30') =>
      s.checkInterval(user,stationId,date,'court-1',start,duration);
    assert.deepEqual((await check(service)).sources,['CUP','VIVA']);
    assert.equal((await check(service,'900')).status,'UNVERIFIED');
    await assert.rejects(service.update(local.id,{expectedVersion:1,startMinute:840},user,'move'),error('SCHEDULE_VIVA_PRIMARY'));
    await assert.rejects(service.cancel(local.id,{expectedVersion:1},user,'cancel'),error('SCHEDULE_VIVA_PRIMARY'));
    await Promise.all([service,make()].map((s, i) => assert.rejects(
      s.create({...input,startMinute:900},user,'create-' + i),error('SCHEDULE_VIVA_PRIMARY'))));
    assert.equal((await store.listByDay(stationId,date)).length,1);
    const empty = make(new MemorySchedulingStore());
    data = 'paged';
    const paged = await empty.getDay(user,stationId,date);
    assert.equal(paged.viva?.mode,'primary');
    assert.equal(paged.viva?.exerciseCount,3);
    assert.deepEqual(paged.viva?.unverifiedCourts,['court-6']);
    assert.deepEqual(paged.viva?.rentalStarts,search(packed(rental,next)));
    assert.equal(paged.summary.freeWindowCount,1);
    assert.ok(!JSON.stringify(paged).includes('12345'));
    const adjacent = await check(empty,'780','60');
    assert.equal(adjacent.status,'NO_OVERLAP');
    assert.equal(adjacent.reserved,false);
    assert.equal((await check(empty,'780','90')).reason,'NOT_OFFERED');
    assert.equal((await empty.checkInterval(user,stationId,date,'court-6','780','30')).reason,'UNAVAILABLE');
    data = 'search-down';
    const governor = new VivaRequestGovernorService();
    const limited = new SchedulingService(new MemorySchedulingStore(),new ZavidovoSchedule(admin,governor));
    const down = await check(limited,'780','30');
    assert.equal(down.status,'UNVERIFIED');
    assert.equal(down.reason,'UNAVAILABLE');
    assert.equal(down.reserved,false);
    const pause = governor.getDiagnostics().circuits.find(c=>c.bucket.endsWith(':panoramic'));
    assert.ok(pause?.openUntil && Date.parse(pause.openUntil) > Date.now() + 150000);
    const beforePause = formats.length;
    assert.equal((await check(limited,'780','30')).status,'UNVERIFIED');
    assert.deepEqual(formats.slice(beforePause),[ZAVIDOVO_RENTALS.single]);
    data = [{ ...row, id:'late', timeFrom:'13:00:00',timeTo:'14:30:00' }];
    assert.equal((await check(empty,'780','60')).status,'BUSY');
    data = 'down';
    assert.equal((await check(empty)).status,'UNVERIFIED');
    const localBusy = await check(service);
    assert.equal(localBusy.status,'BUSY');
    assert.deepEqual(localBusy.sources,['CUP']);
    const beforeOther = calls;
    const different = await empty.getDay({...user,stationIds:['Lyubertsy']},'Lyubertsy',date);
    assert.equal(different.permissions.write,true);
    assert.equal(different.viva,undefined);
    assert.equal(calls,beforeOther);
    const invalid = [
      {content:[row]}, {content:[row],last:true,totalPages:2}, {items:[row],last:true,totalElements:2},
      [row,row], [{...row,room:{id:'unknown'}}], [{...row,roomId:single.id}],
      [{...row,rooms:[single]}], [{...row,timeTo:'07:00'}], [{...row,date:'2000-01-01'}],
      [{...row,cancelled:true}], Array(1000).fill(row)
    ];
    await Promise.all(invalid.map(async response => {
      const stub = { scheduleExercisesReader: async () => async () => response } as unknown as VivaAdminService;
      const source = new ZavidovoSchedule(stub, new VivaRequestGovernorService());
      await assert.rejects(source.day(date,'actor'),/INCOMPLETE/);
    }));
    process.env.SCHEDULING_VIVA_ZAVIDOVO = 'review';
    const review = await make(new MemorySchedulingStore()).getDay(user,stationId,date);
    assert.equal(review.viva?.mode,'review');
    assert.equal(review.viva?.available,false);
    assert.equal(review.permissions.write,false);
    assert.equal(review.summary.freeWindowCount,0);
    data = [];
    const reviewService = make(new MemorySchedulingStore());
    const allRooms = [room.id, 'fd26d911-f11b-42dc-8704-3afe603bc48f', '2da33138-e1a0-4dee-b3ae-1fc174a69ff4',
      '3b701f77-7c04-405f-b583-bbf9aae76609', '1779c4a4-fd48-477f-bd2d-25706611172e', single.id];
    const fullDay = allRooms.map((id, i) => ({ ...closure, id: 'closed-' + i, room: { id },
      timeFrom: date + 'T07:00:00+03:00', timeTo: date + 'T23:30:00+03:00' }));
    assert.deepEqual(parse(fullDay).map(slot => slot.courtId), ['court-1','court-2','court-3','court-4','court-5','court-6']);
    breaks = fullDay;
    const allClosed = await make(new MemorySchedulingStore()).getDay(user,stationId,date);
    assert.deepEqual(allClosed.viva?.reviewStarts,[]);
    assert.equal(allClosed.summary.sellableMinutes,0);
    assert.equal(allClosed.viva?.busy.filter(item => item.kind === 'closure').length,6);
    data = 'advanced';
    const advanced = make(new MemorySchedulingStore());
    const closedDay = await advanced.getDay(user,stationId,date);
    assert.deepEqual(closedDay.reviewIssues,[]);
    assert.deepEqual(closedDay.viva?.unverifiedCourts,[]);
    assert.equal(closedDay.viva?.closedAllDay?.length,6);
    assert.equal((await check(advanced,'780','60')).status,'BUSY');
    breaks = [];
    const absent = await check(advanced,'780','60');
    assert.equal(absent.reason,'NOT_OFFERED');
    assert.ok(!absent.offered && !absent.reserved);
    data = [];
    breaks = [closure];
    const blocked = await reviewService.getDay(user,stationId,date);
    assert.equal(blocked.viva?.closuresVerified,true);
    assert.equal(blocked.viva?.exerciseCount,1); // only previous night's exercise
    assert.deepEqual(blocked.viva?.offerConflicts,[{courtId:'court-1',startMinute:780,durationMinutes:30}]);
    assert.equal(blocked.summary.attentionCount,1);
    assert.equal(blocked.summary.sellableMinutes,6*720-30);
    assert.ok(!JSON.stringify(blocked).includes('Sensitive'));
    const busy = await check(reviewService,'780','60');
    assert.equal(busy.status,'BUSY');
    assert.equal(busy.closed,true);
    assert.equal(busy.offered,false);
    assert.equal(busy.reserved,false);
    breaks = [];
    const available = await check(reviewService,'780','60');
    assert.equal(available.status,'UNVERIFIED');
    assert.equal(available.offered,true);
    assert.equal(available.reason,'REVIEW');
    assert.equal(available.reserved,false);
    assert.equal((await check(reviewService,'780','90')).reason,'NOT_OFFERED');
    data = [{ ...row, type: { name: 'Игра в падел' }, direction: { name: 'Игра 2 на 2 Sensitive' } }];
    const game = await make(new MemorySchedulingStore()).getDay(user,stationId,date);
    assert.equal(game.viva?.busy.find(part => part.startMinute === 720)?.activity,'game');
    assert.ok(!JSON.stringify(game).includes('Sensitive'));
    breaks = 'down';
    data = [row];
    const partial = await make(new MemorySchedulingStore()).getDay(user,stationId,date);
    assert.equal(partial.viva?.closuresVerified,false);
    assert.equal(partial.viva?.busy.length,2);
    assert.deepEqual(partial.viva?.reviewStarts,[]);
    assert.equal((await check(reviewService,'780','30')).reason,'UNAVAILABLE');
    breaks = [];
    // In primary mode an omission would otherwise yield NO_OVERLAP.
    process.env.SCHEDULING_VIVA_ZAVIDOVO = 'primary';
    data = 'partial';
    assert.equal((await check(make(new MemorySchedulingStore()))).status,'UNVERIFIED');
    data = 'missing-overnight';
    const overnight = await make(new MemorySchedulingStore()).checkInterval(user,stationId,date,'court-6','660','30');
    assert.equal(overnight.status,'UNVERIFIED');
    process.env.SCHEDULING_VIVA_ZAVIDOVO = 'public';
    const scope = new MemorySchedulingStore();
    data = 'public';
    const publicAdmin = new VivaAdminService();
    Object.assign(publicAdmin, {
      getResolvedSettings: async () => { throw new Error('public reader must not use admin'); }
    });
    const publicSchedule = new SchedulingService(scope,
      new ZavidovoSchedule(publicAdmin, new VivaRequestGovernorService()));
    const publicDay = await publicSchedule.getDay(user,stationId,date);
    assert.equal(publicDay.viva?.mode,'review');
    assert.equal(publicDay.viva?.coverage,'published');
    assert.equal(publicDay.viva?.available,true);
    assert.equal(publicDay.viva?.exerciseCount,1);
    assert.equal((await check(publicSchedule)).status,'BUSY');
    assert.equal(publicDay.permissions.write,false);
    assert.equal(publicDay.summary.freeWindowCount,0);
    data = [];
    assert.equal((await check(publicSchedule)).status,'UNVERIFIED');
    const aliasStore = new MemorySchedulingStore();
    delete process.env.SCHEDULING_VIVA_ZAVIDOVO;
    await new SchedulingService(aliasStore).create({ ...input, stationId: 'zavidovo' },
      { ...user, stationIds: [] },'alias');
    assert.deepEqual(await aliasStore.upcomingDays('Zavidovo',date),[date]);
    process.env.SCHEDULING_VIVA_ZAVIDOVO = 'review';
    const noCalls = calls;
    const restricted = new ZavidovoSchedule(admin, new VivaRequestGovernorService());
    await assert.rejects(restricted.day('2000-01-01','reader'));
    assert.equal(calls,noCalls);
    const wrongOrigin = new VivaAdminService();
    Object.assign(wrongOrigin, {
      getResolvedSettings: async () => ({ config: { baseUrl: 'https://other.invalid' } })
    });
    await assert.rejects(wrongOrigin.scheduleExercisesReader(AbortSignal.timeout(100)),/ORIGIN/);
    await assert.rejects(wrongOrigin.scheduleBreaks(previous,date,AbortSignal.timeout(100)),/ORIGIN/);
    await assert.rejects(admin.scheduleBreaks(date,date,AbortSignal.timeout(100)),/QUERY/);
    assert.equal(calls,noCalls);
    process.env.SCHEDULING_LUNDA_JSON = JSON.stringify({ Zavidovo: { mode:'mirror',courts:{ 'court-1':'remote' } } });
    process.env.SCHEDULING_LUNDA_KEY_ZAVIDOVO = 'synthetic-only';
    assert.throws(() => make(), /MULTIPLE_OWNERS/);
    delete process.env.SCHEDULING_LUNDA_JSON;
    process.env.SCHEDULING_VIVA_ZAVIDOVO = 'broken';
    assert.throws(() => make(), /MODE_INVALID/);
    console.log('scheduling-viva: ok');
  } finally { globalThis.fetch = before; }
}
main().catch(e => { console.error(e); process.exitCode = 1; });
