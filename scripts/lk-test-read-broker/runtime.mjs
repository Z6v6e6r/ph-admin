import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { createCupDb, createLkReader } from './store.mjs';

export const CUP_RELEASE = '525048060776addcac57f9f53772dcdf41114e25';

export function loadCupRuntime(runtimeDirectory) {
  const require = createRequire(resolve(runtimeDirectory, 'package.json'));
  require('reflect-metadata');
  return {
    MongoClient: require('mongodb').MongoClient,
    LkIdentityService: require('./dist/lk-identity/lk-identity.service.js').LkIdentityService,
    VivaAdminService: require('./dist/integrations/viva/viva-admin.service.js').VivaAdminService,
    ResidencyObservationRepository: require('./dist/subscriptions/residency-observation.repository.js').ResidencyObservationRepository,
    ResidencyQuoteContextService: require('./dist/subscriptions/residency-quote-context.service.js').ResidencyQuoteContextService,
    SubscriptionRuntimeContextService: require('./dist/subscriptions/subscription-runtime-context.service.js').SubscriptionRuntimeContextService
  };
}

export function createRuntime({ modules, lkDb, cupDb, tenantId, ownerId, quoteToken, identity, viva }) {
  const { ResidencyObservationRepository, ResidencyQuoteContextService } = modules;
  const guardedCup = createCupDb(cupDb, { tenantId, ownerId });
  class ReadRepository extends ResidencyObservationRepository {
    async connect() {
      // The broker owns the Mongo connection. No direct connection or DDL here.
    }
    database() { return guardedCup; }
  }
  const readContext = new ResidencyQuoteContextService(identity, new ReadRepository(), viva);
  return {
    authorizeLk: async authorization => {
      const actor = await identity.authorizeResidencyQuote(authorization, quoteToken);
      if (actor.tenantId !== tenantId || actor.providerClientId !== ownerId) {
        throw Object.assign(new Error('PILOT_OWNER_REQUIRED'), { status: 403 });
      }
    },
    findLk: createLkReader(lkDb, { tenantId, ownerId }),
    readCup: (authorization, dto) => readContext.read(authorization, quoteToken, dto)
  };
}
