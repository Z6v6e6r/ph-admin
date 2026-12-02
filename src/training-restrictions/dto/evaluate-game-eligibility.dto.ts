import { IsIn, IsNumber, IsOptional, IsString, Matches, Max, MaxLength, Min, ValidateIf } from 'class-validator';
import { PLAYER_RATING_MAX, PLAYER_RATING_MIN, PLAYER_RATING_PRECISION } from '../../player-ratings/player-ratings.types';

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
   * LEVEL-D04: the mandatory network corridor is measured from the canonical organizer
   * level. The caller sends the organizer identity, CUP resolves the level from its own
   * rating store. A caller-supplied numeric anchor is deliberately not accepted.
   */
  @IsOptional()
  @IsString()
  @MaxLength(120)
  organizerClientId?: string;

  @IsOptional()
  @IsString()
  @MaxLength(40)
  organizerPhone?: string;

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
