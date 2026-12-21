import { Body, Controller, Get, Header, Headers, Param, Post } from '@nestjs/common';
import { CurrentUser } from '../common/decorators/current-user.decorator';
import { Permissions } from '../common/rbac/permissions.decorator';
import { RequestUser } from '../common/rbac/request-user.interface';
import { CurrentAdminSession } from '../common/rbac/roles.decorator';
import { SchedulingService } from './scheduling.service';

// Registered explicitly by the standalone schedule launcher, never by the main CUP module.
@Controller('admin/scheduling/holds')
export class ReviewDeskController {
  constructor(private readonly service: SchedulingService) {}

  @Post('simulation')
  @CurrentAdminSession()
  @Permissions('schedule:read', 'schedule:write')
  @Header('Cache-Control', 'private, no-store')
  simulate(@CurrentUser() user:RequestUser, @Body() input:unknown, @Headers('idempotency-key') key?:string) {
    return this.service.simulate(user,input,key);
  }

  @Post()
  @CurrentAdminSession()
  @Permissions('schedule:read', 'schedule:write')
  @Header('Cache-Control', 'private, no-store')
  hold(@CurrentUser() user: RequestUser, @Body() input: unknown, @Headers('idempotency-key') key?: string) {
    return this.service.hold(user, input, key);
  }

  @Get(':id/card')
  @CurrentAdminSession()
  @Permissions('schedule:read', 'schedule:write')
  @Header('Cache-Control', 'private, no-store')
  card(@CurrentUser() user: RequestUser, @Param('id') id: string) {
    return this.service.card(user,id);
  }

  @Post(':id/card')
  @CurrentAdminSession()
  @Permissions('schedule:read', 'schedule:write')
  @Header('Cache-Control', 'private, no-store')
  saveCard(@CurrentUser() user: RequestUser, @Param('id') id: string,
    @Body() input: unknown, @Headers('idempotency-key') key?: string) {
    return this.service.saveCard(user,id,input,key);
  }

  @Post(':id/release')
  @CurrentAdminSession()
  @Permissions('schedule:read', 'schedule:write')
  @Header('Cache-Control', 'private, no-store')
  release(@CurrentUser() user: RequestUser, @Param('id') id: string, @Headers('idempotency-key') key?: string) {
    return this.service.releaseHold(user, id, key);
  }
}
