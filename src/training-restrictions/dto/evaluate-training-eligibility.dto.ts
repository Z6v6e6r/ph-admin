import {
  IsInt,
  IsOptional,
  IsString,
  MaxLength,
  Min
} from 'class-validator';

export class EvaluateTrainingEligibilityDto {
  @IsInt()
  @Min(1)
  vivaTypeId!: number;

  @IsOptional()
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
