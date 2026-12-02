import {
  PLAYER_RATING_MAX,
  PLAYER_RATING_MIN,
  PLAYER_RATING_PRECISION,
  PlayerRatingGrade,
  normalizeRatingNumeric,
  ratingNumericToGrade
} from '../player-ratings/player-ratings.types';

export const GAME_RESTRICTIONS_SCHEMA_VERSION = 1 as const;
export const GAME_RESTRICTIONS_SETTINGS_ID = 'settings';
export const GAME_LEVEL_MIN = PLAYER_RATING_MIN;
export const GAME_LEVEL_MAX = PLAYER_RATING_MAX;
export const GAME_LEVEL_PRECISION = PLAYER_RATING_PRECISION;
export const GAME_CORRIDOR_MAX_OFFSET = GAME_LEVEL_MAX - GAME_LEVEL_MIN;
export const GAME_RESTRICTIONS_REASON_MIN_LENGTH = 10;
export const GAME_RESTRICTIONS_DEFAULT_LIMIT = 20;
export const GAME_RESTRICTIONS_MAX_LIMIT = 100;

export const GAME_RESTRICTION_MODES = ['OFF', 'SHADOW', 'ENFORCE'] as const;
export type GameRestrictionMode = (typeof GAME_RESTRICTION_MODES)[number];

export const GAME_LEVEL_GRADE_BANDS: ReadonlyArray<{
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

export type GameRestrictionsActor = {
  id: string;
  login?: string;
  title?: string;
  roles?: string[];
};

export type GameLevelCorridor = {
  lowerOffset: number;
  upperOffset: number;
};

export type GameRestrictionsSettingsDocument = {
  _id: typeof GAME_RESTRICTIONS_SETTINGS_ID;
  schemaVersion: number;
  mode: GameRestrictionMode;
  corridor: GameLevelCorridor | null;
  revision: number;
  updatedAt: string;
  updatedBy: GameRestrictionsActor;
  lastEventId: string;
};

export type GameRestrictionsEventAction = 'UPDATE';

export type GameRestrictionsEventDocument = {
  id: string;
  schemaVersion: number;
  action: GameRestrictionsEventAction;
  before: {
    mode: GameRestrictionMode;
    corridor: GameLevelCorridor | null;
  } | null;
  after: {
    mode: GameRestrictionMode;
    corridor: GameLevelCorridor | null;
  };
  revisionBefore: number;
  revisionAfter: number;
  occurredAt: string;
  actor: GameRestrictionsActor;
  reason: string;
  idempotencyKey: string;
};

export type GameCorridorRange = {
  organizerLevel: number;
  minLevel: number;
  maxLevel: number;
  minGrade: PlayerRatingGrade;
  maxGrade: PlayerRatingGrade;
  clampedLower: boolean;
  clampedUpper: boolean;
};

export type GameRestrictionsSettingsView = {
  schemaVersion: number;
  tenantId: string;
  revision: number;
  mode: GameRestrictionMode;
  modeSource: 'SETTINGS' | 'ENVIRONMENT';
  corridor: GameLevelCorridor | null;
  updatedAt: string | null;
  updatedBy: GameRestrictionsActor | null;
};

export type GameRestrictionsOverview = GameRestrictionsSettingsView & {
  scale: {
    min: number;
    max: number;
    grades: PlayerRatingGrade[];
    precision: number;
  };
  flags: {
    adminEnabled: boolean;
    environmentMode: GameRestrictionMode;
    environmentModeValid: boolean;
  };
};

export type GameRestrictionsMutationResult = {
  changed: boolean;
  replayed: boolean;
  revision: number;
  settings: GameRestrictionsSettingsView;
  event: {
    id: string;
    action: GameRestrictionsEventAction;
    before: GameRestrictionsEventDocument['before'];
    after: GameRestrictionsEventDocument['after'];
    revisionBefore: number;
    revisionAfter: number;
    occurredAt: string;
    actor: GameRestrictionsActor;
    reason: string;
  } | null;
};

export type GameRestrictionsEventView = {
  id: string;
  action: GameRestrictionsEventAction;
  before: GameRestrictionsEventDocument['before'];
  after: GameRestrictionsEventDocument['after'];
  revisionBefore: number;
  revisionAfter: number;
  occurredAt: string;
  actor: GameRestrictionsActor;
  reason: string;
};

export type GameRestrictionsEventsResult = {
  items: GameRestrictionsEventView[];
  nextBefore: string | null;
};

export type GameRestrictionsRulesResult = {
  schemaVersion: number;
  tenantId: string;
  revision: number;
  mode: GameRestrictionMode;
  modeSource: 'SETTINGS' | 'ENVIRONMENT';
  enforced: boolean;
  shadow: boolean;
  /** Always false until the owner/Codex agreement wires the corridor into writers. */
  corridorApplied: boolean;
  corridor: GameLevelCorridor | null;
  updatedAt: string | null;
  effectiveRange: GameCorridorRange | null;
};

export type GameGuardModeResolution = {
  mode: GameRestrictionMode;
  source: 'SETTINGS' | 'SETTINGS_CACHED' | 'ENVIRONMENT';
};

const TRUTHY_FLAG_VALUES = new Set(['1', 'true', 'yes', 'on']);

export function normalizeGameLevel(value: unknown): number | null {
  return normalizeRatingNumeric(value);
}

export function normalizeCorridorOffset(value: unknown): number | null {
  const numeric = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(numeric) || numeric < 0 || numeric > GAME_CORRIDOR_MAX_OFFSET) {
    return null;
  }
  return Number(numeric.toFixed(GAME_LEVEL_PRECISION));
}

export function isGameRestrictionMode(value: unknown): value is GameRestrictionMode {
  return typeof value === 'string' && (GAME_RESTRICTION_MODES as readonly string[]).includes(value);
}

export function sameCorridor(
  left: GameLevelCorridor | null,
  right: GameLevelCorridor | null
): boolean {
  if (left === null || right === null) return left === right;
  return left.lowerOffset === right.lowerOffset && left.upperOffset === right.upperOffset;
}

/**
 * Calculates the permitted corridor around an organizer level. The rule is a
 * proposal only: it is persisted and previewed by CUP, but intentionally not
 * applied to CREATE/JOIN before the owner and Codex agree the final semantics.
 */
export function gameCorridorRange(
  organizerLevel: unknown,
  corridor: GameLevelCorridor | null
): GameCorridorRange | null {
  const level = normalizeGameLevel(organizerLevel);
  if (level === null || corridor === null) return null;
  const lowerOffset = normalizeCorridorOffset(corridor.lowerOffset);
  const upperOffset = normalizeCorridorOffset(corridor.upperOffset);
  if (lowerOffset === null || upperOffset === null) return null;
  const rawMin = Number((level - lowerOffset).toFixed(GAME_LEVEL_PRECISION));
  const rawMax = Number((level + upperOffset).toFixed(GAME_LEVEL_PRECISION));
  const minLevel = Math.max(GAME_LEVEL_MIN, rawMin);
  const maxLevel = Math.min(GAME_LEVEL_MAX, rawMax);
  return {
    organizerLevel: level,
    minLevel,
    maxLevel,
    minGrade: ratingNumericToGrade(minLevel) as PlayerRatingGrade,
    maxGrade: ratingNumericToGrade(maxLevel) as PlayerRatingGrade,
    clampedLower: rawMin < GAME_LEVEL_MIN,
    clampedUpper: rawMax > GAME_LEVEL_MAX
  };
}

export function readGameRestrictionsAdminEnabled(
  environment: NodeJS.ProcessEnv = process.env
): boolean {
  return TRUTHY_FLAG_VALUES.has(
    String(environment.GAME_RESTRICTIONS_ADMIN_ENABLED ?? '').trim().toLowerCase()
  );
}

export function readGameEnvironmentMode(
  environment: NodeJS.ProcessEnv = process.env
): GameRestrictionMode {
  const raw = String(environment.GAME_LEVEL_GUARD_MODE ?? '').trim().toLowerCase();
  const mode = raw || 'off';
  if (mode !== 'off' && mode !== 'shadow' && mode !== 'enforce') {
    throw new Error('GAME_LEVEL_MODE_INVALID');
  }
  return mode.toUpperCase() as GameRestrictionMode;
}

export function gameRestrictionsTenantId(
  environment: NodeJS.ProcessEnv = process.env
): string {
  const configured = String(environment.VIVA_TENANT_ID ?? '').trim();
  return configured || 'iSkq6G';
}
