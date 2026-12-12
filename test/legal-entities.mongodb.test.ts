import 'reflect-metadata';
import * as assert from 'node:assert/strict';
import { createDecipheriv, generateKeyPairSync, randomBytes, randomUUID } from 'node:crypto';
import { MongoClient } from 'mongodb';
import { lstat, writeFile } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import { createApplication } from '../src/bootstrap';
import { AuthPersistenceService } from '../src/auth/auth-persistence.service';
import { Role } from '../src/common/rbac/role.enum';
import { giftTestProfile } from '../src/legal-entities/gift-test-profile-export';
import type { LegalEntity } from '../src/legal-entities/legal-entities.model';

async function main() {
  const uri = process.env.LEGAL_ENTITIES_TEST_MONGODB_URI;
  if (!uri || !/^mongodb:\/\/127\.0\.0\.1:[1-9][0-9]{0,4}$/.test(uri)) {
    throw new Error('LEGAL_ENTITIES_TEST_MONGODB_URI must point to an isolated loopback MongoDB.');
  }
  const database = 'cup_legal_entities_test_' + randomUUID().replace(/-/g, '');
  const key = randomBytes(32);
  const credentials = [
    { id: 'fixture-global', login: 'fixture_global', password: 'LocalFixturePassword1', roleIds: ['SUPER_ADMIN'], stationIds: [] },
    { id: 'fixture-scoped', login: 'fixture_scoped', password: 'LocalFixturePassword2', roleIds: ['SUPER_ADMIN'], stationIds: ['fixture-station'] }
  ];
  Object.assign(process.env, {
    NODE_ENV: 'test', MONGODB_URI: uri, MONGODB_DB: database, ADMIN_AUTH_MONGODB_DB: database,
    LEGAL_ENTITIES_MONGODB_DB: database, LEGAL_ENTITIES_CREDENTIAL_KEY: key.toString('base64'),
    ADMIN_AUTH_ENABLED: 'true', ADMIN_AUTH_SECRET: randomBytes(32).toString('hex'),
    ADMIN_AUTH_USERS_JSON: JSON.stringify(credentials)
  });
  const app = await createApplication();
  const mongo = new MongoClient(uri);
  try {
    const since = new Date(0).toISOString();
    await app.get(AuthPersistenceService).seedRoles([{
      id: Role.SUPER_ADMIN, name: 'Фикстура суперадминистратора', permissions: ['*'],
      stationIds: [], isSystem: true, createdAt: since, updatedAt: since
    }]);
    await app.listen(0, '127.0.0.1');
    const base = await app.getUrl();
    const prefix = '/api/legal-entities';
    const inn = '9900000017';
    const entityPath = prefix + '/' + inn;
    const snapshot = async () => {
      const row = await mongo.db(database).collection<LegalEntity>('legal_entities').findOne({ _id: inn });
      assert.ok(row);
      return row;
    };
    const fixturePassword = 'synthetic-bank-password';
    const cashboxSecret = 'synthetic-kassa-secret';
    async function login(index: number) {
      const account = credentials[index];
      const response = await fetch(base + '/api/auth/login', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ login: account.login, password: account.password })
      });
      assert.equal(response.status, 201);
      const cookie = response.headers.get('set-cookie')?.split(';')[0];
      assert.ok(cookie);
      return cookie;
    }
    const root = await login(0);
    const scoped = await login(1);
    const send = (path: string, method: string, cookie: string, body?: unknown, origin = base) =>
      fetch(base + path, {
        method,
        headers: { Cookie: cookie, Origin: origin, ...(body ? { 'Content-Type': 'application/json' } : {}) },
        body: body ? JSON.stringify(body) : undefined
      });
    assert.equal((await fetch(base + prefix, { headers: { 'x-user-id': 'fake', 'x-user-role': 'SUPER_ADMIN' } })).status, 401);
    assert.equal((await send(prefix, 'GET', scoped)).status, 403);
    const allowed = await send(prefix, 'GET', root);
    assert.equal(allowed.status, 200, await allowed.text());

    assert.equal((await send(prefix, 'GET', root, undefined, 'https://other.invalid')).status, 403);
    assert.equal((await send(prefix, 'POST', root, { inn, legalName: 'Фикстура' }, 'https://other.invalid')).status, 403);
    const invalid = await send(prefix, 'POST', root, { inn: '9900000015', legalName: 'Фикстура' });
    assert.equal(invalid.status, 400, await invalid.text());

    const creates = await Promise.all([1, 2].map(() => send(prefix, 'POST', root, { inn, legalName: 'Фикстура', ofdName: 'ОФД юрлица', taxation: 'usn_income', vat: 'none' })));
    assert.deepEqual(creates.map(result => result.status).sort(), [201, 409]);
    const created = await creates.find(result => result.status === 201)!.json();
    assert.equal(created.revision, 1);
    assert.equal(created.ofdName, 'ОФД юрлица');
    const alfaPath = entityPath + '/connections/alfa/test';
    const alfa = {
      revision: 1, account: 'fixture-alfa-uat', route: 'direct', cashboxAccount: 'fixture-cashbox',
      ofdName: 'Тестовый ОФД', ofdContract: 'SYNTHETIC', fiscalFormat: '1.2',
      credentials: { bankPassword: fixturePassword, cashboxSecret }
    };
    const tbankPath = entityPath + '/connections/tbank/test';
    assert.equal((await send(tbankPath, 'PUT', root, { revision: 1, account: 'fixture-production', route: 'bank' })).status, 400);
    assert.equal((await send(alfaPath, 'PUT', root, { ...alfa, route: 'bank' })).status, 400);

    delete process.env.LEGAL_ENTITIES_CREDENTIAL_KEY;
    assert.equal((await send(alfaPath, 'PUT', root, alfa)).status, 503);
    process.env.LEGAL_ENTITIES_CREDENTIAL_KEY = key.toString('base64');
    const saves = await Promise.all([1, 2].map(() => send(alfaPath, 'PUT', root, alfa)));
    assert.deepEqual(saves.map(result => result.status).sort(), [200, 409]);
    const updated = saves.find(result => result.status === 200)!;
    assert.match(updated.headers.get('Cache-Control') ?? '', /no-store/);
    const result = await updated.text();
    assert.doesNotMatch(result, /synthetic-(bank|kassa)|ciphertext|keyId/);
    assert.deepEqual(JSON.parse(result).connections.alfa_test.savedCredentials, ['bankPassword', 'cashboxSecret']);
    const stored = await mongo.db(database).collection<{ _id: string }>('legal_entities').findOne({ _id: inn });
    assert.ok(stored);
    assert.doesNotMatch(JSON.stringify(stored), /synthetic-(bank|kassa)/);
    const sealed = (stored as any).connections.alfa_test.credentials.cashboxSecret;
    function open(slot: string) {
      const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(sealed.iv, 'base64'));
      decipher.setAuthTag(Buffer.from(sealed.tag, 'base64'));
      decipher.setAAD(Buffer.from(JSON.stringify(['cup-legal-entities', 1, inn, slot, 'cashboxSecret'])));
      return Buffer.concat([decipher.update(Buffer.from(sealed.ciphertext, 'base64')), decipher.final()]).toString('utf8');
    }
    assert.equal(open('alfa_test'), cashboxSecret);
    assert.throws(() => open('alfa_production'));

    const alfaDirectProfile = giftTestProfile(await snapshot(), 'alfa', 'direct', key);
    const tbank = { revision: 2, account: 'fixtureDEMO', route: 'bank', cashboxAccount: 'test-group', fiscalFormat: '1.2', credentials: { bankPassword: fixturePassword } };
    assert.equal((await send(tbankPath, 'PUT', root, tbank)).status, 200);
    const productionPath = entityPath + '/connections/tbank/production';
    assert.equal((await send(productionPath, 'PUT', root, { revision: 3, route: 'unconfigured', ofdName: 'Отдельный ОФД' })).status, 200);

    const { credentials: _fixtureSecrets, ...alfaMetadata } = alfa;
    const switched = await send(alfaPath, 'PUT', root, { ...alfaMetadata, revision: 4, route: 'bank', cashboxAccount: '' });
    assert.equal(switched.status, 200);
    assert.deepEqual((await switched.json()).connections.alfa_test.savedCredentials, ['bankPassword']);
    const bankSnapshot = await snapshot();
    const bankProfiles = [
      giftTestProfile(bankSnapshot, 'alfa', 'bank', key),
      giftTestProfile(bankSnapshot, 'tbank', 'bank', key)
    ];
    assert.throws(() => giftTestProfile(bankSnapshot, 'alfa', 'direct', key));
    assert.throws(() => giftTestProfile(bankSnapshot, 'tbank', 'bank', Buffer.alloc(32)));
    const signingKey = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({
      format: 'pem', type: 'pkcs8'
    }).toString();
    const direct = {
      revision: 5, account: 'fixtureDEMO', route: 'direct', cashboxAccount: 'direct-test-group',
      ofdName: 'Тестовый ОФД', fiscalFormat: '1.2',
      credentials: {
        clientCertificate: 'synthetic-tls-certificate', clientKey: 'synthetic-tls-key', signingKey
      }
    };
    const directResult = await send(tbankPath, 'PUT', root, direct);
    assert.equal(directResult.status, 200);
    assert.deepEqual((await directResult.json()).connections.tbank_test.savedCredentials, ['bankPassword', 'clientCertificate', 'clientKey', 'signingKey']);
    const directProfiles = [alfaDirectProfile, giftTestProfile(await snapshot(), 'tbank', 'direct', key)];
    const snapshotDirectory = process.env.LEGAL_ENTITIES_TEST_EXPORT_DIRECTORY;
    if (snapshotDirectory) {
      assert.ok(isAbsolute(snapshotDirectory));
      const directory = await lstat(snapshotDirectory);
      assert.ok(directory.isDirectory() && directory.uid === process.getuid?.() && (directory.mode & 0o077) === 0);
      for (const [mode, profiles] of [['bank', bankProfiles], ['direct', directProfiles]] as const) {
        await writeFile(join(snapshotDirectory, mode + '.json'), JSON.stringify({ version: 1, profiles }),
          { mode: 0o600, flag: 'wx' });
      }
    }
    const { credentials: _directSecrets, ...directMetadata } = direct;
    const cleared = await send(tbankPath, 'PUT', root, { ...directMetadata, revision: 6, clearCredentials: ['signingKey'] });
    assert.equal(cleared.status, 200);
    assert.deepEqual((await cleared.json()).connections.tbank_test.savedCredentials, ['bankPassword', 'clientCertificate', 'clientKey']);

    const detail = await send(entityPath, 'GET', root);
    assert.equal(detail.status, 200);
    const view = await detail.json();
    assert.equal(view.revision, 7);
    assert.equal(view.connections.tbank_test.cashboxAccount, 'direct-test-group');
    assert.equal(view.connections.tbank_production.ofdName, 'Отдельный ОФД');
    assert.deepEqual((await (await send(prefix, 'GET', root)).json()).entities, [{ inn, legalName: 'Фикстура' }]);
    await mongo.db(database).collection('admin_users').updateOne({ id: 'fixture-global' }, { $set: { stationIds: ['fixture-station'] } });
    assert.equal((await send(prefix, 'GET', root)).status, 403);
    assert.equal((await send(alfaPath, 'PUT', root, { ...alfa, revision: 7 })).status, 403);
    console.log('Legal entities: HTTP auth, Mongo uniqueness/CAS, encrypted write-only secrets, route isolation and OFD-only settings passed.');
  } finally {
    await app.close();
    await mongo.db(database).dropDatabase();
    await mongo.close();
    key.fill(0);
  }
}

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
