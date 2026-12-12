import 'reflect-metadata';
import { strict as assert } from 'node:assert';
import { chmod, lstat, mkdir, mkdtemp, realpath, rm } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { Agent, request, Server } from 'node:http';
import { AddressInfo } from 'node:net';
import { EventEmitter, once } from 'node:events';
import { json, Request, Response } from 'express';
import { join } from 'node:path';
import { test } from 'node:test';
import { Controller, ExecutionContext, Get, Headers, Module, Post } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { Subject } from 'rxjs';
import { ReleaseDrain } from '../src/common/release-drain';

function latch() {
  let open!: () => void;
  const promise = new Promise<void>((resolve) => { open = resolve; });
  return { promise, open };
}

async function openAdmission(drain: ReleaseDrain, path: string): Promise<void> {
  drain.ready();
  const standby = await control(path, 'GET', '/status');
  assert.equal(standby.body.phase, 'standby');
  const opened = await control(path, 'POST', '/open', standby.version);
  assert.equal(opened.status, 200);
  assert.equal(opened.body.phase, 'open');
}

async function privateDirectory(): Promise<string> {
  return mkdtemp(join(await realpath('/tmp'), 'cup-drain-'));
}

function listenLocal(server: Server): URL {
  return new URL(`http://127.0.0.1:${(server.address() as AddressInfo).port}`);
}

function control(socketPath: string, method: string, path: string, version?: string, payload?: string) {
  return new Promise<{
    status: number | undefined;
    version: string | undefined;
    body: { pid: number; generation: string; phase: string; active: number };
  }>((resolve, reject) => {
    const req = request({
      socketPath,
      method,
      path,
      headers: {
        ...(version === undefined ? {} : { 'If-Match': version }),
        ...(payload === undefined ? {} : { 'Content-Length': Buffer.byteLength(payload) })
      }
    }, (response) => {
      let body = '';
      response.setEncoding('utf8');
      response.on('data', (chunk) => { body += chunk; });
      response.on('error', reject);
      response.on('end', () => resolve({
        status: response.statusCode,
        version: response.headers.etag,
        body: JSON.parse(body)
      }));
    });
    req.on('error', reject);
    req.end(payload);
  });
}

test('drain waits for disconnected POST and mutating GET before the release can seal', async () => {
  const drain = new ReleaseDrain();
  const directory = await privateDirectory();
  const { path, server: controlServer } = await drain.listen(directory);
  const postStarted = latch();
  const getStarted = latch();
  const partialAdmitted = latch();
  const postDone = latch();
  const getDone = latch();
  const settledKeys: string[] = [];
  const keepAlive = new Agent({ keepAlive: true, maxSockets: 1 });

  @Controller('tournaments')
  class FixtureController {
    @Post('checkout/reconcile')
    async reconcile(@Headers('idempotency-key') key: string) {
      postStarted.open();
      await postDone.promise;
      settledKeys.push(key);
      return { complete: true };
    }

    @Get('public/fixture/join')
    async join() {
      getStarted.open();
      await getDone.promise;
      settledKeys.push('provider-return');
      return { complete: true };
    }
  }

  @Module({ controllers: [FixtureController] })
  class FixtureModule {}

  const app = await NestFactory.create(FixtureModule, { logger: false, abortOnError: false });
  try {
    const starting = await control(path, 'GET', '/status');
    assert.equal(starting.body.phase, 'starting');
    assert.equal((await control(path, 'POST', '/seal', starting.version)).status, 409);
    app.setGlobalPrefix('api');
    app.enableCors({ origin: true });
    app.use(drain.admit);
    app.use((req: Request, _response: Response, next: () => void) => {
      if (req.header('x-fixture-partial') === 'yes') partialAdmitted.open();
      next();
    });
    app.use(json());
    app.useGlobalInterceptors(drain);
    await app.listen(0, '127.0.0.1');
    await openAdmission(drain, path);
    const base = listenLocal(app.getHttpServer());
    // Control must stay on the private socket.
    assert.equal((await fetch(new URL('/status', base))).status, 404);

    const post = request(new URL('/api/tournaments/checkout/reconcile', base), {
      method: 'POST',
      headers: { 'Idempotency-Key': 'original-test-key' }
    });
    post.on('error', () => undefined);
    post.end();
    await postStarted.promise;
    post.destroy();
    const get = fetch(new URL('/api/tournaments/public/fixture/join?paymentsuccess=true', base));
    await getStarted.promise;

    const partial = request(new URL('/api/tournaments/checkout/reconcile', base), {
      method: 'POST',
      agent: keepAlive,
      headers: { 'Content-Type': 'application/json', 'Content-Length': 2, 'x-fixture-partial': 'yes' }
    });
    const partialResult = once(partial, 'response');
    partial.write('{');
    await partialAdmitted.promise;

    const first = await control(path, 'GET', '/status');
    assert.equal(first.status, 200);
    assert.deepEqual(first.body, { pid: process.pid, generation: first.body.generation, phase: 'open', active: 3 });
    assert.equal((await control(path, 'POST', '/drain')).status, 412);
    assert.equal((await control(path, 'POST', '/drain', first.version, '{}')).status, 400);
    const draining = await control(path, 'POST', '/drain', first.version);
    assert.equal(draining.status, 200);
    assert.equal(draining.body.phase, 'draining');
    assert.equal((await control(path, 'POST', '/resume', first.version)).status, 412);
    assert.equal((await control(path, 'POST', '/seal', draining.version)).status, 409);

    const blocked = await fetch(new URL('/api/tournaments/checkout/reconcile', base), {
      method: 'POST',
      headers: { 'Idempotency-Key': 'another-test-key', Origin: 'https://fixture.invalid' }
    });
    assert.equal(blocked.status, 503);
    assert.equal(blocked.headers.get('access-control-allow-origin'), 'https://fixture.invalid');
    assert.equal((await blocked.json()).code, 'RELEASE_DRAINING');

    partial.end('!');
    const [invalidBody] = await partialResult;
    const invalidBodyEnded = once(invalidBody, 'end');
    invalidBody.resume();
    await invalidBodyEnded;
    assert.equal(invalidBody.statusCode, 400);

    const reuse = request(new URL('/api/tournaments/public/fixture/join?paymentsuccess=true', base), {
      agent: keepAlive
    });
    const reuseResult = once(reuse, 'response');
    reuse.end();
    const [onOldConnection] = await reuseResult;
    onOldConnection.resume();
    assert.equal(reuse.reusedSocket, true);
    assert.equal(onOldConnection.statusCode, 503);

    getDone.open();
    assert.equal((await get).status, 200);
    assert.equal((await control(path, 'GET', '/status')).body.active, 1);
    assert.equal((await control(path, 'POST', '/seal', draining.version)).status, 409);

    postDone.open();
    const sealed = await control(path, 'POST', '/seal', draining.version);
    assert.equal(sealed.status, 200);
    assert.equal(sealed.body.phase, 'sealed');
    assert.equal(sealed.body.active, 0);
    assert.equal((await control(path, 'POST', '/resume', sealed.version)).status, 409);
    assert.deepEqual(settledKeys, ['provider-return', 'original-test-key']);
  } finally {
    postDone.open();
    getDone.open();
    keepAlive.destroy();
    await app.close();
    await new Promise<void>((resolve) => controlServer.close(() => resolve()));
    await rm(directory, { recursive: true });
  }
});

test('observer unsubscribe keeps a handler active until its actual error, and a timed-out drain can resume', async () => {
  const drain = new ReleaseDrain();
  const directory = await privateDirectory();
  const { path, server } = await drain.listen(directory);
  await openAdmission(drain, path);
  try {
    const handler = new Subject<string>();
    const request = {} as Request;
    const response = new EventEmitter();
    drain.admit(request, response as Response, () => undefined);
    const ctx = {
      getType: () => 'http',
      switchToHttp: () => ({ getRequest: () => request })
    } as ExecutionContext;
    const subscription = drain.intercept(ctx, { handle: () => handler }).subscribe();
    subscription.unsubscribe();
    response.emit('close');

    const opened = await control(path, 'GET', '/status');
    assert.equal(opened.body.active, 1);
    const draining = await control(path, 'POST', '/drain', opened.version);
    assert.equal((await control(path, 'POST', '/seal', draining.version)).status, 409);
    const resumed = await control(path, 'POST', '/resume', draining.version);
    assert.equal(resumed.body.phase, 'open');
    assert.equal((await control(path, 'POST', '/drain', draining.version)).status, 412);

    handler.error(new Error('synthetic provider failure'));
    assert.equal((await control(path, 'GET', '/status')).body.active, 0);
  } finally {
    const closed = once(server, 'close');
    server.close();
    await closed;
    await rm(directory, { recursive: true });
  }
});

test('control refuses a shared directory and will not replace another generation socket', async () => {
  const base = await privateDirectory();
  const drain = new ReleaseDrain();
  const { path, server } = await drain.listen(base);
  await openAdmission(drain, path);
  try {
    const shared = join(base, 'shared');
    await mkdir(shared, { mode: 0o755 });
    await chmod(shared, 0o777);
    await assert.rejects(new ReleaseDrain().listen(shared), /DIRECTORY_NOT_PRIVATE/);
    const nested = join(shared, 'private');
    await mkdir(nested, { mode: 0o700 });
    await assert.rejects(new ReleaseDrain().listen(nested), /ANCESTOR_NOT_TRUSTED/);
    await assert.rejects(drain.listen(base), { code: 'EADDRINUSE' });
    const status = await control(path, 'GET', '/status');
    assert.equal(status.status, 200);
    assert.equal(status.body.phase, 'open');
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(base, { recursive: true });
  }
});

test('abrupt old process exit leaves a new socket bind and admission closed', async () => {
  const directory = await privateDirectory();
  const child = spawn(process.execPath, ['-r', 'ts-node/register', '-e', `
    const { ReleaseDrain } = require('./src/common/release-drain');
    new ReleaseDrain().listen(process.argv[1]).then(({path}) => console.log(path));
  `, directory], { stdio: ['ignore', 'pipe', 'inherit'] });
  const closed = once(child, 'close');
  let successor: Server | undefined;
  try {
    const [pathData] = await once(child.stdout, 'data');
    const oldPath = String(pathData).trim();
    const old = await control(oldPath, 'GET', '/status');
    assert.equal(old.body.pid, child.pid);
    child.kill('SIGTERM');
    const [, signal] = await closed;
    assert.equal(signal, 'SIGTERM');
    assert.ok((await lstat(oldPath)).isSocket());

    const newDrain = new ReleaseDrain();
    const next = await newDrain.listen(directory);
    successor = next.server;
    assert.notEqual(next.path, oldPath);
    newDrain.ready();
    const fresh = await control(next.path, 'GET', '/status');
    assert.equal(fresh.body.phase, 'standby');
    assert.equal((await control(next.path, 'POST', '/open', old.version)).status, 412);
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM');
    await closed;
    if (successor) await new Promise<void>((resolve) => successor?.close(() => resolve()));
    await rm(directory, { recursive: true });
  }
});
