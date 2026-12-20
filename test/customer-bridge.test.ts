import * as assert from 'node:assert/strict';
import { generateKeyPairSync, randomUUID } from 'node:crypto';
import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Request } from 'express';
import { ForbiddenException, NotFoundException } from '@nestjs/common';
import type { AuthService } from '../src/auth/auth.service';
import type { AuthPersistenceService } from '../src/auth/auth-persistence.service';
import { bindCustomerBridge, customerBridge, readCustomerReply } from '../src/customers/customer-bridge';
import { CustomersController } from '../src/customers/customers.controller';

async function main() {
  const challenge = () => JSON.stringify({ check: randomUUID() }) + '\n';
  const success = JSON.stringify({ result: { ok: true, data: { version: 3 } } }) + '\n';
  const first = challenge(), second = challenge();
  async function* chunks(data: string) {
    yield data.slice(0, 7);
    yield data.slice(7);
  }
  const receive = (data: string, current = true) => readCustomerReply(
    chunks(data), () => undefined, 'synthetic', async () => current
  );
  assert.equal((await receive(first + second + success)).ok, true);
  assert.equal((await receive(first + second + success, false)).ok, false);
  await assert.rejects(receive(first + first + success), /INVALID_REPLY/);
  await assert.rejects(receive(first + success), /INVALID_REPLY/);
  await assert.rejects(receive(first + second), /CLOSED/);
  await assert.rejects(receive('x'.repeat(131073)), /CLOSED/);

  const root = await mkdtemp(join(tmpdir(), 'cup-customers-'));
  const original = process.env.CUSTOMER_BRIDGE_FILE;
  const entries: unknown[] = [];
  const controller = new CustomersController({} as AuthService, {
    isEnabled: () => true,
    appendAudit: async (entry: unknown) => { entries.push(entry); }
  } as unknown as AuthPersistenceService);
  const request = { headers: { origin: 'https://cup.invalid', 'x-customer-request': '1' },
    is: () => true } as unknown as Request;
  try {
    delete process.env.CUSTOMER_BRIDGE_FILE;
    assert.equal(await customerBridge(), undefined);
    await assert.rejects(controller.command(request, 'local', { action: 'queue' }), NotFoundException);
    const path = join(root, 'test.json');
    process.env.CUSTOMER_BRIDGE_FILE = path;
    const { privateKey } = generateKeyPairSync('ed25519');
    const config = {
      tenant: randomUUID(), station: randomUUID(), cupStation: 'local', origin: 'https://cup.invalid',
      host: 'localhost', port: 1, serverName: 'service.invalid', ca: 'test', cert: 'test', key: 'test',
      signingKey: privateKey.export({ format: 'pem', type: 'pkcs8' }), peer: 'a'.repeat(64),
      grants: [{ userId: 'operator', actions: ['queue'] }]
    };
    await writeFile(path, JSON.stringify(config), { mode: 0o600 });
    const settings = await customerBridge();
    assert.ok(settings);
    const binding = bindCustomerBridge(settings, async () => undefined);
    const grant = { tenant: config.tenant, station: config.station, cupStation: 'local', userId: 'operator',
      action: 'queue' as const, command: { action: 'queue' as const } };
    assert.equal(await binding.permits(grant), true);
    assert.equal(await binding.permits({ ...grant, station: randomUUID() }), false);
    await assert.rejects(controller.command(request, 'other', grant.command), ForbiddenException);
    const change = { action: 'revoke' as const, id: randomUUID(), commandKey: randomUUID(),
      version: 1, proof: randomUUID(), reason: 'WRONG_PERSON' as const };
    await assert.rejects(controller.command(request, 'local', change), ForbiddenException);
    assert.equal(entries.length, 2);
    for (const value of [change.proof, change.commandKey, change.id]) assert.ok(!JSON.stringify(entries).includes(value));
    await writeFile(path, JSON.stringify({ ...config, grants: [] }));
    assert.equal(await binding.permits(grant), false);
    await chmod(path, 0o644);
    await assert.rejects(customerBridge(), /UNAVAILABLE/);
  } finally {
    if (original === undefined) delete process.env.CUSTOMER_BRIDGE_FILE;
    else process.env.CUSTOMER_BRIDGE_FILE = original;
    await rm(root, { force: true, recursive: true });
  }
  console.log('Customer bridge grant, scope, frame and command key checks passed');
}
void main().catch(error => { console.error(error); process.exitCode = 1; });
