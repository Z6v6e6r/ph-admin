import { readFile, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import {
  assertLiveCatalog,
  diff,
  normalizeCatalog
} from './training-catalog-readonly-core.mjs';

const require = createRequire(import.meta.url);

function arg(name) {
  const index = process.argv.indexOf(name);
  return index >= 0 ? process.argv[index + 1] : undefined;
}
const fixturePath = arg('--fixture');
const baselinePath = arg('--baseline');
const outPath = arg('--out');
const live = process.argv.includes('--live');
const maxAgeHours = Number(arg('--max-age-hours') || process.env.TRAINING_CATALOG_MAX_AGE_HOURS || 24);
if (!Number.isFinite(maxAgeHours) || maxAgeHours <= 0) {
  console.error('--max-age-hours must be a positive number');
  process.exit(2);
}
if (!fixturePath && !live) {
  console.error('Use --fixture <provider-json> for an offline check or --live for the existing trusted read-only path');
  console.error('Optional: --baseline <snapshot-json> to diff, --out <file> to keep an evidence artifact');
  process.exit(2);
}
if (live && process.env.TRAINING_CATALOG_READONLY !== 'CONFIRM') {
  console.error('Refusing live provider read: set TRAINING_CATALOG_READONLY=CONFIRM for an approved read-only check');
  process.exit(3);
}

async function readJson(path) {
  return JSON.parse(await readFile(path, 'utf8'));
}

async function readLive() {
  if (!process.env.MONGODB_URI) throw new Error('MONGODB_URI_REQUIRED_FOR_TRUSTED_VIVA_SETTINGS');
  let VivaAdminService;
  try {
    ({ VivaAdminService } = require('../dist/integrations/viva/viva-admin.service.js'));
  } catch (error) {
    throw new Error('BUILD_REQUIRED_FOR_LIVE_CHECK: run npm run build first');
  }
  const { MongoClient } = require('mongodb');
  const service = new VivaAdminService();
  service.logger = { log() {}, warn() {}, error() {} };
  const client = new MongoClient(process.env.MONGODB_URI, { serverSelectionTimeoutMS: 5000, maxPoolSize: 1 });
  try {
    await client.connect();
    service.db = client.db(service.dbName);
    // VivaAdminService.listExerciseTypes() pages through GET /api/v1/exercises/types,
    // fails closed on an incomplete or malformed answer, and returns the CUP shape
    // (typeId). It never issues a mutating provider request.
    return await service.listExerciseTypes();
  } finally {
    await client.close().catch(() => undefined);
  }
}

async function main() {
  let current;
  let source;
  let observedAt = null;
  let providerRequest = null;
  let providerPages = null;
  let providerPageSize = null;
  let rawRecordCount = null;
  let duplicatesCollapsed = 0;

  if (fixturePath) {
    const payload = await readJson(fixturePath);
    const normalized = normalizeCatalog(payload);
    current = normalized.types;
    rawRecordCount = normalized.rawCount;
    duplicatesCollapsed = normalized.duplicateCount;
    source = 'FIXTURE';
    observedAt = String(payload?.observedAt ?? payload?.fetchedAt ?? '') || null;
  } else {
    const catalog = assertLiveCatalog(await readLive());
    const normalized = normalizeCatalog(catalog);
    current = normalized.types;
    rawRecordCount = normalized.rawCount;
    duplicatesCollapsed = normalized.duplicateCount;
    source = 'LIVE';
    observedAt = catalog.observedAt;
    providerRequest = `${catalog.request.method} ${catalog.request.path}${catalog.request.query}`;
    providerPages = Number.isFinite(catalog.request.pages) ? catalog.request.pages : null;
    providerPageSize = Number.isFinite(catalog.request.pageSize) ? catalog.request.pageSize : null;
  }

  let baseline = null;
  let ageHours = null;
  if (baselinePath) {
    const payload = await readJson(baselinePath);
    baseline = normalizeCatalog(payload, { allowEmpty: true }).types;
    const fetchedAt = String(payload?.fetchedAt ?? payload?.observedAt ?? '');
    if (fetchedAt && !Number.isNaN(Date.parse(fetchedAt))) {
      ageHours = Math.round(((Date.now() - Date.parse(fetchedAt)) / 3_600_000) * 100) / 100;
    }
  } else if (live && process.env.MONGODB_URI) {
    const { MongoClient } = require('mongodb');
    const client = new MongoClient(process.env.MONGODB_URI, { serverSelectionTimeoutMS: 5000, maxPoolSize: 1 });
    try {
      await client.connect();
      const db = client.db(process.env.TRAINING_RESTRICTIONS_MONGODB_DB || process.env.PLAYER_RATINGS_MONGODB_DB || 'games');
      const stored = await db.collection('training_type_catalog').findOne({ tenantId: process.env.VIVA_TENANT_ID || 'iSkq6G' });
      if (stored) {
        baseline = normalizeCatalog(stored, { allowEmpty: true }).types;
        if (stored.fetchedAt && !Number.isNaN(Date.parse(stored.fetchedAt))) {
          ageHours = Math.round(((Date.now() - Date.parse(stored.fetchedAt)) / 3_600_000) * 100) / 100;
        }
      }
    } finally {
      await client.close().catch(() => undefined);
    }
  }

  const catalogDiff = baseline ? diff(baseline, current) : null;
  const result = {
    schemaVersion: 1,
    source,
    observedAt,
    fetchedAt: new Date().toISOString(),
    totalTypes: current.length,
    groupTypes: current.filter((type) => type.format === 'GROUP').length,
    deletedTypes: current.filter((type) => type.deleted).length,
    rawRecordCount,
    duplicatesCollapsed,
    providerRequest,
    providerPages,
    providerPageSize,
    baselineTypes: baseline ? baseline.length : 0,
    baselineAgeHours: ageHours,
    stale: baseline ? (ageHours === null ? null : ageHours > maxAgeHours) : null,
    diff: catalogDiff,
    reviewRequired: Boolean(
      catalogDiff && catalogDiff.added.some((typeId) => {
        const type = current.find((item) => item.typeId === typeId);
        return type && type.format === 'GROUP';
      })
    )
  };
  console.log(JSON.stringify(result, null, 2));
  if (outPath) {
    // Evidence only: writes a local JSON artifact, never the provider or ЦУП storage.
    await writeFile(outPath, JSON.stringify(result, null, 2) + '\n', { encoding: 'utf8', flag: 'wx' });
  }
  if (result.stale && baseline) process.exitCode = 1;
}

main().catch((error) => {
  console.error(JSON.stringify({
    schemaVersion: 1,
    ok: false,
    code: String(error?.code || error?.message || error),
    note: 'no provider or database writes were attempted'
  }));
  process.exit(1);
});
