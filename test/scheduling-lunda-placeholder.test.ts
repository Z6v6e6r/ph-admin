import * as assert from 'node:assert/strict';
import { Logger } from '@nestjs/common';
import { LundaClub, type Claim, type Slot } from '../src/scheduling/lunda';
import { lundaProof, lundaReference } from '../src/scheduling/lunda-reference';
import { SchedulingService } from '../src/scheduling/scheduling.service';
import { MemorySchedulingStore, MongoSchedulingStore } from '../src/scheduling/scheduling.store';
import type { RequestUser } from '../src/common/rbac/request-user.interface';

const stationId='Zavidovo', date='2030-12-24', courtId='court-1', courtUid='fixture-court';
const user:RequestUser={id:'staff',roles:[],stationIds:[stationId],connectorRoutes:[],
  permissions:['schedule:read','schedule:write','schedule:cancel']};
const input={stationId,date,courtId,startMinute:720,durationMinutes:90,type:'COURT_RENTAL' as const,
  title:'Fixture',notes:null};
const settings={mode:'mirror',courts:{[courtId]:courtUid}};
const source={courtUid,begin:date+'T12:00:00',duration:90};
const target={...source,begin:date+'T21:30:00'};
const uid='fixture-remote-id';
const customer={name:'private-name',phone:'private-contact'};
const original=Date.now;
let clock=Date.parse('2030-12-22T09:00:00Z');
const json=(result:unknown,status=200)=>Response.json({result},{status});

async function run(){
  Date.now=()=>clock;
  Logger.overrideLogger(false);
  process.env.SCHEDULING_LUNDA_JSON=JSON.stringify({Zavidovo:settings});
  process.env.SCHEDULING_LUNDA_KEY_ZAVIDOVO='fake';
  let record:any, lag=4, fault='';
  let changedAck:Record<string,unknown>|undefined;
  const writes:string[]=[];
  let listPrice:number|undefined, details=0;
  const shape=(externalId:string,slot:Slot=source)=>({externalId,uid,customer,placeholder:true,
    status:'NOT_PAID',totalPrice:0,payedSum:0,payments:[],forSplitGame:false,extraServices:[],
    slotsPriceAdjustment:0,slots:[slot],updatedAt:new Date(clock).toISOString()});
  const summary=(item:any)=>({uid:item.uid,totalPrice:listPrice,externalId:item.externalId,status:item.status,
    placeholder:item.placeholder,payedSum:item.payedSum,begin:item.slots[0].begin,
    end:item.slots[0].begin===target.begin?date+'T23:00:00':date+'T13:30:00',
    updatedAt:new Date(Date.parse(item.updatedAt)+lag).toISOString()});
  global.fetch=async (u,init)=>{
    clock+=150;
    const url=new URL(String(u));
    assert.equal(url.origin,'https://partner-api.lundapadel.app');
    const op=url.pathname.split('/').pop()!;
    if(init?.method==='GET'){
      if(op==='courts')return json([{uid:courtUid,active:true,name:'Корт №1',number:1}]);
      if(op==='bookings'){
        const items=record?[summary(record)]:fault==='still-listed'?[{uid}]:[];
        return json({items,hasNext:fault==='partial'});
      }
      assert.equal(op,'load');
      details++;
      if(fault==='detail-drift' && details===2)return json({...record,totalPrice:1});
      if(fault==='uid-present'&&url.searchParams.get('uid')===uid)return json(shape('external'));
      if(!record)return json({},404);
      assert(url.searchParams.get('uid')===uid||url.searchParams.get('externalId')===record.externalId);
      return json(record);
    }
    assert.equal(init?.method,'POST');
    const {parameters:p}=JSON.parse(String(init?.body));
    writes.push(op);
    if(op==='create'){
      assert.deepEqual(p,{externalId:p.externalId,placeholder:true,slots:[source],payments:[],extraServices:[]});
      record=shape(p.externalId);
      if(fault==='no-ack')throw Error('response lost');
      return json(record);
    }
    if(op==='update'){
      assert.deepEqual(p,{uid,slots:[target]});
      record=shape(record.externalId,target);
      lag=5;
      return json(record);
    }
    assert.equal(op,'cancel');
    assert.deepEqual(p,{uid});
    const old=record;
    record=undefined;
    if(fault==='paid-legacy'){
      record={...old,status:'CANCELLED'};
      return json({...old,status:'PAID',payedSum:100,payments:[{}]});
    }
    if(changedAck)return json({...old,...changedAck});
    if(fault==='timeout')throw Error('lost');
    return json(fault==='foreign-ack'?{...old,uid:'foreign'}:old);
  };
  const make=()=>new LundaClub('mirror','fake',new Map([[courtId,courtUid]]),stationId);
  const store=new MemorySchedulingStore();
  const first=new SchedulingService(store);
  const created=await first.create(input,user,'create');
  await first.processLunda();
  const row=(await store.getById(created.id))!;
  assert.equal(row.lundaSync,'SYNCED');
  assert.equal(lundaReference(row),uid);
  const proof=lundaProof(row)!;
  assert.match(proof,/^[a-f0-9]{64}$/);
  const checkPublic=(value:unknown)=>{
    const text=JSON.stringify(value);
    for(const s of [uid,customer.name,customer.phone,proof,'placeholderProof','lundaJob'])assert(!text.includes(s));
  };
  const restored=new SchedulingService(store);
  const view=await restored.getDay(user,stationId,date);
  checkPublic([view,row,await restored.listEvents(created.id,user)]);
  assert.equal(view.lunda?.busy.length,0);
  assert.equal(view.occurrences[0].lundaSync,'SYNCED');
  const read=LundaClub.courtOneReader('fake',courtUid,async()=>{},global.fetch);
  const observed=await read.observedDay(date);
  assert.equal(observed[0].slots[0].technical,true);
  checkPublic(observed);
  const club=make(), cancel:Claim={stationId,id:created.id,version:2,lundaUid:uid,lundaSync:'PENDING',
    lundaJob:club.job({...row,status:'CANCELLED'},row)};
  // Check the private Mongo projection and the exact lease-fenced update without a database.
  const mongo=new MongoSchedulingStore();
  const doc={...row,lundaUid:uid,lundaJob:cancel.lundaJob};
  const calls:any[]=[];
  Object.defineProperty(mongo,'occurrences',{value:async()=>({
    findOne:async (_:unknown,options:any)=>{assert(!('lundaJob' in options.projection));return doc;},
    find:(_:unknown,options:any)=>{assert(!('lundaJob' in options.projection));return {sort:()=>({toArray:async()=>[doc]})};},
    updateOne:async (...args:any[])=>{calls.push(args);}
  })});
  const loaded=(await mongo.getById(row.id))!;
  const listed=(await mongo.listByDay(stationId,date))[0];
  for(const item of [loaded,listed]){
    assert.equal(lundaProof(item),proof);
    assert.equal(lundaReference(item),uid);
    checkPublic(item);
  }
  assert(!('placeholderProof' in club.job({...row,status:'CANCELLED'},{...row})));
  await mongo.resolveJob({...cancel,lundaJob:{...cancel.lundaJob,lease:'owned-lease'}},
    {state:'SYNCED',uid,placeholderProof:proof});
  const [[filter,update,writeOptions]]=calls;
  assert.equal(filter['lundaJob.lease'],'owned-lease');
  assert.equal(filter.version,cancel.version);
  assert.equal(update.$set['lundaJob.placeholderProof'],proof);
  assert.equal(writeOptions.writeConcern.w,'majority');
  checkPublic(update.$push);
  const originalRecord=record;
  for(const damage of [{customer:{...customer,phone:'different'}},{customer:null},{customer:undefined},
    {customer:{...customer,extra:true}},{placeholder:false},{status:'PAID'},{totalPrice:1},{payedSum:1},
    {forSplitGame:true},{payments:[{}]},{extraServices:[{}]},{cancellation:{}},{slots:[source,target]},
    {slotsPriceAdjustment:1},{uid:'foreign'},{externalId:'another'}]){
    record={...originalRecord,...damage};
    const result=await club.reconcile(cancel,async()=>assert.fail('must not dispatch'));
    assert.notEqual(result.state,'SYNCED');
    assert.deepEqual(writes,['create']);
  }
  record=originalRecord;
  const anonymous={...cancel,lundaJob:{...cancel.lundaJob,placeholderProof:undefined}};
  assert.equal((await club.reconcile(anonymous,async()=>assert.fail('unbound'))).state,'REVIEW');
  lag=6;
  await assert.rejects(read.observedDay(date));
  lag=8;listPrice=0;details=0;
  const wide=await read.observedDay(date);
  assert.equal(details,2);
  assert.equal(wide[0].listedAt,summary(record).updatedAt);
  assert.equal(wide[0].updatedAt,record.updatedAt);
  assert.equal(wide[0].slots[0].technical,true);
  fault='detail-drift';details=0;
  await assert.rejects(read.observedDay(date));
  fault='';listPrice=1;
  await assert.rejects(read.observedDay(date));
  listPrice=0;lag=51;
  await assert.rejects(read.observedDay(date));
  listPrice=undefined;
  assert.deepEqual(writes,['create']);
  lag=4;
  await restored.update(created.id,{expectedVersion:1,startMinute:1290},user,'move');
  await restored.processLunda();
  assert.equal((await store.getById(created.id))?.lundaSync,'SYNCED');
  assert.deepEqual(record.slots,[target]);
  assert.equal((await read.observedDay(date))[0].slots[0].startMinute,1290);
  await restored.cancel(created.id,{expectedVersion:2},user,'remove');
  await new SchedulingService(store).processLunda();
  assert.equal((await store.getById(created.id))?.lundaSync,'SYNCED');
  assert.deepEqual(writes,['create','update','cancel']);
  assert.deepEqual(await read.observedDay(date),[]);
  checkPublic([await restored.listEvents(created.id,user),await restored.getDay(user,stationId,date)]);
  for(fault of ['timeout','foreign-ack','still-listed','partial','uid-present']){
    record=originalRecord;
    const n=writes.length;
    const result=await club.reconcile(cancel,async()=>true);
    assert.notEqual(result.state,'SYNCED',fault);
    const replay=await club.reconcile({...cancel,lundaJob:{...cancel.lundaJob,sent:true}},async()=>assert.fail('repeat'));
    assert.notEqual(replay.state,'SYNCED');
    assert.equal(writes.length,n+1);
  }
  fault='';
  for(const patch of [{status:'PAID'},{payedSum:100},{payments:[{}]},{customer:null},
    {customer:{...customer,name:'different'}},{slots:[target]},{externalId:'other'},
    {extraServices:[{}]},{totalPrice:1},{forSplitGame:true},{slots:[]},{placeholder:false}]){
    changedAck=patch;
    record=originalRecord;
    const n=writes.length;
    assert.equal((await club.reconcile(cancel,async()=>true)).state,'REVIEW');
    assert.equal(writes.length,n+1);
    assert.notEqual((await club.reconcile({...cancel,lundaJob:{...cancel.lundaJob,sent:true}},
      async()=>assert.fail('no retry'))).state,'SYNCED');
    assert.equal(writes.length,n+1);
  }
  changedAck=undefined;
  record={...originalRecord,customer:null,cancellation:null};
  const prior=writes.length;
  assert.notEqual((await club.reconcile(anonymous,async()=>true)).state,'SYNCED');
  assert.equal(writes.length,prior+1);
  fault='paid-legacy';
  record={...originalRecord,customer:null,cancellation:null};
  assert.equal((await club.reconcile(anonymous,async()=>true)).state,'REVIEW');
  record=undefined;
  fault='no-ack';
  const beforeLost=writes.length;
  const create:Claim={...cancel,lundaUid:undefined,lundaJob:club.job(row)};
  const lost=await club.reconcile(create,async()=>true);
  assert.equal(writes.length,beforeLost+1);
  assert.notEqual(lost.state,'SYNCED');
  assert.equal(lost.placeholderProof,undefined);
  assert.notEqual((await club.reconcile({...create,lundaJob:{...create.lundaJob,sent:true}},
    async()=>assert.fail('no retry'))).state,'SYNCED');
  assert.equal(writes.length,beforeLost+1);
  console.log('Zavidovo: bound placeholder, move, physical deletion, restart, drift, no replay, privacy OK');
}
run().catch(e=>{console.error(e);process.exitCode=1;}).finally(()=>{Date.now=original;});
