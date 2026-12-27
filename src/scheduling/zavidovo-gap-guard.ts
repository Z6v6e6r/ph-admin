import { randomBytes } from 'node:crypto';
import { fstatSync, readSync, writeSync } from 'node:fs';

export type WriterGuard=Readonly<{parent:number;device:string;inode:string}>;

// The root-owned grant pins the direct parent and its inherited anonymous
// socket. Each independent check must receive its own fresh challenge back.
// The launcher sets a receive timeout before dropping the child's privileges.
export function writerStopped(guard:WriterGuard,step:1|2|3|4|5):boolean {
  try {
    const fd=fstatSync(0,{bigint:true});
    if (guard.parent<=1 || process.ppid!==guard.parent || !fd.isSocket() ||
        guard.device!==String(fd.dev) || guard.inode!==String(fd.ino)) return false;
    const started=process.hrtime.bigint();
    const challenge=randomBytes(32), answer=Buffer.alloc(33);
    challenge[0]=step;
    if (writeSync(0,challenge)!==32 || readSync(0,answer,0,answer.length,null)!==32) return false;
    return process.ppid===guard.parent && process.hrtime.bigint()-started<1500000000n &&
      answer.subarray(0,32).equals(challenge);
  } catch {return false;}
}
