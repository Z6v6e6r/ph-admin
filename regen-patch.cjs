const {execFileSync}=require('child_process'),fs=require('fs');
const cwd='/Users/zver/Desktop/project-fixed 6/.worktrees/level68-compose-20261210';
(async()=>{
const mod=await import('file://'+cwd+'/scripts/lib/cup-media-recovery-closure.mjs');
const files=mod.MEDIA_RECOVERY_SOURCES;
console.log('sources:',files.length);
const out=execFileSync('git',['diff','--unified=0','--full-index','83b1c17bc4c5edaec65387b25b5695e48337c3cf','HEAD','--',...files],{cwd,maxBuffer:64*1024*1024}).toString();
fs.writeFileSync(cwd+'/deploy/recovery/support-media-custody-83.patch',out);
console.log('bytes:',Buffer.byteLength(out));
})();
