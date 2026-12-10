const {execFileSync}=require('child_process');
const rows=JSON.parse(require('fs').readFileSync('/tmp/level68-delta-now.json','utf8'));
const diff=rows.filter(r=>r.now&&r.now!==r.installed);
const map=p=>{
  if(p.startsWith('dist/client-sdk/')) return 'client-sdk/'+p.slice('dist/client-sdk/'.length);
  if(p.startsWith('dist/')) return 'src/'+p.slice(5).replace(/\.(js|d\.ts)$/, m=>m==='.js'?'.ts':'.ts');
  return p;
};
const blob=(ref,p)=>{try{return execFileSync('git',['show',ref+':'+p],{maxBuffer:20*1024*1024}).toString();}catch{return null;}};
const out=[];
for(const r of diff){
  const src=r.path.endsWith('.tsbuildinfo')?'(build-info)':map(r.path);
  const m=blob('33e7b063',src), c=blob('d0a7be6f',src), h=blob('HEAD',src);
  let cls;
  if(h===null) cls='no-source';
  else if(m===h) cls='main-tip';
  else if(c===h) cls='candidate-lineage';
  else cls='union(main+candidate)';
  out.push({path:r.path,src,cls,mainExists:m!==null,candExists:c!==null});
}
const by={};for(const o of out){(by[o.cls]=by[o.cls]||[]).push(o);}
for(const k of Object.keys(by)){console.log('##',k,by[k].length);for(const o of by[k])console.log('  ',o.path);}
