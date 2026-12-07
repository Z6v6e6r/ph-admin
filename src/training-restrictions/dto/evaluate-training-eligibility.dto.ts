import {
  Equals,
  IsInt,
  IsOptional,
  IsString,
  MaxLength,
  Min,
  ValidateIf
} from 'class-validator';
import { TRAINING_DIRECTION_TARGET_SCOPE } from '../training-restrictions.types';

export class EvaluateTrainingEligibilityDto {
  @ValidateIf((_dto, value) => value !== undefined)
  @Equals(TRAINING_DIRECTION_TARGET_SCOPE)
  targetScope?: typeof TRAINING_DIRECTION_TARGET_SCOPE;

  @IsInt()
  @Min(1)
  vivaTypeId!: number;

  @ValidateIf((dto: EvaluateTrainingEligibilityDto, value) =>
    dto.targetScope === TRAINING_DIRECTION_TARGET_SCOPE || value != null
  )
  @IsInt()
  @Min(1)
  directionId?: number;

  @IsOptional()
  @IsString()
  @MaxLength(120)
  clientId?: string;

  @IsOptional()
  @IsString()
  @MaxLength(40)
  phone?: string;

  @IsOptional()
  @IsString()
  @MaxLength(80)
  requestId?: string;
}
