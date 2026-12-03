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
  /**
   * LEVEL-D04: the network corridor is the single mandatory PadlHub-wide rule. It is
   * applied by the server whenever a corridor is configured and the mode is not OFF;
   * SHADOW evaluates it without blocking, ENFORCE blocks.
   */
  corridorApplied: boolean;
  /** True only when the configured corridor actually vetoes (mode ENFORCE). */
  corridorEnforced: boolean;
  corridor: GameLevelCorridor | null;
  updatedAt: string | null;
  effectiveRange: GameCorridorRange | null;
  /** LEVEL-D04: the corridor is network-wide; no station or organizer override exists. */
  networkScope: 'ALL_STATIONS';
};

/** LEVEL-07: game-only decision codes; the training union stays unchanged. */
export type GameEligibilityCode =
  | 'ELIGIBLE'
  | 'UNRESTRICTED'
  | 'OUT_OF_RANGE'
  | 'LEVEL_UNKNOWN'
  | 'LEVEL_IDENTITY_CONFLICT'
  | 'SOURCE_UNAVAILABLE'
  | 'GUARD_DISABLED'
  /** Legacy branch only: the live organizer level could not be resolved. */
  | 'LEVEL_ANCHOR_UNAVAILABLE'
  /** Legacy branch only: the individual game rule does not intersect the old corridor. */
  | 'RULE_OUTSIDE_CORRIDOR';

export type GameEligibilityNetworkRange = {
  /** v2 has no organizer anchor; this is always null for a range-expansion decision. */
  organizerLevel: number | null;
  minLevel: number;
  maxLevel: number;
  clampedLower: boolean;
  clampedUpper: boolean;
};

/**
 * LEVEL-D04 (owner correction 03.12.2026): the policy base is the range the
 * organizer saved when the game was created, never the organizer's personal rating.
 * The network offsets widen that saved range; the canonical scale clamps it.
 */
export type GameRangeExpansion = {
  gameMin: number;
  gameMax: number;
  minLevel: number;
  maxLevel: number;
  minGrade: PlayerRatingGrade;
  maxGrade: PlayerRatingGrade;
  clampedLower: boolean;
  clampedUpper: boolean;
  corridor: GameLevelCorridor;
};

/**
 * v2 is the only binding D04 contract. v1 was the organizer-rating-anchor
 * interpretation and is retired explicitly (HTTP 400), so an old writer can never
 * receive a v2 answer while believing it sent the v1 semantics.
 */
export const LEVEL_GAME_POLICY_CONTRACT = 'level-game-range-expansion-v2' as const;
export const LEVEL_GAME_POLICY_CONTRACT_V1 = 'level-game-corridor-v1' as const;
export const LEVEL_GAME_SCALE = 'padel-rating-grade-v1' as const;
export type LevelGamePolicyContract = typeof LEVEL_GAME_POLICY_CONTRACT;
export type LevelGamePolicyContractV1 = typeof LEVEL_GAME_POLICY_CONTRACT_V1;
export type LevelGameRangeState = 'RESOLVED' | 'UNRESOLVED';
/** Legacy v1 name kept only so a retired v1 envelope can be parsed and rejected. */
export type LevelGameIndividualRuleState = LevelGameRangeState;

/**
 * D05 (owner 03.12.2026): the only LEVEL exceptions are a verified personal invitation
 * and the promotion of an already-accepted WAITLIST record. Both are asserted by the
 * trusted LK1 admission owner and proved to CUP with an HMAC over the exact attempt, so
 * an invitation id, a normal link or a client boolean grants nothing by itself.
 */
export type GameAdmissionKind = 'PERSONAL_INVITE' | 'ACCEPTED_WAITLIST_PROMOTION';

export type GameAdmissionContext = {
  kind: GameAdmissionKind;
  /** Opaque server-side invitation/queue reference, never a client-provided flag. */
  reference: string;
  /** When the trusted writer verified the grant or the accepted queue record. */
  verifiedAt: string;
  /** HMAC-SHA256 over the canonical attempt tuple; never echoed back. */
  proof: string;
};

/** The response echo intentionally omits the proof. */
export type GameAdmissionEcho = Omit<GameAdmissionContext, 'proof'>;

/** Domain-separation prefix for the D05 admission proof. */
export const LEVEL_GAME_ADMISSION_PROOF_CONTRACT = 'level-game-admission-v1' as const;

export type GameEligibilityResult = {
  schemaVersion: 1;
  requestId: string;
  activityId: string;
  action: 'CREATE_GAME' | 'JOIN_GAME' | 'PROMOTE_GAME_WAITLIST';
  tenantId: string;
  decision: 'ALLOW' | 'DENY';
  code: GameEligibilityCode;
  retryable: boolean;
  enforced: boolean;
  shadow: boolean;
  /** v2: the effective expanded range (same values as networkRange below). */
  rule: { minLevel: number; maxLevel: number } | null;
  /** v2: diagnostic representation of the same expanded range; organizerLevel is null. */
  networkRange: GameEligibilityNetworkRange | null;
  /** Alias of rule, kept for existing consumers. */
  effectiveRange: { minLevel: number; maxLevel: number } | null;
  networkScope: 'ALL_STATIONS';
  /** Legacy policy revision echo; D04 callers also receive policyRevision. */
  revision: number;
  player: { level: number; grade: PlayerRatingGrade } | null;
  evaluatedAt: string;
  /** D04 binding fields are present only when policyContract was requested. */
  policyContract?: typeof LEVEL_GAME_POLICY_CONTRACT;
  clientId?: string;
  gameContextRevision?: string;
  policyRevision?: number;
  mode?: GameRestrictionMode;
  policySource?: 'SETTINGS';
  corridorApplied?: boolean;
  /** v2: the saved organizer range exactly as received; null for G02/unresolved. */
  individualRange?: { minLevel: number; maxLevel: number } | null;
  /** v2: RESOLVED (range known) or UNRESOLVED (persisted range unreadable). */
  individualRuleState?: LevelGameRangeState;
  /** v2: legacy anchor is not used; always null when present. */
  anchor?: null;
  /** D05: present only for a proved personal-invite or accepted-WAITLIST exception. */
  admission?: GameAdmissionEcho;
  reason?: string;
};

export type GameGuardModeResolution = {
  mode: GameRestrictionMode;
  /** LEVEL-D04: admission always reads the persisted setting, never a cached copy. */
  source: 'SETTINGS' | 'ENVIRONMENT';
};

/**
 * LEVEL-D04: the guard needs the mode *and* the network corridor from one authoritative
 * source. Reading them separately would let a writer see a mode from one revision and a
 * corridor from another.
 */
export type GameGuardSettingsResolution = {
  mode: GameRestrictionMode;
  corridor: GameLevelCorridor | null;
  revision: number;
  /** LEVEL-D04: only a fresh SETTINGS read can authorize an admission decision. */
  source: 'SETTINGS' | 'ENVIRONMENT';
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
 * Legacy/preview calculation around the organizer level. It is no longer the LEVEL-D04
 * policy base: keep it only for the pre-existing admin preview and the legacy branch.
 * The binding v2 policy uses expandGameRange() over the saved game range.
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

/**
 * LEVEL-D04 v2: widen the organizer-saved game range by the configured network offsets and
 * clamp the result to the canonical scale. Boundaries are inclusive.
 *
 * effectiveMin = max(canonicalMin, gameMin - lowerOffset)
 * effectiveMax = min(canonicalMax, gameMax + upperOffset)
 *
 * No organizer rating and no historical anchor participate in this calculation.
 * Returns null for an absent/invalid corridor or an invalid range; callers must treat that
 * as an explicit unavailable state, never as an unrestricted game.
 */
export function expandGameRange(
  gameMin: unknown,
  gameMax: unknown,
  corridor: GameLevelCorridor | null
): GameRangeExpansion | null {
  const min = normalizeGameLevel(gameMin);
  const max = normalizeGameLevel(gameMax);
  if (min === null || max === null || min > max || corridor === null) return null;
  const lowerOffset = normalizeCorridorOffset(corridor.lowerOffset);
  const upperOffset = normalizeCorridorOffset(corridor.upperOffset);
  if (lowerOffset === null || upperOffset === null) return null;
  const rawMin = Number((min - lowerOffset).toFixed(GAME_LEVEL_PRECISION));
  const rawMax = Number((max + upperOffset).toFixed(GAME_LEVEL_PRECISION));
  const minLevel = Math.max(GAME_LEVEL_MIN, rawMin);
  const maxLevel = Math.min(GAME_LEVEL_MAX, rawMax);
  return {
    gameMin: min,
    gameMax: max,
    minLevel,
    maxLevel,
    minGrade: ratingNumericToGrade(minLevel) as PlayerRatingGrade,
    maxGrade: ratingNumericToGrade(maxLevel) as PlayerRatingGrade,
    clampedLower: rawMin < GAME_LEVEL_MIN,
    clampedUpper: rawMax > GAME_LEVEL_MAX,
    corridor: { lowerOffset, upperOffset }
  };
}

/**
 * Legacy v1 intersection helper. Kept only for the explicitly non-D04 legacy branch and
 * its compatibility tests; the v2 evaluator must not call it.
 */
export function intersectCorridorWithRule(
  network: { minLevel: number; maxLevel: number } | null,
  rule: { minLevel: number; maxLevel: number } | null
): { minLevel: number; maxLevel: number; disjoint: boolean } | null {
  if (network === null && rule === null) return null;
  const minLevel = Math.max(network?.minLevel ?? GAME_LEVEL_MIN, rule?.minLevel ?? GAME_LEVEL_MIN);
  const maxLevel = Math.min(network?.maxLevel ?? GAME_LEVEL_MAX, rule?.maxLevel ?? GAME_LEVEL_MAX);
  return { minLevel, maxLevel, disjoint: minLevel > maxLevel };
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