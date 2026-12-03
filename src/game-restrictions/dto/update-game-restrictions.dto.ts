import { Type } from 'class-transformer';
import {
  IsIn,
  IsInt,
  IsNumber,
  IsOptional,
  IsString,
  Max,
  MaxLength,
  Min,
  MinLength,
  ValidateNested
} from 'class-validator';
import {
  GAME_CORRIDOR_MAX_OFFSET,
  GAME_LEVEL_PRECISION,
  GAME_RESTRICTION_MODES
} from '../game-restrictions.types';

export class GameLevelCorridorDto {
  @IsNumber({ maxDecimalPlaces: GAME_LEVEL_PRECISION })
  @Min(0)
  @Max(GAME_CORRIDOR_MAX_OFFSET)
  lowerOffset!: number;

  @IsNumber({ maxDecimalPlaces: GAME_LEVEL_PRECISION })
  @Min(0)
  @Max(GAME_CORRIDOR_MAX_OFFSET)
  upperOffset!: number;
}

export class UpdateGameRestrictionsDto {
  @IsIn(GAME_RESTRICTION_MODES)
  mode!: (typeof GAME_RESTRICTION_MODES)[number];

  @IsOptional()
  @ValidateNested()
  @Type(() => GameLevelCorridorDto)
  corridor?: GameLevelCorridorDto | null;

  @IsInt()
  @Min(0)
  expectedRevision!: number;

  @IsString()
  @MinLength(12)
  @MaxLength(200)
  idempotencyKey!: string;

  @IsString()
  @MinLength(10)
  @MaxLength(1000)
  reason!: string;
}
