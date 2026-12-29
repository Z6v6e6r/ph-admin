import {
  Body,
  Controller,
  ForbiddenException,
  Get,
  Headers,
  Header,
  Optional,
  Param,
  Patch,
  Post,
  Query,
  Req
} from '@nestjs/common';
import { AuthService } from '../auth/auth.service';
import { AuthPersistenceService } from '../auth/auth-persistence.service';
import { CurrentUser } from '../common/decorators/current-user.decorator';
import { Permissions } from '../common/rbac/permissions.decorator';
import { RequestUser, type RequestWithUser } from '../common/rbac/request-user.interface';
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
  constructor(private readonly service: SchedulingService,
    @Optional() private readonly auth?: AuthService,
    @Optional() private readonly persistence?: AuthPersistenceService) {}

  // Only evaluated by the preblocked path. The guard's ordinary user is not
  // proof of persisted rights. Reload the signed session, active record and
  // role/station intersections with header and bootstrap fallback disabled.
  private async deskStaff(permission: 'schedule:read' | 'schedule:write',
    request?: RequestWithUser, user?: RequestUser): Promise<RequestUser> {
    try {
      if (request?.authSource === 'token' && user?.authSource === 'token' &&
          request.user?.id === user.id && user.storedRightsConfirmed !== false &&
          this.auth?.isEnabled() && this.persistence?.isEnabled()) {
        const fresh = await this.auth.resolveCustomerStaff(request);
        const scopes = fresh?.permissionStationScopes;
        if (fresh && fresh.id === user.id && fresh.authSource === 'token' &&
            fresh.storedRightsConfirmed !== false && this.auth.isEnabled() && this.persistence.isEnabled() &&
            Array.isArray(fresh.roles) && fresh.roles.some(role => STAFF_ROLES.includes(role)) &&
            Array.isArray(fresh.permissions) && Array.isArray(fresh.stationIds) &&
            (!fresh.stationIds.length || fresh.stationIds.includes('Yasenevo')) &&
            scopes && Object.prototype.hasOwnProperty.call(scopes, permission) &&
            (scopes[permission] === null || (fresh.stationIds.length > 0 && Array.isArray(scopes[permission])))) {
          return { ...fresh, storedRightsConfirmed: true };
        }
      }
    } catch { /* No legacy authorization on a failed directory lookup. */ }
    throw new ForbiddenException({ code: 'SCHEDULE_DESK_FORBIDDEN', message: 'Не подтверждены права сотрудника' });
  }

  @Get('day')
  @Header('Cache-Control', 'private, no-store')
  @Permissions('schedule:read')
  day(
    @CurrentUser() user: RequestUser | undefined,
    @Query('stationId') stationId?: string,
    @Query('date') date?: string,
    @Req() request?: RequestWithUser
  ): Promise<ScheduleDayView> {
    return this.service.getDay(user, stationId, date, false, () => this.deskStaff('schedule:read', request, user));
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
    @CurrentUser() user?: RequestUser,
    @Req() request?: RequestWithUser
  ) {
    if (dto.deskPoolVersion !== undefined) {
      return this.service.holdPreblocked(dto, dto.deskPoolVersion, user, idempotencyKey,
        () => this.deskStaff('schedule:write', request, user));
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
