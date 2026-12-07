import { MongoClient } from 'mongodb';
import { mongoIndexesAreEquivalent } from '../dist/common/mongo-index.guard.js';

const mode = process.argv.includes('--apply') ? 'apply' : 'check';
const uri = String(
  process.env.TRAINING_RESTRICTIONS_MONGODB_URI
    || process.env.PLAYER_RATINGS_MONGODB_URI
    || process.env.MONGODB_URI
    || ''
).trim();
const dbName = String(
  process.env.TRAINING_RESTRICTIONS_MONGODB_DB
    || process.env.PLAYER_RATINGS_MONGODB_DB
    || process.env.GAMES_MONGODB_DB
    || 'games'
).trim() || 'games';

const plan = [
  ['training_level_rule', { typeId: 1 }, { name: 'training_level_rule_type_uq', unique: true }],
  [
    'training_level_rule_event',
    { idempotencyKey: 1 },
    { name: 'training_level_rule_event_idem_uq', unique: true }
  ],
  [
    'training_level_rule_event',
    { occurredAt: -1, id: -1 },
    { name: 'training_level_rule_event_time_id' }
  ],
  [
    'training_level_rule_event',
    { typeId: 1, occurredAt: -1, id: -1 },
    { name: 'training_level_rule_event_type_time_id' }
  ],
  [
    'training_direction_rule',
    { tenantId: 1, typeId: 1, directionId: 1 },
    { name: 'training_direction_rule_key_uq', unique: true }
  ],
  [
    'training_direction_rule_event',
    { tenantId: 1, idempotencyKey: 1 },
    { name: 'training_direction_rule_event_idem_uq', unique: true }
  ],
  [
    'training_direction_rule_event',
    { occurredAt: -1, id: -1 },
    { name: 'training_direction_rule_event_time_id' }
  ],
  [
    'training_direction_rule_event',
    { tenantId: 1, typeId: 1, directionId: 1, occurredAt: -1, id: -1 },
    { name: 'training_direction_rule_event_key_time_id' }
  ],
  [
    'training_type_catalog',
    { tenantId: 1 },
    { name: 'training_type_catalog_tenant_uq', unique: true }
  ]
];

if (!uri) {
  console.error(
    'TRAINING_RESTRICTIONS_MONGODB_URI (or PLAYER_RATINGS_MONGODB_URI/MONGODB_URI) is required'
  );
  process.exit(2);
}
if (mode === 'apply' && process.env.TRAINING_RESTRICTIONS_INDEX_APPLY !== 'CONFIRM') {
  console.error('Refusing index mutation: set TRAINING_RESTRICTIONS_INDEX_APPLY=CONFIRM');
  process.exit(3);
}

const client = new MongoClient(uri, { serverSelectionTimeoutMS: 5000, maxPoolSize: 2 });
const collectionNames = [...new Set(plan.map(([name]) => name))];

async function inspect(db) {
  const missing = [];
  const mismatched = [];
  for (const collectionName of collectionNames) {
    const exists = await db.listCollections({ name: collectionName }, { nameOnly: true }).hasNext();
    const actual = exists ? await db.collection(collectionName).listIndexes().toArray() : [];
    for (const entry of plan.filter(([name]) => name === collectionName)) {
      const [, key, options] = entry;
      const index = actual.find((item) => item.name === options.name);
      if (!index) missing.push(entry);
      else if (!mongoIndexesAreEquivalent(index, key, options)) mismatched.push(entry);
    }
  }
  return { missing, mismatched };
}

function report(state) {
  for (const collection of collectionNames) {
    const names = (entries) =>
      entries.filter(([name]) => name === collection).map(([, , options]) => options.name);
    console.log(JSON.stringify({
      collection,
      missing: names(state.missing),
      mismatched: names(state.mismatched)
    }));
  }
}

try {
  await client.connect();
  const db = client.db(dbName);
  let state = await inspect(db);

  if (mode === 'apply' && !state.mismatched.length) {
    for (const [collectionName, keys, options] of state.missing.filter(([, , item]) => item.unique === true)) {
      const groupId = Object.fromEntries(
        Object.keys(keys).map((field) => [field.replace(/\./g, '_'), '$' + field])
      );
      const duplicate = await db.collection(collectionName).aggregate([
        { $group: { _id: groupId, count: { $sum: 1 } } },
        { $match: { count: { $gt: 1 } } },
        { $limit: 1 }
      ]).hasNext();
      if (duplicate) throw new Error('DUPLICATE_PRECHECK_FAILED:' + collectionName + ':' + options.name);
    }
    for (const [collectionName, keys, options] of state.missing) {
      await db.collection(collectionName).createIndex(keys, options);
    }
    state = await inspect(db);
  }

  report(state);
  if (state.missing.length || state.mismatched.length) process.exitCode = 1;
  else console.log('training restrictions indexes: ' + mode + ' OK');
} finally {
  await client.close().catch(() => undefined);
}
