import { strict as assert } from 'node:assert';
import { webcrypto } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';

test('station operator retries retain only their own command key until acknowledged', async () => {
  const panel = readFileSync(new URL('../client-sdk/phab-admin-panel.js', import.meta.url), 'utf8');
  const source = panel.slice(panel.indexOf('  function createApi(cfg)'), panel.indexOf('  function createNotificationAdminApi(cfg)'));
  const commands = [];
  const storage = new Map();
  const sessionStorage = { getItem: key => storage.get(key), setItem: (key, value) => storage.set(key, value),
    removeItem: key => storage.delete(key) };
  const createApi = runInNewContext(source + '\ncreateApi', {
    TextEncoder, window: { crypto: webcrypto, sessionStorage },
    fetch: async (path, options) => {
      commands.push(options.headers['Idempotency-Key']);
      if (commands.length === 1) throw new Error('lost acknowledgement');
      return new Response('{}', { headers: { 'Content-Type': 'application/json' } });
    }
  });
  const reload = () => createApi({ userId: 'staff', roles: [], stationIds: [], connectorRoutes: [], apiBaseUrl: '' });
  let api = reload();
  await assert.rejects(api.sendLegacyMessage('lk2-A', 'hello', []), /lost acknowledgement/);
  assert.equal(storage.size, 1);
  assert.ok(!JSON.stringify([...storage]).includes('hello'));
  api = reload();
  await api.sendLegacyMessage('lk2-B', 'hello', []);
  await api.sendLegacyMessage('lk2-A', 'hello', []);
  await api.sendMessage('lk2-A', 'hello', []);
  await api.sendLegacyMessage('legacy', 'hello', []);
  assert.equal(storage.size, 0);
  assert.ok(commands[0]);
  assert.equal(commands[0], commands[2]);
  assert.notEqual(commands[0], commands[1]);
  assert.notEqual(commands[0], commands[3]);
  assert.equal(commands[4], undefined);
});
