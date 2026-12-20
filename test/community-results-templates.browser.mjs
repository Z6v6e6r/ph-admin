// Synthetic localhost-only verification of the actual approved HTML -> PNG renderer.
import assert from 'node:assert/strict';
import {readFileSync,writeFileSync,existsSync,mkdtempSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {createServer} from 'node:http';
import {spawn} from 'node:child_process';
const scratch=process.env.PHAB_TEST_SCRATCH;
assert.ok(scratch,'Set PHAB_TEST_SCRATCH to an owned scratch directory');
const dir=mkdtempSync(join(scratch,'vnd-template-browser-'));
const renderer=readFileSync(new URL('../dist/client-sdk/phab-community-results-templates.js',import.meta.url));
const assets=readFileSync(new URL('../dist/client-sdk/community-results-assets.json',import.meta.url));
const server=createServer((req,res)=>{
 if(req.url==='/renderer.js'){res.setHeader('Content-Type','application/javascript');res.end(renderer);}
 else if(req.url==='/assets.json'){res.setHeader('Content-Type','application/json');res.end(assets);}
 else {res.setHeader('Content-Type','text/html; charset=utf-8');res.end('<!doctype html><html><meta charset="utf-8"><script src="/renderer.js"></script><body>LOCAL template QA</body></html>');}
});
await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
const base='http://127.0.0.1:'+server.address().port;
const chrome=spawn(process.env.CHROME_PATH||'/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',['--headless=new','--no-first-run','--no-default-browser-check','--disable-background-networking','--remote-debugging-port=0','--user-data-dir='+join(dir,'profile'),'about:blank'],{stdio:'ignore'});
let socket;let nextId=0;const pending=new Map();const errors=[];const requests=[];
async function until(check,label){for(let i=0;i<300;i++){const v=await check();if(v)return v;await new Promise(r=>setTimeout(r,50));}throw new Error('Timeout '+label);}
function call(method,params={}){const id=++nextId;return new Promise((resolve,reject)=>{pending.set(id,{resolve,reject});socket.send(JSON.stringify({id,method,params}));});}
async function evaluate(expression){const r=await call('Runtime.evaluate',{expression,returnByValue:true,awaitPromise:true});if(r.exceptionDetails)throw new Error(JSON.stringify(r.exceptionDetails));return r.result.value;}
try{
 await until(()=>existsSync(join(dir,'profile','DevToolsActivePort')),'debugger');
 const port=readFileSync(join(dir,'profile','DevToolsActivePort'),'utf8').split('\n')[0];
 const targets=await(await fetch('http://127.0.0.1:'+port+'/json/list')).json();
 socket=new WebSocket(targets.find(t=>t.type==='page').webSocketDebuggerUrl);
 await new Promise((resolve,reject)=>{socket.addEventListener('open',resolve,{once:true});socket.addEventListener('error',reject,{once:true});});
 socket.addEventListener('message',event=>{const m=JSON.parse(event.data);if(m.method==='Runtime.exceptionThrown')errors.push(m.params.exceptionDetails.text);if(m.method==='Runtime.consoleAPICalled'&&m.params.type==='error')errors.push('console.error');if(m.method==='Network.requestWillBeSent')requests.push(m.params.request.url);if(!m.id)return;const h=pending.get(m.id);pending.delete(m.id);if(m.error)h.reject(new Error(JSON.stringify(m.error)));else h.resolve(m.result);});
 await call('Page.enable');await call('Runtime.enable');await call('Network.enable');await call('Page.navigate',{url:base});
 await until(()=>evaluate('!!window.PHABCommunityResultsTemplates'),'renderer');
 assert.equal(await evaluate('typeof window.PHABCommunityResultsTemplates.render'),'function','PNG rendering must be implemented');
 await evaluate(`(async()=>{window.assets=await(await fetch('/assets.json')).json();window.rows=Array.from({length:23},(_,i)=>({rank:i+1,name:i===0?'Тестовый Оченьдлинныйфамильный Игрок':'Тестовый игрок '+(i+1),score:123.456-i,statistics:{tournamentsPlayed:4,tournamentsWon:2}}));window.pages=PHABCommunityResultsTemplates.paginate(rows);window.baseInput={communityName:'Терехово · Тестовая лига',periodLabel:'01.10.2026 — 16.10.2026',dataAsOf:'2026-10-16T10:00:00Z',page:0,pageCount:3};window.overview=document.createElement('canvas');overview.width=720;overview.height=900;})()`);
 const divisions = [
  ['ultranovice','Ультрановичок · D'],
  ['start','Старт · D/D+'],
  ['rokot','Рокот · D+/C'],
  ['smash','Смеш · C/C+']
 ];
 const records=[];
 for (const [index,[division,label]] of divisions.entries()) {
  const output=await evaluate(`(async()=>{
    const input={...baseInput,design:'figma',division:${JSON.stringify(division)},rows:pages[0]};
    const prepared=PHABCommunityResultsTemplates.prepare(input,assets);
    const doc=new DOMParser().parseFromString(prepared.html,'text/html');
    const ranks=Array.from(doc.querySelectorAll('[data-export-rank]'),e=>Number(e.dataset.exportRank));
    const leaders=Array.from(doc.querySelectorAll('[data-crown]:not([hidden])'),e=>Number(e.closest('[data-export-rank]').dataset.exportRank));
    const highlights=Array.from(doc.querySelectorAll('[data-highlight]:not([hidden])'),e=>Number(e.closest('[data-export-rank]').dataset.exportRank));
    const canvas=await PHABCommunityResultsTemplates.render(input,assets);
    overview.getContext('2d').drawImage(canvas,${index % 2}*360,${Math.floor(index / 2)}*450,360,450);
    return {ranks,leaders,highlights,header:doc.querySelector('img').alt,text:doc.body.textContent,
      width:canvas.width,height:canvas.height,png:canvas.toDataURL('image/png').split(',')[1]};
  })()`);
  assert.deepEqual(output.ranks,[1,2,3,4,5,6,7,8,9,10],division);
  assert.deepEqual(output.leaders,[1],division);
  assert.deepEqual(output.highlights,[1],division);
  assert.ok(output.header.endsWith(label),output.header);
  assert.doesNotMatch(output.text,/Константин|Александр|Венцеслав|\[N\]|\[ДД|\[ЛОКАЦИЯ\]|▲|▼|СЛЕДУЮЩИЙ ТУР/);
  assert.match(output.text,/Тестовый/);
  assert.match(output.text,/01\.10\.2026 — 16\.10\.2026/);
  assert.match(output.text,/Терехово · Тестовая лига/,'the actual community must remain in the exported image');
  assert.equal(output.width,1080);assert.equal(output.height,1350);
  const png=Buffer.from(output.png,'base64');
  assert.equal(png.subarray(0,8).toString('hex'),'89504e470d0a1a0a');
  assert.equal(png.readUInt32BE(16),1080);assert.equal(png.readUInt32BE(20),1350);
  const path=join(scratch,'vnd-figma-'+division+'.png');
  writeFileSync(path,png);
  records.push({division,path,bytes:png.length});
 }
 const edge=await evaluate(`(()=>{var result=[];for(var size of [1,2,3,10,11,23,50]){var all=Array.from({length:size},(_,i)=>({...rows[0],rank:i+1,statistics:undefined}));var chunks=PHABCommunityResultsTemplates.paginate(all);for(var i=0;i<chunks.length;i++){var p=PHABCommunityResultsTemplates.prepare({...baseInput,design:'figma',division:'smash',rows:chunks[i],page:i,pageCount:chunks.length},assets);var d=new DOMParser().parseFromString(p.html,'text/html');var ranks=Array.from(d.querySelectorAll('[data-export-rank]'),e=>Number(e.dataset.exportRank)).sort((a,b)=>a-b);result.push({size,page:i,ranks,leaders:d.querySelectorAll('[data-crown]:not([hidden])').length,text:d.body.textContent});}}return result;})()`);
 for(const record of edge){
  const start=record.page*10+1;
  const count=Math.min(10,record.size-start+1);
  assert.deepEqual(record.ranks,Array.from({length:count},(_,i)=>start+i));
  assert.equal(record.leaders,record.page===0?1:0);
  assert.doesNotMatch(record.text,/Константин|▲|▼|ТУРН|ПОБ|\[N\]|СЛЕДУЮЩИЙ ТУР/);
  assert.doesNotMatch(record.text,/@никнэйм/,'unavailable nicknames are never invented');
 }
 const fit=await evaluate(`(()=>{
   var p=PHABCommunityResultsTemplates.prepare({...baseInput,design:'figma',division:'start',communityName:'Очень длинное название сообщества '.repeat(12),rows:[{rank:1,name:'Игрок',score:1234567.123,statistics:{tournamentsPlayed:400,tournamentsWon:200}}]},assets);
   var host=document.createElement('div'),shadow=host.attachShadow({mode:'open'});shadow.innerHTML='<style>'+p.fontsCss+'</style>'+p.html;document.body.appendChild(host);
   try{var score=shadow.querySelector('[data-export-score]'),pill=shadow.querySelector('[data-score-pill]'),stat=shadow.querySelector('[data-stat="tournamentsWon"]'),period=shadow.querySelector('[data-period]'),subtitle=shadow.querySelector('[data-subtitle]');var sr=score.getBoundingClientRect(),pr=pill.getBoundingClientRect();return {text:score.textContent,inside:sr.left>=pr.left&&sr.right<=pr.right,noOverlap:pr.left>=stat.getBoundingClientRect().right,periodInside:period.getBoundingClientRect().right<=subtitle.getBoundingClientRect().right};}finally{host.remove();}
 })()`);
 assert.equal(fit.text,'1 234 567,123');assert.equal(fit.inside,true);assert.equal(fit.noOverlap,true);assert.equal(fit.periodInside,true);
 assert.equal(await evaluate(`(()=>{try{PHABCommunityResultsTemplates.prepare({...baseInput,design:'figma',division:'start',rows:[{rank:1,name:'Игрок',score:1.23456789e200}]},assets);return false;}catch{return true;}})()`),true,'impossible-to-fit scores fail rather than silently clipping');
 assert.equal(await evaluate(`(()=>{try{PHABCommunityResultsTemplates.prepare({...baseInput,design:'figma',division:'ultranovice',rows:pages[0]},{...assets,version:'vnd-results-figma-v2'});return false;}catch{return true;}})()`),true,'old assets are rejected');
 assert.equal(await evaluate(`(()=>{try{PHABCommunityResultsTemplates.prepare({...baseInput,design:'../../private',division:'start',rows:pages[0]},assets);return false;}catch{return true;}})()`),true);
 const injected=await evaluate(`(()=>{var p=PHABCommunityResultsTemplates.prepare({...baseInput,design:'figma',division:'start',rows:[{rank:1,name:'<img src=x onerror=alert(1)>',score:1}]},assets);var d=new DOMParser().parseFromString(p.html,'text/html');return {injected:d.querySelectorAll('img[src=x]').length,text:d.body.textContent};})()`);
 assert.equal(injected.injected,0);assert.match(injected.text,/<img src=x/);
 const literal=await evaluate(`(()=>{var p=PHABCommunityResultsTemplates.prepare({...baseInput,design:'figma',division:'start',rows:[{rank:1,name:'Обновлено [N] Лига ВНД',score:1}]},assets);return new DOMParser().parseFromString(p.html,'text/html').querySelector('[data-name]').textContent;})()`);
 assert.equal(literal,'Обновлено [N] Лига ВНД','player text must not be interpreted as a template placeholder');
 writeFileSync(join(scratch,'vnd-templates-overview.png'),Buffer.from(await evaluate("overview.toDataURL('image/png').split(',')[1]"),'base64'));
 assert.deepEqual(errors,[]);
 assert.ok(requests.every(url=>url.startsWith(base)||url.startsWith('data:')||url.startsWith('blob:')),'no hosted design editor/CDN/provider access');
 writeFileSync(join(scratch,'vnd-template-browser-results.json'),JSON.stringify({evidence:'LOCAL',templates:records,edgeCases:edge.length,errors,externalRequests:0},null,2));
 console.log(JSON.stringify({evidence:'LOCAL',pngs:records.length,dimensions:'1080x1350',edgeCases:edge.length,errors:0,externalRequests:0,overview:join(scratch,'vnd-templates-overview.png')}));
}finally{
 if(socket)socket.close();chrome.kill();await new Promise(r=>chrome.exitCode!==null?r():chrome.once('exit',r));await new Promise(r=>server.close(r));rmSync(dir,{recursive:true,force:true,maxRetries:10,retryDelay:100});
}
