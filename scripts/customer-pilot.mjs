// Operator-only. Trusted local policy and untrusted bundle must come from separate channels.
import { constants as fs, open } from 'node:fs/promises';
import { isAbsolute } from 'node:path';
import { inspectPilot } from './lib/customer-pilot.mjs';

async function input(path, limit) {
  if (!isAbsolute(path)) throw Error();
  const file = await open(path, fs.O_RDONLY | fs.O_NOFOLLOW | fs.O_NONBLOCK);
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.uid !== process.getuid() || (stat.mode & 0o077) ||
        stat.size <= 0 || stat.size > limit) throw Error();
    const bytes = Buffer.alloc(stat.size + 1);
    let offset = 0;
    while (offset < bytes.length) {
      const part = await file.read(bytes,offset,bytes.length-offset,null);
      if (!part.bytesRead) break;
      offset += part.bytesRead;
    }
    if (offset !== stat.size) throw Error();
    return JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(bytes.subarray(0,offset)));
  } finally { await file.close(); }
}

try {
  if (process.argv.length !== 4) throw Error();
  const [policy,packet] = await Promise.all([input(process.argv[2],512 * 1024),input(process.argv[3],32 * 1024 * 1024)]);
  const result = inspectPilot(policy,packet);
  console.log(JSON.stringify(result,null,2));
  // Exit status means the comparison ran, never that a feature may be switched on.
  if (result.status === 'BLOCKED') process.exitCode = 2;
} catch {
  console.log(JSON.stringify({status:'BLOCKED',reason:'INVALID_INPUT',productionAuthorized:false}));
  process.exitCode = 2;
}
