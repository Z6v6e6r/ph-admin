import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

// Run after npm run build. This exercises the operator command against the built bridge.
test('shift preparation rejects unsafe rosters, preserves existing output and writes STOP without grants', t => {
  const dir = mkdtempSync(join(tmpdir(), 'customer-shift-'));
  t.after(() => rmSync(dir, { recursive:true, force:true }));
  const input = join(dir, 'roster.json'), output = join(dir, 'stop.json');
  const cli = fileURLToPath(new URL('../scripts/prepare-customer-shift.mjs', import.meta.url));
  const standingCli = fileURLToPath(new URL('../scripts/prepare-customer-standing.mjs', import.meta.url));
  const roster = { run:randomUUID(), tenant:randomUUID(), station:randomUUID(),
    from:Date.now(), until:Date.now()+3600000, manager:'test-manager', administrators:['test-admin'] };
  const prepare = (ok = false, source = input) => {
    const result = spawnSync(process.execPath, [cli, source, output], { encoding:'utf8' });
    assert.equal(result.status, ok ? 0 : 2);
    assert.doesNotMatch(result.stdout + result.stderr, /test-manager|test-admin|roster.json/);
    const report = JSON.parse(ok ? result.stdout : result.stderr);
    assert.equal(report.productionAuthorized, false);
    return report;
  };
  for (const change of [{ administrators:[] }, { administrators:[roster.manager] },
    { from:roster.until }, { mode:'READ' }]) {
    writeFileSync(input, JSON.stringify({ ...roster, ...change }), { mode:0o600 });
    prepare();
  }
  writeFileSync(input, JSON.stringify(roster));
  symlinkSync(input, join(dir, 'link'));
  prepare(false, join(dir, 'link'));
  chmodSync(input, 0o644);
  prepare();
  chmodSync(input, 0o600);
  const report = prepare(true);
  assert.match(report.pin, /^read-shift-v1:[0-9a-f]{64}$/);
  assert.equal(statSync(output).mode & 0o777, 0o600);
  const fragment = JSON.parse(readFileSync(output, 'utf8'));
  assert.equal(fragment.pilot.mode, 'STOP');
  assert.equal(fragment.grants, undefined);
  assert.deepEqual(fragment.pilot.staff, [roster.manager, ...roster.administrators]);
  const { manager, administrators, ...common } = roster;
  for (const invalid of [{ ...roster, superAdmins:[manager] }, { ...common, superAdmins:[] },
    { ...common, superAdmins:[manager,manager] }]) {
    writeFileSync(input, JSON.stringify(invalid));
    const result = spawnSync(process.execPath, [cli, input, join(dir,'other.json')]);
    assert.equal(result.status, 2);
  }
  const superOutput = join(dir,'super.json');
  writeFileSync(input, JSON.stringify({ ...common, superAdmins:administrators }));
  const superResult = spawnSync(process.execPath, [cli,input,superOutput], { encoding:'utf8' });
  assert.equal(superResult.status, 0);
  assert.doesNotMatch(superResult.stdout, /test-admin/);
  assert.match(JSON.parse(superResult.stdout).pin, /^super-admin-read-v1:[0-9a-f]{64}$/);
  const superFragment = JSON.parse(readFileSync(superOutput));
  assert.equal(superFragment.pilot.requiredRole, 'SUPER_ADMIN');
  assert.equal(superFragment.pilot.mode, 'STOP');
  assert.deepEqual(superFragment.pilot.staff, administrators);
  assert.equal(superFragment.grants, undefined);
  assert.equal(statSync(superOutput).mode & 0o777, 0o600);
  const standingOutput = join(dir, 'standing.json');
  writeFileSync(input, JSON.stringify({ run:roster.run, tenant:roster.tenant, station:roster.station,
    cupStation:'Lyubertsy', origin:'https://padlhub.su', superAdmins:administrators }));
  const standing = spawnSync(process.execPath, [standingCli, input, standingOutput], { encoding:'utf8' });
  assert.equal(standing.status, 0);
  assert.match(JSON.parse(standing.stdout).pin, /^super-admin-read-standing-v1:[0-9a-f]{64}$/);
  const standingFragment = JSON.parse(readFileSync(standingOutput));
  assert.equal(standingFragment.pilot.standing, true);
  assert.equal(standingFragment.pilot.requiredRole, 'SUPER_ADMIN');
  assert.equal(standingFragment.pilot.mode, 'STOP');
  assert.equal(standingFragment.pilot.until, undefined);
  assert.equal(standingFragment.pilot.from, undefined);
  assert.deepEqual(standingFragment.pilot.staff, administrators);
  assert.equal(standingFragment.grants, undefined);
  assert.equal(statSync(standingOutput).mode & 0o777, 0o600);
  assert.equal(spawnSync(process.execPath, [standingCli, input, standingOutput]).status, 2);
  writeFileSync(input, JSON.stringify(roster));
  writeFileSync(output, 'preserved');
  prepare();
  assert.equal(readFileSync(output, 'utf8'), 'preserved');
});
