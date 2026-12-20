/**
 * Pure planning for the legacy-category -> direction-rule migration.
 *
 * The migration is deliberately explicit: an existing category rule is copied to the
 * directions that exist in the saved catalogue at migration time. Directions added
 * later are not touched and therefore stay unrestricted. Category rules are never
 * evaluated as an implicit fallback.
 */

const VALID_MIN = 1;
const VALID_MAX = 7;

export function migrationKey(tenantId, typeId, directionId, legacyRevision) {
  return 'training-direction-migration:' + tenantId + ':' + typeId + ':' + directionId + ':' + legacyRevision;
}

function validRange(rule) {
  return Number.isFinite(rule.minLevel) &&
    Number.isFinite(rule.maxLevel) &&
    rule.minLevel >= VALID_MIN &&
    rule.maxLevel <= VALID_MAX &&
    rule.minLevel <= rule.maxLevel;
}

export function buildMigrationPlan(input) {
  const tenantId = String(input.tenantId || '').trim();
  if (!tenantId) throw new Error('MIGRATION_TENANT_REQUIRED');
  const onlyTypeId = input.typeId === undefined ? undefined : Number(input.typeId);
  const catalogByType = new Map((input.catalogTypes || []).map((type) => [Number(type.typeId), type]));
  const existing = new Set((input.directionRules || [])
    .filter((rule) => rule.tenantId === tenantId)
    .map((rule) => Number(rule.typeId) + ':' + Number(rule.directionId)));
  const migratedKeys = new Set((input.migrationEvents || [])
    .filter((event) => event.tenantId === tenantId)
    .map((event) => String(event.idempotencyKey)));
  const legacyByType = new Map();
  for (const rule of input.legacyRules || []) {
    const typeId = Number(rule.typeId);
    if (!Number.isInteger(typeId) || typeId <= 0) continue;
    // The legacy unique index makes this defensive: one category has one rule.
    if (!legacyByType.has(typeId)) legacyByType.set(typeId, rule);
  }

  const entries = [];
  const blocked = [];
  const skipped = [];
  const typeIds = Array.from(legacyByType.keys()).sort((a, b) => a - b);
  for (const typeId of typeIds) {
    if (onlyTypeId !== undefined && typeId !== onlyTypeId) continue;
    const legacy = legacyByType.get(typeId);
    const type = catalogByType.get(typeId);
    if (!type) {
      blocked.push({ typeId, code: 'CATALOG_TYPE_MISSING' });
      continue;
    }
    if (String(type.format || '').toUpperCase() !== 'GROUP') {
      blocked.push({ typeId, code: 'CATALOG_TYPE_NOT_GROUP' });
      continue;
    }
    if (!validRange(legacy)) {
      blocked.push({ typeId, code: 'LEGACY_RANGE_INVALID' });
      continue;
    }
    if (!Array.isArray(type.directions)) {
      blocked.push({ typeId, code: 'CATALOG_DIRECTIONS_MISSING' });
      continue;
    }
    const activeDirections = type.directions.filter((direction) => !direction.deleted);
    if (!activeDirections.length) {
      blocked.push({ typeId, code: 'CATALOG_NO_ACTIVE_DIRECTIONS' });
      continue;
    }
    for (const direction of activeDirections) {
      const directionId = Number(direction.directionId);
      if (!Number.isInteger(directionId) || directionId <= 0) {
        blocked.push({ typeId, directionId: direction.directionId, code: 'DIRECTION_ID_INVALID' });
        continue;
      }
      const key = typeId + ':' + directionId;
      if (existing.has(key)) {
        skipped.push({
          typeId,
          directionId,
          code: 'ALREADY_DIRECTION_SCOPED',
          typeName: type.name,
          directionName: direction.name
        });
        continue;
      }
      const idempotencyKey = migrationKey(tenantId, typeId, directionId, legacy.revision);
      if (migratedKeys.has(idempotencyKey)) {
        // The rule may have been deliberately reset after a previous migration.
        // The immutable event still proves the migration happened; never emit a
        // second event with the same deterministic key.
        skipped.push({
          typeId,
          directionId,
          code: 'ALREADY_MIGRATED',
          typeName: type.name,
          directionName: direction.name
        });
        continue;
      }
      entries.push({
        tenantId,
        typeId,
        directionId,
        minLevel: legacy.minLevel,
        maxLevel: legacy.maxLevel,
        legacyRevision: legacy.revision,
        typeName: type.name,
        directionName: direction.name,
        idempotencyKey
      });
    }
    for (const direction of type.directions.filter((direction) => direction.deleted)) {
      skipped.push({
        typeId,
        directionId: Number(direction.directionId),
        code: 'DIRECTION_DELETED',
        typeName: type.name,
        directionName: direction.name
      });
    }
  }

  return {
    tenantId,
    entries,
    blocked,
    skipped,
    summary: {
      types: new Set(entries.map((entry) => entry.typeId)).size,
      directions: entries.length,
      skipped: skipped.length,
      blocked: blocked.length
    }
  };
}
