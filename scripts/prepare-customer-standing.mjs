// Offline only. Produces an indefinite SUPER_ADMIN STOP fragment, not a live bridge.
import { constants, open, writeFile } from 'node:fs/promises';
import { isAbsolute } from 'node:path';
import { readStandingSuperAdminPin } from '../dist/customers/customer-bridge.js';

async function roster(path) {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.uid !== process.getuid() || (stat.mode & 0o077) ||
        stat.nlink !== 1 || stat.size < 1 || stat.size > 32768) throw Error();
    const bytes = Buffer.alloc(stat.size + 1);
    const { bytesRead } = await file.read(bytes, 0, bytes.length, 0);
    if (bytesRead !== stat.size) throw Error();
    const input = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0,bytesRead)));
    const keys = Object.keys(input).sort().join();
    if (keys !== 'cupStation,origin,run,station,superAdmins,tenant' || !Array.isArray(input.superAdmins)) throw Error();
    return input;
  } finally { await file.close(); }
}

try {
  const [input, output] = process.argv.slice(2);
  if (process.argv.length !== 4 || !isAbsolute(input) || !isAbsolute(output)) throw Error();
  const { run, tenant, station, cupStation, origin, superAdmins } = await roster(input);
  const scope = { tenant, station, cupStation, origin };
  const pilot = { run, station, standing: true, requiredRole: 'SUPER_ADMIN', staff: superAdmins, mode: 'STOP' };
  const pin = readStandingSuperAdminPin({ ...scope, ...pilot });
  // Never overwrite an operator file or print staff identities.
  await writeFile(output, JSON.stringify({ ...scope, pilot }, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
  console.log(JSON.stringify({ station:cupStation, mode:pilot.mode, staff:pilot.staff.length, pin, productionAuthorized:false }));
} catch {
  console.error(JSON.stringify({ reason:'CUSTOMER_STANDING_NOT_PREPARED', productionAuthorized:false }));
  process.exitCode = 2;
}
