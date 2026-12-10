import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import { createBroker, PORT } from './broker.mjs';
import { createRuntime, CUP_RELEASE, loadCupRuntime } from './runtime.mjs';
import { uuid } from './store.mjs';
import { createSocketVivaTokenSource, createVivaClient } from './viva-token.mjs';

async function start() {
  const base = process.env.CREDENTIALS_DIRECTORY;
  const runtime = process.env.LK_TEST_CUP_RUNTIME;
  const ownerId = process.env.LK_TEST_OWNER_ID;
  const studioId = process.env.LK_TEST_STUDIO_ID;
  const cupDbName = process.env.LK_TEST_CUP_DB;
  const vivaTokenMode = process.env.LK_TEST_VIVA_TOKEN_SOURCE ?? 'static';
  if (!base || !isAbsolute(base) || !runtime || !isAbsolute(runtime)
    || !uuid(ownerId) || !uuid(studioId) || !/^[A-Za-z0-9_-]{1,63}$/.test(cupDbName ?? '') || cupDbName === 'games'
    || !['static', 'node-red-relay'].includes(vivaTokenMode)) {
    throw new Error('INVALID_CONFIGURATION');
  }
  const manifest = JSON.parse(await readFile(join(runtime, 'runtime-manifest.json'), 'utf8'));
  if (manifest.sourceCommit !== CUP_RELEASE || manifest.configurationIncluded !== false) throw new Error('INVALID_CUP_RELEASE');

  // Credentials are loaded only by this process from its private systemd directory.
  const secret = async name => {
    const value = (await readFile(join(base, name), 'utf8')).trim();
    if (!value || /[\r\n]/.test(value)) throw new Error('INVALID_CREDENTIAL');
    return value;
  };
  const names = ['lk-mongo-uri', 'cup-mongo-uri', 'broker-token', 'cup-quote-token', 'cup-hash-pepper'];
  if (vivaTokenMode === 'static') names.push('viva-read-token');
  const [lkMongo, cupMongo, brokerToken, quoteToken, hashPepper, vivaReadToken] = await Promise.all(names.map(secret));
  const accessKeys = [brokerToken, quoteToken, hashPepper, ...(vivaReadToken ? [vivaReadToken] : [])];
  if ([brokerToken, quoteToken, hashPepper].some(value => value.length < 32)
    || new Set(accessKeys).size !== accessKeys.length
    || [lkMongo, cupMongo].some(uri => !/^mongodb(?:\+srv)?:\/\//.test(uri))) throw new Error('INVALID_CREDENTIAL');
  if (process.env.MONGODB_URI || process.env.SUBSCRIPTIONS_MONGODB_URI
    || process.env.SUBSCRIPTIONS_RUNTIME_CONTEXT_INTEGRATION_TOKEN || process.env.VIVA_ADMIN_USERNAME
    || process.env.VIVA_ADMIN_PASSWORD || process.env.LK_IDENTITY_KEYCLOAK_ISSUER
    || process.env.LK_IDENTITY_KEYCLOAK_JWKS_URL || process.env.LK_IDENTITY_LEGACY_KEYCLOAK_ISSUER
    || process.env.LK_IDENTITY_LEGACY_KEYCLOAK_JWKS_URL) throw new Error('INHERITED_CREDENTIAL_OR_ENDPOINT');

  const tenantId = 'iSkq6G';
  Object.assign(process.env, {
    LK_IDENTITY_EXPECTED_TENANT_KEY: tenantId,
    SUBSCRIPTIONS_RUNTIME_TENANT_ID: tenantId,
    SUBSCRIPTIONS_RUNTIME_CONTEXT_ENABLED: 'false',
    SUBSCRIPTIONS_RESIDENCY_SYNC_ENABLED: 'false',
    SUBSCRIPTIONS_RESIDENCY_QUOTE_CONTEXT_ENABLED: 'true',
    SUBSCRIPTIONS_RESIDENCY_QUOTE_CONTEXT_TOKEN: quoteToken,
    SUBSCRIPTIONS_RESIDENCY_QUOTE_CONTEXT_VIVA_CLIENT_ID: ownerId,
    SUBSCRIPTIONS_RESIDENCY_QUOTE_CONTEXT_STUDIO_ID: studioId,
    SUBSCRIPTIONS_RUNTIME_HASH_PEPPER: hashPepper,
    VIVA_ADMIN_API_BASE_URL: 'https://api.vivacrm.ru',
    VIVA_ADMIN_API_TOKEN: vivaReadToken ?? ''
  });

  const modules = loadCupRuntime(runtime);
  const options = { maxPoolSize: 4, connectTimeoutMS: 3000, serverSelectionTimeoutMS: 3000, retryReads: false, retryWrites: false };
  const lkMongoClient = new modules.MongoClient(lkMongo, options);
  const cupMongoClient = new modules.MongoClient(cupMongo, options);
  const clients = [lkMongoClient, cupMongoClient];
  const closeClients = () => Promise.allSettled(clients.map(client => client.close()));
  try {
    await Promise.all(clients.map(client => client.connect()));
    const identity = new modules.SubscriptionRuntimeContextService(new modules.LkIdentityService(), null);
    // No Nest bootstrap and no Viva module lifecycle hooks are installed.
    const readToken = vivaTokenMode === 'node-red-relay' ? createSocketVivaTokenSource() : undefined;
    const viva = createVivaClient(modules.VivaAdminService, readToken);
    const runtimeHandlers = createRuntime({
      modules, lkDb: lkMongoClient.db('games'), cupDb: cupMongoClient.db(cupDbName),
      tenantId, ownerId, quoteToken, identity, viva
    });
    const server = createBroker({
      token: brokerToken, ...runtimeHandlers,
      observe: ({ stage, status }) => process.stdout.write(JSON.stringify({ stage, status }) + '\n')
    });
    const listening = once(server, 'listening');
    server.listen(PORT, '127.0.0.1');
    await listening;
    for (const signal of ['SIGINT', 'SIGTERM']) {
      process.once(signal, () => {
        server.close(() => { void closeClients(); });
      });
    }
  } catch (error) {
    await closeClients();
    throw error;
  }
}

start().catch(() => {
  // Raw driver errors can contain infrastructure and connection information.
  process.stderr.write('LK_TEST_BROKER_START_FAILED\n');
  process.exitCode = 1;
});
