import { IsIn, IsInt, IsOptional, IsString, Max, MaxLength, Min, MinLength } from 'class-validator';
import { SCHEDULE_OCCURRENCE_TYPES, SCHEDULE_PAYMENT_STATUSES } from '../scheduling.types';

export class UpdateScheduleOccurrenceDto {
  @IsInt()
  @Min(0)
  expectedVersion!: number;

  @IsOptional()
  @IsString()
  @MaxLength(10)
  date?: string;

  @IsOptional()
  @IsString()
  @MaxLength(80)
  courtId?: string;

  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(1440)
  startMinute?: number;

  @IsOptional()
  @IsInt()
  @Min(30)
  @Max(1440)
  durationMinutes?: number;

  @IsOptional()
  @IsIn(SCHEDULE_OCCURRENCE_TYPES)
  type?: (typeof SCHEDULE_OCCURRENCE_TYPES)[number];

  @IsOptional()
  @IsString()
  @MinLength(1)
  @MaxLength(200)
  title?: string;

  @IsOptional()
  @IsString()
  @MaxLength(240)
  meta?: string | null;

  @IsOptional()
  @IsIn(SCHEDULE_PAYMENT_STATUSES)
  paymentStatus?: (typeof SCHEDULE_PAYMENT_STATUSES)[number];

  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(200)
  capacity?: number | null;

  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(200)
  participants?: number;

  @IsOptional()
  @IsString()
  @MaxLength(2000)
  notes?: string | null;
}

