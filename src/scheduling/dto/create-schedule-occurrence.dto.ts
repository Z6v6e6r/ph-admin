import { IsIn, IsInt, IsOptional, IsString, Max, MaxLength, Min, MinLength } from 'class-validator';
import { SCHEDULE_OCCURRENCE_TYPES, SCHEDULE_PAYMENT_STATUSES } from '../scheduling.types';

export class CreateScheduleOccurrenceDto {
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(2147483647)
  deskPoolVersion?: number;

  @IsString()
  @MinLength(1)
  @MaxLength(120)
  stationId!: string;

  @IsString()
  @MaxLength(10)
  date!: string;

  @IsString()
  @MinLength(1)
  @MaxLength(80)
  courtId!: string;

  @IsInt()
  @Min(0)
  @Max(1440)
  startMinute!: number;

  @IsInt()
  @Min(30)
  @Max(1440)
  durationMinutes!: number;

  @IsIn(SCHEDULE_OCCURRENCE_TYPES)
  type!: (typeof SCHEDULE_OCCURRENCE_TYPES)[number];

  @IsString()
  @MinLength(1)
  @MaxLength(200)
  title!: string;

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
