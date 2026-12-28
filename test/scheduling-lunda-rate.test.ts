import * as assert from 'node:assert/strict';
import { MongoServerError } from 'mongodb';
import { ServiceUnavailableException } from '@nestjs/common';
import { MongoSchedulingStore } from '../src/scheduling/scheduling.store';
import { LundaClub, classifyLundaFeedError } from '../src/scheduling/lunda';

async function run() {
  const locks=new Map<string,number>(),granted:number[]=[];
  let offline=false,network=0;
  // Atomic in-memory simulation of the unique _id and $max used by both processes.
  const collection={
    async findOneAndUpdate(filter:any,patch:any) {
      if (offline) throw Error('unavailable');
      const now=+filter.expiresAt.$lte;
      if ((locks.get(filter._id)??0)>now) throw new MongoServerError({code:11000,message:'busy'});
      const expiry=+patch.$set.expiresAt;
      locks.set(filter._id,expiry);
      if (filter._id==='lunda-rate/Zavidovo') granted.push(now);
      return {expiresAt:new Date(expiry)};
    },
    async updateOne(filter:any,patch:any) {
      locks.set(filter._id,Math.max(locks.get(filter._id)??0,+patch.$max.expiresAt));
    },
    async findOne(filter:any) {return {expiresAt:new Date(locks.get(filter._id)!)};}
  };
  const instance=()=>{
    const store=new MongoSchedulingStore();
    Object.defineProperty(store,'locks',{value:async()=>collection});
    return store.governLunda.bind(store);
  };
  const one=instance(),two=instance();
  await Promise.all([one('Zavidovo'),two('Zavidovo'),one('Zavidovo'),two('Zavidovo')]);
  assert.equal(granted.length,4);
  assert(granted.slice(1).every((t,i)=>t-granted[i]>=200));
  const other=Date.now();
  await two('Lyubertsy');
  assert(locks.get('lunda-rate/Lyubertsy')!>=other+125);
  assert(locks.get('lunda-rate/Lyubertsy')!<=Date.now()+125);

  const courts=['a','b','c','d','e','f'];
  const club=(govern:typeof one, retry:string, status=429)=>LundaClub.zavidovoMirror('fixture',courts,
    govern,async(_url,init)=>{
      assert.equal(init?.method,'GET');
      network++;
      return new Response(null,{status,headers:{'retry-after':retry}});
    });
  const reader=club(one,'90'),peer=club(two,'90');
  const start=Date.now();
  await assert.rejects(reader.changes(),e=>classifyLundaFeedError(e).reason==='HTTP_429');
  assert(reader.pauseUntil()>=start+90000);
  await one('Zavidovo',start+5000);
  await assert.rejects(peer.changes(),e=>classifyLundaFeedError(e).reason==='COOLDOWN');
  assert.equal(reader.pauseUntil(),peer.pauseUntil());
  await assert.rejects(peer.changes(),e=>classifyLundaFeedError(e).reason==='COOLDOWN');
  assert.equal(network,1);
  offline=true;
  await assert.rejects(club(two,'90').changes(),e=>
    e instanceof ServiceUnavailableException && !classifyLundaFeedError(e).retryable);
  assert.equal(network,1);
  offline=false;
  for (const [retry,status,min] of [['invalid',429,60000],['90',503,90000],
    [new Date(Date.now()+105000).toUTCString(),429,100000]] as const) {
    locks.clear();
    const local=club(one,retry,status),before=Date.now();
    await assert.rejects(local.changes(),e=>classifyLundaFeedError(e).reason==='HTTP_'+status);
    assert(local.pauseUntil()>=before+min);
    assert.equal(locks.get('lunda-rate/Zavidovo'),local.pauseUntil());
  }
}
run().then(()=>console.log('Shared quota, concurrent grants, cooldown, Retry-After and storage failure OK'))
  .catch(error=>{console.error(error);process.exitCode=1;});
