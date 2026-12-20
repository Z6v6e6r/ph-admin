import {
  PLAYER_RATING_MAX,
  PLAYER_RATING_MIN,
  PlayerRatingGrade,
  normalizeRatingNumeric,
  ratingNumericToGrade
} from '../player-ratings/player-ratings.types';

export const TRAINING_RESTRICTIONS_OVERVIEW_SCHEMA_VERSION = 1 as const;
export const TRAINING_ELIGIBILITY_LEGACY_WIRE_VERSION = 1 as const;
export const TRAINING_ELIGIBILITY_DIRECTION_WIRE_VERSION = 2 as const;
export const TRAINING_DIRECTION_TARGET_SCOPE = 'DIRECTION' as const;
/**
 * Stored direction-rule schema. Legacy type rules stay schemaVersion 1 and are kept
 * read-only; every new rule/event uses this version and the direction-scoped key.
 */
export const TRAINING_DIRECTION_RULE_SCHEMA_VERSION = 2 as const;
export const TRAINING_RESTRICTIONS_META_ID = 'ruleset';
export const TRAINING_LEVEL_MIN = PLAYER_RATING_MIN;
export const TRAINING_LEVEL_MAX = PLAYER_RATING_MAX;
export const TRAINING_RESTRICTIONS_DEFAULT_LIMIT = 20;
export const TRAINING_RESTRICTIONS_MAX_LIMIT = 100;
export const TRAINING_RESTRICTIONS_REASON_MIN_LENGTH = 10;

export const TRAINING_LEVEL_GRADE_BANDS: ReadonlyArray<{
  grade: PlayerRatingGrade;
  below: number | null;
}> = Object.freeze([
  { grade: 'D', below: 2 },
  { grade: 'D+', below: 3 },
  { grade: 'C', below: 3.5 },
  { grade: 'C+', below: 4 },
  { grade: 'B', below: 4.7 },
  { grade: 'B+', below: 5.5 },
  { grade: 'A', below: null }
]);

export type TrainingRestrictionsActor = {
  id: string;
  login?: string;
  title?: string;
  roles?: string[];
};

export type TrainingLevelRange = {
  minLevel: number;
  maxLevel: number;
};

/**
 * Direction identity is scoped by Viva category: the provider reuses the same
 * direction id in different categories (for example 2617 exists in 839 and 840).
 * A direction id alone is never a key.
 */
export type TrainingDirectionKey = {
  tenantId: string;
  typeId: number;
  directionId: number;
};

/** Legacy category-level rule. Retained for compatibility and explicit migration only. */
export type TrainingLevelRuleDocument = {
  typeId: number;
  minLevel: number;
  maxLevel: number;
  revision: number;
  schemaVersion: number;
  updatedAt: string;
  updatedBy: TrainingRestrictionsActor;
  lastEventId: string;
};

/** Direction-scoped rule. The only rule shape the admission guard evaluates. */
export type TrainingDirectionRuleDocument = TrainingDirectionKey & {
  minLevel: number;
  maxLevel: number;
  revision: number;
  schemaVersion: number;
  updatedAt: string;
  updatedBy: TrainingRestrictionsActor;
  lastEventId: string;
};

export type TrainingLevelRuleEventAction = 'SET' | 'RESET';

/** Legacy category event, kept for an unbroken audit trail. */
export type TrainingLevelRuleEventDocument = {
  id: string;
  schemaVersion: number;
  typeId: number;
  action: TrainingLevelRuleEventAction;
  before: TrainingLevelRange | null;
  after: TrainingLevelRange | null;
  revisionBefore: number;
  revisionAfter: number;
  occurredAt: string;
  actor: TrainingRestrictionsActor;
  reason: string;
  idempotencyKey: string;
};

export type TrainingDirectionRuleEventDocument = TrainingDirectionKey & {
  id: string;
  schemaVersion: number;
  action: TrainingLevelRuleEventAction;
  before: TrainingLevelRange | null;
  after: TrainingLevelRange | null;
  revisionBefore: number;
  revisionAfter: number;
  occurredAt: string;
  actor: TrainingRestrictionsActor;
  reason: string;
  idempotencyKey: string;
};

export type TrainingRestrictionsMetaDocument = {
  _id: typeof TRAINING_RESTRICTIONS_META_ID;
  revision: number;
  updatedAt: string;
};

export type TrainingDirectionCatalogEntry = {
  directionId: number;
  name: string;
  deleted: boolean;
};

export type TrainingTypeCatalogEntry = {
  typeId: number;
  name: string;
  format: string;
  deleted: boolean;
  showToUser: boolean;
  directionCount: number;
  /**
   * Optional for snapshots written before the direction-granularity release.
   * A present array (including an empty one) is authoritative; an absent array
   * means the CUP cannot resolve a direction and must not infer "unrestricted".
   */
  directions?: TrainingDirectionCatalogEntry[];
};

export type TrainingTypeCatalogRefreshFailure = { at: string; errorCode: string };

export type TrainingTypeCatalogSnapshotDocument = {
  tenantId: string;
  observedAt: string;
  fetchedAt: string;
  source: 'VIVA';
  providerRequest: {
    method: 'GET';
    path: string;
    query: string;
  };
  refreshFailure?: TrainingTypeCatalogRefreshFailure;
  types: TrainingTypeCatalogEntry[];
};

export type TrainingTypeCatalogRecord = TrainingTypeCatalogSnapshotDocument | {
  tenantId: string;
  source?: never;
  observedAt: null;
  fetchedAt: null;
  types: [];
  refreshFailure: TrainingTypeCatalogRefreshFailure;
};

export type TrainingTypeCatalogSource = 'LIVE' | 'CACHED' | 'UNAVAILABLE';

export type TrainingTypeCatalogView = {
  source: TrainingTypeCatalogSource;
  tenantId: string;
  observedAt: string | null;
  fetchedAt: string | null;
  stale: boolean;
  errorCode: string | null;
  /**
   * True when every group type in the snapshot carries a direction array.
   * Old snapshots remain readable, but admission refuses an un-resolvable direction.
   */
  directionsReady: boolean;
};

export type TrainingRestrictionRuleView = TrainingLevelRange & {
  minGrade: PlayerRatingGrade;
  maxGrade: PlayerRatingGrade;
  revision: number;
  updatedAt: string;
  updatedBy: TrainingRestrictionsActor;
};

export type TrainingRestrictionDirectionView = {
  directionId: number;
  name: string;
  deleted: boolean;
  /** False for an orphan rule whose direction is no longer in the catalogue. */
  catalogued: boolean;
  restricted: boolean;
  rule: TrainingRestrictionRuleView | null;
};

export type TrainingRestrictionTypeView = {
  typeId: number;
  name: string;
  format: string;
  deleted: boolean;
  showToUser: boolean;
  directionCount: number;
  directionsAvailable: boolean;
  restricted: boolean;
  restrictedDirectionCount: number;
  /** Legacy category rule, if one exists. Never applied by the guard. */
  rule: TrainingRestrictionRuleView | null;
  /** Explicit alias of rule for the direction-granularity UI and contract. */
  legacyRule: TrainingRestrictionRuleView | null;
  directions: TrainingRestrictionDirectionView[];
};

export type TrainingRestrictionsOverview = {
  schemaVersion: number;
  revision: number;
  tenantId: string;
  scale: {
    min: number;
    max: number;
    grades: PlayerRatingGrade[];
    precision: number;
  };
  flags: {
    adminEnabled: boolean;
    guardEnabled: boolean;
    shadow: boolean;
  };
  catalog: TrainingTypeCatalogView;
  types: TrainingRestrictionTypeView[];
};

export type TrainingRestrictionsFlags = {
  adminEnabled: boolean;
  guardEnabled: boolean;
  shadow: boolean;
};

export type TrainingEligibilityDecision =
  | 'ALLOW'
  | 'DENY';

export type TrainingEligibilityCode =
  | 'ELIGIBLE'
  | 'UNRESTRICTED'
  | 'OUT_OF_RANGE'
  | 'LEVEL_UNKNOWN'
  | 'LEVEL_IDENTITY_CONFLICT'
  | 'SOURCE_UNAVAILABLE'
  | 'GUARD_DISABLED'
  | 'DIRECTION_REQUIRED';

export type TrainingEligibilityWireContract =
  | { schemaVersion: typeof TRAINING_ELIGIBILITY_LEGACY_WIRE_VERSION; targetScope?: never }
  | {
    schemaVersion: typeof TRAINING_ELIGIBILITY_DIRECTION_WIRE_VERSION;
    targetScope: typeof TRAINING_DIRECTION_TARGET_SCOPE;
  };

export type TrainingEligibilityResult = TrainingEligibilityWireContract & {
  requestId: string | null;
  tenantId: string;
  typeId: number;
  directionId: number | null;
  decision: TrainingEligibilityDecision;
  code: TrainingEligibilityCode;
  retryable: boolean;
  enforced: boolean;
  shadow: boolean;
  rule: TrainingLevelRange | null;
  player: {
    level: number;
    grade: PlayerRatingGrade;
  } | null;
  evaluatedAt: string;
};

export type TrainingRestrictionEventView = {
  id: string;
  scope: 'TYPE' | 'DIRECTION';
  tenantId: string | null;
  typeId: number;
  directionId: number | null;
  action: TrainingLevelRuleEventAction;
  before: TrainingLevelRange | null;
  after: TrainingLevelRange | null;
  revisionBefore: number;
  revisionAfter: number;
  occurredAt: string;
  actor: TrainingRestrictionsActor;
  reason: string;
};

export function normalizeTrainingLevel(value: unknown): number | null {
  const numeric = normalizeRatingNumeric(value);
  if (numeric === null) return null;
  if (numeric < TRAINING_LEVEL_MIN || numeric > TRAINING_LEVEL_MAX) return null;
  return numeric;
}

export function normalizeTrainingIdentifier(value: unknown): number | null {
  const numeric = Number(value);
  if (!Number.isFinite(numeric) || numeric <= 0 || !Number.isInteger(numeric)) return null;
  return numeric;
}

export function trainingGrade(value: unknown): PlayerRatingGrade | null {
  const numeric = normalizeTrainingLevel(value);
  return numeric === null ? null : ratingNumericToGrade(numeric);
}

const TRUTHY_FLAG_VALUES = new Set(['1', 'true', 'yes', 'on']);
const FALSY_FLAG_VALUES = new Set(['', '0', 'false', 'no', 'off']);

function readBooleanFlag(name: string, environment: NodeJS.ProcessEnv): boolean {
  const raw = String(environment[name] ?? '').trim().toLowerCase();
  if (TRUTHY_FLAG_VALUES.has(raw)) return true;
  if (FALSY_FLAG_VALUES.has(raw)) return false;
  throw new Error(`${name}_INVALID`);
}

export function readTrainingRestrictionsFlags(
  environment: NodeJS.ProcessEnv = process.env
): TrainingRestrictionsFlags {
  return {
    adminEnabled: readBooleanFlag('TRAINING_RESTRICTIONS_ADMIN_ENABLED', environment),
    guardEnabled: readBooleanFlag('TRAINING_LEVEL_GUARD_ENABLED', environment),
    shadow: readBooleanFlag('TRAINING_LEVEL_GUARD_SHADOW', environment)
  };
}

export function trainingRestrictionsTenantId(
  environment: NodeJS.ProcessEnv = process.env
): string {
  const configured = String(environment.VIVA_TENANT_ID ?? '').trim();
  return configured || 'iSkq6G';
}
