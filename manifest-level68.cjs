const fs=require('fs'),path=require('path'),crypto=require('crypto');
const OUT='/Users/zver/Desktop/project-fixed 6/outputs/level68-floor-derivative-20261210';
const REL=path.join(OUT,'release');
const sha=f=>crypto.createHash('sha256').update(fs.readFileSync(f)).digest('hex');
const delta=JSON.parse(fs.readFileSync('/Users/zver/.hermes/artifacts/level70-targeted-20261210-715e0c4d/installed-package-delta.json','utf8'));
const commit=JSON.parse(fs.readFileSync(path.join(REL,'RELEASE.json'),'utf8')).sourceCommit;
const now=[];
(function walk(d){for(const e of fs.readdirSync(d,{withFileTypes:true})){const p=path.join(d,e.name);
  if(e.isDirectory()) walk(p); else now.push(path.relative(REL,p));}})(REL);
const nowSet=new Set(now);
const pre=new Map(delta.rows.map(r=>[r.path,{installed:r.installed||null,candidateBefore:r.candidate||null}]));
const entries=[];
for(const p of now.sort()){
  const next=sha(path.join(REL,p));
  const floor=pre.get(p);
  const installed=floor?floor.installed:null;
  let action;
  if(!installed) action='add';
  else if(installed===next) action='keep';
  else action='install';
  entries.push({path:p,action,preimage:installed,replacement:next,inverse:installed,
    note: action==='keep'?'byte-identical to serving floor':(action==='add'?'new path (absent on floor)':'replaces serving floor bytes')});
}
const removed=delta.rows.filter(r=>r.installed && !nowSet.has(r.path)).map(r=>r.path);
const counts=entries.reduce((a,e)=>(a[e.action]=(a[e.action]||0)+1,a),{});
const changed=entries.filter(e=>e.action!=='keep');
const manifest={
  schema:'padlhub.cup.level68.install-manifest/v1',
  generatedAt:new Date().toISOString(),
  release:{sourceCommit:commit, runtimeArchive:'cup-level68-floor-derivative-'+commit.slice(0,8)+'.tar.gz', sourceArchive:'cup-level68-floor-derivative-'+commit.slice(0,8)+'-source.tar.gz'},
  floor:{path:delta.cwd, observedAt:delta.observedAt, files:delta.rows.length},
  summary:{payloadFiles:entries.length, keep:counts.keep||0, install:counts.install||0, add:counts.add||0, remove:removed.length},
  installOrder:['preflight: verify every preimage hash of this manifest against the serving release directory','snapshot: cp -a the serving release directory to a timestamped rollback path','unpack: extract the runtime archive into a NEW release directory (never over the serving one)','verify: check replacement hashes for every install/add entry','repoint: switch the unit ExecStart/drop-in to the new directory (operator-authorised step)','restart: restart the CUP service (operator-authorised step)','smoke: GET /admin/training-restrictions (expect view.directionsReady available after catalogue refresh)'],
  rollback:{
    method:'repoint the unit back to the timestamped snapshot directory, then delete the new release directory',
    verify:'every path in rollbackVerify must hash to its preimage value',
    rollbackVerify:changed.map(e=>({path:e.path,preimage:e.preimage,action:e.action==='add'?'remove':'restore'}))
  },
  files:entries
};
fs.writeFileSync(path.join(OUT,'INSTALL_MANIFEST.json'),JSON.stringify(manifest,null,2)+'\n');
fs.writeFileSync(path.join(OUT,'ROLLBACK.json'),JSON.stringify({schema:'padlhub.cup.level68.rollback/v1',sourceCommit:commit,
  method:manifest.rollback.method,verification:manifest.rollback.rollbackVerify},null,2)+'\n');
console.log(JSON.stringify(manifest.summary,null,2));
console.log('removed-from-payload:',removed);
console.log('changed paths:',changed.length);
