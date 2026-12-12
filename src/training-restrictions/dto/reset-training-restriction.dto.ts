import { IsInt, IsString, MaxLength, Min, MinLength } from 'class-validator';

export class ResetTrainingRestrictionDto {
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
