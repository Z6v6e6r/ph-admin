'use strict';

const {test} = require('node:test');
const assert = require('node:assert/strict');
const {randomUUID} = require('node:crypto');
const {createBridge} = require('../scripts/gift-preview-admin-bridge.cjs');
const {combine} = require('../scripts/gift-sales-feed.cjs');
const tenant = randomUUID();
const orderId = randomUUID();
const at = new Date().toISOString();
function fixture() {
  return {source:'GIFT04',version:1,more:false,checked:new Date().toISOString(),tenant,items:[{
    current:{version:1,tenantId:tenant,orderId,occurredAt:at,paymentStatus:'PAID',
      amountMinor:512345,currency:'RUB',receiptStatus:'VERIFIED',issuanceStatus:'ISSUED',
      certificateId:randomUUID(),reason:'CERTIFICATE_ISSUED',refundHold:false,
      redemptionReserved:false,refundedMinor:0,secret:'not-for-cup'},
    created:at,paid:at,queued:at,verified:at,issued:at,held:null,
    events:[{version:1,at,refund:0,reason:'CERTIFICATE_ISSUED'}]
  }]};
}

test('rejects stale, foreign, truncated or mixed snapshots', () => {
  for (const change of [
    f=>f.checked='2020-01-01T00:00:00Z', f=>f.tenant=randomUUID(), f=>f.items[0].current.tenantId=randomUUID(),
    f=>f.items[0].current.amountMinor=0, f=>f.items[0].verified=null, f=>f.items[0].events=[],
    f=>f.items[0].current.issuanceStatus='PENDING', f=>f.items.push(f.items[0])
  ]) {
    const raw=fixture(); change(raw);
    assert.throws(()=>combine({items:[]},raw,tenant));
  }
  assert.throws(()=>combine({items:[{order:orderId}]},fixture(),tenant));
});
test('a refund first seen by reconciliation never invents a time of payment', () => {
  const raw=fixture(), row=raw.items[0];
  Object.assign(row.current,{paymentStatus:'REFUNDED',receiptStatus:'PENDING',issuanceStatus:'HOLD',
    certificateId:null,reason:'REFUND_OBSERVED',refundedMinor:512345});
  Object.assign(row,{paid:null,queued:null,verified:null,issued:null});
  Object.assign(row.events[0],{reason:'REFUND_OBSERVED',refund:512345});
  const item=combine({items:[]},raw,tenant).items[0];
  assert.equal(item.confirmed,null);
  assert.equal(item.blocked,true);
  assert.equal(item.refund,512345);
});
test('bridge checks permission before reading and again before returning the combined list', async t=>{
  let grant=false, revoke=false, reads=0, down=false;
  const server=createBridge({secret:randomUUID(),salesTenant:tenant},async ()=>
    Response.json({actorId:'fixture',access:{salesRead:grant,salesCopy:true}}),()=>{},
    undefined,undefined,async()=>({source:'gift106',version:1,checked:new Date().toISOString(),items:[]}),
    async()=>{reads++; if(down) throw Error('unavailable');if(revoke)grant=false;return fixture();});
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  t.after(()=>new Promise(resolve=>server.close(resolve)));
  const get=(path='')=>fetch('http://127.0.0.1:'+server.address().port+'/api/ui/gift-preview-admin/registry'+path,
    {headers:{cookie:'phab_admin_token=synthetic.jwt'},redirect:'manual'});
  assert.equal((await get()).status,403);assert.equal(reads,0);
  grant=true;revoke=true;assert.equal((await get()).status,403);
  grant=true;revoke=false;down=true;assert.equal((await get()).status,502);
  down=false;
  const response=await get();
  assert.equal(response.status,200);
  const data=await response.json();
  assert.equal(data.source,'gift106+GIFT04');
  assert.equal(data.items[0].amount,512345);
  assert.equal(data.items[0].canReceipt,false);
  assert.equal(data.items[0].canPdf,false);
  assert.ok(!JSON.stringify(data).includes('not-for-cup'));
  assert.equal((await get('/'+orderId+'/receipt')).status,404);
});

test('the sale card distinguishes the reservation, successful credit and rejected replay', () => {
  const raw = fixture(), row = raw.items[0];
  row.current.redemptionReserved = true;
  row.activations = [];
  row.actions = [{at, kind:'BIND_PHONE', result:'SUCCESS', client:'private'}];
  const card = () => combine({items:[]},raw,tenant).items[0];
  assert.equal(card().reserved,true);
  row.actions.push({at, kind:'ACTIVATE', result:'SUCCESS'});
  assert.throws(card);
  row.activations.push(at);
  row.actions.push({at, kind:'ACTIVATE', result:'REJECTED'});
  assert.equal(card().reserved,false);
  assert.deepEqual(card().activations,[at]);
  assert.match(card().events.at(-1).label,/отказ/);
  assert.doesNotMatch(JSON.stringify(card()),/private/);
  row.activations.push(at);
  assert.throws(card);
});

test('keeps the fixed private 100 RUB sale visible alongside normal sales', () => {
  const raw = fixture();
  const control = fixture().items[0];
  Object.assign(control.current, { amountMinor: 10000, orderId: randomUUID() });
  raw.items.push(control);
  const items = combine({items: []}, raw, tenant).items;
  assert.equal(items.length, 2);
  assert.equal(items[1].amount, 10000);
  assert.equal(items[1].nominal, 10000);
  assert.equal(items[1].receiptStatus, 'VERIFIED');
  for (const n of [1000, 1001, 10001, 499999]) {
    control.current.amountMinor = n;
    assert.equal(combine({items: []}, raw, tenant).items[1].amount, n);
  }
  for (const n of [0, 999, 10000.1, 100000001]) {
    control.current.amountMinor = n;
    assert.throws(() => combine({items: []}, raw, tenant));
  }
});

test('sales mode isolates real sales and aggregate permissions from retired journals', async t => {
  t.mock.method(Date, 'now', () => Math.max(Date.parse(at), Date.parse('2026-12-16T15:00:00Z')));
  let access = { analytics:true };
  const raw = fixture();
  raw.checked = new Date(Date.now()).toISOString();
  const prior = fixture().items[0];
  Object.assign(prior.current, {orderId:randomUUID(), amountMinor:10000});
  prior.created = '2026-12-16T14:32:46Z';
  const sale = fixture().items[0];
  Object.assign(sale.current, {orderId:randomUUID(), amountMinor:1000, receiptStatus:'PENDING'});
  Object.assign(sale, {created:'2026-12-16T14:32:47Z', queued:null, verified:null});
  raw.items.push(prior, sale);
  const requests=[];
  const metrics={designKey:'snow',title:'Пример',orders:102,issued:2,openings:4,purchases:2,convertedOpenings:1,revenueMinor:513345,refunds:0,phone:'private'};
  let revoke=false;
  const server = createBridge({secret:randomUUID(),salesTenant:tenant,readRecords:async command=>{
    requests.push(command);
    if(revoke) access={};
    return {checked:raw.checked,firstOpening:raw.checked,tenant,rows:[metrics],contacts:'private'};
  }}, async () =>
    Response.json({actorId:'staff',access}), () => {}, undefined, undefined,
    async () => { throw Error('retired'); }, async () => raw);
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  t.after(()=>new Promise(resolve=>server.close(resolve)));
  const get=path=>fetch('http://127.0.0.1:'+server.address().port+'/api/ui/gift-preview-admin/'+path,
    {headers:{cookie:'phab_admin_token=synthetic.jwt'}});
  for (const path of ['pilot-10','pilot-journal','pilot-10/certificate.pdf','gift-certificate-purchase-attempts','gift-certificate-analytics']) {
    assert.equal((await get(path)).status,404);
  }
  assert.equal((await get('registry')).status,403);
  const all=await get('sales-summary');
  assert.match(all.headers.get('cache-control'),/no-store/);
  const report=await all.json();
  assert.equal(report.orders,102);
  assert.equal(report.paid,2);
  assert.equal(report.rows,undefined);
  assert.equal(report.amount,513345);

  assert.doesNotMatch(JSON.stringify(report),/private|phone|tenant|contacts/);
  for(const period of ['?from=2026-02-31&through=2026-03-01','?from=2026-01-01','?from=2026-01-02&through=2026-01-01','?from=2024-01-01&through=2026-01-01','?tenant=other']){
    assert.equal((await get('sales-summary'+period)).status,400);
  }
  assert.equal(requests.length,1);
  const range='sales-summary?from=2026-12-16&through=2026-12-17';
  const periodResponse=await get(range);
  assert.equal(periodResponse.status,200);
  const stats=await periodResponse.json();
  assert.equal(stats.openings,4);
  assert.equal(stats.rows[0].convertedOpenings,1);
  assert.doesNotMatch(JSON.stringify(stats),/private|phone|tenant|contacts/);
  assert.equal(requests[1].action,'analytics');
  assert.equal(requests[1].tenant,tenant);
  assert.equal(requests[1].through,'2026-12-17');
  metrics.convertedOpenings=9;
  assert.equal((await get(range)).status,502);
  metrics.convertedOpenings=1;
  revoke=true;
  assert.equal((await get(range)).status,403);
  access = {salesRead:true};
  assert.equal((await get('sales-summary')).status,403);
  const data = await (await get('registry')).json();
  assert.deepEqual(data.items.map(row=>row.order),[orderId, sale.current.orderId]);
});

test('paid issuance is independent of the receipt but redemption still requires it', () => {
  for (const receiptStatus of ['PENDING','UNKNOWN','QUEUED']) {
    const raw = fixture(), row = raw.items[0];
    row.current.receiptStatus = receiptStatus;
    row.verified = null;
    const card = () => combine({items:[]}, raw, tenant).items[0];
    assert.equal(card().issued,at);
    assert.equal(card().verified,null);
    assert.equal(card().canReceipt,false);
    row.current.redemptionReserved = true;
    assert.throws(card);
    row.current.redemptionReserved = false;
    row.actions = [{kind:'BIND_PHONE', result:'SUCCESS', at}];
    assert.throws(card);
    row.actions = [];
    row.paid = null;
    row.current.paymentStatus = 'PENDING';
    assert.throws(card);
    Object.assign(row.current,{paymentStatus:'REFUNDED',issuanceStatus:'HOLD',refundedMinor:512345});
    assert.throws(card);
    row.paid = at;
    assert.equal(card().blocked,true);
  }
});

test('analytics isolates design metrics, rejects stale, duplicate and foreign snapshots', () => {
  const {analytics} = require('../scripts/gift-records.cjs');
  const first = {designKey:'snow',title:'Зима',orders:1,issued:1,openings:3,purchases:1,convertedOpenings:1,revenueMinor:500000,refunds:0};
  const second = {...first,designKey:'night',openings:2,convertedOpenings:0,refunds:1000};
  const data = {tenant,checked:new Date().toISOString(),firstOpening:at,rows:[first,second]};
  const result = analytics(data,tenant);
  assert.deepEqual(result.rows,[first,second]);
  assert.equal(result.openings,5);
  assert.equal(result.purchases,2);
  assert.equal(result.revenueMinor,1000000);
  assert.equal(result.convertedOpenings,1);
  assert.equal(result.refunds,1000);
  for (const patch of [{tenant:randomUUID()},{checked:'2020-01-01T00:00:00.000Z'},
    {rows:[first,first]},{firstOpening:null},{rows:[{...first,openings:-1}]}]) {
    assert.throws(() => analytics({...data,...patch},tenant));
  }
});
