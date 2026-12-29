import {
  Body,
  Controller,
  Get,
  Headers,
  Header,
  Param,
  Patch,
  Post,
  Query
} from '@nestjs/common';
import { CurrentUser } from '../common/decorators/current-user.decorator';
import { Permissions } from '../common/rbac/permissions.decorator';
import { RequestUser } from '../common/rbac/request-user.interface';
import { STAFF_ROLES } from '../common/rbac/role.enum';
import { Roles } from '../common/rbac/roles.decorator';
import { CancelScheduleOccurrenceDto } from './dto/cancel-schedule-occurrence.dto';
import { CreateScheduleOccurrenceDto } from './dto/create-schedule-occurrence.dto';
import { UpdateScheduleOccurrenceDto } from './dto/update-schedule-occurrence.dto';
import { SchedulingService } from './scheduling.service';
import { ScheduleDayView, ScheduleEvent, ScheduleOccurrenceView } from './scheduling.types';

@Controller('admin/scheduling')
@Roles(...STAFF_ROLES)
export class SchedulingController {
  constructor(private readonly service: SchedulingService) {}

  @Get('day')
  @Header('Cache-Control', 'private, no-store')
  @Permissions('schedule:read')
  day(
    @CurrentUser() user: RequestUser | undefined,
    @Query('stationId') stationId?: string,
    @Query('date') date?: string
  ): Promise<ScheduleDayView> {
    return this.service.getDay(user, stationId, date);
  }

  @Get('check')
  @Header('Cache-Control', 'private, no-store')
  @Permissions('schedule:read')
  check(
    @CurrentUser() user: RequestUser | undefined,
    @Query('stationId') stationId: string,
    @Query('date') date: string,
    @Query('courtId') courtId: string,
    @Query('startMinute') startMinute: string,
    @Query('durationMinutes') durationMinutes: string
  ) {
    return this.service.checkInterval(user, stationId, date, courtId, startMinute, durationMinutes);
  }

  @Post('occurrences')
  @Permissions('schedule:write')
  create(
    @Body() dto: CreateScheduleOccurrenceDto,
    @Headers('idempotency-key') idempotencyKey: string | undefined,
    @CurrentUser() user?: RequestUser
  ) {
    if (dto.deskPoolVersion !== undefined) {
      return this.service.holdPreblocked(dto, dto.deskPoolVersion, user, idempotencyKey);
    }
    return this.service.create(dto, user, idempotencyKey);
  }

  @Patch('occurrences/:id')
  @Permissions('schedule:write')
  update(
    @Param('id') id: string,
    @Body() dto: UpdateScheduleOccurrenceDto,
    @Headers('idempotency-key') idempotencyKey: string | undefined,
    @CurrentUser() user?: RequestUser
  ): Promise<ScheduleOccurrenceView> {
    return this.service.update(id, dto, user, idempotencyKey);
  }

  @Post('occurrences/:id/cancel')
  @Permissions('schedule:cancel')
  cancel(
    @Param('id') id: string,
    @Body() dto: CancelScheduleOccurrenceDto,
    @Headers('idempotency-key') idempotencyKey: string | undefined,
    @CurrentUser() user?: RequestUser
  ): Promise<ScheduleOccurrenceView> {
    return this.service.cancel(id, dto, user, idempotencyKey);
  }

  @Get('occurrences/:id/events')
  @Permissions('schedule:read')
  events(
    @Param('id') id: string,
    @CurrentUser() user?: RequestUser
  ): Promise<ScheduleEvent[]> {
    return this.service.listEvents(id, user);
  }
}
