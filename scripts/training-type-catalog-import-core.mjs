// Shared, Mongo-free logic for importing the already accepted Viva exercise-type catalog
// into the CUP snapshot store. The importer never reads Viva and never writes rules,
// events or the ruleset meta document.
import { createHash } from 'node:crypto';

export const CATALOG_COLLECTION = 'training_type_catalog';
export const RULES_COLLECTION = 'training_level_rule';
export const EVENTS_COLLECTION = 'training_level_rule_event';
export const META_COLLECTION = 'training_restrictions_meta';
export const META_ID = 'ruleset';
export const CATALOG_PATH = '/api/v1/exercises/types';
export const DEFAULT_QUERY = '?page=0&size=10';
export const DEFAULT_TENANT_ID = 'iSkq6G';

export const EXIT = Object.freeze({ OK: 0, ARGS: 2, REFUSED: 3, STORAGE: 4, VERIFY: 5 });

export class CatalogImportError extends Error {
  constructor(code, message, details = undefined) {
    super(message);
    this.name = 'CatalogImportError';
    this.code = code;
    this.details = details;
  }
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function requireString(value, code, field) {
  if (typeof value !== 'string' || !value.trim()) {
    throw new CatalogImportError(code, field + ' must be a non-empty string');
  }
  return value.trim();
}

export function normalizeTenantId(value) {
  return requireString(value ?? DEFAULT_TENANT_ID, 'TENANT_INVALID', 'tenantId');
}

/**
 * Accepts both the operator evidence shape ({types:[{id,...}]}) and the stored CUP
 * snapshot shape ({types:[{typeId,...}]}). The provider id is the only stable key.
 */
export function normalizeAcceptedCatalog(payload, options = {}) {
  if (!isPlainObject(payload)) {
    throw new CatalogImportError('CATALOG_NOT_OBJECT', 'accepted catalog must be a JSON object');
  }
  if (!Array.isArray(payload.types) || payload.types.length === 0) {
    throw new CatalogImportError('CATALOG_EMPTY', 'accepted catalog has no types');
  }
  const observedAt = requireString(payload.observedAt, 'CATALOG_OBSERVED_AT_INVALID', 'observedAt');
  if (!Number.isFinite(Date.parse(observedAt))) {
    throw new CatalogImportError('CATALOG_OBSERVED_AT_INVALID', 'observedAt is not a valid timestamp');
  }
  const tenantId = normalizeTenantId(options.tenantId ?? payload.tenantId);
  if (payload.tenantId !== undefined && normalizeTenantId(payload.tenantId) !== tenantId) {
    throw new CatalogImportError(
      'TENANT_MISMATCH',
      'accepted catalog tenantId differs from the target tenant'
    );
  }

  const requests = Array.isArray(payload.completeness?.requests) ? payload.completeness.requests : [];
  const catalogRequest =
    requests.find((entry) => entry && entry.method === 'GET' && entry.path === CATALOG_PATH) ?? null;
  const request = payload.providerRequest ?? payload.source?.request ?? catalogRequest;
  if (
    (request && (request.method !== 'GET' || (request.path ?? CATALOG_PATH) !== CATALOG_PATH)) ||
    (!request && requests.length > 0)
  ) {
    throw new CatalogImportError(
      'CATALOG_NOT_GET_ONLY',
      'accepted catalog provenance is not a GET of ' + CATALOG_PATH
    );
  }
  const providerRequest = {
    method: 'GET',
    path: CATALOG_PATH,
    query:
      typeof request?.query === 'string' && request.query.startsWith('?')
        ? request.query
        : DEFAULT_QUERY
  };

  const seen = new Set();
  const types = [];
  for (const raw of payload.types) {
    if (!isPlainObject(raw)) {
      throw new CatalogImportError('CATALOG_TYPE_MALFORMED', 'catalog contains a non-object type');
    }
    const typeId = raw.typeId ?? raw.id;
    if (!Number.isInteger(typeId) || typeId <= 0) {
      throw new CatalogImportError('CATALOG_TYPE_ID_INVALID', 'catalog contains an invalid type id');
    }
    if (seen.has(typeId)) {
      throw new CatalogImportError('CATALOG_TYPE_ID_DUPLICATE', 'duplicate type id ' + typeId);
    }
    seen.add(typeId);
    const name = requireString(raw.name, 'CATALOG_TYPE_NAME_INVALID', 'name of type ' + typeId);
    const format = requireString(raw.format, 'CATALOG_TYPE_FORMAT_INVALID', 'format of type ' + typeId).toUpperCase();
    if (raw.deleted !== undefined && typeof raw.deleted !== 'boolean') {
      throw new CatalogImportError('CATALOG_TYPE_MALFORMED', 'deleted of type ' + typeId + ' is not boolean');
    }
    if (raw.showToUser !== undefined && typeof raw.showToUser !== 'boolean') {
      throw new CatalogImportError('CATALOG_TYPE_MALFORMED', 'showToUser of type ' + typeId + ' is not boolean');
    }
    let directionCount;
    if (raw.directionCount !== undefined && raw.directionCount !== null) {
      if (!Number.isInteger(raw.directionCount) || raw.directionCount < 0) {
        throw new CatalogImportError('CATALOG_TYPE_MALFORMED', 'directionCount of type ' + typeId + ' is invalid');
      }
      directionCount = raw.directionCount;
    }
    types.push({
      typeId,
      name,
      format,
      deleted: raw.deleted === true,
      showToUser: raw.showToUser !== false,
      ...(directionCount === undefined ? {} : { directionCount })
    });
  }
  types.sort((left, right) => left.typeId - right.typeId);
  return { tenantId, observedAt, providerRequest, types };
}

export function countFormats(types) {
  const counts = { total: types.length, GROUP: 0, PERSONAL: 0, other: 0 };
  for (const type of types) {
    if (type.format === 'GROUP') counts.GROUP += 1;
    else if (type.format === 'PERSONAL') counts.PERSONAL += 1;
    else counts.other += 1;
  }
  return counts;
}

/**
 * Fills the display-only directionCount from the catalog already stored in the target.
 * It is never invented silently: an unresolved type fails closed unless the caller
 * explicitly chose the "zero" policy. The field does not participate in admission.
 */
export function mergeSnapshot(input) {
  const { accepted, existing } = input;
  const fetchedAt = input.fetchedAt ?? new Date().toISOString();
  if (!Number.isFinite(Date.parse(fetchedAt))) {
    throw new CatalogImportError('FETCHED_AT_INVALID', 'fetchedAt is not a valid timestamp');
  }
  const unresolvedPolicy = input.unresolvedDirectionCount ?? 'fail';
  if (!['fail', 'zero'].includes(unresolvedPolicy)) {
    throw new CatalogImportError('UNRESOLVED_POLICY_INVALID', 'unresolvedDirectionCount must be fail or zero');
  }
  const existingById = new Map();
  if (existing) {
    if (existing.tenantId !== accepted.tenantId) {
      throw new CatalogImportError('TENANT_MISMATCH', 'stored catalog belongs to another tenant');
    }
    for (const type of existing.types ?? []) existingById.set(type.typeId, type);
  }
  const merged = [];
  const resolvedFromExisting = [];
  const resolvedAsZero = [];
  const unresolved = [];
  for (const type of accepted.types) {
    let directionCount = type.directionCount;
    if (directionCount === undefined) {
      const stored = existingById.get(type.typeId)?.directionCount;
      if (Number.isInteger(stored) && stored >= 0) {
        directionCount = stored;
        resolvedFromExisting.push(type.typeId);
      } else if (unresolvedPolicy === 'zero') {
        directionCount = 0;
        resolvedAsZero.push(type.typeId);
      } else {
        unresolved.push(type.typeId);
        continue;
      }
    }
    merged.push({ ...type, directionCount });
  }
  if (unresolved.length > 0) {
    throw new CatalogImportError(
      'DIRECTION_COUNT_UNRESOLVED',
      'directionCount is unknown for types ' + unresolved.join(',') +
        '; read the target snapshot or pass --unresolved-direction-count zero explicitly',
      { typeIds: unresolved }
    );
  }
  return {
    snapshot: {
      tenantId: accepted.tenantId,
      observedAt: accepted.observedAt,
      fetchedAt,
      source: 'VIVA',
      providerRequest: accepted.providerRequest,
      types: merged
    },
    resolution: { resolvedFromExisting, resolvedAsZero, unresolved }
  };
}

export function validateSnapshot(snapshot) {
  if (!isPlainObject(snapshot)) {
    throw new CatalogImportError('SNAPSHOT_INVALID', 'snapshot is not an object');
  }
  normalizeTenantId(snapshot.tenantId);
  if (snapshot.source !== 'VIVA') {
    throw new CatalogImportError('SNAPSHOT_INVALID', 'snapshot source must be VIVA');
  }
  if (!Number.isFinite(Date.parse(snapshot.observedAt))) {
    throw new CatalogImportError('SNAPSHOT_INVALID', 'snapshot observedAt is invalid');
  }
  if (!Number.isFinite(Date.parse(snapshot.fetchedAt))) {
    throw new CatalogImportError('SNAPSHOT_INVALID', 'snapshot fetchedAt is invalid');
  }
  if (snapshot.providerRequest?.method !== 'GET' || snapshot.providerRequest?.path !== CATALOG_PATH) {
    throw new CatalogImportError('SNAPSHOT_INVALID', 'snapshot provenance is not GET-only');
  }
  if (!Array.isArray(snapshot.types) || snapshot.types.length === 0) {
    throw new CatalogImportError('SNAPSHOT_INVALID', 'snapshot has no types');
  }
  const ids = new Set();
  for (const type of snapshot.types) {
    if (!Number.isInteger(type.typeId) || ids.has(type.typeId)) {
      throw new CatalogImportError('SNAPSHOT_INVALID', 'snapshot has an invalid or duplicate type id');
    }
    ids.add(type.typeId);
    if (!Number.isInteger(type.directionCount) || type.directionCount < 0) {
      throw new CatalogImportError('SNAPSHOT_INVALID', 'snapshot has an unresolved directionCount');
    }
  }
  return snapshot;
}

export function assertDistinctDirectionSource(resolution, expectedTotals) {
  const totals = countFormats(expectedTotals);
  if (totals.other > 0) {
    throw new CatalogImportError(
      'FORMAT_UNKNOWN',
      'catalog has types with an unknown format; the GROUP admission scope is ambiguous'
    );
  }
  return { totals, resolution };
}

export function diffSnapshots(existing, next) {
  const before = new Map((existing?.types ?? []).map((type) => [type.typeId, type]));
  const after = new Map(next.types.map((type) => [type.typeId, type]));
  const added = [...after.keys()].filter((id) => !before.has(id)).sort((a, b) => a - b);
  const removed = [...before.keys()].filter((id) => !after.has(id)).sort((a, b) => a - b);
  const renamed = [];
  const changed = [];
  for (const [id, type] of after) {
    const previous = before.get(id);
    if (!previous) continue;
    if (previous.name !== type.name) renamed.push({ typeId: id, from: previous.name, to: type.name });
    const fields = ['format', 'deleted', 'showToUser', 'directionCount'].filter(
      (field) => previous[field] !== type[field]
    );
    if (fields.length > 0) {
      changed.push({ typeId: id, fields });
    }
  }
  return { added, removed, renamed, changed };
}

function canonicalJson(value) {
  if (Array.isArray(value)) return '[' + value.map(canonicalJson).join(',') + ']';
  if (isPlainObject(value)) {
    const keys = Object.keys(value).sort();
    return '{' + keys.map((key) => JSON.stringify(key) + ':' + canonicalJson(value[key])).join(',') + '}';
  }
  return JSON.stringify(value);
}

export function sha256(value) {
  return createHash('sha256').update(typeof value === 'string' ? value : canonicalJson(value)).digest('hex');
}

/** Rules fingerprint proves the importer did not touch the restriction settings. */
export function rulesFingerprint(rules) {
  const normalized = [...rules]
    .map((rule) => ({
      typeId: rule.typeId,
      minLevel: rule.minLevel,
      maxLevel: rule.maxLevel,
      revision: rule.revision,
      schemaVersion: rule.schemaVersion,
      updatedAt: rule.updatedAt,
      updatedBy: rule.updatedBy,
      lastEventId: rule.lastEventId
    }))
    .sort((left, right) => (left.typeId ?? 0) - (right.typeId ?? 0));
  return sha256(normalized);
}

export function snapshotSha256(snapshot) {
  return sha256(snapshot);
}

/**
 * Optimistic write guard: the catalog row may only be replaced when it is still exactly
 * the row that was inspected, so a concurrent refresh or a second importer is refused
 * rather than silently overwritten.
 */
export function catalogWriteFilter(tenantId, existing) {
  if (!existing) {
    return { tenantId, $or: [{ fetchedAt: { $exists: false } }, { fetchedAt: null }] };
  }
  if (!Number.isFinite(Date.parse(existing.fetchedAt))) {
    throw new CatalogImportError('STORED_SNAPSHOT_INVALID', 'stored snapshot has no usable fetchedAt');
  }
  return { tenantId, fetchedAt: existing.fetchedAt };
}

export function assertSnapshotWritable(existing, snapshot) {
  if (Array.isArray(existing?.types) && existing.types.length > 0) {
    if (existing.source !== 'VIVA') {
      throw new CatalogImportError('STORED_SNAPSHOT_INVALID', 'stored catalog is not a VIVA snapshot');
    }
    const storedObservedAt = Date.parse(existing.observedAt);
    if (!Number.isFinite(storedObservedAt)) {
      throw new CatalogImportError('STORED_SNAPSHOT_INVALID', 'stored snapshot has no usable observation time');
    }
    if (storedObservedAt >= Date.parse(snapshot.observedAt)
        || Date.parse(existing.fetchedAt) >= Date.parse(snapshot.fetchedAt)) {
      throw new CatalogImportError(
        'SNAPSHOT_NOT_NEWER',
        'the stored snapshot is at least as new as the imported one; refusing to overwrite'
      );
    }
  }
  return true;
}

export function buildReport(input) {
  const totals = countFormats(input.snapshot.types);
  return {
    ok: true,
    mode: input.mode,
    tenantId: input.snapshot.tenantId,
    database: input.database,
    catalogCollection: CATALOG_COLLECTION,
    observedAt: input.snapshot.observedAt,
    fetchedAt: input.snapshot.fetchedAt,
    totalTypes: totals.total,
    groupTypes: totals.GROUP,
    personalTypes: totals.PERSONAL,
    existing: input.existing
      ? {
          present: true,
          source: input.existing.source ?? null,
          observedAt: input.existing.observedAt ?? null,
          fetchedAt: input.existing.fetchedAt ?? null,
          totalTypes: Array.isArray(input.existing.types) ? input.existing.types.length : 0
        }
      : { present: false },
    diff: input.diff,
    directionCount: input.resolution,
    rules: {
      count: input.rules.length,
      revision: input.metaRevision,
      sha256: input.rulesSha256,
      unchanged: input.rulesUnchanged === true
    },
    snapshotSha256: snapshotSha256(input.snapshot),
    applied: input.applied === true,
    appliedAt: input.appliedAt ?? null,
    readbackSha256: input.readbackSha256 ?? null,
    provenance: input.provenance ?? null
  };
}

export function parseLoopback(uri) {
  try {
    const parsed = new URL(uri);
    const hosts = parsed.hostname.replace(/^\[|\]$/g, '').split(',');
    return hosts.every((host) => ['127.0.0.1', 'localhost', '::1'].includes(host));
  } catch {
    return false;
  }
}

export function redactMongoUri(uri) {
  try {
    const parsed = new URL(uri);
    if (parsed.username || parsed.password) {
      parsed.username = parsed.username ? '***' : '';
      parsed.password = parsed.password ? '***' : '';
    }
    return parsed.toString();
  } catch {
    return '<invalid-mongodb-uri>';
  }
}
