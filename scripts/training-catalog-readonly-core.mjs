// LEVEL-02 shared catalogue normalisation for the standalone read-only check.
//
// The Viva provider returns exercise types with a numeric `id`; the CUP adapter
// (VivaAdminService.listExerciseTypes) returns the same types already normalised as
// `typeId`. Both shapes must produce an identical catalogue here, otherwise the
// standalone reader silently reports a LIVE success with zero types.
//
// This module is dependency-free so the CLI (scripts/training-catalog-readonly-check.mjs)
// and the adapter->reader->catalogue chain test use exactly the same code.

export class CatalogReadError extends Error {
  constructor(code, message) {
    super(`${code}: ${message}`);
    this.name = 'CatalogReadError';
    this.code = code;
  }
}

const RECORD_KEYS = ['content', 'items', 'results', 'records', 'list', 'types'];
const WRAPPER_KEYS = ['data', 'result', 'page'];

function isRecord(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function findRecords(payload) {
  if (Array.isArray(payload)) return payload;
  if (!isRecord(payload)) return null;
  for (const key of [...RECORD_KEYS, ...WRAPPER_KEYS]) {
    const value = payload[key];
    if (Array.isArray(value)) return value;
  }
  for (const key of WRAPPER_KEYS) {
    const value = payload[key];
    if (!isRecord(value)) continue;
    for (const nestedKey of RECORD_KEYS) {
      const nested = value[nestedKey];
      if (Array.isArray(nested)) return nested;
    }
  }
  return null;
}

/**
 * Accept either a provider page (`content[]`, `types[]`, `id`) or the CUP-normalised
 * catalogue (`types[]`, `typeId`). An unknown shape is an error, never an empty list.
 */
export function extractProviderRecords(payload) {
  const records = findRecords(payload);
  if (!records) {
    throw new CatalogReadError('CATALOG_SHAPE_INVALID', 'expected content[] or types[]');
  }
  return records;
}

export function normalizeType(record) {
  if (!isRecord(record)) return null;
  // `typeId` is the CUP shape; `id` is the raw provider shape. Prefer `typeId` so a
  // record that carries both cannot be read with the provider meaning by mistake.
  const raw = record.typeId ?? record.id;
  const typeId = Number(raw);
  if (!Number.isFinite(typeId) || !Number.isInteger(typeId) || typeId <= 0) return null;
  // LEVEL-02 RC-DIRECTION-COUNT: the provider shape counts `directions`, the CUP shape
  // carries the normalised `directionCount`. Ignoring the normalised field turns a known
  // count into zero and makes the two shapes disagree about the same type.
  const directions = Array.isArray(record.directions) ? record.directions : null;
  const normalizedCount = Number(record.directionCount);
  const directionCount = directions && directions.length > 0
    ? directions.length
    : Number.isInteger(normalizedCount) && normalizedCount >= 0
      ? normalizedCount
      : 0;
  return {
    typeId,
    name: String(record.name ?? ''),
    format: String(record.format ?? 'UNKNOWN').toUpperCase(),
    deleted: record.deleted === true,
    showToUser: record.showToUser !== false,
    directionCount
  };
}

/**
 * Normalise a full catalogue. A record without a usable id is a malformed provider
 * answer, not something to drop: dropping it is how a partial catalogue becomes LIVE.
 * Repeated ids collapse to one row (the newest provider record wins), matching the
 * CUP snapshot rule.
 */
export function normalizeCatalog(payload, { allowEmpty = false } = {}) {
  const records = extractProviderRecords(payload);
  const byId = new Map();
  let invalid = 0;
  let duplicateCount = 0;
  for (const record of records) {
    const type = normalizeType(record);
    if (!type) {
      invalid += 1;
      continue;
    }
    if (byId.has(type.typeId)) duplicateCount += 1;
    byId.set(type.typeId, type);
  }
  if (invalid > 0) {
    throw new CatalogReadError(
      'CATALOG_RECORD_INVALID',
      `${invalid} record(s) without a usable type id`
    );
  }
  const types = Array.from(byId.values()).sort((left, right) => left.typeId - right.typeId);
  if (types.length === 0 && !allowEmpty) {
    throw new CatalogReadError('CATALOG_EMPTY', 'catalogue has no exercise types');
  }
  return { types, rawCount: records.length, duplicateCount };
}

/**
 * A LIVE claim is only allowed for a complete, GET-only, correctly stamped answer.
 */
export function assertLiveCatalog(catalog) {
  if (!catalog || !Array.isArray(catalog.types)) {
    throw new CatalogReadError('CATALOG_SHAPE_INVALID', 'live catalogue has no types array');
  }
  if (catalog.request?.method !== 'GET') {
    throw new CatalogReadError('CATALOG_NOT_GET_ONLY', 'live catalogue read was not GET');
  }
  if (catalog.types.length === 0) {
    throw new CatalogReadError('CATALOG_EMPTY', 'live catalogue has no exercise types');
  }
  if (!Number.isFinite(Date.parse(String(catalog.observedAt)))) {
    throw new CatalogReadError('CATALOG_OBSERVED_AT_INVALID', 'live catalogue has no usable observedAt');
  }
  return catalog;
}

export function typeMap(types) {
  return new Map(types.map((type) => [type.typeId, type]));
}

export function diff(baseline, current) {
  const before = typeMap(baseline);
  const after = typeMap(current);
  const added = current.filter((type) => !before.has(type.typeId)).map((type) => type.typeId);
  const removed = baseline.filter((type) => !after.has(type.typeId)).map((type) => type.typeId);
  const renamed = [];
  const changed = [];
  for (const type of current) {
    const previous = before.get(type.typeId);
    if (!previous) continue;
    if (previous.name !== type.name) renamed.push({ typeId: type.typeId, from: previous.name, to: type.name });
    if (previous.format !== type.format || previous.deleted !== type.deleted || previous.directionCount !== type.directionCount) {
      changed.push({
        typeId: type.typeId,
        format: [previous.format, type.format],
        deleted: [previous.deleted, type.deleted],
        directionCount: [previous.directionCount, type.directionCount]
      });
    }
  }
  return { added, removed, renamed, changed };
}
