import * as assert from 'node:assert/strict';
import { Logger } from '@nestjs/common';
import type { RequestUser } from '../src/common/rbac/request-user.interface';
import type { ZavidovoSchedule } from '../src/integrations/viva/zavidovo-schedule';
import { SchedulingService } from '../src/scheduling/scheduling.service';
import { MemorySchedulingStore } from '../src/scheduling/scheduling.store';

const station = 'Zavidovo';
const user: RequestUser = { id: 'tester', roles: [], permissions: ['*'], stationIds: [station], connectorRoutes: [] };
const date = new Date(Date.now() + 3 * 86400000).toISOString().slice(0, 10);
const courts = Object.fromEntries(Array.from({ length: 6 }, (_, i) => ['court-' + (i + 1), 'external-' + i]));
const config = (mode = 'observe', map = courts) => {
  process.env.SCHEDULING_LUNDA_JSON = JSON.stringify({ Zavidovo: { mode, courts: map } });
};
const slot = (courtId: string, startMinute: number, durationMinutes: number) => ({ courtId, startMinute, durationMinutes });
const input = { stationId: station, date, ...slot('court-1',720,60), type: 'COURT_RENTAL' as const, title: 'Local' };

async function main() {
  Logger.overrideLogger(false);
  delete process.env.SCHEDULING_LUNDA_JSON;
  delete process.env.SCHEDULING_VIVA_ZAVIDOVO;
  const store = new MemorySchedulingStore();
  const seed = await new SchedulingService(store).create(input, user, 'seed');
  let vivaDown = false, fault = '', reads = 0, writes = 0, changed = false;
  const viva = { day: async () => {
    if (vivaDown) throw new Error('offline');
    return { checkedAt: new Date().toISOString(), slots: [{...slot('court-1',750,60),kind:'rental'}],
      closures: [{...slot('court-2',660,60),kind:'closure'}], unverifiedCourts: [],
      offers: [slot('court-1',840,120),slot('court-1',870,90),slot('court-1',900,60)] };
  } } as unknown as ZavidovoSchedule;
  const make = () => new SchedulingService(store, viva);
  process.env.SCHEDULING_LUNDA_KEY_ZAVIDOVO = 'synthetic-only';
  const original = global.fetch;
  global.fetch = async (target, init) => {
    if (init?.method !== 'GET') writes++;
    const url = new URL(String(target));
    assert.equal(url.origin,'https://partner-api.lundapadel.app');
    assert.equal(init?.redirect,'error');
    assert.equal(new Headers(init?.headers).get('X-Api-Key'),'synthetic-only');
    reads++;
    const reply = (result: unknown) => Response.json({ result });
    if (fault === 'down') throw new Error('private');
    if (url.pathname === '/v1/courts') return reply(Object.values(courts).map((uid,i) => ({uid,active:i !== 5 || fault !== 'inactive'})));
    if (url.pathname === '/v1/bookings') {
      const first = url.searchParams.get('offset') === '0';
      return reply({items:first ? [{uid:'remote',status:'PAID',updatedAt:'stable'}] :
        [{uid:'closed',status:'NOT_PAID'},{uid:fault==='duplicate'?'remote':'gone',status:'CANCELLED'}], hasNext:first});
    }
    assert.equal(url.pathname,'/v1/bookings/load');
    const uid = url.searchParams.get('uid');
    const block = (courtUid:string, time:string, duration:number) => ({courtUid,begin:date+'T'+time+':00',duration});
    if (uid === 'closed') return reply({uid,placeholder:true,status:'NOT_PAID',slots:[block('external-5','11:00',60)]});
    assert.equal(uid,'remote');
    return reply({uid,status:'PAID',customer:{name:'private'},slots:[
      block('external-0','12:30',90),block('external-0',fault==='overlap'?'13:00':changed?'16:00':'14:30',60),
      block(fault==='unknown'?'alien':'external-1','11:00',60)]});
  };
  try {
    config();
    for (const mode of ['primary','public']) {
      process.env.SCHEDULING_VIVA_ZAVIDOVO = mode;
      assert.throws(make,/MULTIPLE_OWNERS/);
    }
    process.env.SCHEDULING_VIVA_ZAVIDOVO = 'review';
    config('mirror');
    assert.throws(make,/MULTIPLE_OWNERS/);
    config('observe',{'court-1':'external-0'});
    assert.throws(make,/COURTS_INVALID/);
    config();
    const svc = make();
    svc.onModuleInit();
    const check = (start:number, length=30, court='court-1') =>
      svc.checkInterval(user,station,date,court,String(start),String(length));
    const day = () => svc.getDay(user,station,date);
    await assert.rejects(svc.getDay({...user,stationIds:['Lyubertsy']},station,date));
    await assert.rejects(svc.create(input,user,'create'));
    await assert.rejects(svc.update(seed.id,{expectedVersion:1,startMinute:840},user,'update'));
    await assert.rejects(svc.cancel(seed.id,{expectedVersion:1},user,'cancel'));
    assert.equal(reads,0);
    const [grid,peer] = await Promise.all([day(),day()]);
    assert.deepEqual(grid.lunda,peer.lunda);
    assert.equal(reads,5);
    assert.equal(grid.resources.length,6);
    assert.deepEqual(grid.permissions,{read:true,write:false,cancel:false});
    assert.equal(grid.lunda?.available,true);
    assert.equal(grid.lunda?.busy.length,4);
    assert.deepEqual(grid.lunda?.intersections, [
      {...slot('court-1',750,30), source:'CUP'},
      {...slot('court-1',750,60), source:'VIVA'},
      {...slot('court-2',660,60), source:'VIVA'}
    ]);
    assert.deepEqual(grid.reviewIssues?.filter(i=>i.kind==='offer'), [
      {...slot('court-1',870,60),kind:'offer',sources:['LUNDA']}
    ]);
    assert.deepEqual(grid.reviewIssues?.filter(i=>i.kind==='overlap'), [
      {...slot('court-2',660,60), kind:'overlap', sources:['VIVA','LUNDA']},
      {...slot('court-1',750,30), kind:'overlap', sources:['CUP','VIVA']},
      {...slot('court-1',750,30), kind:'overlap', sources:['CUP','LUNDA']},
      {...slot('court-1',750,60), kind:'overlap', sources:['VIVA','LUNDA']}
    ]);
    assert.equal(grid.summary.occupiedMinutes,180);
    assert.equal(grid.summary.sellableMinutes,6*720-120);
    assert.equal(grid.summary.freeWindowCount,0);
    assert.deepEqual(grid.viva?.reviewStarts,[slot('court-1',840,30)]);
    assert.equal(grid.viva?.offerConflicts.length,2);
    assert.doesNotMatch(JSON.stringify(grid),/external-|private|synthetic-only|remote/);
    assert.deepEqual((await check(750)).sources,['CUP','VIVA','LUNDA']);
    assert.equal((await check(660,30,'court-6')).closed,true);
    assert.equal((await check(840,60)).status,'BUSY');
    assert.deepEqual((await check(870)).sources,['LUNDA']);
    const offer = await check(840);
    assert.equal(offer.lundaCoverage,'OBSERVED');
    assert.equal(offer.offered,true);
    assert.equal(offer.reserved,false);
    assert.equal(offer.reason,'REVIEW');
    changed=true;
    assert.equal((await check(870)).offered,true);
    vivaDown=true;
    assert.deepEqual((await check(960)).sources,['LUNDA']);
    vivaDown=false;
    for (fault of ['down','inactive','unknown','duplicate','overlap']) {
      const partial = await make().getDay(user,station,date);
      assert.equal(partial.lunda?.available,false);
      assert.ok(partial.reviewIssues?.some(i=>i.kind==='unavailable' && i.source==='LUNDA'));
      assert.ok(!partial.reviewIssues?.some(i=>i.kind==='rentals'));
      assert.ok(partial.viva?.busy.length);
      assert.deepEqual(partial.viva?.reviewStarts,[]);
      assert.equal(partial.viva?.unverifiedCourts.length,6);
    }
    fault='down';
    const unknown=await check(840);
    assert.equal(unknown.reason,'UNAVAILABLE');
    assert.equal(unknown.lundaCoverage,'UNAVAILABLE');
    assert.equal(unknown.offered,false);
    assert.equal((await check(780)).status,'BUSY');
    vivaDown=true;
    const bothDown = make();
    assert.equal((await bothDown.checkInterval(user,station,date,'court-1','840','30')).reason,'UNAVAILABLE');
    assert.deepEqual((await bothDown.checkInterval(user,station,date,'court-1','720','30')).sources,['CUP']);
    vivaDown=false;
    fault='';
    assert.equal((await check(840)).offered,true);
    assert.equal(writes,0);
    console.log('scheduling-joint-review: ok');
  } finally { global.fetch = original; }
}
main().catch(error=>{console.error(error);process.exitCode=1;});
