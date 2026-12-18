import { IsInt, IsOptional, IsString, MaxLength, Min } from 'class-validator';

export class CancelScheduleOccurrenceDto {
  @IsInt()
  @Min(0)
  expectedVersion!: number;

  @IsOptional()
  @IsString()
  @MaxLength(500)
  reason?: string | null;
}

