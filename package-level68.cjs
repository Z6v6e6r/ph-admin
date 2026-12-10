const fs=require('fs'),path=require('path'),crypto=require('crypto'),cp=require('child_process');
const SRC='/Users/zver/Desktop/project-fixed 6/.worktrees/level68-compose-20261210';
const OUT='/Users/zver/Desktop/project-fixed 6/outputs/level68-floor-derivative-20261210';
const REL=path.join(OUT,'release');
const sha=f=>crypto.createHash('sha256').update(fs.readFileSync(f)).digest('hex');
fs.rmSync(REL,{recursive:true,force:true});
fs.mkdirSync(REL,{recursive:true});
// copy runtime payload
for(const item of ['dist','client-sdk']) cp.execFileSync('rsync',['-a','--exclude','.DS_Store','--exclude','._*',path.join(SRC,item)+'/',path.join(REL,item)+'/']);
for(const f of ['package.json','package-lock.json']) fs.copyFileSync(path.join(SRC,f),path.join(REL,f));
// tsbuildinfo is a local build artifact, not installable payload
fs.rmSync(path.join(REL,'dist/tsconfig.build.tsbuildinfo'),{force:true});
const commit=cp.execFileSync('git',['rev-parse','HEAD'],{cwd:SRC}).toString().trim();
const tree=cp.execFileSync('git',['rev-parse','HEAD^{tree}'],{cwd:SRC}).toString().trim();
const release={
  schema:'padlhub.cup.level68.release/v1',
  sourceCommit:commit, sourceTree:tree, sourceBranch:'agent/level68-floor-derivative-20261210',
  candidate:'d0a7be6f25cbc8b810571d7a92543677a14586ac',
  candidateTree:'5c7278ac9c2dfad70e5eda6318cd37c026b2245e',
  base:'33e7b063f6647479c95355ebebd47db0b3d3cdde',
  installedFloor:'/opt/ph-admin-releases/ph-admin-backend-6af963ce229b-gift-33e7b063f664',
  flags:{trainingRestrictionsAdminEnabled:false, gameRestrictionsAdminEnabled:false, enforce:false},
  build:{command:'npm run build', node:process.version},
  generatedAt:new Date().toISOString()
};
fs.writeFileSync(path.join(REL,'RELEASE.json'),JSON.stringify(release,null,2)+'\n');
// hashes of release payload
const rows=[];
(function walk(d){for(const e of fs.readdirSync(d,{withFileTypes:true})){const p=path.join(d,e.name);
  if(e.isDirectory()) walk(p); else rows.push({path:path.relative(REL,p),sha256:sha(p),bytes:fs.statSync(p).size});}})(REL);
rows.sort((a,b)=>a.path.localeCompare(b.path));
fs.writeFileSync(path.join(OUT,'sha256sums.txt'),rows.map(r=>r.sha256+'  '+r.path).join('\n')+'\n');
// tar without AppleDouble / xattrs
const tarName='cup-level68-floor-derivative-' + commit.slice(0,8) + '.tar.gz';
cp.execFileSync('tar',['--no-mac-metadata','--no-xattrs','-czf',path.join(OUT,tarName),'-C',REL,'.'],{env:{...process.env,COPYFILE_DISABLE:'1'}});
const srcName='cup-level68-floor-derivative-' + commit.slice(0,8) + '-source.tar.gz';
cp.execFileSync('git',['archive','--format=tar.gz','--prefix=source/','-o',path.join(OUT,srcName),'HEAD'],{cwd:SRC});
console.log(JSON.stringify({commit,tree,tarName,srcName,files:rows.length},null,2));
