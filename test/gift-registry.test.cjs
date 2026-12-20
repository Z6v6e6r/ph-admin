'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID, createHash, createHmac } = require('node:crypto');
const { createBridge } = require('../scripts/gift-preview-admin-bridge.cjs');
const registry = require('../scripts/gift-registry.cjs');

const config = {secret: randomUUID()};
const actor = createHmac('sha256', config.secret).update('cup-gift-audit-v1\nfixture').digest('hex');
const cookie = 'phab_admin_token=synthetic.jwt';
const pdf = Buffer.from('%PDF-1.7\n' + 'x'.repeat(4600));
const sha = createHash('sha256').update(pdf).digest('hex');
const at = new Date(Date.now() - 3000).toISOString();
const event = (state, refund = 0) => ({state, refund, at});
const order = () => ({
  order:randomUUID(), amount:1000, nominal:1000, created:at, buyer:null, recipient:null,
  attempt:randomUUID(), started:at, updated:at, state:'WAITING_FOR_RECEIPT',
  payment:randomUUID(), confirmed:at, refund:0, held:null, queued:at, verified:at,
  receipt:randomUUID().replaceAll('-',''), actor, issued:at, certificate:randomUUID(),
  activations:null, events:[event('REGISTERING'),event('REGISTERED'),event('WAITING_FOR_RECEIPT')]
});
const snapshot = (...items) => ({source:'gift106',version:1,checked:new Date().toISOString(),items});

async function setup(t) {
  const row = order();
  const mock = {access:{salesRead:true,salesCopy:true}, actorId:'fixture', audit:[], row, reads:0};
  const server = createBridge(config, async (url, init) => {
    assert.equal(url,'http://127.0.0.1:3000/api/auth/gift-certificate-access');
    assert.equal(init.headers.Cookie,cookie);
    return Response.json({actorId:mock.actorId,access:mock.access});
  }, e => mock.audit.push(e), async () => ({
    version:1, checked:Date.now(), assigned:true, worker:true,
    document:{verified:true,issued:true,refundHold:false,available:{actor,sha}},
    attempt:{order:row.order,id:row.attempt,created:Date.parse(at),updated:Date.parse(at),state:row.state,refund:row.refund}
  }), async () => pdf, async () => {
    mock.reads++;
    mock.onRead?.();
    return snapshot(row);
  });
  await new Promise(resolve => server.listen(0,'127.0.0.1',resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  mock.get = (suffix = '', options = {}) => fetch('http://127.0.0.1:' + server.address().port +
    '/api/ui/gift-preview-admin/registry' + suffix, {redirect:'manual',headers:{cookie},...options});
  return mock;
}

test('registry and documents enforce fresh grants and exact paths without preview fallback', async t => {
  const m = await setup(t);
  for (const suffix of ['', '/'+m.row.order+'/receipt', '/'+m.row.order+'/certificate.pdf']) {
    assert.equal((await m.get(suffix,{headers:{}})).status,401);
    assert.equal((await m.get(suffix,{method:'POST'})).status,404);
    assert.equal((await m.get(suffix+'?source=preview')).status,404);
    for (const access of [{check:true},{analytics:true},{activate:true},{configure:true},{salesCopy:true},{salesRead:1}]) {
      m.access=access;
      assert.equal((await m.get(suffix)).status,403);
    }
    m.access={salesRead:true};
    if (suffix) assert.equal((await m.get(suffix)).status,403);
  }
  assert.equal(m.reads,0);
  const row = (await (await m.get()).json()).items[0];
  assert.equal(row.canPdf,false);
  assert.equal(row.canReceipt,false);
});

test('one paid order links only its own operator-bound receipt and matching PDF', async t => {
  const m=await setup(t);
  const path='/'+m.row.order+'/';
  m.row.sealed_income='do-not-export';
  const response=await m.get();
  assert.match(response.headers.get('cache-control'), /no-store/);
  const json=await response.json();
  const row=json.items[0];
  assert.equal(row.payment,m.row.payment);
  assert.equal(row.paymentLabel,'Оплачено');
  assert.equal(row.events.length,3);
  assert.ok(row.canReceipt && row.canPdf);
  for(const value of [actor,sha,m.row.receipt,'do-not-export']) assert.ok(!JSON.stringify(json).includes(value));
  const receipt=await m.get(path+'receipt');
  assert.equal(receipt.status,303);
  assert.equal(receipt.headers.get('location'),'https://receipts.ru/'+m.row.receipt);
  assert.equal(receipt.headers.get('referrer-policy'),'no-referrer');
  assert.match(receipt.headers.get('cache-control'),/no-store/);
  assert.deepEqual(Buffer.from(await (await m.get(path+'certificate.pdf')).arrayBuffer()),pdf);
  assert.ok(!JSON.stringify(m.audit).includes(m.row.receipt));
  assert.equal((await m.get('/'+randomUUID()+'/receipt')).status,404);
  assert.equal((await m.get('/'+randomUUID()+'/certificate.pdf')).status,409);
  assert.equal((await m.get(path+'receipt',{headers:{cookie,'sec-fetch-site':'cross-site'}})).status,403);
  m.actorId='other';
  assert.equal((await m.get(path+'receipt')).status,404);
  assert.equal((await m.get(path+'certificate.pdf')).status,409);
  m.actorId='fixture';
  m.onRead=()=>{m.access={salesRead:true};};
  assert.equal((await m.get(path+'receipt')).status,403);
});

test('no URL override, unissued copy, stale source, inconsistent status or decreasing refund',async t=>{
  const m=await setup(t);
  const path='/'+m.row.order+'/receipt';
  m.row.receipt='https://invalid.test';
  assert.equal((await m.get(path)).status,404);
  Object.assign(m.row,{receipt:'a'.repeat(32),certificate:null,issued:null,actor:null});
  assert.equal((await m.get(path)).status,404);
  const row=order();
  for(const data of [{...snapshot(),source:'preview'},{...snapshot(),checked:at.replace(/^\d{4}/,'2001')},
      snapshot(row,row), snapshot({...row,state:'DECLINE_OBSERVED',confirmed:null,verified:null,issued:null,certificate:null}),
      snapshot({...row,amount:500000}),snapshot({...row,events:[]}),
      snapshot({...row,state:'REFUND_OBSERVED',refund:200,
        events:[...row.events,event('REFUND_OBSERVED',300),event('REFUND_OBSERVED',200)]})]) {
    assert.throws(()=>registry.validate(data));
  }
  m.row.state='DECLINE_OBSERVED';
  assert.equal((await m.get()).status,502);
});

test('declines, orders before payment, refunds and activation evidence stay distinct',async()=>{
  const paid=order();
  const declined={...order(),state:'DECLINE_OBSERVED',confirmed:null,queued:null,verified:null,
    issued:null,certificate:null,receipt:null,actor:null,events:[event('REGISTERING'),event('DECLINE_OBSERVED')]};
  const pending={...declined,order:randomUUID(),state:null,payment:null,attempt:null,started:null,updated:null,events:[]};
  const refund={...order(),state:'REFUND_OBSERVED',refund:1000,held:at,
    events:[...paid.events,event('REFUND_OBSERVED',300),event('REFUND_OBSERVED',1000)]};
  const data=registry.validate(snapshot(declined,pending,refund,{...paid,activations:[at]}));
  const {items}=await registry.list(data,actor,async()=>{throw new Error('offline');});
  assert.equal(items.length,4);
  assert.equal(items[0].canReceipt,false);
  assert.equal(items[1].paymentLabel,'Нет попытки');
  assert.equal(items[2].canReceipt,true);
  assert.equal(items[2].canPdf,false);
  assert.equal(items[2].events.at(-1).refund,1000);
  assert.equal(items[2].activations,null);
  assert.deepEqual(items[3].activations,[at]);
  assert.equal(items[3].canPdf,false);
});
