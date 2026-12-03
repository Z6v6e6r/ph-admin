import { Type } from 'class-transformer';
import { IsIn, IsNumber, IsOptional, IsString, Matches, Max, MaxLength, Min, ValidateIf, ValidateNested } from 'class-validator';
import {
  GameAdmissionKind,
  LEVEL_GAME_POLICY_CONTRACT,
  LEVEL_GAME_POLICY_CONTRACT_V1,
  LEVEL_GAME_SCALE,
  LevelGameIndividualRuleState
} from '../../game-restrictions/game-restrictions.types';
import { PLAYER_RATING_MAX, PLAYER_RATING_MIN, PLAYER_RATING_PRECISION } from '../../player-ratings/player-ratings.types';

/**
 * Canonical UTC timestamps only: either second precision with a literal `Z` or exactly
 * three millisecond digits. Kept only to parse the legacy anchor field; v2 ignores it and
 * never generates a new snapshot.
 */
const GAME_CONTEXT_TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/;

/**
 * D05 admission proofs sign the timestamp string, so the wire form must be unique:
 * exactly three millisecond digits and a literal Z. The writer uses
 * Date.prototype.toISOString(), which is already in this form.
 */
const GAME_ADMISSION_TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

/** Legacy anchor shape; accepted for compatibility and ignored by the v2 policy. */
export class GameContextAnchorDto {
  @IsNumber({ maxDecimalPlaces: PLAYER_RATING_PRECISION })
  @Min(PLAYER_RATING_MIN)
  @Max(PLAYER_RATING_MAX)
  ratingNumeric!: number;

  @IsIn([LEVEL_GAME_SCALE])
  scale!: typeof LEVEL_GAME_SCALE;

  @Matches(GAME_CONTEXT_TIMESTAMP)
  capturedAt!: string;
}

/**
 * LEVEL-D04 v2: the trusted writer supplies the exact game/draft context it owns.
 * The policy base is the saved top-level minLevel/maxLevel; the context carries only the
 * server-owned revision and the range state. `anchor` and `organizerClientId` remain
 * accepted as business/ACL/legacy metadata and are deliberately ignored by the formula.
 */
export class GameContextDto {
  @Matches(/^[A-Za-z0-9._:-]{1,200}$/)
  revision!: string;

  /** RESOLVED (saved range is readable; null/null means G02) or UNRESOLVED. */
  @IsOptional()
  @IsIn(['RESOLVED', 'UNRESOLVED'])
  individualRuleState?: LevelGameIndividualRuleState;

  /** Legacy/business metadata; v2 does not use it as the corridor base. */
  @IsOptional()
  @IsString()
  @MaxLength(120)
  organizerClientId?: string | null;

  /** Legacy snapshot; v2 accepts null or a valid shape and ignores it. */
  @IsOptional()
  @ValidateNested()
  @Type(() => GameContextAnchorDto)
  anchor?: GameContextAnchorDto | null;
}

/**
 * D05: the trusted LK1 admission owner asserts that it verified a personal invitation
 * or the acceptance of a WAITLIST record. CUP verifies the HMAC proof; it never treats
 * the kind/reference alone as an exception. The browser must never supply this object.
 */
export class GameAdmissionContextDto {
  @IsIn(['PERSONAL_INVITE', 'ACCEPTED_WAITLIST_PROMOTION'])
  kind!: GameAdmissionKind;

  @Matches(/^[A-Za-z0-9._:-]{1,200}$/)
  reference!: string;

  @Matches(GAME_ADMISSION_TIMESTAMP)
  verifiedAt!: string;

  @Matches(/^[a-f0-9]{64}$/)
  proof!: string;
}

export class EvaluateGameEligibilityDto {
  @Matches(/^[A-Za-z0-9._:-]{1,200}$/)
  requestId!: string;

  @Matches(/^[A-Za-z0-9._:-]{1,200}$/)
  activityId!: string;

  @IsIn(['CREATE_GAME', 'JOIN_GAME', 'PROMOTE_GAME_WAITLIST'])
  action!: 'CREATE_GAME' | 'JOIN_GAME' | 'PROMOTE_GAME_WAITLIST';

  @IsString()
  @MaxLength(64)
  tenantId!: string;

  @IsString()
  @MaxLength(120)
  clientId!: string;

  @IsOptional()
  @IsString()
  @MaxLength(40)
  phone?: string;

  /**
   * Legacy compatibility: the old caller sent organizer identity and CUP resolved the
   * current level. A D04 caller uses gameContext instead; v2 rejects these top-level
   * legacy fields so they cannot silently compete with the saved-range policy.
   */
  @IsOptional()
  @IsString()
  @MaxLength(120)
  organizerClientId?: string;

  @IsOptional()
  @IsString()
  @MaxLength(40)
  organizerPhone?: string;

  /**
   * LEVEL-D04: opting into the corridor contract is explicit. The controller accepts
   * `level-game-range-expansion-v2`, retires v1 with a typed refusal and rejects any
   * other marker with POLICY_CONTRACT_UNSUPPORTED.
   */
  @IsOptional()
  @IsString()
  @MaxLength(64)
  policyContract?: string;

  /** LEVEL-D04 v2: required exactly when policyContract is present. */
  @IsOptional()
  @ValidateNested()
  @Type(() => GameContextDto)
  gameContext?: GameContextDto;

  /**
   * D05: optional for JOIN_GAME (personal invitation), mandatory for
   * PROMOTE_GAME_WAITLIST (the accepted queue record). Never accepted from a browser:
   * the trusted writer mints the proof with the integration token.
   */
  @IsOptional()
  @ValidateNested()
  @Type(() => GameAdmissionContextDto)
  admissionContext?: GameAdmissionContextDto;

  /** v2: the saved game lower bound (not a legacy individual rule). */
  @ValidateIf((dto: EvaluateGameEligibilityDto) => dto.minLevel !== null || dto.maxLevel !== null)
  @IsNumber({ maxDecimalPlaces: PLAYER_RATING_PRECISION })
  @Min(PLAYER_RATING_MIN)
  @Max(PLAYER_RATING_MAX)
  minLevel!: number | null;

  /** v2: the saved game upper bound (not a legacy individual rule). */
  @ValidateIf((dto: EvaluateGameEligibilityDto) => dto.minLevel !== null || dto.maxLevel !== null)
  @IsNumber({ maxDecimalPlaces: PLAYER_RATING_PRECISION })
  @Min(PLAYER_RATING_MIN)
  @Max(PLAYER_RATING_MAX)
  maxLevel!: number | null;
}
