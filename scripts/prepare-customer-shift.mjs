// Offline only. Produces a STOP fragment, never a live bridge, session or grant.
import { constants, open, writeFile } from 'node:fs/promises';
import { isAbsolute } from 'node:path';
import { readShiftPin } from '../dist/customers/customer-bridge.js';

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
    if (keys === 'from,run,station,superAdmins,tenant,until' && Array.isArray(input.superAdmins)) return input;
    if (keys !== 'administrators,from,manager,run,station,tenant,until' || !Array.isArray(input.administrators)) throw Error();
    return input;
  } finally { await file.close(); }
}

try {
  const [input, output] = process.argv.slice(2);
  if (process.argv.length !== 4 || !isAbsolute(input) || !isAbsolute(output)) throw Error();
  const { run, tenant, station, from, until, manager, administrators, superAdmins } = await roster(input);
  const scope = { tenant, station, cupStation: 'Lyubertsy', origin: 'https://padlhub.su' };
  const pilot = { run, station, from, until, mode: 'STOP', ...(superAdmins
    ? { requiredRole: 'SUPER_ADMIN', staff: superAdmins } : { staff: [manager,...administrators] }) };
  const pin = readShiftPin({ ...scope, ...pilot });
  if (until <= Date.now()) throw Error();
  // Never overwrite an existing operator file or print staff identities.
  await writeFile(output, JSON.stringify({ ...scope, pilot },null,2) + '\n', { mode: 0o600, flag: 'wx' });
  console.log(JSON.stringify({ station:scope.cupStation, mode:pilot.mode, staff:pilot.staff.length,
    from:new Date(from).toISOString(), until:new Date(until).toISOString(), pin, productionAuthorized:false }));
} catch {
  console.error(JSON.stringify({ reason:'CUSTOMER_SHIFT_NOT_PREPARED', productionAuthorized:false }));
  process.exitCode = 2;
}
