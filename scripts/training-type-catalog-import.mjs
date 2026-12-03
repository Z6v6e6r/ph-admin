// Saves the already accepted Viva exercise-type catalog into the CUP MongoDB snapshot
// store without reading Viva and without touching restriction rules.
//
//   node scripts/training-type-catalog-import.mjs --from accepted-catalog.json --check
//   node scripts/training-type-catalog-import.mjs --from accepted-catalog.json --apply
//
// --check is the default and is read-only. --apply replaces only training_type_catalog
// for one tenant, using optimistic concurrency against the inspected row.
import { readFile, writeFile } from 'node:fs/promises';
import {
  CATALOG_COLLECTION,
  EXIT,
  META_COLLECTION,
  META_ID,
  RULES_COLLECTION,
  CatalogImportError,
  assertSnapshotWritable,
  buildReport,
  catalogWriteFilter,
  diffSnapshots,
  mergeSnapshot,
  normalizeAcceptedCatalog,
  normalizeTenantId,
  parseLoopback,
  redactMongoUri,
  rulesFingerprint,
  sha256,
  snapshotSha256,
  validateSnapshot
} from './training-type-catalog-import-core.mjs';

function arg(name) {
  const index = process.argv.indexOf(name);
  return index >= 0 ? process.argv[index + 1] : undefined;
}

function has(name) {
  return process.argv.includes(name);
}

function print(body) {
  process.stdout.write(JSON.stringify(body, null, 2) + '\n');
}

function refusal(code, message, details) {
  const exitCode = code === 'ARGS' ? EXIT.ARGS : EXIT.REFUSED;
  return { exitCode, body: { ok: false, code, message, ...(details === undefined ? {} : { details }) } };
}

const target = redactMongoUri(
  String(process.env.TRAINING_RESTRICTIONS_MONGODB_URI ?? process.env.MONGODB_URI ?? '')
);

async function main() {
  const fromPath = arg('--from');
  const reportPath = arg('--report');
  const snapshotOutPath = arg('--snapshot-out');
  const apply = has('--apply');
  if (!fromPath) return refusal('ARGS', '--from <accepted-catalog.json> is required');
  if (apply && has('--check')) return refusal('ARGS', '--check and --apply are mutually exclusive');

  const tenantId = normalizeTenantId(arg('--tenant') ?? process.env.VIVA_TENANT_ID);
  const unresolvedDirectionCount = arg('--unresolved-direction-count') ?? 'fail';
  const mongoUri = String(
    process.env.TRAINING_RESTRICTIONS_MONGODB_URI ??
      process.env.PLAYER_RATINGS_MONGODB_URI ??
      process.env.MONGODB_URI ??
      ''
  ).trim();
  const database = String(
    arg('--db') ??
      process.env.TRAINING_RESTRICTIONS_MONGODB_DB ??
      process.env.PLAYER_RATINGS_MONGODB_DB ??
      'games'
  ).trim();
  if (!mongoUri) {
    return refusal('TARGET_URI_REQUIRED', 'TRAINING_RESTRICTIONS_MONGODB_URI / MONGODB_URI is not set');
  }
  if (!parseLoopback(mongoUri) && process.env.TRAINING_CATALOG_IMPORT_TARGET !== 'CONFIRM') {
    return refusal('TARGET_CONFIRM_REQUIRED', 'remote target requires TRAINING_CATALOG_IMPORT_TARGET=CONFIRM', {
      target: redactMongoUri(mongoUri)
    });
  }
  if (apply && process.env.TRAINING_CATALOG_IMPORT_TARGET !== 'CONFIRM') {
    return refusal('APPLY_CONFIRM_REQUIRED', 'apply requires TRAINING_CATALOG_IMPORT_TARGET=CONFIRM', {
      target: redactMongoUri(mongoUri)
    });
  }

  let payload;
  try {
    payload = JSON.parse(await readFile(fromPath, 'utf8'));
  } catch (error) {
    return refusal('CATALOG_FILE_INVALID', 'cannot read the accepted catalog as JSON', {
      from: fromPath,
      cause: error instanceof Error ? error.message : String(error)
    });
  }
  const accepted = normalizeAcceptedCatalog(payload, { tenantId });

  const { MongoClient } = await import('mongodb');
  const client = new MongoClient(mongoUri, { serverSelectionTimeoutMS: 5000, maxPoolSize: 2 });
  try {
    await client.connect();
    const db = client.db(database);
    const catalog = db.collection(CATALOG_COLLECTION);
    const rulesCollection = db.collection(RULES_COLLECTION);
    const metaCollection = db.collection(META_COLLECTION);

    const existing = await catalog.findOne({ tenantId });
    const rules = await rulesCollection.find({}, { projection: { _id: 0 } }).sort({ typeId: 1 }).toArray();
    const meta = await metaCollection.findOne({ _id: META_ID });
    const metaRevision = Number.isInteger(meta?.revision) ? meta.revision : 0;
    const rulesSha256 = rulesFingerprint(rules);

    const fetchedAt = new Date().toISOString();
    const { snapshot, resolution } = mergeSnapshot({
      accepted,
      existing,
      fetchedAt,
      unresolvedDirectionCount
    });
    validateSnapshot(snapshot);
    assertSnapshotWritable(existing, snapshot);
    const diff = diffSnapshots(existing, snapshot);
    const provenance = {
      acceptedFrom: fromPath,
      acceptedObservedAt: accepted.observedAt,
      acceptedSha256: sha256(JSON.parse(JSON.stringify(accepted))),
      acceptedPayloadSha256: sha256(JSON.parse(JSON.stringify(payload)))
    };

    if (snapshotOutPath) {
      await writeFile(snapshotOutPath, JSON.stringify(snapshot, null, 2) + '\n', { flag: 'wx' });
    }

    const baseReport = buildReport({
      mode: apply ? 'apply' : 'check',
      database,
      snapshot,
      existing,
      diff,
      resolution,
      rules,
      metaRevision,
      rulesSha256,
      rulesUnchanged: true,
      applied: false,
      provenance
    });

    if (!apply) {
      if (reportPath) await writeFile(reportPath, JSON.stringify(baseReport, null, 2) + '\n', { flag: 'wx' });
      return { exitCode: EXIT.OK, body: baseReport };
    }

    if (!existing) {
      const { mongoIndexesAreEquivalent } = await import('../dist/common/mongo-index.guard.js');
      const indexes = await catalog.listIndexes().toArray().catch(error => {
        if (error?.code === 26) return [];
        throw error;
      });
      if (!indexes.some(index => mongoIndexesAreEquivalent(index, { tenantId: 1 }, { unique: true }))) {
        return {
          exitCode: EXIT.VERIFY,
          body: {
            ...baseReport,
            ok: false,
            code: 'CATALOG_INDEX_NOT_READY',
            message: 'the unique tenant catalog index must exist before a first import'
          }
        };
      }
    }

    // Rules and meta are separate collections. Check their baseline again before
    // writing, then report any later drift together with the actual write outcome.
    const rulesNow = await rulesCollection.find({}, { projection: { _id: 0 } }).sort({ typeId: 1 }).toArray();
    if (rulesFingerprint(rulesNow) !== rulesSha256) {
      return {
        exitCode: EXIT.VERIFY,
        body: {
          ...baseReport,
          ok: false,
          code: 'CONCURRENT_RULE_CHANGE',
          message: 'restriction rules changed between inspection and write; nothing was written'
        }
      };
    }
    const metaNow = await metaCollection.findOne({ _id: META_ID });
    if ((Number.isInteger(metaNow?.revision) ? metaNow.revision : 0) !== metaRevision) {
      return {
        exitCode: EXIT.VERIFY,
        body: {
          ...baseReport,
          ok: false,
          code: 'CONCURRENT_META_CHANGE',
          message: 'restriction metadata changed between inspection and write; nothing was written'
        }
      };
    }

    try {
      if (existing) {
        const result = await catalog.updateOne(
          {
            ...catalogWriteFilter(tenantId, existing),
            _id: existing._id,
            observedAt: existing.observedAt ?? null
          },
          { $set: snapshot, $unset: { refreshFailure: '' } },
          { upsert: false }
        );
        if (result.matchedCount !== 1) {
          return {
            exitCode: EXIT.VERIFY,
            body: {
              ...baseReport,
              ok: false,
              code: 'CONCURRENT_CATALOG_CHANGE',
              message: 'the stored catalog changed between inspection and write; the write was refused'
            }
          };
        }
      } else {
        await catalog.insertOne({ ...snapshot });
      }
    } catch (error) {
      if (error?.code === 11000) {
        return {
          exitCode: EXIT.VERIFY,
          body: {
            ...baseReport,
            ok: false,
            code: 'CONCURRENT_CATALOG_INSERT',
            message: 'another writer inserted the catalog row first; nothing was overwritten'
          }
        };
      }
      throw error;
    }
    const readback = await catalog.findOne({ tenantId }, { projection: { _id: 0 } });
    const readbackSha256 = readback ? snapshotSha256(readback) : null;
    const rulesAfter = await rulesCollection.find({}, { projection: { _id: 0 } }).sort({ typeId: 1 }).toArray();
    const metaAfter = await metaCollection.findOne({ _id: META_ID });
    const rulesUnchanged = rulesFingerprint(rulesAfter) === rulesSha256;
    const metaUnchanged = (Number.isInteger(metaAfter?.revision) ? metaAfter.revision : 0) === metaRevision;
    const readbackMatches = readbackSha256 === snapshotSha256(snapshot);

    const finalReport = buildReport({
      mode: 'apply',
      database,
      snapshot,
      existing,
      diff,
      resolution,
      rules: rulesAfter,
      metaRevision,
      rulesSha256,
      rulesUnchanged,
      applied: true,
      appliedAt: new Date().toISOString(),
      readbackSha256,
      provenance
    });
    finalReport.ok = readbackMatches && rulesUnchanged && metaUnchanged;
    if (!finalReport.ok) {
      finalReport.code = !readbackMatches ? 'READBACK_MISMATCH' : !rulesUnchanged ? 'RULES_CHANGED' : 'META_CHANGED';
    }
    if (reportPath) await writeFile(reportPath, JSON.stringify(finalReport, null, 2) + '\n', { flag: 'wx' });
    return { exitCode: finalReport.ok ? EXIT.OK : EXIT.VERIFY, body: finalReport };
  } finally {
    await client.close().catch(() => undefined);
  }
}

try {
  const outcome = await main();
  print(outcome.body);
  process.exit(outcome.exitCode);
} catch (error) {
  if (error instanceof CatalogImportError) {
    const exitCode = [
      'SNAPSHOT_NOT_NEWER',
      'DIRECTION_COUNT_UNRESOLVED',
      'TENANT_MISMATCH',
      'TENANT_INVALID',
      'FORMAT_UNKNOWN',
      'STORED_SNAPSHOT_INVALID',
      'CATALOG_EMPTY',
      'CATALOG_NOT_OBJECT',
      'CATALOG_OBSERVED_AT_INVALID',
      'CATALOG_TYPE_ID_INVALID',
      'CATALOG_TYPE_ID_DUPLICATE',
      'CATALOG_TYPE_NAME_INVALID',
      'CATALOG_TYPE_FORMAT_INVALID',
      'CATALOG_TYPE_MALFORMED',
      'CATALOG_NOT_GET_ONLY',
      'SNAPSHOT_INVALID',
      'UNRESOLVED_POLICY_INVALID',
      'FETCHED_AT_INVALID'
    ].includes(error.code)
      ? EXIT.REFUSED
      : EXIT.STORAGE;
    print({ ok: false, code: error.code, message: error.message, details: error.details });
    process.exit(exitCode);
  }
  print({
    ok: false,
    code: 'TARGET_UNAVAILABLE',
    message: error instanceof Error ? error.message : String(error),
    target
  });
  process.exit(EXIT.STORAGE);
}
