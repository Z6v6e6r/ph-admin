import * as assert from 'node:assert/strict';
import { Logger } from '@nestjs/common';
import type { RequestUser } from '../src/common/rbac/request-user.interface';
import type { ZavidovoSchedule, ZavidovoSnapshot } from '../src/integrations/viva/zavidovo-schedule';
import { MemorySchedulingStore } from '../src/scheduling/scheduling.store';
import { SchedulingService } from '../src/scheduling/scheduling.service';

const stationId = 'Zavidovo';
const user: RequestUser = { id: 'staff', roles: [], permissions: ['*'], stationIds: [stationId], connectorRoutes: [] };
const date = new Date(Date.now() + 3 * 86400000).toISOString().slice(0,10);
const span = (startMinute: number, durationMinutes: number, courtId = 'court-1') => ({courtId,startMinute,durationMinutes});
const offers = [0,30,60,90,120].map(delta => span(720 + delta,150 - delta));
const snapshot = (): ZavidovoSnapshot => ({
  slots: [], closures: [], offers, unverifiedCourts: [], checkedAt: new Date().toISOString()
});
const local = {stationId,date,...span(810,60),type:'COURT_RENTAL' as const,paymentStatus:'PAID' as const,title:'Local'};

async function run() {
  Logger.overrideLogger(false);
  delete process.env.SCHEDULING_LUNDA_JSON;
  delete process.env.SCHEDULING_VIVA_ZAVIDOVO;
  const store = new MemorySchedulingStore();
  const prior = new SchedulingService(store);
  process.env.SCHEDULING_VIVA_ZAVIDOVO = 'review';
  let data = snapshot();
  let resolve!: (day: ZavidovoSnapshot) => void;
  let delay = false;
  let reads = 0;
  let offline = false;
  const viva = { day: async () => {
    reads++;
    if (offline) throw new Error('test outage');
    return delay ? new Promise<ZavidovoSnapshot>(done => { resolve = done; }) : data;
  } };
  const service = new SchedulingService(store, viva as unknown as ZavidovoSchedule);
  const day = () => service.getDay(user,stationId,date);
  const check = (duration: number, start = 720) => service.checkInterval(user,stationId,date,'court-1',String(start),String(duration));
  assert.equal((await prior.getDay(user,stationId,date)).reviewIssues,undefined);
  await assert.rejects(service.getDay({...user, stationIds:['Lyubertsy']},stationId,date),
    (err:any) => err.getResponse().code === 'SCHEDULE_STATION_FORBIDDEN');
  assert.equal(reads,0);
  assert.deepEqual((await day()).reviewIssues,[]);
  // Four full-day breaks and two adjacent pairs as in Zavidovo on Dec 21/22.
  const courts = Array.from({length:6},(_,i)=>'court-'+(i+1));
  const closure = (court:string,start:number,end:number) => ({...span(start,end-start,court),kind:'closure' as const});
  for (const split of [1080,1140]) {
    const closures = courts.flatMap((id,i)=>i<4 ? [closure(id,660,1380)] :
      [closure(id,split,1410),closure(id,420,split)]);
    data={...snapshot(),closures,offers:[],unverifiedCourts:courts};
    const closed=await day();
    assert.deepEqual(closed.reviewIssues,[]);
    assert.deepEqual(closed.viva?.reviewStarts,[]);
    assert.deepEqual(closed.viva?.unverifiedCourts,[]);
    assert.deepEqual(closed.viva?.closedAllDay,courts);
    const result=await check(60,split-30);
    assert.ok(result.closed && !result.offered && !result.reserved && result.status==='BUSY');
    data={...data,closures:[...closures.slice(0,-1),closure('court-6',420,split-1)]};
    assert.deepEqual((await day()).reviewIssues,[{kind:'rentals',source:'VIVA',courtId:'court-6'}]);
    data={...snapshot(),closures,offers:[span(720,60)]};
    assert.ok((await day()).reviewIssues?.some(i=>i.kind==='offer'));
    assert.equal((await check(60)).status,'BUSY');
    data={...data,checkedAt:new Date(Date.now()-61000).toISOString()};
    assert.deepEqual((await day()).reviewIssues,[{kind:'stale',source:'VIVA'}]);
    assert.ok(!(await day()).viva?.closedAllDay?.length);
  }
  data={...snapshot(),offers:[]};
  assert.deepEqual((await day()).reviewIssues,[]);
  assert.equal((await check(60)).reason,'NOT_OFFERED');
  data=snapshot();
  for (const duration of [60,90,120]) {
    const result = await check(duration);
    assert.equal(result.lundaCoverage,'NOT_CONNECTED');
    assert.equal(result.offered,true);
    assert.equal(result.reserved,false);
    assert.equal(result.status,'UNVERIFIED');
  }
  // Two operators can check overlapping intervals. No one acquires a lock.
  const staffCheck = (id: string, start: number, court = 'court-1') =>
    service.checkInterval({...user,id},stationId,date,court,String(start),'60');
  const checks = await Promise.all([staffCheck('staff-a',720),staffCheck('staff-b',750)]);
  assert.ok(checks.every(r => r.status === 'UNVERIFIED' && !r.offered && !r.reserved));
  assert.ok(checks.every(r => 'concurrentCheck' in r && r.concurrentCheck === true));
  assert.doesNotMatch(JSON.stringify(checks),/staff-a|staff-b/);
  const disjoint = await Promise.all([staffCheck('a',720),staffCheck('b',780),staffCheck('c',720,'court-2')]);
  assert.ok(disjoint.every(r=>!('concurrentCheck' in r)));
  assert.equal((await check(60)).offered,true);
  await Promise.all(['a','b'].map(key => assert.rejects(service.create(local,user,key),
    (err:any) => err.getResponse().code === 'SCHEDULE_VIVA_PRIMARY')));
  assert.deepEqual(await store.listByDay(stationId,date),[]);
  // An old writer changes CUP while the provider read is pending.
  delay = true;
  const pending = check(120);
  const saved = await prior.create(local,user,'old-writer');
  resolve(snapshot());
  assert.equal((await pending).status,'BUSY');
  delay = false;
  assert.equal((await check(90)).offered,true);
  assert.equal((await check(120)).offered,false);
  assert.equal((await check(30,870)).status,'UNVERIFIED');
  assert.deepEqual((await day()).reviewIssues,[{...span(810,60),kind:'offer',sources:['CUP']}]);
  data = {...snapshot(), slots:[{...span(780,30),kind:'rental'}, {...span(810,60,'court-2'),kind:'rental'}],
    offers:[...offers,span(810,30,'court-2'),span(840,30,'court-2')]};
  assert.deepEqual((await day()).reviewIssues,[
    {...span(780,30),kind:'offer',sources:['VIVA']},
    {...span(810,60),kind:'offer',sources:['CUP']},
    {...span(810,60,'court-2'),kind:'offer',sources:['VIVA']}
  ]);
  data = {...snapshot(),checkedAt:new Date(Date.now()-61000).toISOString()};
  assert.deepEqual((await day()).reviewIssues,[{kind:'stale',source:'VIVA'}]);
  assert.deepEqual((await day()).viva?.reviewStarts,[]);
  assert.equal((await check(90)).reason,'UNAVAILABLE');
  assert.equal((await check(120)).status,'BUSY');
  data = {...snapshot(),closures:[{...span(810,30),kind:'closure'}]};
  assert.equal((await check(30,810)).closed,true);
  assert.ok((await day()).reviewIssues?.some(i=>i.kind==='overlap' && i.sources.join() === 'CUP,VIVA'));
  data = {...snapshot(),closures:null,unverifiedCourts:['court-1']};
  assert.deepEqual((await day()).reviewIssues,[{kind:'closures',source:'VIVA'}]);
  data = {...snapshot(),unverifiedCourts:['court-1']};
  assert.deepEqual((await day()).reviewIssues,[{kind:'rentals',source:'VIVA',courtId:'court-1'}]);
  offline = true;
  assert.deepEqual((await day()).reviewIssues,[{kind:'unavailable',source:'VIVA'}]);
  assert.equal((await check(120)).status,'BUSY');
  offline = false;
  data = {...snapshot(),offers:[]};
  const unpaid = await prior.create({...local, ...span(900,60), title:'private', notes:'secret-test', paymentStatus:'UNPAID'},user,'payment');
  const roster = await prior.create({...local, ...span(1020,60), type:'OPEN_GAME', capacity:4, participants:2},user,'roster');
  const issues = (await day()).reviewIssues;
  assert.deepEqual(issues,[
    {...span(900,60),kind:'payment',eventId:unpaid.id},
    {...span(1020,60),kind:'roster',eventId:roster.id}
  ]);
  assert.doesNotMatch(JSON.stringify(issues), /private|secret-test|notes|title|createdBy/);
  await assert.rejects(service.cancel(saved.id,{expectedVersion:1},user,'reject'));
  assert.equal((await store.listByDay(stationId,date)).length,3);
  console.log('scheduling-review: ok');
}
run().catch(error=>{console.error(error);process.exitCode=1;});
