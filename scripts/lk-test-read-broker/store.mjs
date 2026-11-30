export const uuid = value => typeof value === 'string'
  && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value);
const id = value => typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9._:-]{2,199}$/.test(value);
const identityCollection = 'lk_subscription_product_identity';
const opsCollection = 'lk_subscription_daily_booking_ops';
const residencyProduct = '4037a3a3-e551-4f9a-a9db-1410e46b8635';
const metadataFields = { _id: 1, kind: 1, tenantKey: 1, actorClientId: 1, subscriptionId: 1, productId: 1, invalid: 1 };
const catalogFields = { _id: 1, kind: 1, tenantKey: 1, productId: 1, name: 1 };
const operationFields = {
  _id: 0, actorClientId: 1, tenantKey: 1, serviceDate: 1, clientSubscriptionId: 1,
  state: 1, category: 1, updatedAt: 1, bookingId: 1, upstreamBookingId: 1, exerciseId: 1,
  'lk1.rule.productId': 1, 'lk1.target.category': 1, 'lk1.target.proTraining': 1,
  'lk1.target.directionId': 1, 'lk1.target.durationMinutes': 1, 'lk1.visitJob': 1,
  'lk1.target.direction': 1, 'lk1.target.exerciseDirection': 1, 'lk1.target.exerciseDirectionId': 1,
  'lk1.target.directionName': 1, 'lk1.target.title': 1, 'lk1.target.name': 1,
  'lk1.decision.subscriptionVisitCount': 1, 'lk1.decision.benefit.finalPriceMinor': 1,
  'lk1.decision.gameMinutes': 1, 'lk1.decision.courtMinutes': 1
};
export const exactKeys = (value, keys) => value !== null && typeof value === 'object' && !Array.isArray(value)
  && Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));

export async function findRows(db, collection, criteria, projection, limit, timeoutMS) {
  if (!Number.isSafeInteger(timeoutMS) || timeoutMS < 1) throw new Error('READ_TIMEOUT');
  const rows = await db.collection(collection).find(criteria, {
    projection, limit: limit + 1, timeoutMS, readPreference: 'primary', readConcern: { level: 'majority' }
  }).toArray();
  if (!Array.isArray(rows) || rows.length > limit) throw new Error('READ_LIMIT');
  return rows;
}

export function createLkReader(db, { tenantId, ownerId }) {
  if (!id(tenantId) || !uuid(ownerId)) throw new Error('INVALID_SCOPE');
  return async (operation, subscriptionIds, verifyMetadata) => {
    if (!['metadata', 'catalog', 'operations'].includes(operation)
      || !Array.isArray(subscriptionIds) || subscriptionIds.length < 1 || subscriptionIds.length > 20
      || !subscriptionIds.every(uuid) || new Set(subscriptionIds.map(value => value.toLowerCase())).size !== subscriptionIds.length) {
      throw new Error('INVALID_LK_READ');
    }
    const keyToId = new Map(subscriptionIds.map(subscriptionId =>
      [JSON.stringify(['instance', tenantId, ownerId, subscriptionId]), subscriptionId]));
    const metadata = await findRows(db, identityCollection,
      { _id: { $in: [...keyToId.keys()] } }, metadataFields, keyToId.size, 3000);
    const productsById = new Map();
    for (const row of metadata) {
      if (!keyToId.has(row?._id) || row.subscriptionId !== keyToId.get(row._id)
        || row.tenantKey !== tenantId || row.actorClientId !== ownerId || row.kind !== 'instance'
        || row.invalid === true || !uuid(row.productId) || productsById.has(row.subscriptionId)) {
        throw new Error('INVALID_LK_METADATA');
      }
      productsById.set(row.subscriptionId, row.productId);
    }
    // Include absent rows and pair each instance with its exact product. Swapping
    // products between instances must fail even when the product set is unchanged.
    verifyMetadata([...subscriptionIds].sort().map(subscriptionId =>
      [subscriptionId, productsById.get(subscriptionId) ?? null]));
    if (operation === 'metadata') return metadata;
    const products = [...new Set(productsById.values())];
    if (!products.length) return [];
    if (operation === 'catalog') {
      return findRows(db, identityCollection, {
        _id: { $in: products.map(product => JSON.stringify(['product', tenantId, product])) },
        tenantKey: tenantId, kind: 'product'
      }, catalogFields, products.length, 3000);
    }
    const rows = await findRows(db, opsCollection, {
      tenantKey: tenantId, actorClientId: ownerId, 'lk1.rule.productId': { $in: products.map(value => value.toLowerCase()) }
    }, operationFields, 1000, 3000);
    for (const row of rows) {
      if (row.lk1 && Object.hasOwn(row.lk1, 'visitJob')) row.lk1.visitJob = Boolean(row.lk1.visitJob);
      const target = row.lk1?.target;
      for (const key of ['direction', 'exerciseDirection']) {
        const alias = target?.[key];
        if (alias && typeof alias === 'object' && !Array.isArray(alias)) {
          const { id, directionId, name, title } = alias;
          target[key] = { id, directionId, name, title };
        }
      }
    }
    return rows;
  };
}

// The compiled #161 repository sees this facade, never a Mongo client or database handle.
export function createCupDb(db, { tenantId, ownerId }) {
  if (!id(tenantId) || !uuid(ownerId)) throw new Error('INVALID_SCOPE');
  return Object.freeze({
    collection(name) {
      return Object.freeze({
        find(filter, options) {
          let match, cap;
          switch (name) {
            case 'subscription_provider_mappings':
              if (exactKeys(filter, ['tenantId', 'provider', 'providerProductId', 'state'])
                && filter.tenantId === tenantId && filter.provider === 'VIVA'
                && filter.providerProductId === residencyProduct && filter.state === 'VERIFIED') {
                match = { tenantId, provider: 'VIVA', providerProductId: residencyProduct, state: 'VERIFIED' };
              }
              break;
            case 'subscription_policy_publications':
            case 'subscription_projection_fences':
              if (exactKeys(filter, ['subscriptionTypeId']) && id(filter.subscriptionTypeId)) {
                match = { subscriptionTypeId: filter.subscriptionTypeId };
              }
              break;
            case 'subscription_residency_provider_observations':
              if (exactKeys(filter, ['tenantId', 'providerClientId', 'clientSubscriptionId'])
                && filter.tenantId === tenantId && filter.providerClientId === ownerId && uuid(filter.clientSubscriptionId)) {
                match = { tenantId, providerClientId: ownerId, clientSubscriptionId: filter.clientSubscriptionId };
              }
              break;
          }
          if (!match || !Number.isSafeInteger(options?.timeoutMS) || options.timeoutMS < 1) throw new Error('CUP_FIND_FORBIDDEN');
          cap = name === 'subscription_policy_publications' ? 64 : 2;
          let timeoutMS = Math.min(options.timeoutMS, 5000);
          const cursor = {
            limit(n) {
              if (n !== 2 || cap !== 2) throw new Error('CUP_FIND_FORBIDDEN');
              return cursor;
            },
            maxTimeMS(n) {
              if (n !== 5000) throw new Error('CUP_FIND_FORBIDDEN');
              timeoutMS = Math.min(n, timeoutMS);
              return cursor;
            },
            toArray: () => findRows(db, name, match, { _id: 0 }, cap, timeoutMS)
          };
          return Object.freeze(cursor);
        }
      });
    }
  });
}
