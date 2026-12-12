import { MongoClient } from 'mongodb';
import { randomUUID } from 'node:crypto';
import { buildMigrationPlan } from './training-direction-migration-plan.mjs';

const apply = process.argv.includes('--apply');
const typeArgIndex = process.argv.indexOf('--type');
const typeRaw = typeArgIndex >= 0 ? process.argv[typeArgIndex + 1] : undefined;
if (typeArgIndex >= 0 && (typeRaw === undefined || typeRaw.startsWith('--'))) {
  console.error('--type requires a positive integer value');
  process.exit(2);
}
if (typeRaw !== undefined) {
  const parsed = Number(typeRaw);
  if (!Number.isInteger(parsed) || parsed <= 0) {
    console.error('--type must be a positive integer');
    process.exit(2);
  }
}
const typeId = typeRaw === undefined ? undefined : Number(typeRaw);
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
const tenantId = String(process.env.VIVA_TENANT_ID || 'iSkq6G').trim() || 'iSkq6G';

if (!uri) {
  console.error('TRAINING_RESTRICTIONS_MONGODB_URI (or PLAYER_RATINGS_MONGODB_URI/MONGODB_URI) is required');
  process.exit(2);
}
if (apply && process.env.TRAINING_DIRECTIONS_MIGRATION_APPLY !== 'CONFIRM') {
  console.error('Refusing direction-rule migration: set TRAINING_DIRECTIONS_MIGRATION_APPLY=CONFIRM');
  process.exit(3);
}

const ACTOR = {
  id: 'migration:training-directions',
  title: 'Training direction migration'
};
const REASON = 'Перенос существующего правила категории на направления; исходное правило сохранено';

function eventFor(entry, revision) {
  return {
    id: 'training_direction_rule_evt:' + randomUUID(),
    schemaVersion: 2,
    tenantId: entry.tenantId,
    typeId: entry.typeId,
    directionId: entry.directionId,
    action: 'SET',
    before: null,
    after: { minLevel: entry.minLevel, maxLevel: entry.maxLevel },
    revisionBefore: revision,
    revisionAfter: revision + 1,
    occurredAt: new Date().toISOString(),
    actor: ACTOR,
    reason: REASON,
    idempotencyKey: entry.idempotencyKey
  };
}

function ruleFor(entry, event) {
  return {
    tenantId: entry.tenantId,
    typeId: entry.typeId,
    directionId: entry.directionId,
    minLevel: entry.minLevel,
    maxLevel: entry.maxLevel,
    revision: event.revisionAfter,
    schemaVersion: 2,
    updatedAt: event.occurredAt,
    updatedBy: ACTOR,
    lastEventId: event.id
  };
}

async function applyTypeGroup(client, db, entries) {
  const session = client.startSession();
  const byType = new Map();
  for (const entry of entries) {
    const bucket = byType.get(entry.typeId) || [];
    bucket.push(entry);
    byType.set(entry.typeId, bucket);
  }
  const applied = [];
  try {
    for (const [currentTypeId, typeEntries] of byType) {
      const result = await session.withTransaction(async () => {
        const meta = await db.collection('training_restrictions_meta').findOne(
          { _id: 'ruleset' },
          { session }
        );
        let revision = meta?.revision ?? 0;
        let changed = 0;
        for (const entry of typeEntries) {
          const existing = await db.collection('training_direction_rule').findOne({
            tenantId: entry.tenantId,
            typeId: entry.typeId,
            directionId: entry.directionId
          }, { session });
          if (existing) continue;
          const migrated = await db.collection('training_direction_rule_event').findOne({
            tenantId: entry.tenantId,
            idempotencyKey: entry.idempotencyKey
          }, { session });
          if (migrated) {
            // The direction was migrated and later deliberately reset. The event is
            // the durable proof; re-running the migration must not recreate the rule.
            continue;
          }
          const event = eventFor(entry, revision);
          await db.collection('training_direction_rule_event').insertOne(event, { session });
          await db.collection('training_direction_rule').insertOne(ruleFor(entry, event), { session });
          revision = event.revisionAfter;
          changed += 1;
        }
        if (changed > 0) {
          await db.collection('training_restrictions_meta').updateOne(
            { _id: 'ruleset' },
            { $set: { revision, updatedAt: new Date().toISOString() } },
            { upsert: true, session }
          );
        }
        return { typeId: currentTypeId, applied: changed, revision };
      }, {
        readConcern: { level: 'snapshot' },
        writeConcern: { w: 'majority' }
      });
      applied.push(result);
    }
  } finally {
    await session.endSession();
  }
  return applied;
}

const client = new MongoClient(uri, { serverSelectionTimeoutMS: 5000, maxPoolSize: 2 });
try {
  await client.connect();
  const db = client.db(dbName);
  const [legacyRules, catalogRecord, directionRules, migrationEvents] = await Promise.all([
    db.collection('training_level_rule').find({}).toArray(),
    db.collection('training_type_catalog').findOne({ tenantId }),
    db.collection('training_direction_rule').find({ tenantId }).toArray(),
    db.collection('training_direction_rule_event').find({
      tenantId,
      idempotencyKey: { $regex: '^training-direction-migration:' }
    }).toArray()
  ]);
  const plan = buildMigrationPlan({
    tenantId,
    typeId,
    legacyRules,
    catalogTypes: catalogRecord?.types || [],
    directionRules,
    migrationEvents
  });
  console.log(JSON.stringify({
    mode: apply ? 'apply' : 'check',
    db: dbName,
    tenantId,
    catalogFetchedAt: catalogRecord?.fetchedAt || null,
    summary: plan.summary,
    blocked: plan.blocked,
    skipped: plan.skipped,
    entries: plan.entries.map((entry) => ({
      typeId: entry.typeId,
      typeName: entry.typeName,
      directionId: entry.directionId,
      directionName: entry.directionName,
      minLevel: entry.minLevel,
      maxLevel: entry.maxLevel,
      idempotencyKey: entry.idempotencyKey
    }))
  }, null, 2));

  if (!apply) {
    process.exitCode = 0;
  } else if (plan.blocked.length > 0) {
    console.error('MIGRATION_BLOCKED: resolve every blocked entry before applying');
    process.exitCode = 4;
  } else if (plan.entries.length === 0) {
    console.log('training direction migration: nothing to do');
  } else {
    const applied = await applyTypeGroup(client, db, plan.entries);
    console.log(JSON.stringify({ applied }, null, 2));
    console.log('training direction migration: apply OK');
  }
} finally {
  await client.close().catch(() => undefined);
}
