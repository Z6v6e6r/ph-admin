import assert = require('node:assert/strict');
import { createLundaPageReader } from '../src/customers/lunda-import';
import { randomUUID, generateKeyPairSync, generateKeySync } from 'node:crypto';
import { test } from 'node:test';
import { createLundaPartnerRead, previewLundaCustomers } from '../src/customers/lunda-partner';

const config = () => ({ apiKey:randomUUID(), station:randomUUID(), account:randomUUID(),
  stillCurrent:async () => true, govern:async () => {}, defer:async () => {} });
const signal = new AbortController().signal;
test('read port binds quota, uses only approved GETs and never follows a redirect', async () => {
  const c = config();
  const calls: string[] = [];
  c.govern = async () => { calls.push('quota'); };
  const read = createLundaPartnerRead(c, async (input, init) => {
    const url = new URL(String(input));
    assert.equal(url.origin,'https://partner-api.lundapadel.app');
    assert.equal(init?.method,'GET');
    assert.equal(init?.redirect,'error');
    assert.equal(new Headers(init?.headers).get('X-Api-Key'),c.apiKey);
    calls.push(url.pathname);
    return Response.json({ result:{items:[],hasNext:false} });
  });
  await read('/v1/bookings',{dateFrom:'2026-03-01T00:00',dateTo:'2026-03-02T00:00',limit:'25',offset:'0'},signal);
  await read('/v1/bookings/changes',{limit:'25'},signal);
  await read('/v1/bookings/load',{uid:'test'},signal);
  for (const p of ['/v1/bookings/create','/v1/bookings/update','/v1/bookings/cancel','https://invalid.example'])
    await assert.rejects(read(p as never,{uid:'test'},signal),/UNAVAILABLE/);
  await assert.rejects(read('/v1/bookings/load',{uid:'test',token:'not-allowed'},signal));
  for (const cursor of ['garbage','2026-02-31T12:00:00Z','2026-01-01T10:00:00+03:00'])
    await assert.rejects(read('/v1/bookings/changes',{limit:'25',cursor},signal));
  await assert.rejects(read('/v1/bookings/changes',{'cursor,limit':'25'},signal));
  await assert.rejects(read('/v1/bookings/changes',{limit:'26'},signal));
  await assert.rejects(read('/v1/bookings/load',{uid:'a/b'},signal));
  const win = {dateFrom:'2026-03-01T00:00',dateTo:'2026-03-02T00:00',limit:'25',offset:'0'};
  for (const args of [{offset:'-1'},{offset:'2147483648'},{dateFrom:win.dateTo},{dateTo:win.dateTo+'Z'}])
    await assert.rejects(read('/v1/bookings',{...win,...args},signal));
  assert.deepEqual(calls,['quota','/v1/bookings','quota','/v1/bookings/changes','quota','/v1/bookings/load']);
});
test('revocation after quota, 429 cooldown and unsafe responses stop the reader', async () => {
  let allowed = true, count = 0;
  const c = config();
  const read = createLundaPartnerRead({...c, govern:async()=>{allowed=false;},stillCurrent:async()=>allowed},async()=>{
    count++;return Response.json({result:{}});
  });
  await assert.rejects(read('/v1/bookings/changes',{limit:'25'},signal));
  assert.equal(count,0);
  const slow = createLundaPartnerRead(c,async()=>{count++;return new Response('',{status:429,headers:{'retry-after':'60'}});});
  for(let i=0;i<2;i++)await assert.rejects(slow('/v1/bookings/changes',{limit:'25'},signal));
  assert.equal(count,1);
  for(const response of [new Response('<html>'),Response.json({errorType:'provider',result:{}}),
    Response.json({result:'x'.repeat(262145)}),Response.json({}),new Response(null,{status:302})]){
    const fetcher=createLundaPartnerRead(c,async()=>response);
    await assert.rejects(fetcher('/v1/bookings/load',{uid:'test'},signal),{message:'LUNDA_READ_UNAVAILABLE'});
  }
});
test('the quota owner receives the pause for other readers of the same account', async () => {
  const c = config();
  let until = 0, calls = 0;
  const shared = { ...c, defer:async (station:string,account:string,deadline:number) => {
    assert.equal(station,c.station);
    assert.equal(account,c.account);
    until = Math.max(until,deadline);
  }, govern:async () => { if (until > Date.now()) throw Error(); } };
  const make = () => createLundaPartnerRead(shared,async () => {
    calls++;
    return new Response(null,{status:429,headers:{'retry-after':'90'}});
  });
  const a = make(), b = make(), before = Date.now();
  for (const read of [a,b]) await assert.rejects(read('/v1/bookings/changes',{limit:'25'},signal));
  assert.ok(until >= before + 90000);
  assert.equal(calls,1);
});
test('list and changes load the detail and drop guest contacts before signing', async () => {
  const c = config();
  const row = {uid:'demo-booking',updatedAt:'2026-03-01T04:05:06.000002Z',placeholder:false,status:'PAID'};
  const read = createLundaPartnerRead(c,async input => {
    const url = new URL(String(input));
    if (url.pathname.endsWith('/load')) {
      assert.equal(url.searchParams.get('uid'), row.uid);
      return Response.json({result:{...row,customer:{name:'demo-name',phone:'demo-contact'},
        slots:[{courtUid:'demo',begin:'2026-03-10T11:00',duration:60}]}});
    }
    const list = {items:[row],hasNext:false};
    return Response.json({result:url.pathname.endsWith('/changes') ? {...list,nextCursor:row.updatedAt} : list});
  });
  const page = createLundaPageReader({...c,read,tenant:randomUUID(),courts:new Map([['demo',randomUUID()]]),
    signingKey:generateKeyPairSync('ed25519').privateKey,pseudonymKey:generateKeySync('hmac',{length:256})});
  for (const result of [await page({cursor:null}),await page({dateFrom:'2026-03-01T00:00',dateTo:'2026-04-01T00:00',offset:0})]) {
    assert.ok(result.payload);
    assert.doesNotMatch(result.payload.toString(),/demo-|customer|phone/);
    assert.equal(JSON.parse(result.payload.toString()).orders[0].guest,null);
  }
});

test('customer preflight compares both scans without signing, writing, or disclosing orders', async () => {
  let allowed = true, scans = 0, requests = 0, fault = '';
  const c = { ...config(), tenant:randomUUID(), courts:new Map([['court',randomUUID()]]),
    pseudonymKey:generateKeySync('hmac',{length:256}), stillCurrent:async()=>allowed };
  const window={dateFrom:'2030-12-24T00:00',dateTo:'2031-01-07T00:00'};
  const row={uid:'external-order',status:'PAID',updatedAt:'2030-12-24T12:00:00Z',placeholder:false};
  const transport:typeof fetch = async (target,init)=>{
    requests++;
    assert.equal(init?.method,'GET');
    const url=new URL(String(target));
    const reply = (result:unknown)=>Response.json({result});
    if (url.pathname==='/v1/bookings/load') {
      if(fault==='revoked')allowed=false;
      return reply({...row,payedSum:600,customer:{name:'hidden'},
        slots:[{courtUid:'court',begin:'2030-12-31T23:30',duration:fault==='moved'&&scans===2?90:60}]});
    }
    assert.equal(url.pathname,'/v1/bookings');
    if(url.searchParams.get('offset')==='0'){
      scans++;
      return reply({items:[{...row,payedSum:fault==='amount'?80:600}],hasNext:true});
    }
    assert.equal(url.searchParams.get('offset'),'1');
    return reply({items:fault==='duplicate'?[row]:fault==='empty'?[]:[
      {...row,uid:'block',placeholder:true,status:'NOT_PAID'}],hasNext:false});
  };
  const preview=()=>previewLundaCustomers(c,window,transport);
  assert.deepEqual(await preview(),{orders:1,slots:1,cancelled:0,placeholders:1,unknownAmounts:1});
  assert.equal(requests,6);
  await assert.rejects(previewLundaCustomers(c,{...window,dateTo:'2031-01-08T00:00'},transport),/PAGE_REVIEW/);
  assert.equal(requests,6);
  for(fault of ['moved','amount','duplicate','empty','revoked']){
    scans=0;
    await assert.rejects(preview(),/LUNDA_PAGE_REVIEW/);
  }
  const before = requests;
  await assert.rejects(preview(),/LUNDA_READ_UNAVAILABLE/);
  assert.equal(requests,before);
});

test('only unsigned double-read accepts a matching unpaid detail 1–3 ms behind its list', async () => {
  const c = { ...config(), tenant:randomUUID(), courts:new Map([['court',randomUUID()]]),
    pseudonymKey:generateKeySync('hmac',{length:256}) };
  const window={dateFrom:'2030-12-24T00:00',dateTo:'2030-12-25T00:00'};
  const row = {uid:'fixture',status:'NOT_PAID',placeholder:false,payedSum:0,
    begin:'2030-12-24T12:00:00',end:'2030-12-24T13:00:00',updatedAt:'2030-12-24T08:00:01.003Z'};
  const detail = {...row,updatedAt:'2030-12-24T08:00:01.000Z',forSplitGame:false,payments:[],
    slots:[{courtUid:'court',begin:row.begin,duration:60}]};
  let pass = 0, drift = false;
  const transport:typeof fetch = async input => {
    const load = new URL(String(input)).pathname.endsWith('/load');
    if (!load && drift && ++pass===2) row.updatedAt='2030-12-24T08:00:01.001Z';
    return Response.json({result:load ? detail : {items:[row],hasNext:false}});
  };
  const preview=()=>previewLundaCustomers(c,window,transport);
  assert.deepEqual(await preview(),{orders:1,cancelled:0,slots:1,placeholders:0,unknownAmounts:1});
  const signed=createLundaPageReader({...c,read:createLundaPartnerRead(c,transport),
    signingKey:generateKeyPairSync('ed25519').privateKey});
  await assert.rejects(signed({...window,offset:0}), /LUNDA_PAGE_REVIEW/);
  drift=true;
  await assert.rejects(preview(), /LUNDA_PAGE_REVIEW/);
  drift=false;
  row.status=detail.status='CANCELLED';
  assert.equal((await preview()).cancelled,1);
  row.end='2030-12-24T13:30:00';
  await assert.rejects(preview(), /LUNDA_PAGE_REVIEW/);
});
