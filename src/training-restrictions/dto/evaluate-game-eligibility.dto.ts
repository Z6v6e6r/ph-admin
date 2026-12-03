import { Type } from 'class-transformer';
import { IsIn, IsNumber, IsOptional, IsString, Matches, Max, MaxLength, Min, ValidateIf, ValidateNested } from 'class-validator';
import {
  LEVEL_GAME_POLICY_CONTRACT,
  LEVEL_GAME_POLICY_CONTRACT_V1,
  LEVEL_GAME_SCALE,
  LevelGameIndividualRuleState,
  LevelGameRangeState
} from '../../game-restrictions/game-restrictions.types';
import { PLAYER_RATING_MAX, PLAYER_RATING_MIN, PLAYER_RATING_PRECISION } from '../../player-ratings/player-ratings.types';

/**
 * Canonical UTC timestamps only: either second precision with a literal `Z` or exactly
 * three millisecond digits. Kept only to parse the retired v1 envelope so it can be
 * rejected explicitly instead of failing as an unknown-field error.
 */
const GAME_CONTEXT_TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/;

/** Retired v1 anchor shape; never evaluated by the range-based v2 policy. */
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
 * The policy base is the saved organizer-selected range (gameMin/gameMax). There is no
 * anchor, no organizer identity and no live organizer lookup in this contract.
 *
 * v1 fields are still declared so an old writer receives a typed
 * POLICY_CONTRACT_RETIRED error rather than an opaque validation failure. The controller
 * rejects them for v2 requests; validation alone must not silently mix the two contracts.
 */
export class GameContextDto {
  @Matches(/^[A-Za-z0-9._:-]{1,200}$/)
  revision!: string;

  /** v2: RESOLVED (range known; both numeric or both null) or UNRESOLVED. */
  @IsOptional()
  @IsIn(['RESOLVED', 'UNRESOLVED'])
  rangeState?: LevelGameRangeState;

  /** v2: saved game lower bound; null means the lower bound is absent. */
  @IsOptional()
  @IsNumber({ maxDecimalPlaces: PLAYER_RATING_PRECISION })
  @Min(PLAYER_RATING_MIN)
  @Max(PLAYER_RATING_MAX)
  gameMin?: number | null;

  /** v2: saved game upper bound; null means the upper bound is absent. */
  @IsOptional()
  @IsNumber({ maxDecimalPlaces: PLAYER_RATING_PRECISION })
  @Min(PLAYER_RATING_MIN)
  @Max(PLAYER_RATING_MAX)
  gameMax?: number | null;

  /** Retired v1: allowed only so a v1 request can be rejected with a typed error. */
  @IsOptional()
  @IsString()
  @MaxLength(120)
  organizerClientId?: string | null;

  /** Retired v1: allowed only so a v1 request can be rejected with a typed error. */
  @IsOptional()
  @ValidateNested()
  @Type(() => GameContextAnchorDto)
  anchor?: GameContextAnchorDto | null;

  /** Retired v1: allowed only so a v1 request can be rejected with a typed error. */
  @IsOptional()
  @IsIn(['RESOLVED', 'UNRESOLVED'])
  individualRuleState?: LevelGameIndividualRuleState;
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
   * current level. A D04 caller must use gameContext instead; this field is ignored when
   * policyContract is present.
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
   * LEVEL-D04: opting into the corridor contract is explicit. v2 is the only accepted
   * binding contract; v1 is parsed and rejected with POLICY_CONTRACT_RETIRED.
   */
  @IsOptional()
  @IsIn([LEVEL_GAME_POLICY_CONTRACT, LEVEL_GAME_POLICY_CONTRACT_V1])
  policyContract?: typeof LEVEL_GAME_POLICY_CONTRACT | typeof LEVEL_GAME_POLICY_CONTRACT_V1;

  /** LEVEL-D04 v2: required exactly when policyContract is present. */
  @IsOptional()
  @ValidateNested()
  @Type(() => GameContextDto)
  gameContext?: GameContextDto;

  @ValidateIf((dto: EvaluateGameEligibilityDto) => dto.minLevel !== null || dto.maxLevel !== null)
  @IsNumber({ maxDecimalPlaces: PLAYER_RATING_PRECISION })
  @Min(PLAYER_RATING_MIN)
  @Max(PLAYER_RATING_MAX)
  minLevel!: number | null;

  @ValidateIf((dto: EvaluateGameEligibilityDto) => dto.minLevel !== null || dto.maxLevel !== null)
  @IsNumber({ maxDecimalPlaces: PLAYER_RATING_PRECISION })
  @Min(PLAYER_RATING_MIN)
  @Max(PLAYER_RATING_MAX)
  maxLevel!: number | null;
}
