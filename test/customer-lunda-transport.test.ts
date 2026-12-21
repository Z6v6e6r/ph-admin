import * as assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID, X509Certificate } from 'node:crypto';
import { test } from 'node:test';
import { createServer } from 'node:tls';
import { createLundaTransport } from '../src/customers/lunda-transport';

function identity(label: string) {
  const bundle = execFileSync('openssl', ['req', '-new', '-x509', '-newkey', 'ec', '-pkeyopt',
    'ec_paramgen_curve:prime256v1', '-nodes', '-days', '1', '-subj', '/CN=' + label,
    '-addext', 'subjectAltName=DNS:' + label, '-keyout', '-', '-out', '-'],
    { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
  const cert = bundle.match(/-----BEGIN CERTIFICATE-----[^]+?-----END CERTIFICATE-----/)![0];
  const key = bundle.replace(cert, '');
  return { cert, key, pin: new X509Certificate(cert).fingerprint256.replaceAll(':', '').toLowerCase() };
}
const scope = { tenant: randomUUID(), station: randomUUID(), account: randomUUID() };
const signal = () => new AbortController().signal;
const cursor = '2026-03-01T04:05:06.000001Z';
const signature = 'a'.repeat(86);

test('one pinned TLS peer, scoped commands, strict bounded replies and no blind retry', async () => {
  const client = identity('test-client'), service = identity('test-service');
  const requests: Record<string, string>[] = [];
  let reply = (nonce: string): string => JSON.stringify({ nonce, data: cursor }) + '\n';
  const server = createServer({ cert: service.cert, key: service.key, ca: client.cert, rejectUnauthorized: true,
    minVersion: 'TLSv1.3', requestCert: true, ALPNProtocols: ['cup-lunda-import/1'] }, socket => {
    socket.on('error', () => socket.destroy());
    let bytes = '';
    socket.on('data', chunk => {
      bytes += chunk.toString('utf8');
      if (!bytes.endsWith('\n')) return;
      const request = JSON.parse(bytes);
      requests.push(request);
      const answer = reply(request.nonce);
      if (answer) socket.end(answer);
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  try {
    const address = server.address();
    assert.ok(address && typeof address !== 'string');
    const config = { ...scope, host: '127.0.0.1', port: address.port, serverName: 'test-service',
      ca: service.cert, key: client.key, cert: client.cert, peer: service.pin, timeoutMs: 1200 };
    const t = createLundaTransport(config);
    assert.deepEqual(Object.keys(t).sort(), ['readCursor', 'receive']);
    assert.throws(() => createLundaTransport({ ...config, host: 'https://not-a-host' }), /TRANSPORT/);
    await assert.rejects(createLundaTransport({ ...config, peer: client.pin }).readCursor(signal()), /TRANSPORT/);
    await assert.rejects(createLundaTransport({ ...config, serverName: 'wrong-name' }).readCursor(signal()), /TRANSPORT/);
    await assert.rejects(t.readCursor(AbortSignal.abort()), /TRANSPORT/);
    await assert.rejects(t.receive('x'.repeat(131073), signature, signal()), /INVALID/);
    await assert.rejects(t.receive('{}', 'bad', signal()), /INVALID/);
    assert.equal(requests.length, 0);
    assert.equal(await t.readCursor(signal()), cursor);
    assert.deepEqual(requests[0], { ...scope, nonce: requests[0].nonce, action: 'cursor' });
    const data = { replayed: false, applied: 1, duplicate: 0, stale: 0 };
    reply = nonce => JSON.stringify({ nonce, data }) + '\n';
    assert.deepEqual(await t.receive('{}', signature, signal()), data);
    assert.equal(Buffer.from(requests[1].body, 'base64url').toString('utf8'), '{}');
    reply = nonce => JSON.stringify({ nonce, error: 'CONFLICT' }) + '\n';
    await assert.rejects(t.receive('{}', signature, signal()), /CURSOR_CONFLICT/);
    reply = nonce => JSON.stringify({ nonce, error: 'DENIED' }) + '\n';
    await assert.rejects(t.readCursor(signal()), /CURSOR_DENIED/);
    for (const bad of [() => 'x'.repeat(1025), () => 'PRIVATE_FAILURE\n',
      (nonce: string) => JSON.stringify({ nonce, data, extra: true }) + '\n',
      () => JSON.stringify({ nonce: randomUUID(), data }) + '\n',
      (nonce: string) => JSON.stringify({ nonce, data: { ...data, replayed: true } }) + '\n',
      (nonce: string) => JSON.stringify({ nonce, data }) + '\n{}\n']) {
      reply = bad;
      const count: number = requests.length;
      await assert.rejects(t.receive('{}', signature, signal()), /^Error: CUSTOMER_LUNDA_TRANSPORT$/);
      assert.equal(requests.length, count + 1);
    }
    reply = () => '';
    await assert.rejects(createLundaTransport({ ...config, timeoutMs: 80 }).readCursor(signal()), /TRANSPORT/);
    await assert.rejects(t.readCursor(AbortSignal.timeout(80)), /TRANSPORT/);
  } finally { await new Promise<void>(resolve => server.close(() => resolve())); }
});
