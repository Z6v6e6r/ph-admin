'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const {createHash,createHmac,randomUUID} = require('node:crypto');
const { createBridge } = require('../scripts/gift-preview-admin-bridge.cjs');
const { snapshot } = require('../scripts/gift-pilot-view.cjs');

const config = { secret: randomUUID() };
const cookie = 'phab_admin_token=synthetic.jwt';
const empty = () => ({version:1,assigned:true,worker:true,checked:Date.now(),attempt:null});
const attempt = {
  order:randomUUID(),id:randomUUID(),state:'WAITING_FOR_RECEIPT',
  created:Date.now()-4000,updated:Date.now()-1000,refund:0
};
async function setup(t) {
  const mock = {reads:0, access:{salesRead:true}, value:empty, audit:[]};
  const server = createBridge(config, async (url, init) => {
    assert.equal(url,'http://127.0.0.1:3000/api/auth/gift-certificate-access');
    assert.equal(init.redirect,'error');
    assert.equal(init.headers.Cookie,cookie);
    return mock.access ? Response.json({actorId:'fixture',access:mock.access}) : Response.json({}, {status:401});
  }, e => mock.audit.push(e), async () => { mock.reads++; return mock.value(); }, async () => mock.pdf());
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  t.after(()=>new Promise(resolve=>server.close(resolve)));
  mock.get = (p,opts={}) => fetch('http://127.0.0.1:'+server.address().port+'/api/ui/gift-preview-admin/'+p,{headers:{cookie},...opts});
  return mock;
}

test('pilot pages require a current CUP sales grant, never a URL token or header',async t=>{
  const mock=await setup(t);
  for (const route of ['pilot-10','pilot-journal']) {
    assert.equal((await mock.get(route,{headers:{'x-user-role':'SUPER_ADMIN'}})).status,401);
    assert.equal((await mock.get(route,{headers:{cookie:cookie+'; '+cookie}})).status,401);
    mock.access=null;
    assert.equal((await mock.get(route)).status,401);
    for(const grant of [{configure:true},{salesCopy:true},{activate:true},{salesRead:'true'},{}]){
      mock.access=grant;
      assert.equal((await mock.get(route)).status,403);
    }
    mock.access={salesRead:true};
    for (const method of ['POST','PUT','PATCH','DELETE','HEAD']) assert.equal((await mock.get(route,{method})).status,404);
    for (const suffix of ['?amount=10','?token=test','/pay','/register','/refund','/']) assert.equal((await mock.get(route+suffix)).status,404);
  }
  assert.equal(mock.reads,0);
});

test('read-only pilot has no checkout controls, refresh checks current grants again',async t=>{
  const mock=await setup(t);
  const page=await mock.get('pilot-10');
  assert.equal(page.status,200);
  assert.match(page.headers.get('cache-control'),/no-store/);
  assert.match(page.headers.get('content-security-policy'),/form-action 'none'/);
  const body=await page.text();
  assert.match(body,/10 ₽/);assert.match(body,/Оплата отключена/);
  assert.match(body,/Попыток оплаты пока нет/);
  assert.doesNotMatch(body,/<(script|form|input|iframe|button)|pay\.alfabank|register\.do/i);
  mock.value=()=>({...empty(),assigned:false});
  assert.match(await (await mock.get('pilot-10')).text(), /профиль ещё не подключён/);
  mock.value=()=>({...empty(),attempt:{...attempt,bank_id:'privateId',email:'buyer@example.test'}});
  const data=await (await mock.get('pilot-journal')).json();
  assert.equal(data.attempt.id,attempt.id);
  assert.match(data.attempt.status,/ожидается чек/);
  assert.doesNotMatch(JSON.stringify(data),/privateId|buyer|bank_id/);
  mock.access={};
  assert.equal((await mock.get('pilot-10')).status,403);
  assert.equal(mock.reads,3);
  assert.equal(mock.audit.length,3);
  assert.doesNotMatch(JSON.stringify(mock.audit),/fixture|synthetic.jwt/);
});

test('missing journal or bad evidence never becomes an empty journal or successful payment',async t=>{
  const mock=await setup(t);
  for(const value of [null,{...empty(),assigned:false,attempt},{...empty(),checked:0},{...empty(),attempt:{...attempt,id:'<script>'}},
    {...empty(),attempt:{...attempt,state:'PAID'}},{...empty(),attempt:{...attempt,refund:1000}}]){
    mock.value=()=>value;
    assert.equal((await mock.get('pilot-10')).status,503);
    assert.equal((await mock.get('pilot-journal')).status,502);
  }
  assert.equal(snapshot({...empty(),worker:false}).worker,false);
  assert.equal(snapshot({...empty(),attempt:{...attempt,state:'REFUND_OBSERVED',refund:1000}}).attempt.refund,1000);
  assert.equal(mock.audit.length,0);
});

test('only the bound operator with both grants may fetch the verified current pilot PDF',async t=>{
  const mock=await setup(t);
  const route='pilot-10/certificate.pdf';
  const pdf=Buffer.from('%PDF-1.7\n'+'X'.repeat(5000));
  const sha=createHash('sha256').update(pdf).digest('hex');
  const actor=createHmac('sha256',config.secret).update('cup-gift-audit-v1\nfixture').digest('hex');
  const document={verified:true,issued:true,refundHold:false,available:{actor,sha}};
  const paid={...empty(),attempt,document};
  let calls=0;
  mock.pdf=()=>{calls++;return pdf;};
  mock.value=()=>paid;
  assert.equal((await mock.get(route,{headers:{}})).status,401);
  for (const access of [{salesRead:true},{salesCopy:true},{salesRead:true,salesCopy:'true'}]){
    mock.access=access;
    assert.equal((await mock.get(route)).status,403);
  }
  mock.access={salesRead:true,salesCopy:true};
  assert.equal((await mock.get(route+'?operator=fixture')).status,404);
  assert.equal((await mock.get(route,{method:'POST'})).status,404);
  for(const raw of [empty(),{...paid,document:{...document,refundHold:true}},{...paid,worker:false},{...paid,document:null},
    {...paid,document:{...document,verified:false}},{...paid,document:{...document,issued:false}},
    {...paid,document:{...document,available:{actor:'0'.repeat(64),sha}}},
    {...paid,attempt:{...attempt,refund:10,state:'REFUND_OBSERVED'}}]){
    mock.value=()=>raw;
    assert.equal((await mock.get(route)).status,409);
  }
  assert.equal(calls,0);
  mock.value=()=>paid;
  const html=await (await mock.get('pilot-10')).text();
  assert.match(html,/Скачать сертификат PDF/);
  const journal=await (await mock.get('pilot-journal')).text();
  for(const value of [actor,sha])assert.equal((html+journal).includes(value),false);
  const response=await mock.get(route);
  assert.equal(response.status,200);
  assert.match(response.headers.get('cache-control'),/no-store/);
  assert.equal(response.headers.get('content-type'),'application/pdf');
  assert.match(response.headers.get('content-disposition'),/^attachment/);
  assert.deepEqual(Buffer.from(await response.arrayBuffer()),pdf);
  mock.pdf=()=>{mock.access={salesRead:true};return pdf;};
  assert.equal((await mock.get(route)).status,403);
  mock.access={salesRead:true,salesCopy:true};
  mock.pdf=()=>Buffer.concat([pdf,Buffer.from('x')]);
  assert.equal((await mock.get(route)).status,409);
  mock.pdf=()=>{mock.value=()=>({...paid,attempt:{...attempt,state:'REFUND_OBSERVED',refund:1000}});return pdf;};
  assert.equal((await mock.get(route)).status,409);
  assert.equal(mock.audit.filter(x=>x.operation==='gift-pilot-pdf-served').length,1);
});

test('journal shows separate payment, income receipt and issue evidence without granting PDF access', async t => {
  const mock = await setup(t);
  const document = {verified:true, issued:true, refundHold:false, receiptUrl:'https://example.invalid/secret',
    fd:'private-fd', fp:'private-fp', phone:'private-phone', available:{actor:'private-actor', sha:'private-sha'}};
  mock.value = () => ({...empty(),attempt,document});
  const journal = await (await mock.get('pilot-journal')).json();
  assert.equal(journal.attempt.payment, 'Оплачено');
  assert.equal(journal.attempt.incomeReceipt, 'Подтверждён');
  assert.equal(journal.attempt.certificate, 'Выпущен');
  const html = await (await mock.get('pilot-10')).text();
  assert.match(html, /Чек прихода · CloudKassir<\/dt><dd>Подтверждён/);
  assert.match(html, /Новые оплаты отключены/);
  assert.doesNotMatch(html + JSON.stringify(journal), /private-|example\.invalid|available|certificate\.pdf|receiptUrl/);
  assert.equal((await mock.get('pilot-10/certificate.pdf')).status, 403);
  mock.access = {};
  assert.equal((await mock.get('pilot-journal')).status, 403);
});

test('missing evidence, holds and refunds cannot imply a new receipt or an available certificate', () => {
  const view = (document, change = {}) => snapshot({...empty(), attempt:{...attempt,...change},document}).attempt;
  for (const doc of [null, {}, {verified:'true'}, {verified:false,issued:true}]) {
    assert.equal(view(doc).incomeReceipt, 'Ожидает подтверждения');
    assert.notEqual(view(doc).certificate, 'Выпущен');
  }
  const doc = {verified:true,issued:true,refundHold:true};
  assert.equal(view(doc,{state:'UNKNOWN'}).incomeReceipt, 'Нет подтверждения');
  assert.equal(view(doc,{state:'REGISTERED'}).certificate, 'Нет подтверждения выпуска');
  assert.equal(view({...doc,issued:'true',refundHold:false}).certificate, 'Нет подтверждения выпуска');
  const pending = {verified:true,issued:false,refundHold:false};
  assert.equal(view(pending).certificate, 'Ожидает выпуска');
  assert.equal(view({...pending,refundHold:true}).certificate, 'Нет подтверждения выпуска');
  assert.equal(view(pending,{state:'REFUND_OBSERVED',refund:1000}).certificate, 'Нет подтверждения выпуска');
  assert.equal(view(doc).certificate, 'Выпущен');
  assert.match(view(doc).status, /приостановлена/);
  const refunded = view(doc,{state:'REFUND_OBSERVED',refund:1000});
  assert.equal(refunded.incomeReceipt, 'Подтверждён');
  assert.match(refunded.payment, /возврате/);
  assert.match(refunded.status, /возврате/);
  assert.equal('refundReceipt' in refunded,false);
  assert.throws(() => snapshot({...empty(),attempt,document:doc,checked:Date.now()-20000}));
});
