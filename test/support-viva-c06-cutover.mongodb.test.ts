import 'reflect-metadata';
import * as assert from 'node:assert/strict';
import { spawn, ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { cp, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { gzipSync } from 'node:zlib';
import { Module, ValidationPipe } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { MongoClient } from 'mongodb';
import { SupportModule } from '../src/support/support.module';
import { SupportPersistenceService } from '../src/support/support-persistence.service';

const mongo = process.env.R3_ISOLATED_MONGO;
const nodeRed = process.env.R3_NODE_RED_BIN;
if (mongo) assert.match(mongo, /^mongodb:\/\/127\.0\.0\.1:\d+\/\?replicaSet=r3isolated$/);
const issuer = 'fixture-original-issuer';
const custodyToken = 'fixture-custody-token';
const integrationToken = 'fixture-integration-token';
const relayToken = 'fixture-relay-token';
const phone = ['7999','0000001'].join('');
const key = 'fixture-original-operation';
const raw = Buffer.from('{ "payload" : {"phone":"' + phone + '","notificationType":"OTP","content":"synthetic"} }\n');
const digest = createHash('sha256').update(raw).digest('hex');
const receiptId = createHash('sha256').update(JSON.stringify([issuer, 'POST', '/vivatest', key])).digest('hex');
const headers = {
  'content-type': 'application/octet-stream',
  'x-viva-custody-token': custodyToken,
  'x-viva-original-issuer': issuer,
  'idempotency-key': key
};

@Module({ imports: [SupportModule] })
class FixtureModule {}

async function startCup() {
  const app = await NestFactory.create(FixtureModule, { logger: false, abortOnError: false });
  app.setGlobalPrefix('api');
  app.useGlobalPipes(new ValidationPipe({ transform: true, whitelist: true, forbidNonWhitelisted: true }));
  await app.listen(0, '127.0.0.1');
  return app;
}

async function stopChild(child: ChildProcess | undefined) {
  if (child && child.exitCode === null && child.signalCode === null) {
    const exited = once(child, 'exit');
    child.kill('SIGTERM');
    await exited;
  }
}

test('C06 loopback Node-RED and actual Mongo preserve one CUP effect across cutover',
  { skip: !mongo || !nodeRed, timeout: 60000 }, async (t) => {
    const dir = await mkdtemp(join(tmpdir(), 'cup-viva-c06-'));
    const driver = new MongoClient(mongo!);
    const db = driver.db('r3_c06_cutover_' + process.pid);
    let cup: Awaited<ReturnType<typeof startCup>> | undefined;
    let child: ChildProcess | undefined;
    let legacyCalls = 0;
    let redirectCalls = 0;
    let mode: 'old' | 'active' | 'drop' | 'redirect' = 'old';
    // The local switch front models an old CUP route table, a lost response after
    // receiving the real CUP response, and an unsafe redirect target.
    const front = createServer(async (req, res) => {
      if (req.url === '/api/support/dialogs/events') {
        legacyCalls += 1;
        res.writeHead(201, { 'content-type': 'application/json' }).end('{"ok":true}');
        return;
      }
      if (req.url === '/wrong-target') {
        redirectCalls += 1;
        res.writeHead(201).end();
        return;
      }
      if ((req.url !== '/api/support/viva-c06/events' && req.url !== '/api/support/viva-c06/receipt') || mode === 'old') {
        res.writeHead(404).end('{}');
        return;
      }
      if (mode === 'redirect') {
        res.writeHead(307, { location: '/wrong-target', 'content-type': 'application/json' }).end('{}');
        return;
      }
      const target = cup;
      if (!target) {
        res.destroy();
        return;
      }
      const parts: Buffer[] = [];
      for await (const part of req) parts.push(part);
      const upstream = await fetch((await target.getUrl()) + req.url, {
        method: 'POST', headers: req.headers as Record<string, string>, body: Buffer.concat(parts)
      });
      const body = await upstream.text();
      if (mode === 'drop') res.destroy();
      else res.writeHead(upstream.status, { 'content-type': 'application/json' }).end(body);
    });
    front.listen(0, '127.0.0.1');
    await once(front, 'listening');
    const cupBase = 'http://127.0.0.1:' + (front.address() as AddressInfo).port;
    const reserve = createServer().listen(0, '127.0.0.1');
    await once(reserve, 'listening');
    const nodeRedPort = (reserve.address() as AddressInfo).port;
    await new Promise<void>((resolve, reject) => reserve.close(error => error ? reject(error) : resolve()));
    const relay = 'http://127.0.0.1:' + nodeRedPort + '/_internal/viva/c06/support';
    async function startRelay() {
      const current = spawn(process.execPath, [nodeRed!, '--userDir', dir, '--settings', join(dir, 'settings.js'), 'flows.json'], {
        env: {
          PATH: process.env.PATH, LANG: 'C.UTF-8', PHAB_API_BASE: cupBase + '/api',
          SUPPORT_C06_VIVA_ISSUER: issuer, SUPPORT_INTEGRATION_TOKEN: integrationToken,
          SUPPORT_C06_VIVA_RELAY_TOKEN: relayToken, VIVA_C06_CUSTODY_TOKEN: custodyToken
        },
        stdio: ['ignore', 'pipe', 'pipe']
      });
      child = current;
      let output = '';
      for (const stream of [current.stdout, current.stderr]) stream?.on('data', chunk => { output += chunk; });
      for (let attempt = 0; attempt < 80; attempt++) {
        if (output.includes('Started flows')) return;
        assert.equal(current.exitCode, null, output);
        await delay(100);
      }
      assert.fail(output || 'Node-RED did not start');
    }
    const send = (body: Buffer = raw, overrides: Record<string, string> = {}) =>
      fetch(relay, { method: 'POST', headers: { ...headers, ...overrides }, body: Uint8Array.from(body), signal: AbortSignal.timeout(14000) });

    try {
      Object.assign(process.env, {
        SUPPORT_MONGODB_URI: mongo!, SUPPORT_MONGODB_DB: db.databaseName, SUPPORT_MAX_MONGODB_URI: '',
        SUPPORT_WEB_MONGODB_URI: '', SUPPORT_WEB_MONGODB_DB: db.databaseName, SUPPORT_C06_VIVA_DURABLE_ACK: 'true',
        SUPPORT_C06_VIVA_ISSUER: issuer, SUPPORT_INTEGRATION_TOKEN: integrationToken, SUPPORT_C06_VIVA_RELAY_TOKEN: relayToken,
        SUPPORT_MAX_OUTBOX_MODE: 'legacy'
      });
      await driver.connect();
      cup = await startCup();
      const names = (await cup.get(SupportPersistenceService).getRuntimeDiagnostics())
        .backends.find(backend => backend.enabled)!.collections;
      const receipts = db.collection('support_viva_callback_receipts_v1');
      const messages = db.collection(names.serviceMessages);
      const outbox = db.collection(names.outbox);
      await db.createCollection(receipts.collectionName);
      await db.collection(names.clients).insertOne({
        id: 'fixture-client', displayName: 'Fixture', authStatus: 'VERIFIED', phones: [phone], primaryPhone: phone,
        emails: [], identities: [{ connector: 'MAX_BOT', externalUserId: 'fixture-recipient', lastSeenAt: '2026-01-01' }]
      });
      await db.collection(names.dialogs).insertOne({
        id: 'fixture-dialog', clientId: 'fixture-client', stationId: 'fixture-station', stationName: 'Fixture',
        status: 'OPEN', connectors: ['MAX_BOT'], authStatus: 'VERIFIED', accessStationIds: ['fixture-station'],
        writeStationIds: ['fixture-station'], readOnlyStationIds: [], phones: [phone], emails: [],
        unreadCount: 0, pendingClientMessageIds: [], createdAt: '2026-01-01', updatedAt: '2026-01-01'
      });

      await cp(join(process.cwd(), 'test/fixtures/c06-notification.json'), join(dir, 'flows.json'));
      await writeFile(join(dir, 'settings.js'), 'module.exports = { uiHost: "127.0.0.1", uiPort: ' + nodeRedPort
        + ', httpAdminRoot: false, editorTheme: { palette: { editable: false } }, '
        + 'functionGlobalContext: { c06Crypto: require("node:crypto") } };\n');
      await startRelay();

      assert.equal((await send(raw, { 'x-viva-custody-token': integrationToken })).status, 403);
      assert.equal((await send(raw, { 'x-viva-original-issuer': 'forged' })).status, 400);
      assert.equal((await send(gzipSync(raw), { 'content-encoding': 'gzip' })).status, 400);
      assert.equal((await send()).status, 503);
      mode = 'redirect';
      assert.equal((await send()).status, 503);
      assert.equal(legacyCalls, 0);
      assert.equal(redirectCalls, 0);
      assert.equal(await receipts.countDocuments(), 0);
      t.diagnostic('Bad custody, incorrect issuer and compressed wire rejected. Old route and redirect caused no effects.');

      mode = 'active';
      const strictPath = (await cup.getUrl()) + '/api/support/viva-c06/events';
      const directHeaders = { 'content-type': 'application/json', 'x-integration-token': integrationToken };
      const direct = (h: Record<string, string>) => fetch(strictPath, { method: 'POST', headers: h, body: '{}' });
      assert.equal((await direct({ 'content-type': 'application/json' })).status, 403);
      assert.equal((await direct(directHeaders)).status, 403);
      process.env.SUPPORT_C06_VIVA_DURABLE_ACK = 'false';
      assert.equal((await send()).status, 503);
      process.env.SUPPORT_C06_VIVA_DURABLE_ACK = 'true';
      assert.equal(await receipts.countDocuments(), 0);
      assert.equal(await messages.countDocuments(), 0);
      assert.equal(await outbox.countDocuments(), 0);

      mode = 'drop';
      assert.equal((await send()).status, 503);
      const committed = await receipts.findOne({ wireSha256: digest }, { readConcern: 'majority' });
      assert.ok(committed);
      assert.equal(committed._id, receiptId);
      assert.equal(await messages.countDocuments(), 1);
      assert.equal(await outbox.countDocuments(), 1);
      t.diagnostic('HTTP response dropped after CUP returned. Primary majority read found the original receipt, message and outbox.');

      await cup.close();
      cup = undefined;
      mode = 'active';
      assert.equal((await send()).status, 503);
      await stopChild(child);
      await startRelay();
      cup = await startCup();
      const readOriginal = { 'x-viva-read-only': 'true' };
      const responses = await Promise.all([send(raw, readOriginal), send(raw, readOriginal)]);
      assert.equal((await send(raw, { ...readOriginal, 'idempotency-key': 'unknown-key' })).status, 503);
      for (const response of responses) {
        assert.equal(response.status, 200);
        assert.deepEqual(await response.json(), {
          state: 'STORED', receiptId, wireSha256: digest, messageId: committed.messageId,
          outboxId: committed.outboxId, delivery: 'HELD'
        });
      }
      assert.equal((await send(Buffer.concat([raw, Buffer.from(' ')]), readOriginal)).status, 409);
      assert.equal(await receipts.countDocuments(), 1);
      assert.equal(await messages.countDocuments(), 1);
      assert.equal(await outbox.countDocuments(), 1);
      t.diagnostic('CUP instance and Node-RED restarted. Two read-only lookups after a lost response returned the same IDs and no extra effects. Whitespace-only change returned 409.');

      const next = { 'idempotency-key': 'fixture-notification-during-mongo-outage' };
      await db.admin().command({ configureFailPoint: 'failCommand', mode: 'alwaysOn',
        data: { failCommands: ['find'], closeConnection: true } });
      try {
        assert.equal((await send(raw, next)).status, 503);
      } finally {
        await db.admin().command({ configureFailPoint: 'failCommand', mode: 'off' });
      }
      assert.equal(await receipts.countDocuments(), 1);
      assert.equal(await messages.countDocuments(), 1);
      assert.equal(await outbox.countDocuments(), 1);
      assert.equal((await send(raw, next)).status, 200);

      const legacy = await send(Buffer.from(JSON.stringify({ phone, notificationType: 'BOOKING', content: 'fixture' })),
        { 'idempotency-key': 'fixture-legacy-tg-notification' });
      assert.equal(legacy.status, 200);
      const legacyProjection = await legacy.json();
      assert.equal(legacyProjection.delivery, 'NOT_REQUESTED');
      assert.equal(legacyProjection.outboxId, undefined);
      assert.equal(await receipts.countDocuments(), 3);
      assert.equal(await messages.countDocuments(), 3);
      assert.equal(await outbox.countDocuments(), 2);
      assert.equal(legacyCalls + redirectCalls, 0);
      t.diagnostic('Mongo connection loss returned 503 and no partial writes. Same original succeeded after recovery. Legacy TG type only stored its CUP projection.');
    } finally {
      await stopChild(child);
      if (cup) await cup.close();
      front.closeAllConnections();
      await new Promise<void>(resolve => front.close(() => resolve()));
      await db.dropDatabase();
      await driver.close();
      await rm(dir, { recursive: true, force: true });
    }
  });
