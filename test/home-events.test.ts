import * as assert from 'node:assert/strict';
import { HomeEventsController } from '../src/tournaments/home-events.controller';
import { homeDates, projectExercises, projectTournaments, mergeRegions } from '../src/tournaments/home-events';
import { HomeEventsService, publishDay } from '../src/tournaments/home-events.service';
import { TournamentsService } from '../src/tournaments/tournaments.service';
import { VivaTournamentsService } from '../src/integrations/viva/viva-tournaments.service';

async function main() {
  const now = Date.now();
  const dates = homeDates(now);
  const date = dates[0];
  const event = {
    id: 'group', studio: { id:'1', name:'Club', token:'private' }, type: { name: 'Групповая тренировка D' },
    timeFrom: date+'T16:00:00+03:00', timeTo: date+'T17:00:00+03:00', maxClientsCount:8, freePlaces:3,
    trainers: [{ displayName:'Coach', phone:'private', id:'private' }], roster:['private'], note:'private'
  };
  const levelOnly = projectExercises([{...event,name:'Уровень B+ private'}],date);
  assert.equal(levelOnly[0].name,'B+');
  assert.doesNotMatch(JSON.stringify(levelOnly),/private/);
  const clean = projectExercises([event], date);
  assert.equal(clean.length,1);
  assert.deepEqual(mergeRegions([[event],[event],[],[]],date),clean);
  assert.equal(mergeRegions([[],[],[event],[{...event,id:'other'}]],date).length,2);
  assert.throws(()=>mergeRegions([[event],[]],date));
  assert.throws(()=>mergeRegions([[event],[],null,[]],date));
  assert.throws(()=>mergeRegions([[event],[],[],[{...event,freePlaces:2}]],date));
  assert.deepEqual(projectExercises([{id:'match',exerciseTypeId:839,status:'OPEN'},event],date),clean);
  for (const hidden of [{...event,canceled:true},{...event,isPublic:false}]) {
    assert.deepEqual(mergeRegions([[event],[],[hidden],[event]],date),[]);
    assert.deepEqual(mergeRegions([[hidden],[],[],[event]],date),[]);
  }
  assert.throws(()=>projectExercises([{...event,type:{id:605}}],date));
  assert.doesNotMatch(JSON.stringify(clean),/private/);
  const expert = projectExercises([{...event,isPublic:true,type:{name:'Тренировка Эксперт'}}],date);
  assert.equal(expert.length,1);
  assert.deepEqual(projectExercises(expert,date),expert);
  for (const fields of [{isPublic:false},{isPublished:false},{isPrivate:true},{cancelled:true},
    {deleted:true},{cancellationDate:date},{exerciseStatus:'CANCELED'},{isArchived:true},
    {type:{name:'Индивидуальная тренировка'}},{type:{name:'Персональная тренировка'}}])
    assert.deepEqual(projectExercises([{...event,...fields}],date),[]);
  for (const payload of [null, {}, {content:[]}, {items:[event],totalPages:0}, {content:[],last:'false'},
      {items:[],last:false}, {content:[],totalPages:2}, {items:[],last:true,totalElements:10},
      [event,event],[{...event,timeFrom:'malformed'}],[{...event,isCancelled:'false'}]])
    assert.throws(()=>projectExercises(payload,date));
  assert.deepEqual(projectExercises({items:[],last:true,totalPages:0,totalElements:0},date),[]);
  assert.deepEqual(projectExercises({content:[event],last:true,number:0,totalElements:1},date),clean);
  assert.equal(homeDates(Date.parse('2026-12-31T21:00:00Z'))[0],'2027-01-01');
  const tournament = {id:'tournament',name:'Open',status:'REGISTRATION',startsAt:event.timeFrom,
    endsAt:event.timeTo,participantsCount:1,maxPlayers:8, participants:[{name:'private'}]};
  assert.doesNotMatch(JSON.stringify(projectTournaments([tournament],dates)),/private/);
  for (const rawStatus of ['OPEN','REG_OPEN','OPEN_REGISTRATION','AVAILABLE','ENROLLMENT'])
    assert.equal(projectTournaments([{...tournament,rawStatus}],dates).length,1);
  assert.equal(projectTournaments([{...tournament,rawStatus:'CLOSED'}],dates).length,0);
  for (const fields of [{isPublic:false},{status:'CANCELED'},{details:{sourceTournamentSnapshot:{status:'CANCELED'}}},
    {details:{sourceTournamentSnapshot:{isPublic:false}}}])
    assert.deepEqual(projectTournaments([{...tournament,...fields}],dates),[]);

  // Simulate unique _id, lease fencing and a second process owning an expired lease.
  let clock = now;
  const row: any = {};
  const mongo = {
    async updateOne(filter:any,patch:any,opts:any) {
      if (opts?.upsert) {
        assert.equal(filter.tenant_id,'local-padel');
        assert.equal(filter.$and.length,3);
        if (row.leaseUntil > clock) throw Object.assign(Error('duplicate'),{code:11000});
        Object.assign(row,{_id:filter._id,tenant_id:filter.tenant_id});
      } else {
        if (row.lease !== filter.lease || (filter.leaseUntil && row.leaseUntil <= clock))
          return {modifiedCount:0};
      }
      Object.assign(row,patch.$set);
      for(const field of Object.keys(patch.$unset??{})) delete row[field];
      return {modifiedCount:1};
    }
  };
  const publish = (read:()=>Promise<unknown>)=>publishDay(mongo as never,date,
    async()=>({ exercises: await read(), tournaments: [tournament] }),()=>clock);
  let release!: () => void;
  const pending = new Promise<void>(resolve=>{release=resolve;});
  let calls = 0;
  const first = publish(async()=>{calls++; await pending; return [];});
  assert.equal(await publish(async()=>{calls++;return [];}),'skipped');
  assert.equal(calls,1);
  clock += 31_000;
  assert.equal(await publish(async()=>[event]),'published');
  release();
  assert.equal(await first,'superseded');
  assert.deepEqual(row.exercises,clean);
  clock += 60_000;
  await assert.rejects(publish(async()=>({content:[],last:false})));
  assert.deepEqual(row.exercises,clean);
  assert.ok(row.retryAfter > clock);
  const published = { ...row, refreshedAt: now };

  let reads = 0;
  let trainingRows: any[] = [];
  const store = { homeScheduleDays:async()=>({find:()=>({toArray:async()=>{reads++;return trainingRows;}})}) };
  const forbidden = new Proxy({}, {get(){throw Error('Provider or background call on GET');}});
  const service = new HomeEventsService(store as never,forbidden as never,forbidden as never,forbidden as never);
  const controller = new HomeEventsController(service);
  const query = {tenant:'local-padel',from:date,to:dates[6]};
  const token = 's'.repeat(32);
  delete process.env.CUP_HOME_EVENTS_TOKEN;
  await assert.rejects(controller.list(token,query),/DISABLED/);
  process.env.CUP_HOME_EVENTS_TOKEN=token;
  await assert.rejects(controller.list(undefined,query),/UNAUTHORIZED/);
  await assert.rejects(controller.list('wrong',query),/UNAUTHORIZED/);
  for (const bad of [{from:'bad'},{to:dates[7]},{tenant:'other'},{refresh:'yes'},{to:dates[0],from:dates[1]}])
    await assert.rejects(controller.list(token,{...query,...bad}),/RANGE/);
  assert.equal(reads,0);
  const cold = await controller.list(token,query);
  assert.deepEqual(cold.days,[]);
  assert.equal(cold.tournamentsAvailable,false);
  trainingRows = [published,{...published,tenant_id:'other'},{...published,refreshedAt:now-600000}];
  const warm=await controller.list(token,{...query,to:date});
  assert.equal(warm.days.length,1);
  assert.equal(warm.tournaments.length,1);
  assert.equal(warm.tournamentsAvailable,true);
  assert.doesNotMatch(JSON.stringify(warm),/private|lease|retryAfter/);
  const expired=await service.read([date],now+600000);
  assert.equal(expired.days.length,0);
  assert.equal(expired.tournaments.length,0);
  assert.equal(expired.tournamentsAvailable,false);
  clock+=61000;
  assert.equal(await publish(async()=>[]),'published');
  assert.deepEqual(row.exercises,[]);

  const liveDate = dates[1];
  const entry = {...event,id:'cup',type:{id:839,name:'Падел Турнир'},direction:{name:'Кубок'},
    timeFrom:liveDate+'T14:00:00+03:00',timeTo:liveDate+'T15:00:00+03:00',clientsCount:3};
  const source = new Map<string, Record<string,unknown>>();
  assert.equal(mergeRegions([[entry],[],[entry],[]],liveDate,source).length,0);
  assert.equal(source.size,1);
  assert.doesNotMatch(JSON.stringify([...source.values()]),/roster|private|phone/);
  const list = Object.assign(Object.create(TournamentsService.prototype),{
    vivaTournamentsService: new VivaTournamentsService(),
    tournamentsPersistence: { listCustomTournaments:async()=>[] },
    vivaTournamentSnapshotService:forbidden,
    withoutSnapshotLevels:(t:unknown)=>t,assembleList:(items:unknown[])=>items
  }) as TournamentsService;
  const items = await list.homeDay(liveDate,[...source.values()]);
  assert.equal(items.length,1);
  assert.equal(items[0].participantsCount,3);
  assert.equal(items[0].maxPlayers,8);
  assert.equal(projectTournaments(items,[liveDate]).length,1);
  const fallback = new Map<string,Record<string,unknown>>();
  mergeRegions([[{...entry,type:{name:'Падел Турнир'},exerciseTypeId:839,
    maxClientsCount:undefined,maxPlayers:8}],[],[],[]],liveDate,fallback);
  assert.equal((await list.homeDay(liveDate,[...fallback.values()]))[0].maxPlayers,8);
  for (const fields of [{canceled:true},{isPrivate:true},{canceledFlag:true},{cancelledFlag:true},
    {booking:{canceled:true}},{metadata:{cancellationDate:date}},{bookingStatus:'CANCELLED'},
    {status:'CLOSED'},{status:'RUNNING'},{status:'IN_PROGRESS'},{status:'DONE'}]) {
    const removed = new Map<string,Record<string,unknown>>();
    const training = {...event,timeFrom:entry.timeFrom,timeTo:entry.timeTo};
    assert.equal(mergeRegions([[entry,training],[{...entry,...fields}],[],[]],liveDate,removed).length,1);
    assert.equal(removed.size,0);
  }
  await assert.rejects(publishDay(mongo as never,date,async()=>{
    throw Error('custom database unavailable');
  },()=>clock),/database unavailable/);
  assert.deepEqual(row.exercises,[]);
  assert.equal(row.tournaments.length,1);

  // A fast regional error must not let shutdown detach the sibling read or
  // publish an empty day. No timers, live services or external sockets.
  let settleSibling!: () => void;
  let entered!: () => void;
  const started = new Promise<void>(resolve => { entered=resolve; });
  const held = new Promise<unknown[]>(resolve => { settleSibling=()=>resolve([event]); });
  let completed = false;
  const worker = new HomeEventsService({homeScheduleDays:async()=>mongo} as never,{
    homeScheduleExercises:async (_date:string,_signal:AbortSignal,region:string)=>{
      if(region==='default') throw Error('synthetic failure');
      entered();
      return held;
    }
  } as never,{
    run:async (request: { execute:(signal:AbortSignal)=>Promise<unknown> }) => {
      try { return await request.execute(new AbortController().signal); }
      finally { completed=true; }
    }
  } as never,forbidden as never);
  clock=Date.now();
  (worker as unknown as {tick():void}).tick();
  await started;
  await new Promise<void>(resolve=>setImmediate(resolve));
  assert.equal(completed,false);
  settleSibling();
  await worker.onModuleDestroy();
  assert.equal(completed,true);
  assert.deepEqual(row.exercises,[]);

  const previous = globalThis.fetch;
  try {
    let calls=0;
    globalThis.fetch = async (input,init) => {
      calls++;
      const url = new URL(String(input));
      assert.equal(url.origin,'https://api.vivacrm.ru');
      assert.equal(url.pathname,'/end-user/api/v1/iSkq6G/exercises');
      assert.equal(url.searchParams.get('city'),'Санкт-Петербург');
      assert.equal(new Headers(init?.headers).has('Authorization'),false);
      assert.equal(url.searchParams.get('date'),date);
      assert.equal(url.searchParams.has('studioId'),false);
      assert.equal(init?.method,'GET');
      assert.equal(init?.redirect,'error');
      assert.ok(init?.signal);
      return Response.json([event]);
    };
    const viva = new VivaTournamentsService();
    await assert.rejects(viva.homeScheduleExercises('bad',new AbortController().signal,'spb'));
    assert.deepEqual(await viva.homeScheduleExercises(date,new AbortController().signal,'spb'),[event]);
    assert.equal(calls,1);
    const signal=new AbortController().signal;
    for (const init of [{status:206},{headers:{'Content-Range':'items 0-1/50'}}]) {
      globalThis.fetch=async()=>Response.json([],init);
      await assert.rejects(viva.homeScheduleExercises(date,signal,'default'),/INCOMPLETE/);
    }
    globalThis.fetch=async()=>new Response(null,{status:429,headers:{'retry-after':'120'}});
    await assert.rejects(viva.homeScheduleExercises(date,signal,'spb'),{status:429,retryAfterMs:120000});
    globalThis.fetch=async()=>new Response('[]',{headers:{'Content-Type':'text/html'}});
    await assert.rejects(viva.homeScheduleExercises(date,signal,'default'),/PAYLOAD/);
    for (const station of ['Lyubertsy','Zavidovo'] as const) {
      globalThis.fetch=async (input,init)=>{
        const url=new URL(String(input));
        assert.equal(url.searchParams.has('city'),false);
        assert.equal(new Headers(init?.headers).has('Authorization'),false);
        const id=url.searchParams.get('studioId');
        assert.equal(id,station==='Lyubertsy'?'0ee051b1-53e2-443f-941c-9168e7b22245':'35a83a42-cf68-4c1c-ba1a-7fb5f1c744e9');
        return Response.json([{...event,studio:{id,name:'Club'}}]);
      };
      await viva.homeScheduleExercises(date,signal,station);
      globalThis.fetch=async()=>Response.json([event]);
      await assert.rejects(viva.homeScheduleExercises(date,signal,station),/STUDIO/);
    }
  } finally { globalThis.fetch=previous; }
  delete process.env.CUP_HOME_EVENTS_TOKEN;
  console.log('Home events projection, concurrency, freshness, privacy, GET isolation and mock transport passed');
}
void main().catch(error=>{console.error(error);process.exitCode=1;});
