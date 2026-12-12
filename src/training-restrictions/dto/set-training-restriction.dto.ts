import { IsInt, IsNumber, IsString, Max, MaxLength, Min, MinLength } from 'class-validator';

export class SetTrainingRestrictionDto {
  @IsNumber({ maxDecimalPlaces: 5 })
  @Min(1)
  @Max(7)
  minLevel!: number;

  @IsNumber({ maxDecimalPlaces: 5 })
  @Min(1)
  @Max(7)
  maxLevel!: number;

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
