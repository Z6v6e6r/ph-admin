import { Type } from 'class-transformer';
import { IsIn, IsNumber, IsOptional, IsString, Matches, Max, MaxLength, Min, ValidateIf, ValidateNested } from 'class-validator';
import {
  LEVEL_GAME_POLICY_CONTRACT,
  LEVEL_GAME_SAVED_RANGE_CONTRACT,
  LevelGamePolicyContract,
  LEVEL_GAME_SCALE,
  LevelGameIndividualRuleState
} from '../../game-restrictions/game-restrictions.types';
import { PLAYER_RATING_MAX, PLAYER_RATING_MIN, PLAYER_RATING_PRECISION } from '../../player-ratings/player-ratings.types';

/**
 * Canonical UTC timestamps only: either second precision with a literal `Z` or exactly
 * three millisecond digits. The D04 anchor is a persisted snapshot, so accepting a
 * locale-dependent or offset timestamp would make the binding unverifiable.
 */
const GAME_CONTEXT_TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/;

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
 * LEVEL-D04: the trusted writer supplies the exact game/draft context it owns. The
 * anchor is the immutable snapshot captured at CREATE, never a live organizer lookup.
 * `organizerClientId` may be null only for a historical JOIN/PROMOTE; CREATE must name
 * the verified organizer.
 */
export class GameContextDto {
  @Matches(/^[A-Za-z0-9._:-]{1,200}$/)
  revision!: string;

  @IsOptional()
  @IsString()
  @MaxLength(120)
  organizerClientId?: string | null;

  @IsOptional()
  @ValidateNested()
  @Type(() => GameContextAnchorDto)
  anchor?: GameContextAnchorDto | null;

  @IsIn(['RESOLVED', 'UNRESOLVED'])
  individualRuleState!: LevelGameIndividualRuleState;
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
   * LEVEL-D04: opting into the corridor contract is explicit. A request without it is
   * answered by the legacy branch and is never treated as a D04 OFF or ALLOW.
   */
  @IsOptional()
  @IsIn([LEVEL_GAME_POLICY_CONTRACT, LEVEL_GAME_SAVED_RANGE_CONTRACT])
  policyContract?: LevelGamePolicyContract;

  /** LEVEL-D04: required exactly when policyContract is present. */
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
