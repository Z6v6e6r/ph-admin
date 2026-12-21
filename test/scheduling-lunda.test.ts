import * as assert from 'node:assert/strict';
import { Logger } from '@nestjs/common';
import { rememberLunda } from '../src/scheduling/lunda-reference';
import { SchedulingService } from '../src/scheduling/scheduling.service';
import { MemorySchedulingStore } from '../src/scheduling/scheduling.store';
import { configuredClubs, freeOfLocal, LundaClub, Slot } from '../src/scheduling/lunda';
import type { RequestUser } from '../src/common/rbac/request-user.interface';

const user: RequestUser = {
  id: 'test-admin', roles: [], permissions: ['schedule:read','schedule:write','schedule:cancel'],
  stationIds: ['Zavidovo'], connectorRoutes: []
};
const other = { ...user, stationIds: ['Lyubertsy'] };
const date = '2027-01-03';
const input = { stationId: 'Zavidovo', date, courtId: 'court-1', startMinute: 600, durationMinutes: 60,
  type: 'COURT_RENTAL' as const, title: 'Private title', notes: 'Private note' };
const settings = { mode: 'mirror', courts: { 'court-1': 'remote-court' } };
const sample = { courtUid: 'remote-court', begin: date + 'T10:00:00', duration: 60 };
function code(expected: string) {
  return (error: any) => error.getResponse?.().code === expected;
}
function json(result: unknown, status = 200) {
  return new Response(JSON.stringify({ result }), { status, headers: { 'Content-Type': 'application/json' } });
}

async function main() {
  Logger.overrideLogger(false);
  assert.equal(configuredClubs({}).size, 0);
  assert.throws(() => configuredClubs({ SCHEDULING_LUNDA_JSON: '{"Zavidovo":{"mode":"mirror"}}' }));
  assert.throws(() => configuredClubs({
    SCHEDULING_LUNDA_JSON: JSON.stringify({ Zavidovo: settings, Lyubertsy: settings }),
    SCHEDULING_LUNDA_KEY_ZAVIDOVO: 'synthetic', SCHEDULING_LUNDA_KEY_LYUBERTSY: 'synthetic'
  }));
  process.env.SCHEDULING_LUNDA_JSON = JSON.stringify({ Zavidovo: settings });
  process.env.SCHEDULING_LUNDA_KEY_ZAVIDOVO = 'synthetic';
  let calls = 0;
  let down = false;
  let collision = false;
  let uncertain = false;
  let posts = 0;
  const bookings = new Map<string, any>();
  const writes: any[] = [];
  const empty = { customer: null, cancellation: null, forSplitGame: false, payedSum: 0, payments: [], extraServices: [] };
  global.fetch = async (target, options) => {
    const url = new URL(String(target));
    calls++;
    assert.equal(url.origin, 'https://partner-api.lundapadel.app');
    assert.equal(options?.redirect, 'error');
    assert.equal(new Headers(options?.headers).get('X-Api-Key'), 'synthetic');
    assert.ok(options?.signal);
    if (down) return json('Private error', 503);
    if (url.pathname === '/v1/courts') return json([{ uid: 'remote-court', active: true }]);
    if (url.pathname === '/v1/bookings') {
      const offset = Number(url.searchParams.get('offset'));
      const items = [...bookings.values()].map(({ uid, status }) => ({ uid, status }));
      return json({ items: items.slice(offset, offset + 1), hasNext: items.length > offset + 1 });
    }
    if (url.pathname === '/v1/bookings/load') {
      const item = [...bookings.values()].find(b => b.uid === url.searchParams.get('uid') ||
        (b.externalId && b.externalId === url.searchParams.get('externalId')));
      return item ? json(item) : json({},404);
    }
    assert.equal(options?.method, 'POST');
    const payload = JSON.parse(String(options?.body)).parameters;
    writes.push(payload);
    posts++;
    if (collision) return json({},409);
    if (uncertain) throw new Error('simulated timeout');
    if (url.pathname === '/v1/bookings/create') {
      bookings.set('ours', { ...empty, ...payload, uid: 'ours', status: 'NOT_PAID' });
      throw new Error('response lost after apply');
    }
    assert.equal(payload.uid, 'ours');
    if (url.pathname === '/v1/bookings/update') bookings.get('ours').slots = payload.slots;
    else if (url.pathname === '/v1/bookings/cancel') bookings.get('ours').status = 'CANCELLED';
    else throw new Error('unexpected path');
    return json({});
  };

  const store = new MemorySchedulingStore();
  const service = new SchedulingService(store);
  const peer = new SchedulingService(store);
  await assert.rejects(service.getDay(other,'Zavidovo',date), code('SCHEDULE_STATION_FORBIDDEN'));
  await assert.rejects(service.create(input,other,'key'), code('SCHEDULE_STATION_FORBIDDEN'));
  assert.equal(calls,0);
  const day = () => service.getDay(user,'Zavidovo',date);
  bookings.set('remote', { uid: 'remote', customer: { name: 'Private customer' }, status: 'PAID',
    slots: [sample, { ...sample, begin: date + 'T12:00:00' }] });
  bookings.set('other', { uid: 'other', status: 'DEPOSIT', slots: [{ ...sample, begin: date + 'T13:00:00' }] });
  const first = await day();
  assert.equal(first.resources.length,1);
  assert.equal(first.lunda?.busy.length,3);
  assert.equal(first.summary.occupiedMinutes,180);
  assert.doesNotMatch(JSON.stringify(first), /Private|remote-court|synthetic/);
  await assert.rejects(service.create(input,user,'overlap'),code('LUNDA_CONFLICT'));
  assert.equal(posts,0);
  bookings.clear();
  down = true;
  const failed = await day();
  assert.equal(failed.permissions.write,false);
  assert.equal(failed.summary.freeWindowCount,0);
  await assert.rejects(service.create(input,user,'down'),code('LUNDA_UNAVAILABLE'));
  down = false;
  const created = await service.create(input,user,'key');
  assert.equal(created.lundaSync,'PENDING');
  assert.equal((await service.create(input,user,'key')).id,created.id);
  await assert.rejects(service.create(input,other,'key'), code('SCHEDULE_STATION_FORBIDDEN'));
  await assert.rejects(service.cancel(created.id,{ expectedVersion: 1 },user,'early'),code('LUNDA_CONFLICT'));
  assert.equal(posts,0);
  await Promise.all([service.processLunda(), peer.processLunda()]);
  assert.equal(posts,1);
  assert.deepEqual(writes[0],{ externalId: created.id, placeholder: true, slots: [sample], extraServices: [], payments: [] });
  // A sparse placeholder closes the interval but cannot prove it is ours.
  const full = bookings.get('ours');
  bookings.set('ours', { uid:'ours', externalId:created.id, placeholder:true, status:'NOT_PAID', slots:[sample] });
  const sparse = await new LundaClub('mirror','synthetic',new Map(Object.entries(settings.courts)),'Zavidovo')
    .day(date,[{...created,lundaSync:'SYNCED'}],0,1440);
  assert.equal(sparse.busy.length,1);
  assert.equal(sparse.busy[0].technical,true);
  assert.equal(sparse.verified.size,0);
  assert.equal(posts,1);
  bookings.set('ours',full);
  const verified = await day();
  assert.equal(verified.lunda?.busy.length,0);
  assert.equal(verified.occurrences[0].lundaSync,'SYNCED');
  assert.ok(!JSON.stringify(verified).includes('ours"'));
  bookings.set('ours', { ...full, uid:'replacement' });
  const drift = await day();
  assert.equal(drift.lunda?.review,1);
  assert.equal(drift.occurrences[0].lundaSync,'CONFLICT');
  assert.ok(!JSON.stringify(drift).includes('replacement'));
  await assert.rejects(service.update(created.id,{ expectedVersion: 1,startMinute: 660 },user,'drift'),code('LUNDA_CONFLICT'));
  assert.equal(posts,1);
  bookings.set('ours',full);
  bookings.set('second',{ ...full, uid:'duplicate' });
  assert.equal((await day()).occurrences[0].lundaSync,'CONFLICT');
  bookings.delete('second');
  await service.update(created.id,{ expectedVersion: 1,startMinute: 660 },user,'move');
  await peer.processLunda();
  assert.equal(writes[1].slots[0].begin,date + 'T11:00:00');
  assert.equal((await store.getById(created.id))?.lundaSync,'SYNCED');
  await service.cancel(created.id,{ expectedVersion: 2 },user,'cancel');
  // A list can lag behind a confirmed block and omit it during cancellation.
  const cancelling = bookings.get('ours');
  bookings.clear();
  const pendingDay = await day();
  assert.equal(pendingDay.occurrences.length,0);
  assert.deepEqual(pendingDay.lunda?.busy,[
    { courtId: input.courtId, startMinute: 660, durationMinutes: 60, technical: true }
  ]);
  assert.equal(pendingDay.summary.occupiedMinutes,0);
  assert.doesNotMatch(JSON.stringify(pendingDay),/Private title|Private note/);
  const restarted = new SchedulingService(store);
  await assert.rejects(restarted.create({ ...input,startMinute: 690 },user,'early-replace'),code('LUNDA_CONFLICT'));
  assert.equal(posts,2);
  delete process.env.SCHEDULING_LUNDA_JSON;
  const offline = new SchedulingService(store);
  process.env.SCHEDULING_LUNDA_JSON = JSON.stringify({ Zavidovo: settings });
  await assert.rejects(offline.getDay(user,'Zavidovo',date),code('LUNDA_UNAVAILABLE'));
  await assert.rejects(offline.create({ ...input,startMinute: 690 },user,'offline-replace'),code('LUNDA_CONFLICT'));
  bookings.set('ours',cancelling);
  assert.equal((await day()).lunda?.busy.length,1);
  await peer.processLunda();
  assert.deepEqual(writes[2],{ uid: 'ours' });
  assert.equal(bookings.get('ours').status,'CANCELLED');
  assert.equal((await store.getById(created.id))?.lundaSync,'SYNCED');
  bookings.clear();
  assert.equal((await day()).lunda?.pending,0);
  assert.equal((await day()).lunda?.busy.length,0);
  assert.equal((await service.listEvents(created.id,user)).length,3);
  const conflict = await service.create(input,user,'race');
  collision = true;
  await service.processLunda();
  assert.equal((await store.getById(conflict.id))?.lundaSync,'CONFLICT');
  assert.equal((await day()).lunda?.review,1);
  collision = false;
  const lost = await service.create({ ...input, startMinute: 690 },user,'lost');
  uncertain = true;
  await service.processLunda();
  const count = posts;
  const stale = await store.claim(['Zavidovo'],Date.now() + 60000);
  assert.equal(stale?.id,lost.id);
  assert.equal(stale?.lundaJob.sent,true);
  const replacement = await store.claim(['Zavidovo'],Date.now() + 120000);
  assert.ok(replacement && stale);
  assert.equal(await store.markSent(stale),false);
  await store.resolveJob(stale,{state:'SYNCED'});
  assert.equal((await store.getById(lost.id))?.lundaSync,'PENDING');
  const club = new LundaClub('mirror','synthetic',new Map(Object.entries(settings.courts)),'Zavidovo');
  const callsBeforeDrift = calls;
  const rotated = new LundaClub('mirror','rotated',new Map(Object.entries(settings.courts)),'Zavidovo');
  assert.equal((await rotated.reconcile(replacement,async () => true)).state,'REVIEW');
  assert.equal((await club.reconcile({ ...replacement,stationId: 'Lyubertsy' },async () => true)).state,'REVIEW');
  assert.equal(calls,callsBeforeDrift);
  const retry = await club.reconcile(replacement,async () => { throw new Error('unexpected dispatch'); });
  assert.equal(retry.state,'PENDING');
  assert.equal(posts,count);
  for (const damage of [{ status: 'PAID' }, { status: 'DEPOSIT' }, { status: 'OVERPAYMENT' },
    { customer: undefined }, { forSplitGame: undefined }, { payedSum: undefined },
    { payments: undefined }, { extraServices: undefined }, { payedSum: 50 }]) {
    bookings.set('late', { ...empty, uid: 'late', externalId: lost.id, status: 'NOT_PAID', placeholder: true,
      slots: [replacement.lundaJob.target], ...damage });
    const check = await club.reconcile({ ...replacement, lundaJob: { ...replacement.lundaJob, verifyOnly: true } },
      async () => { throw new Error('unexpected dispatch'); });
    assert.equal(check.state,'REVIEW');
  }
  bookings.set('late',{ ...empty, uid: 'late', externalId: lost.id, status: 'NOT_PAID', placeholder: true,
    slots: [replacement.lundaJob.target] });
  const delayed = await club.reconcile({ ...replacement, lundaSync:'REVIEW',
    lundaJob: { ...replacement.lundaJob, attempts: 6, verifyOnly: true }
  }, async () => { throw new Error('unexpected dispatch'); });
  assert.equal(delayed.state,'SYNCED');
  assert.equal(posts,count);
  bookings.clear();
  const remove = { ...replacement, lundaUid:'late', lundaJob: {
    ...replacement.lundaJob, previous: sample, target: undefined, sent: false
  } };
  let marked = 0;
  const mark = async () => { marked++; return true; };
  assert.equal((await club.reconcile(remove,mark)).state,'REVIEW');
  assert.notEqual((await club.reconcile({ ...remove, lundaJob: { ...remove.lundaJob, sent:true } },mark)).state,'SYNCED');
  bookings.set('late',{ ...empty, uid:'different', externalId:lost.id, status:'CANCELLED', placeholder:true });
  assert.equal((await club.reconcile(remove,mark)).state,'REVIEW');
  bookings.set('late',{ ...empty, uid:'late', externalId:lost.id, status:'CANCELLED', placeholder:true });
  assert.equal((await club.reconcile(remove,mark)).state,'SYNCED');
  const lyubertsy = new LundaClub('mirror','synthetic',new Map(Object.entries(settings.courts)),'Lyubertsy');
  const active = { ...created, stationId:'Lyubertsy', lundaSync:'SYNCED' as const };
  assert.throws(() => lyubertsy.job({ ...active, startMinute:660 }, active),code('LUNDA_CONFLICT'));
  const cancelJob = lyubertsy.job({ ...active, status:'CANCELLED' },active);
  const newSlot = { ...sample, begin:date + 'T11:00:00' };
  const oldMove = { ...remove, stationId:'Lyubertsy', lundaJob:{ ...cancelJob, target:newSlot } };
  const owned = { ...empty, uid:'late', externalId:lost.id, status:'NOT_PAID', placeholder:true };
  bookings.set('late', { ...owned, slots:[sample] });
  const cancel = { ...oldMove, lundaJob:cancelJob };
  assert.equal((await lyubertsy.reconcile(cancel,mark)).state,'REVIEW');
  assert.equal(marked,0);
  assert.equal(posts,count);
  bookings.set('late', { ...owned, status:'CANCELLED' });
  assert.equal((await lyubertsy.reconcile(cancel,mark)).state,'SYNCED');
  assert.equal((await lyubertsy.reconcile({ ...cancel, lundaJob:{ ...cancelJob, sent:true } },mark)).state,'SYNCED');
  bookings.set('late', { ...owned, slots:[sample] });
  const callsBeforeMove = calls;
  assert.equal((await lyubertsy.reconcile(oldMove,mark)).state,'REVIEW');
  assert.equal(calls,callsBeforeMove);
  bookings.set('late', { ...owned, slots:[newSlot] });
  assert.equal((await lyubertsy.reconcile({ ...oldMove, lundaJob:{ ...oldMove.lundaJob, sent:true } },mark)).state,'SYNCED');
  assert.equal(marked,0);
  assert.equal(posts,count);
  bookings.clear();
  bookings.set('foreign',{ uid: 'foreign', externalId: lost.id, status: 'PAID',
    placeholder: false, customer: {}, slots: [sample] as Slot[] });
  const revision = '2027-01-03T08:01:00Z';
  const detail = { ...owned, externalId: active.id, slots:[sample], updatedAt:revision };
  const newClaim = { ...cancel, id:active.id, lundaUid:undefined,
    lundaJob:lyubertsy.job(active), lundaSync:'PENDING' as const };
  for (const result of ['exact','different','lost','missing','conflict','paid','slow','bad-lookup']) {
    let sends=0;
    let marks=0;
    const creating = new LundaClub('mirror','synthetic',new Map(Object.entries(settings.courts)),'Lyubertsy',
      undefined, async (url,options) => {
        const path = new URL(String(url)).pathname;
        if (path === '/v1/courts') return json([{ uid:sample.courtUid, active:true }]);
        if (path === '/v1/bookings/load') {
          if (!sends) return new Response(null,{status:result === 'bad-lookup' ? 400 : 404});
          if (result === 'slow' && sends === 1 && marks === 1) return new Response(null,{status:404});
          return json(result === 'different' ? { ...detail,uid:'other' } : detail);
        }
        assert.equal(path,'/v1/bookings/create');
        assert.equal(options?.method,'POST');
        sends++;
        if (result === 'lost') throw Error('timeout');
        if (result === 'conflict') return new Response(null,{status:409});
        return json(result === 'missing' ? {} : result === 'paid' ? { ...detail,status:'PAID' } : detail);
      });
    const first = await creating.reconcile(newClaim,async () => { marks++;return true; });
    assert.equal(first.state === 'SYNCED',result === 'exact',result);
    assert.equal(sends,result === 'bad-lookup' ? 0 : 1);
    assert.equal(marks,sends);
    if (!sends) continue;
    marks++;
    let replay = { ...newClaim, lundaUid:first.uid,
      lundaJob:{ ...newClaim.lundaJob,sent:true,verifyOnly:true } };
    if (result === 'slow') {
      const delayedStore = new MemorySchedulingStore();
      const key = { actorId:'staff', key:'delayed', requestHash:'sample' };
      await delayedStore.commit({ ...key, write:{kind:'insert',occurrence:{...active,lundaSync:'PENDING'}},
        event:{id:'created',occurrenceId:active.id,stationId:active.stationId,date,type:'CREATED',actorId:key.actorId,
          at:revision,summary:'Created',before:null,after:active},
        job:newClaim.lundaJob, idempotency:{...key,result:active,createdAt:revision} });
      const lease = await delayedStore.claim(['Lyubertsy'],Date.now());
      assert.ok(lease && await delayedStore.markSent(lease));
      await delayedStore.resolveJob(lease,first);
      const restored = await delayedStore.claim(['Lyubertsy'],Date.now()+120000);
      assert.ok(restored?.lundaJob.sent);
      assert.equal(restored.lundaUid,detail.uid);
      replay = {...replay,lundaUid:restored.lundaUid,lundaJob:{...restored.lundaJob,sent:true,verifyOnly:true}};
    }
    const again = await creating.reconcile(replay,async()=>assert.fail('replayed POST'));
    assert.equal(again.state === 'SYNCED',['exact','slow'].includes(result),result);
    assert.equal(sends,1);
  }
  let loaded:object = detail;
  let listed: object = detail;
  let loads = 0;
  let duplicate = false;
  const reading = new LundaClub('mirror','synthetic',new Map(Object.entries(settings.courts)),'Lyubertsy',
    undefined, async (url,options) => {
      assert.equal(options?.method,'GET');
      const path = new URL(String(url)).pathname;
      if (path === '/v1/courts') return json([{ uid:sample.courtUid, active:true }]);
      if (path === '/v1/bookings') return json({ items:duplicate ? [listed,listed] : [listed], hasNext:false });
      assert.equal(path,'/v1/bookings/load');
      loads++;
      return json(loaded);
    });
  const readDay = () => reading.day(date,[rememberLunda(active,'late')],0,1440);
  for (const mismatch of [{status:'PAID'},{placeholder:false},{payedSum:30},{externalId:'another'},
    { updatedAt:'2027-01-03T08:02:00Z' },{ updatedAt:undefined },
    { begin:date+'T11:00:00' },{ end:date+'T12:00:00' },{ end:'2027-01-02T11:00:00' }]) {
    listed = detail;
    assert.ok((await readDay()).verified.has(active.id));
    const baseline = loads;
    listed = { ...detail, ...mismatch };
    await assert.rejects(readDay(), /LUNDA_UNAVAILABLE/);
    listed = detail;
    assert.ok((await readDay()).verified.has(active.id));
    assert.ok(loads > baseline);
  }
  listed = { ...detail, begin:date+'T10:00', end:date+'T11:00:00.000' };
  assert.ok((await readDay()).verified.has(active.id));
  listed = { ...detail,status:'CANCELLED' };
  await assert.rejects(readDay(), /LUNDA_UNAVAILABLE/);
  await assert.rejects(readDay(), /LUNDA_UNAVAILABLE/);
  loaded = listed;
  assert.equal((await readDay()).busy.length,0);
  listed = { ...detail, status:'PAID' };
  await assert.rejects(readDay(), /LUNDA_UNAVAILABLE/);
  // A stale summary from yesterday must not hide a move into the requested day.
  loaded = detail;
  listed = { ...detail,begin:'2027-01-02T10:00',end:'2027-01-02T11:00' };
  await assert.rejects(readDay(), /LUNDA_UNAVAILABLE/);
  loaded = { ...detail, slots:[{ ...sample,begin:date+'T23:30:00' },sample] };
  listed = { ...detail,begin:date+'T09:00',end:'2027-01-04T00:30' };
  await assert.rejects(readDay(), /LUNDA_UNAVAILABLE/);
  listed = { ...detail,begin:date+'T10:00',end:'2027-01-04T00:30' };
  assert.equal((await readDay()).busy.length,2);
  listed = { ...detail,begin:date+'T10:00',end:'2027-01-04T01:00' };
  await assert.rejects(readDay(), /LUNDA_UNAVAILABLE/);
  listed = loaded = detail;
  duplicate = true;
  await assert.rejects(readDay(), /LUNDA_UNAVAILABLE/);
  const guard = await club.reconcile({ ...replacement, lundaJob: {
    ...replacement.lundaJob, sent: false, target: undefined, previous: sample
  }, lundaUid: 'foreign' },async () => true);
  assert.equal(guard.state,'REVIEW');
  assert.equal(posts,count);
  process.env.SCHEDULING_LUNDA_JSON = JSON.stringify({ Zavidovo: { ...settings, mode: 'observe' } });
  const observe = new SchedulingService(store);
  assert.equal((await observe.getDay(user,'Zavidovo',date)).permissions.write,false);
  await assert.rejects(observe.create(input,user,'observe'),code('LUNDA_CONFLICT'));
  assert.deepEqual(freeOfLocal([{ courtId:'court-1',startMinute:570,durationMinutes:120 }],[created]),[
    { courtId:'court-1',startMinute:570,durationMinutes:30 },{ courtId:'court-1',startMinute:660,durationMinutes:30 }
  ]);
  const map = new Map(Object.entries(settings.courts));
  let rateCalls = 0;
  const limited = new LundaClub('observe','synthetic',map,'Zavidovo',undefined,async () => {
    rateCalls++;
    return new Response(null,{ status:429, headers:{ 'retry-after':'90' } });
  });
  await assert.rejects(limited.day(date,[],0,1440));
  await assert.rejects(limited.day(date,[],0,1440));
  assert.equal(rateCalls,1);
  for (const response of [
    new Response(' '.repeat(1048577),{headers:{'content-type':'application/json','content-length':'10'}}),
    new Response('[]',{ headers:{'content-type':'text/html'} }),
    json([{ uid:'remote-court', active:false }]),
    json({},401),json({},403)
  ]) {
    const invalid = new LundaClub('observe','synthetic',map,'Zavidovo',undefined,async () => response);
    await assert.rejects(invalid.day(date,[],0,1440),/LUNDA_UNAVAILABLE/);
  }
  const clean = new MemorySchedulingStore();
  delete process.env.SCHEDULING_LUNDA_JSON;
  const old = new SchedulingService(clean);
  const legacy = await old.create(input,user,'legacy');
  const unlinked = await old.create({ ...input,startMinute:780 },user,'legacy-cancel');
  process.env.SCHEDULING_LUNDA_JSON = JSON.stringify({ Zavidovo: settings });
  const adopted = new SchedulingService(clean);
  bookings.clear();
  assert.equal((await adopted.getDay(user,'Zavidovo',date)).lunda?.review,2);
  assert.equal((await adopted.update(legacy.id,{expectedVersion:1},user,'link')).lundaSync,'PENDING');
  assert.equal((await adopted.cancel(unlinked.id,{expectedVersion:1},user,'remove')).lundaSync,undefined);
  assert.equal(posts,count);
  assert.throws(() => adopted.onModuleInit(), /DURABLE_STORE_REQUIRED/);
  console.log('scheduling-lunda: ok');
}

main().catch(error => { console.error(error); process.exitCode = 1; });
